import { describe, expect, test } from 'bun:test';
import type { ModelGateway } from '@business-ai/core';

import { ModelIncomingReader } from '../../src/incoming-reading-model';

/**
 * D24: предел чтения реплики держится, даже если нижний вызов (обёртка псевдонимизации) не
 * слушает отмену. Зависший вызов без реакции на сигнал; возврат - не позже предела с запасом.
 */

const LIMIT_MS = 80;
/** Запас на планировщик: возврат не дольше предела плюс это. */
const SLACK_MS = 250;
const INPUT = {
  text: 'нужны кружки',
  currentSubject: 'ручки',
  currentItems: ['ручки'],
  parked: [],
};

function hangingGateway(seen: Array<AbortSignal | undefined>): ModelGateway {
  return {
    complete: (_request: unknown, options?: { signal?: AbortSignal }) => {
      seen.push(options?.signal);
      return new Promise(() => undefined);
    },
    stream: async function* () {},
  } as unknown as ModelGateway;
}

describe('чтение реплики: предел по таймеру', () => {
  test('шлюз без реакции на отмену: возврат null в пределах предела', async () => {
    const seen: Array<AbortSignal | undefined> = [];
    const events: string[] = [];
    const reader = new ModelIncomingReader(
      hangingGateway(seen),
      'm',
      (event, fields) => events.push(`${event}:${String(fields['failure'] ?? '')}`),
      undefined,
      LIMIT_MS,
    );
    const started = Date.now();
    const out = await reader.read(INPUT);
    const spent = Date.now() - started;
    expect(out).toBeNull();
    expect(spent).toBeLessThan(LIMIT_MS + SLACK_MS);
    // Сигнал отмены дошёл до вызова шлюза и сработал по пределу.
    expect(seen[0]).toBeDefined();
    expect(seen[0]?.aborted).toBe(true);
    expect(events.some((item) => item.startsWith('incoming_reading:'))).toBe(true);
  });

  test('отмена хода снаружи тоже не ждёт зависший вызов', async () => {
    const seen: Array<AbortSignal | undefined> = [];
    const reader = new ModelIncomingReader(
      hangingGateway(seen),
      'm',
      () => undefined,
      undefined,
      60_000,
    );
    const controller = new AbortController();
    setTimeout(() => controller.abort(new Error('cancelled')), LIMIT_MS);
    const started = Date.now();
    const out = await reader.read(INPUT, controller.signal);
    expect(out).toBeNull();
    expect(Date.now() - started).toBeLessThan(LIMIT_MS + SLACK_MS);
  });
});
