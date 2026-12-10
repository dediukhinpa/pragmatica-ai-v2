import { HttpEmbedder, type FetchFn } from '@business-ai/adapters';

import type { DigestEmbedder } from '../supplier-digest-embed';

/*
 * HTTP-эмбеддинги сводки с отменой запроса (patch-158). Адаптер платформы `HttpEmbedder` не
 * принимает сигнал на вызов, только свой таймаут (60 с): по сроку сводки запрос к сервису
 * жил бы дальше и грузил его. Здесь на каждый вызов - свой `HttpEmbedder` (конструктор лёгкий)
 * с `fetchFn`, к сигналу которого добавлен сигнал вызова: срок сводки обрывает и запрос.
 */

/** Параметры: как у `HttpEmbedder` (адрес, таймаут запроса, свой fetch для тестов). */
export interface DigestHttpEmbedderOptions {
  baseUrl: string;
  timeoutMs: number;
  fetchFn?: FetchFn | undefined;
}

/** `DigestEmbedder` поверх сервиса `POST /embed`: сигнал вызова отменяет HTTP-запрос. */
export class DigestHttpEmbedder implements DigestEmbedder {
  private readonly fetchFn: FetchFn;

  constructor(private readonly options: DigestHttpEmbedderOptions) {
    this.fetchFn = options.fetchFn ?? fetch;
  }

  embedQuery(text: string, signal?: AbortSignal): Promise<number[]> {
    return this.client(signal).embedQuery(text);
  }

  embedPassages(texts: readonly string[], signal?: AbortSignal): Promise<number[][]> {
    return this.client(signal).embedPassages(texts);
  }

  /** Клиент вызова: без сигнала - прежний fetch, с сигналом - он вместе с таймаутом запроса. */
  private client(signal: AbortSignal | undefined): HttpEmbedder {
    const base = this.fetchFn;
    const fetchFn: FetchFn =
      signal === undefined
        ? base
        : (input, init) =>
            base(input, {
              ...init,
              signal: init.signal == null ? signal : AbortSignal.any([init.signal, signal]),
            });
    return new HttpEmbedder({
      baseUrl: this.options.baseUrl,
      timeoutMs: this.options.timeoutMs,
      fetchFn,
    });
  }
}
