import type { Embedder } from '@business-ai/core';

/*
 * Срок и очередь эмбеддингов сводки схемы v2 (patch-158). На бою 8 сводок разом ждали один
 * сервис эмбеддингов (/embed медиана 15,5 с, максимум 56 с), и ожидание съело весь потолок
 * кандидата: все сводки пустые. Эмбеддинги нужны только для отбора кусков, поэтому у них свой
 * срок на все вызовы одной сводки (вместе с ожиданием в очереди), а одновременных вызовов на
 * процесс - не больше `DIGEST_EMBED_CONCURRENCY`. По сроку или сбою куски отбираются по словам,
 * сводка строится из оставшегося времени.
 */

/**
 * Срок всех вызовов эмбеддингов одной сводки, мс: вместе с ожиданием в очереди. 8 с оказалось
 * мало: на бою /embed отвечал медиана 12 с, максимум 18,5 с, и 7 сводок ушли на отбор по словам.
 * Решение владельца - с запасом, 60 с. Свой срок HTTP-запроса (`EMBEDDINGS_TIMEOUT_MS`, по
 * умолчанию 60 с) не меньше и считается от старта запроса, поэтому раньше не срабатывает.
 */
export const DIGEST_EMBED_BUDGET_MS = 60_000;
/** Одновременных вызовов эмбеддингов сводок на процесс: сервис один, CPU-инференс. */
export const DIGEST_EMBED_CONCURRENCY = 2;
/** Причина отмены вызовов эмбеддингов по сроку сводки (код события, без текста). */
export const DIGEST_EMBED_DEADLINE = 'supplier_digest_embed_deadline';
/** Причина отмены оставшихся вызовов, когда этап эмбеддингов уже закончен (сбой соседнего). */
export const DIGEST_EMBED_DONE = 'supplier_digest_embed_done';

/**
 * Эмбеддинги с отменой запроса. Сигнал необязателен: обычный `Embedder` подходит как есть
 * (место в очереди всё равно освобождается по сроку, а запрос просто доживает своё).
 */
export interface DigestEmbedder extends Embedder {
  embedQuery(text: string, signal?: AbortSignal): Promise<number[]>;
  embedPassages(texts: readonly string[], signal?: AbortSignal): Promise<number[][]>;
}

/**
 * Очередь вызовов эмбеддингов: не больше `limit` одновременно, остальные ждут по порядку.
 * Ожидание прерывается сигналом; освобождённое место передаётся следующему ждущему.
 */
export class DigestEmbedQueue {
  private active = 0;
  private readonly waiting: (() => void)[] = [];

  constructor(readonly limit: number = DIGEST_EMBED_CONCURRENCY) {}

  /** Занятые места (для тестов и журнала). */
  get running(): number {
    return this.active;
  }

  /** Ждущие места. */
  get queued(): number {
    return this.waiting.length;
  }

  /**
   * Занять место. Возвращает освобождение (повторный вызов ничего не делает). Сигнал,
   * сработавший во время ожидания, снимает ждущего из очереди с причиной сигнала.
   */
  async acquire(signal: AbortSignal): Promise<() => void> {
    signal.throwIfAborted();
    if (this.active < this.limit) {
      this.active += 1;
    } else {
      await new Promise<void>((resolve, reject) => {
        const onAbort = (): void => {
          const index = this.waiting.indexOf(wake);
          if (index >= 0) this.waiting.splice(index, 1);
          reject(signal.reason);
        };
        // Место передаётся «из рук в руки»: счётчик занятых не меняется.
        const wake = (): void => {
          signal.removeEventListener('abort', onAbort);
          resolve();
        };
        this.waiting.push(wake);
        signal.addEventListener('abort', onAbort, { once: true });
      });
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = this.waiting.shift();
      if (next === undefined) this.active -= 1;
      else next();
    };
  }
}

/** Общая очередь процесса: сводки всех вызовов делят один сервис эмбеддингов. */
export const DIGEST_EMBED_QUEUE = new DigestEmbedQueue();

/**
 * Обещание, которое отклоняется по сигналу, не дожидаясь работы: зависший вызов не держит
 * ни сводку, ни место в очереди. Поздний результат или ошибка работы глотаются.
 */
function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  work.catch(() => undefined);
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    work.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

/**
 * Один вызов эмбеддингов: место в очереди, затем вызов с сигналом. По сигналу (срок сводки,
 * отмена хода) - отказ сразу и освобождение места; запрос отменяется, если эмбеддер слышит
 * сигнал.
 */
export async function queuedEmbed<T>(
  queue: DigestEmbedQueue,
  signal: AbortSignal,
  run: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const release = await queue.acquire(signal);
  try {
    return await untilAborted(run(signal), signal);
  } finally {
    release();
  }
}
