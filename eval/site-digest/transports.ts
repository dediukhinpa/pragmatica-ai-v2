import {
  DEFAULT_WEB_PAGE_FETCH_MAX_BYTES,
  DEFAULT_WEB_PAGE_FETCH_TIMEOUT_MS,
  isForbiddenAddress,
  nodeTransport,
  type HostResolver,
  type HttpTransport,
  type ResolvedAddress,
  type TransportRequest,
  type TransportResponse,
} from '@business-ai/adapters';

import { brotliDecompressSync, gunzipSync, inflateSync } from 'node:zlib';

import { idOf, loadResponses, type RecordedResponse, type StoredResponse } from './corpus';

/*
 * Транспорты для `DirectWebPageReader` платформы: запись (обёртка над боевым `nodeTransport`)
 * и воспроизведение записанного. Читатель, его защита адресов, редиректы, кодировки и очистка -
 * настоящие, подменяется только сеть.
 */

/** Минимальный промежуток между запросами к одному сайту, мс (вежливость: до 1 в секунду). */
export const SITE_MIN_INTERVAL_MS = 1100;
/** Предел сетевых запросов на сайт за запись: страниц до ~60 плюс служебные. */
export const SITE_REQUESTS_MAX = 90;
/** Типы, тело которых записываем: читаемые платформой и xml (карта сайта для новой схемы). */
const RECORDED_MEDIA_TYPES: ReadonlySet<string> = new Set([
  'text/html',
  'text/plain',
  'application/xhtml+xml',
  'application/xml',
  'text/xml',
]);
/** Код сбоя транспорта при записи: превышен предел запросов на сайт. */
export const BUDGET_EXCEEDED = 'site_request_budget_exceeded';
/** Ошибка воспроизведения ответа, который на бою не уложился бы в таймаут. */
export const SLOW_RESPONSE = 'slower_than_reader_timeout';
/** Статус ответа на адрес, которого нет в наборе. */
export const NOT_IN_CORPUS_STATUS = 404;
/**
 * Адрес, который резолвер воспроизведения отдаёт любому имени: публичный (проверку
 * служебных адресов читателя проходит), соединений на него нет - отвечает набор.
 */
export const REPLAY_ADDRESS: ResolvedAddress = { address: '93.184.215.14', family: 4 };

/** Медиа-тип из Content-Type в нижнем регистре. */
export function mediaTypeOf(contentType: string): string {
  return (contentType.split(';')[0] ?? '').trim().toLowerCase();
}

/** Сайт для вежливости и предела: имя без `www.`. */
export function siteKeyOf(hostname: string): string {
  return hostname.toLowerCase().replace(/^www\./u, '');
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new Error('aborted'));
      return;
    }
    const timer = setTimeout(resolve, ms);
    signal.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        reject(new Error('aborted'));
      },
      { once: true },
    );
  });
}

/** Тело из памяти в виде потока транспорта. */
function bufferedResponse(
  status: number,
  headers: Record<string, string>,
  body: Uint8Array,
): TransportResponse {
  return {
    status,
    headers,
    body: (async function* bodyOf(): AsyncGenerator<Uint8Array> {
      if (body.length > 0) yield body;
    })(),
    close: () => undefined,
  };
}

function headersOf(meta: RecordedResponse): Record<string, string> {
  const headers: Record<string, string> = {};
  if (meta.contentType !== '') headers['content-type'] = meta.contentType;
  if (meta.location !== undefined) headers['location'] = meta.location;
  if (meta.contentEncoding !== undefined) headers['content-encoding'] = meta.contentEncoding;
  return headers;
}

/** Распаковщики Content-Encoding; identity и неизвестные - тело как есть. */
const DECOMPRESSORS: ReadonlyMap<string, (body: Uint8Array) => Uint8Array> = new Map([
  ['gzip', (body: Uint8Array) => new Uint8Array(gunzipSync(body))],
  ['x-gzip', (body: Uint8Array) => new Uint8Array(gunzipSync(body))],
  ['deflate', (body: Uint8Array) => new Uint8Array(inflateSync(body))],
  ['br', (body: Uint8Array) => new Uint8Array(brotliDecompressSync(body))],
]);

/** Сжато ли тело ответа (Content-Encoding не identity). */
export function isEncoded(contentEncoding: string | undefined): boolean {
  return DECOMPRESSORS.has((contentEncoding ?? '').trim().toLowerCase());
}

/** Распаковать тело по Content-Encoding; сбой распаковки - null. */
export function decompressBody(body: Uint8Array, contentEncoding: string): Uint8Array | null {
  const decompress = DECOMPRESSORS.get(contentEncoding.trim().toLowerCase());
  if (decompress === undefined) return body;
  try {
    return decompress(body);
  } catch {
    return null;
  }
}

/**
 * Транспорт, распаковывающий сжатое тело (как сделал бы транспорт, учитывающий
 * Content-Encoding). Нужен, чтобы получить настоящий текст страниц сайтов, которые сжимают
 * ответ вопреки `accept-encoding: identity`: боевой транспорт видит на них мусор.
 */
export function decodingTransport(inner: HttpTransport): HttpTransport {
  return async (request) => {
    const response = await inner(request);
    const encoding = response.headers['content-encoding'];
    if (encoding === undefined || !isEncoded(encoding)) return response;
    const raw = await readAll(response, Number.MAX_SAFE_INTEGER, request.signal);
    response.close();
    const headers = Object.fromEntries(
      Object.entries(response.headers).filter(([name]) => name !== 'content-encoding'),
    );
    return bufferedResponse(response.status, headers, decompressBody(raw, encoding) ?? raw);
  };
}

/** Дочитать тело до предела; сигнал обрывает ожидание. */
async function readAll(
  response: TransportResponse,
  maxBytes: number,
  signal: AbortSignal,
): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  const iterator = response.body[Symbol.asyncIterator]();
  const aborted = new Promise<never>((_, reject) => {
    const fail = (): void => reject(new Error('aborted'));
    if (signal.aborted) fail();
    else signal.addEventListener('abort', fail, { once: true });
  });
  aborted.catch(() => undefined);
  while (total < maxBytes) {
    const step = await Promise.race([iterator.next(), aborted]);
    if (step.done === true) break;
    const room = maxBytes - total;
    chunks.push(step.value.length > room ? step.value.subarray(0, room) : step.value);
    total += Math.min(step.value.length, room);
  }
  const joined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    joined.set(chunk, offset);
    offset += chunk.length;
  }
  return joined;
}

/** Куда запись складывает ответы (SiteCorpusWriter или память в тестах). */
export interface ResponseSink {
  addResponse(response: RecordedResponse, body: Uint8Array | null): void;
}

/** Параметры записывающего транспорта. */
export interface RecordingOptions {
  /** Сетевой транспорт; по умолчанию боевой `nodeTransport`. */
  network?: HttpTransport;
  /** Промежуток между запросами к сайту, мс. */
  minIntervalMs?: number;
  /** Предел сетевых запросов на сайт. */
  maxRequestsPerSite?: number;
  /** Предел тела, байт (как у читателя на бою). */
  maxBytes?: number;
  /** Часы (тесты). */
  now?: () => number;
  /**
   * Сайт набора по имени хоста: поддомены (каталог на shop.<сайт>) относятся к сайту записи,
   * делят с ним интервал вежливости и предел запросов. По умолчанию - имя без `www.`.
   */
  siteOf?: (hostname: string) => string;
}

/** Счётчики записи по сайту. */
export interface RecordingStats {
  network: number;
  cached: number;
  failed: number;
  budgetExceeded: number;
}

/**
 * Записывающий транспорт: адрес, уже записанный в этой записи, отдаётся из памяти (повторного
 * запроса к сайту нет), новый - идёт в сеть не чаще раза в `minIntervalMs` на сайт, ответ
 * дочитывается целиком (до предела) и пишется в `sink` сайта.
 */
export class RecordingTransport {
  readonly stats = new Map<string, RecordingStats>();
  private readonly cache = new Map<string, StoredResponse>();
  private readonly lastStart = new Map<string, number>();
  private readonly network: HttpTransport;
  private readonly minIntervalMs: number;
  private readonly maxRequests: number;
  private readonly maxBytes: number;
  private readonly now: () => number;
  private readonly siteOf: (hostname: string) => string;

  constructor(
    private readonly sinkFor: (siteKey: string) => ResponseSink,
    options: RecordingOptions = {},
  ) {
    this.network = options.network ?? nodeTransport;
    this.minIntervalMs = options.minIntervalMs ?? SITE_MIN_INTERVAL_MS;
    this.maxRequests = options.maxRequestsPerSite ?? SITE_REQUESTS_MAX;
    this.maxBytes = options.maxBytes ?? DEFAULT_WEB_PAGE_FETCH_MAX_BYTES;
    this.now = options.now ?? Date.now;
    this.siteOf = options.siteOf ?? siteKeyOf;
  }

  /** Транспорт для `DirectWebPageReader`. */
  readonly transport: HttpTransport = (request) => this.handle(request);

  /**
   * Добавить ранее записанные ответы: дозапись сайта (новые адреса выдачи) не ходит в сеть за
   * уже записанным и не пишет его второй раз.
   */
  preload(responses: ReadonlyMap<string, StoredResponse>, retryFailed = false): void {
    for (const [url, stored] of responses) {
      // Повтор сбоев (таймаут медленного сайта): такой адрес снова идёт в сеть.
      if (retryFailed && stored.meta.error !== undefined) continue;
      this.cache.set(url, stored);
    }
  }

  /** Записанный ответ по адресу (для разбора типа страницы). */
  recorded(url: string): RecordedResponse | undefined {
    return this.cache.get(url)?.meta;
  }

  /** Записанное тело по адресу; нет записи - пусто. */
  recordedBody(url: string): Uint8Array {
    return this.cache.get(url)?.body ?? new Uint8Array();
  }

  private statsOf(site: string): RecordingStats {
    let stats = this.stats.get(site);
    if (stats === undefined) {
      stats = { network: 0, cached: 0, failed: 0, budgetExceeded: 0 };
      this.stats.set(site, stats);
    }
    return stats;
  }

  private async handle(request: TransportRequest): Promise<TransportResponse> {
    const href = request.url.href;
    const site = this.siteOf(request.url.hostname);
    const stats = this.statsOf(site);
    const known = this.cache.get(href);
    if (known !== undefined) {
      stats.cached += 1;
      return replayed(known);
    }
    if (stats.network >= this.maxRequests) {
      stats.budgetExceeded += 1;
      throw new Error(BUDGET_EXCEEDED);
    }
    await this.politeWait(site, request.signal);
    stats.network += 1;
    const startedAt = this.now();
    const at = new Date(startedAt).toISOString();
    const id = idOf('r', href);
    let stored: StoredResponse;
    try {
      const response = await this.network(request);
      try {
        const contentType = response.headers['content-type'] ?? '';
        const location = response.headers['location'];
        const contentEncoding = response.headers['content-encoding'];
        const recordBody = RECORDED_MEDIA_TYPES.has(mediaTypeOf(contentType));
        const body = recordBody
          ? await readAll(response, this.maxBytes, request.signal)
          : new Uint8Array();
        const meta: RecordedResponse = {
          id,
          url: href,
          status: response.status,
          contentType,
          ...(location === undefined ? {} : { location }),
          ...(contentEncoding === undefined || contentEncoding === ''
            ? {}
            : { contentEncoding }),
          bytes: body.length,
          hasBody: body.length > 0,
          ...(recordBody ? {} : { bodySkipped: 'media_type' }),
          at,
          elapsedMs: this.now() - startedAt,
        };
        stored = { meta, body };
      } finally {
        response.close();
      }
    } catch (error) {
      stats.failed += 1;
      const code = request.signal.aborted ? 'timeout_or_aborted' : 'network';
      const meta: RecordedResponse = {
        id,
        url: href,
        status: 0,
        contentType: '',
        bytes: 0,
        hasBody: false,
        error: code,
        at,
        elapsedMs: this.now() - startedAt,
      };
      this.cache.set(href, { meta, body: new Uint8Array() });
      this.sinkFor(site).addResponse(meta, null);
      throw error;
    }
    this.cache.set(href, stored);
    this.sinkFor(site).addResponse(stored.meta, stored.meta.hasBody ? stored.body : null);
    return replayed(stored);
  }

  private async politeWait(site: string, signal: AbortSignal): Promise<void> {
    const last = this.lastStart.get(site);
    // Место занимаем до ожидания: параллельные запросы к сайту встают в очередь по интервалу.
    const start = last === undefined ? this.now() : Math.max(this.now(), last + this.minIntervalMs);
    this.lastStart.set(site, start);
    const wait = start - this.now();
    if (wait > 0) await sleep(wait, signal);
  }
}

/** Ответ набора в виде ответа транспорта; записанный сбой - ошибка, как при записи. */
function replayed(stored: StoredResponse): TransportResponse {
  if (stored.meta.error !== undefined) throw new Error(stored.meta.error);
  return bufferedResponse(stored.meta.status, headersOf(stored.meta), stored.body);
}

/** Адреса, которых не нашлось в наборе при воспроизведении. */
export interface ReplayMisses {
  count: number;
  urls: string[];
}

/**
 * Набор ответов для воспроизведения: один или несколько сайтов. `transport` отдаёт тела как
 * записаны (как видит боевой транспорт), `decodedTransport` - распакованными.
 */
export class ReplayStore {
  readonly misses: ReplayMisses = { count: 0, urls: [] };
  /** Сколько ответов отдано из набора. */
  served = 0;
  /** Ответов, которые на бою не уложились бы в таймаут читателя. */
  timedOut = 0;
  private readonly responses = new Map<string, StoredResponse>();

  /**
   * `timeoutMs` - таймаут читателя на бою: ответ, записанный дольше (медленный сайт записан с
   * увеличенным таймаутом), воспроизводится сбоем, как его увидел бы боевой читатель.
   */
  constructor(private readonly timeoutMs: number = DEFAULT_WEB_PAGE_FETCH_TIMEOUT_MS) {}

  /** Добавить ответы сайта из каталога набора. */
  addSiteDir(dir: string): void {
    for (const [url, stored] of loadResponses(dir)) this.responses.set(url, stored);
  }

  /** Добавить ответ напрямую (тесты). */
  add(stored: StoredResponse): void {
    this.responses.set(stored.meta.url, stored);
  }

  /** Сбросить счётчики перед очередным прогоном. */
  resetCounters(): void {
    this.misses.count = 0;
    this.misses.urls = [];
    this.served = 0;
    this.timedOut = 0;
  }

  /** Транспорт: записанный ответ или 404 со счётчиком «нет в наборе». */
  readonly transport: HttpTransport = async (request) => {
    const stored = this.responses.get(request.url.href);
    if (stored === undefined) {
      this.misses.count += 1;
      this.misses.urls.push(request.url.href);
      const headers = { 'content-type': 'text/html' };
      return bufferedResponse(NOT_IN_CORPUS_STATUS, headers, new Uint8Array());
    }
    this.served += 1;
    if ((stored.meta.elapsedMs ?? 0) > this.timeoutMs) {
      this.timedOut += 1;
      throw new Error(SLOW_RESPONSE);
    }
    return replayed(stored);
  };

  /** Тот же набор, но сжатые тела распакованы. */
  readonly decodedTransport: HttpTransport = decodingTransport(this.transport);

  /** Резолвер: любое имя - публичный адрес-заглушка, в DNS не ходим. */
  readonly resolver: HostResolver = async () => [REPLAY_ADDRESS];
}

/** Заглушка проверена: адрес воспроизведения не считается служебным у читателя. */
export function replayAddressAllowed(): boolean {
  return !isForbiddenAddress(REPLAY_ADDRESS.address);
}
