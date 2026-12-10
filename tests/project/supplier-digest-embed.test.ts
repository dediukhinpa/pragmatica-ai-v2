import { DEFAULT_EMBED_TIMEOUT_MS } from '@business-ai/adapters';
import { describe, expect, test } from 'bun:test';

import { DigestHttpEmbedder } from '../../src/adapters/digest-http-embedder';
import {
  DIGEST_EMBED_BUDGET_MS,
  DIGEST_EMBED_CONCURRENCY,
  DIGEST_EMBED_QUEUE,
  DigestEmbedQueue,
  queuedEmbed,
} from '../../src/supplier-digest-embed';
import { DIGEST_V2_DIGEST_RESERVE_MS } from '../../src/supplier-discovery';

/*
 * Очередь и срок эмбеддингов сводки (patch-158): не больше двух вызовов на процесс, зависший
 * вызов освобождает место по сроку, ждущий снимается с очереди по сигналу, HTTP-запрос
 * отменяется сигналом вызова. Сервис - подделки в памяти, тексты синтетические.
 */

/** Короткий срок теста, мс: настоящие таймеры, но без ожидания секундами. */
const SHORT_MS = 20;

/** Сигнал, срабатывающий через `ms` с причиной срока. */
function deadline(ms: number): AbortSignal {
  const controller = new AbortController();
  setTimeout(() => controller.abort(new Error('deadline')), ms);
  return controller.signal;
}

/** Вызов, который не отвечает никогда и сигнал не слушает. */
const hang = <T>(): Promise<T> => new Promise<T>(() => undefined);

describe('эмбеддинги сводки: значения', () => {
  test('срок 60 с на сводку, очередь на 2 вызова, общая очередь процесса - на 2', () => {
    expect(DIGEST_EMBED_BUDGET_MS).toBe(60_000);
    // Срок HTTP-запроса по умолчанию платформы не режет срок сводки раньше.
    expect(DEFAULT_EMBED_TIMEOUT_MS).toBeGreaterThanOrEqual(DIGEST_EMBED_BUDGET_MS);
    // После эмбеддингов модели сводки остаётся не меньше такого же срока.
    expect(DIGEST_V2_DIGEST_RESERVE_MS - DIGEST_EMBED_BUDGET_MS).toBeGreaterThanOrEqual(60_000);
    expect(DIGEST_EMBED_CONCURRENCY).toBe(2);
    expect(DIGEST_EMBED_QUEUE.limit).toBe(DIGEST_EMBED_CONCURRENCY);
  });
});

describe('очередь эмбеддингов сводки', () => {
  test('одновременно не больше двух вызовов, остальные ждут и проходят по очереди', async () => {
    const queue = new DigestEmbedQueue(2);
    let running = 0;
    let peak = 0;
    const releases: (() => void)[] = [];
    const call = (): Promise<number> =>
      queuedEmbed(queue, new AbortController().signal, async () => {
        running += 1;
        peak = Math.max(peak, running);
        await new Promise<void>((resolve) => releases.push(resolve));
        running -= 1;
        return 1;
      });
    const all = Promise.all([call(), call(), call(), call(), call()]);
    await Bun.sleep(1);
    expect(queue.running).toBe(2);
    expect(queue.queued).toBe(3);
    while (releases.length > 0 || queue.running > 0) {
      releases.shift()?.();
      await Bun.sleep(1);
    }
    expect(await all).toEqual([1, 1, 1, 1, 1]);
    expect(peak).toBe(2);
    expect(queue.running).toBe(0);
  });

  test('зависший вызов освобождает место по сроку: следующий проходит', async () => {
    const queue = new DigestEmbedQueue(1);
    const stuck = queuedEmbed(queue, deadline(SHORT_MS), () => hang<number>());
    const next = queuedEmbed(queue, new AbortController().signal, async () => 7);
    expect(queue.queued).toBe(1);
    await expect(stuck).rejects.toThrow('deadline');
    expect(await next).toBe(7);
    expect(queue.running).toBe(0);
  });

  test('ждущий по сроку снимается с очереди и место не занимает', async () => {
    const queue = new DigestEmbedQueue(1);
    let release: () => void = () => undefined;
    const first = queuedEmbed(
      queue,
      new AbortController().signal,
      () => new Promise<number>((resolve) => (release = () => resolve(1))),
    );
    const waiter = queuedEmbed(queue, deadline(SHORT_MS), async () => 2);
    await expect(waiter).rejects.toThrow('deadline');
    await Bun.sleep(SHORT_MS * 2);
    expect(queue.queued).toBe(0);
    release();
    expect(await first).toBe(1);
    expect(queue.running).toBe(0);
    expect(await queuedEmbed(queue, new AbortController().signal, async () => 3)).toBe(3);
  });

  test('уже сработавший сигнал - отказ без вызова; сбой вызова освобождает место', async () => {
    const queue = new DigestEmbedQueue(1);
    const stopped = new AbortController();
    stopped.abort(new Error('stopped'));
    let called = false;
    const run = async (): Promise<number> => {
      called = true;
      return 1;
    };
    await expect(queuedEmbed(queue, stopped.signal, run)).rejects.toThrow('stopped');
    expect(called).toBe(false);
    const failing = queuedEmbed(queue, new AbortController().signal, async () => {
      throw new Error('embeddings_unavailable');
    });
    await expect(failing).rejects.toThrow('embeddings_unavailable');
    await Bun.sleep(1);
    expect(queue.running).toBe(0);
  });

  test('сигнал срока доходит до вызова: эмбеддер, слышащий его, отменяет запрос', async () => {
    const queue = new DigestEmbedQueue(1);
    let seen: AbortSignal | undefined;
    const call = queuedEmbed(queue, deadline(SHORT_MS), (signal) => {
      seen = signal;
      return hang<number>();
    });
    await expect(call).rejects.toThrow('deadline');
    await Bun.sleep(SHORT_MS * 2);
    expect(seen?.aborted).toBe(true);
  });
});

describe('HTTP-эмбеддинги сводки с отменой', () => {
  test('сигнал вызова отменяет запрос к сервису', async () => {
    let requestSignal: AbortSignal | undefined;
    const embedder = new DigestHttpEmbedder({
      baseUrl: 'http://embeddings.test',
      timeoutMs: 60_000,
      fetchFn: (_input, init) => {
        requestSignal = init.signal ?? undefined;
        return new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => reject(init.signal?.reason), {
            once: true,
          });
        });
      },
    });
    const controller = new AbortController();
    const call = embedder.embedPassages(['Кружка керамическая 330 мл'], controller.signal);
    await Bun.sleep(1);
    expect(requestSignal?.aborted).toBe(false);
    controller.abort(new Error('deadline'));
    await expect(call).rejects.toThrow();
    expect(requestSignal?.aborted).toBe(true);
  });

  test('без сигнала - обычный ответ сервиса', async () => {
    const embedder = new DigestHttpEmbedder({
      baseUrl: 'http://embeddings.test',
      timeoutMs: 60_000,
      fetchFn: async () =>
        new Response(JSON.stringify({ vectors: [[0.5, 0.5]], model: 'synthetic', dim: 2 }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    });
    expect(await embedder.embedQuery('Цены: кружки')).toEqual([0.5, 0.5]);
  });
});
