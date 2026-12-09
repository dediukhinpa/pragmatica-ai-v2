import type { FixedClock } from '@business-ai/adapters';

/*
 * Виртуальное время для тестов и замеров со сроками (patch-145): задержки чтений и моделей,
 * потолки и таймауты кода не ждутся по-настоящему, а порядок событий тот же. Данные не нужны.
 */

/** Пустых шагов подряд до признания зависания. */
const IDLE_STEPS_MAX = 200;

const realSetTimeout = globalThis.setTimeout;
const realClearTimeout = globalThis.clearTimeout;

/** Таймер виртуальных часов. */
interface VirtualTimer {
  at: number;
  seq: number;
  wake: () => void;
}

/**
 * Виртуальные часы: `sleep` и `setTimeout` кода (потолки, таймауты моделей) ставят таймер,
 * `run` двигает время к ближайшему, когда всё остальное ждёт таймеров. `clock` (часы
 * зависимостей) сдвигается вместе с ними.
 */
export class VirtualTime {
  now = 0;
  private seq = 0;
  private timers: VirtualTimer[] = [];

  constructor(private readonly clock?: FixedClock) {}

  private add(ms: number, wake: () => void): VirtualTimer {
    const timer = { at: this.now + Math.max(0, ms), seq: this.seq, wake };
    this.seq += 1;
    this.timers.push(timer);
    return timer;
  }

  /** Пауза; отмена сигналом - ошибка `AbortError`, как у настоящего чтения. */
  sleep(ms: number, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      if (signal?.aborted === true) {
        reject(new DOMException('aborted', 'AbortError'));
        return;
      }
      const timer = this.add(ms, resolve);
      signal?.addEventListener(
        'abort',
        () => {
          this.timers = this.timers.filter((other) => other !== timer);
          reject(new DOMException('aborted', 'AbortError'));
        },
        { once: true },
      );
    });
  }

  /** Довести работу до конца на виртуальных таймерах (глобальные таймеры подменены). */
  async run<T>(work: () => Promise<T>): Promise<T> {
    const patched = globalThis as unknown as Record<'setTimeout' | 'clearTimeout', unknown>;
    patched.setTimeout = (fn: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) =>
      this.add(ms ?? 0, () => fn(...args));
    patched.clearTimeout = (timer: unknown) => {
      this.timers = this.timers.filter((other) => other !== timer);
    };
    try {
      return await this.loop(work());
    } finally {
      patched.setTimeout = realSetTimeout;
      patched.clearTimeout = realClearTimeout;
    }
  }

  private async loop<T>(work: Promise<T>): Promise<T> {
    let settled = false;
    const done = work.finally(() => {
      settled = true;
    });
    done.catch(() => undefined);
    let idle = 0;
    while (!settled) {
      await drain();
      if (settled) break;
      if (this.timers.length === 0) {
        idle += 1;
        if (idle > IDLE_STEPS_MAX) throw new Error('virtual time stuck');
        continue;
      }
      idle = 0;
      this.timers.sort((a, b) => a.at - b.at || a.seq - b.seq);
      const at = this.timers[0]?.at ?? this.now;
      this.clock?.advance(at - this.now);
      this.now = at;
      const due = this.timers.filter((timer) => timer.at === at);
      this.timers = this.timers.filter((timer) => timer.at !== at);
      for (const timer of due) timer.wake();
    }
    return done;
  }
}

/** Дать отработать всем ожидающим продолжениям (микрозадачи и настоящие таймеры 0 мс). */
async function drain(): Promise<void> {
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => realSetTimeout(resolve, 0));
  await new Promise((resolve) => setImmediate(resolve));
}
