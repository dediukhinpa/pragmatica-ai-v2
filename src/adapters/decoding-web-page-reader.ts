import {
  DirectWebPageReader,
  nodeTransport,
  type DirectWebPageReaderOptions,
  type HttpTransport,
  type TransportResponse,
} from '@business-ai/adapters';
import type { WebPageReadOptions, WebPageReadOutcome, WebPageReader } from '@business-ai/core';

import { Readable, pipeline, type Transform } from 'node:stream';
import { createBrotliDecompress, createGunzip, createInflate, createInflateRaw } from 'node:zlib';

import { decodeHtml, htmlBlockLines, rememberPageBlocks } from '../web-contact-blocks';

/*
 * Свой читатель сайтов проекта (patch-142, п.4б). Часть сайтов отдаёт тело в gzip/deflate/br,
 * хотя платформенный `DirectWebPageReader` просит `accept-encoding: identity`, а её транспорт
 * тело не распаковывает: в текст страницы шёл мусор. Платформу не меняем: читатель тот же
 * (защита адреса, редиректы, кодировки, очистка - платформенные), меняется только транспорт -
 * обёртка над `nodeTransport`, распаковывающая тело потоком по `content-encoding`.
 */

/**
 * Предел распакованного тела, байт: защита от «бомбы» (килобайты сжатого -> гигабайты). Тело
 * распаковывается потоком и на пределе обрывается, как у читателя на своём `maxBytes`: страница
 * берётся по первым байтам. Читатель сверх того режет по своему `maxBytes` из конфигурации.
 */
export const DECODED_BODY_MAX_BYTES = 8 * 1024 * 1024;

/** Код ошибки транспорта: сжатое тело не распаковалось (битое или обрезанное). */
export const CONTENT_DECODING_FAILED = 'content_decoding_failed';

/** Младшие 4 бита первого байта заголовка zlib: метод сжатия 8 (deflate). */
const ZLIB_METHOD_MASK = 0x0f;
const ZLIB_METHOD_DEFLATE = 8;
/** Первые два байта заголовка zlib как число делятся на 31 (RFC 1950). */
const ZLIB_HEADER_CHECK = 31;
const BITS_PER_BYTE = 8;

/** Распаковщик по первому куску сжатого тела. */
type MakeDecoder = (first: Uint8Array) => Transform;

/** Распаковщики по `content-encoding`; `identity` и неизвестные - тело как есть. */
const DECODERS: ReadonlyMap<string, MakeDecoder> = new Map<string, MakeDecoder>([
  ['gzip', () => createGunzip()],
  ['x-gzip', () => createGunzip()],
  // `deflate` по HTTP - формат zlib, но часть серверов шлёт «голый» deflate без заголовка.
  ['deflate', (first) => (hasZlibHeader(first) ? createInflate() : createInflateRaw())],
  ['br', () => createBrotliDecompress()],
]);

/** Есть ли у тела заголовок zlib (RFC 1950): иначе это «голый» deflate (RFC 1951). */
function hasZlibHeader(first: Uint8Array): boolean {
  const [cmf, flg] = first;
  if (cmf === undefined || flg === undefined) return false;
  const methodOk = (cmf & ZLIB_METHOD_MASK) === ZLIB_METHOD_DEFLATE;
  return methodOk && ((cmf << BITS_PER_BYTE) | flg) % ZLIB_HEADER_CHECK === 0;
}

/** Распаковщик для заголовка; нет - тело не сжато (или сжатие неизвестно). */
function decoderKindOf(contentEncoding: string | undefined): string | undefined {
  const kind = (contentEncoding ?? '').trim().toLowerCase();
  return DECODERS.has(kind) ? kind : undefined;
}

/** Ошибка распаковки с кодом; текст тела в неё не попадает. */
function decodingError(): Error {
  return new Error(CONTENT_DECODING_FAILED);
}

/** Распаковка одного ответа: тело потоком и обрыв всего сразу. */
interface DecodedResponse {
  body: AsyncIterable<Uint8Array>;
  close(): void;
}

/**
 * Распакованное тело потоком, не больше `maxBytes`. На пределе распаковка и соединение
 * обрываются; сбой распаковки (битое тело) - ошибка `content_decoding_failed`, а не мусор.
 * `close` читателя (дочитал до своего предела, таймаут) рвёт и распаковщик, и соединение.
 */
function decodeResponse(
  response: TransportResponse,
  kind: string,
  maxBytes: number,
): DecodedResponse {
  const iterator = response.body[Symbol.asyncIterator]();
  let decoder: Transform | undefined;
  let source: Readable | undefined;
  const close = (): void => {
    decoder?.destroy();
    source?.destroy();
    response.close();
  };
  async function* body(): AsyncGenerator<Uint8Array> {
    const head = await iterator.next();
    if (head.done === true) return;
    const makeDecoder = DECODERS.get(kind);
    if (makeDecoder === undefined) throw decodingError();
    const own = makeDecoder(head.value);
    decoder = own;
    source = Readable.from(
      (async function* compressed(): AsyncGenerator<Uint8Array> {
        yield head.value;
        for (let step = await iterator.next(); step.done !== true; step = await iterator.next()) {
          yield step.value;
        }
      })(),
    );
    // Ошибка источника или распаковщика рвёт оба потока и доходит до чтения ниже.
    pipeline(source, own, () => undefined);
    let total = 0;
    try {
      for await (const chunk of own as AsyncIterable<Uint8Array>) {
        const room = maxBytes - total;
        const part = chunk.length > room ? chunk.subarray(0, room) : chunk;
        total += part.length;
        if (part.length > 0) yield part;
        if (total >= maxBytes) return;
      }
    } catch {
      throw decodingError();
    } finally {
      close();
    }
  }
  return { body: body(), close };
}

/**
 * Транспорт, распаковывающий сжатое тело по `content-encoding` (gzip, x-gzip, deflate, br).
 * Несжатый ответ и неизвестное сжатие проходят как есть. Распакованному ответу заголовок
 * `content-encoding` снимается: тело дальше уже обычное.
 */
export function decodingTransport(
  inner: HttpTransport,
  maxDecodedBytes: number = DECODED_BODY_MAX_BYTES,
): HttpTransport {
  return async (request) => {
    const response = await inner(request);
    const kind = decoderKindOf(response.headers['content-encoding']);
    if (kind === undefined) return response;
    const headers = Object.fromEntries(
      Object.entries(response.headers).filter(([name]) => name !== 'content-encoding'),
    );
    const decoded = decodeResponse(response, kind, maxDecodedBytes);
    return { status: response.status, headers, body: decoded.body, close: decoded.close };
  };
}

/** Настройка прямого чтения страниц из конфигурации платформы (`WEB_PAGE_FETCH_*`). */
export interface PageFetchSettings {
  timeoutMs: number;
  maxBytes: number;
}

/** Сеть читателя: на бою - платформенные транспорт и резолвер, в тестах - подмена. */
export type ReaderNetwork = Pick<DirectWebPageReaderOptions, 'transport' | 'resolver'>;

/** Сколько последних html-ответов держит перехват: страницы одного чтения сайта. */
const CAPTURED_PAGES = 16;

/**
 * Перехват html-ответов (fix/web-contact-blocks): читатель платформы отдаёт текст страницы
 * одной строкой, а строки по блокам разметки нужны разбору контактов. Тело копируется по ходу
 * чтения (не больше того, что прочитал читатель), по адресу запроса.
 */
class HtmlCapture {
  private readonly pages = new Map<string, { chunks: Uint8Array[]; contentType: string }>();

  /** Транспорт, копирующий тела html-ответов. */
  wrap(inner: HttpTransport): HttpTransport {
    return async (request) => {
      const response = await inner(request);
      const contentType = response.headers['content-type'] ?? '';
      if (!/^\s*text\/html\b/iu.test(contentType)) return response;
      const chunks: Uint8Array[] = [];
      this.pages.delete(request.url.href);
      this.pages.set(request.url.href, { chunks, contentType });
      while (this.pages.size > CAPTURED_PAGES) {
        const oldest = this.pages.keys().next().value;
        if (oldest === undefined) break;
        this.pages.delete(oldest);
      }
      const source = response.body;
      async function* body(): AsyncGenerator<Uint8Array> {
        for await (const chunk of source) {
          chunks.push(chunk);
          yield chunk;
        }
      }
      return { ...response, body: body() };
    };
  }

  /** Разметка страницы по адресу (и забыть её); не перехвачена или кодировка чужая - нет. */
  take(url: string): string | undefined {
    const page = this.pages.get(url);
    if (page === undefined) return undefined;
    this.pages.delete(url);
    const total = page.chunks.reduce((sum, chunk) => sum + chunk.length, 0);
    const bytes = new Uint8Array(total);
    let at = 0;
    for (const chunk of page.chunks) {
      bytes.set(chunk, at);
      at += chunk.length;
    }
    return decodeHtml(bytes, page.contentType);
  }
}

/**
 * Читатель проекта: платформенный, плюс строки страниц по блокам разметки для разбора
 * контактов (`web-contact-blocks.ts`). Текст страниц и всё остальное - как у платформы.
 */
class BlockAwareWebPageReader extends DirectWebPageReader {
  constructor(
    options: DirectWebPageReaderOptions,
    private readonly capture: HtmlCapture,
  ) {
    super(options);
  }

  override async readSite(
    site: string,
    options: WebPageReadOptions = {},
  ): Promise<WebPageReadOutcome> {
    const outcome = await super.readSite(site, options);
    this.remember(outcome);
    return outcome;
  }

  override async readUrl(
    rawUrl: string,
    options: Pick<WebPageReadOptions, 'signal'> = {},
  ): Promise<WebPageReadOutcome> {
    const outcome = await super.readUrl(rawUrl, options);
    this.remember(outcome);
    return outcome;
  }

  private remember(outcome: WebPageReadOutcome): void {
    for (const page of outcome.pages) {
      const html = this.capture.take(page.url);
      if (html !== undefined) rememberPageBlocks(page.url, page.text, htmlBlockLines(html));
    }
  }
}

/** Прямой читатель проекта: платформенный читатель с распаковывающим транспортом. */
export function createDecodingWebPageReader(
  settings: PageFetchSettings,
  network: ReaderNetwork = {},
): DirectWebPageReader {
  const capture = new HtmlCapture();
  return new BlockAwareWebPageReader(
    {
      timeoutMs: settings.timeoutMs,
      maxBytes: settings.maxBytes,
      transport: capture.wrap(decodingTransport(network.transport ?? nodeTransport)),
      ...(network.resolver === undefined ? {} : { resolver: network.resolver }),
    },
    capture,
  );
}

/**
 * Читатель для агентов проекта. Подменяется только прямой читатель, который платформа и так
 * создала (Яндекс-поиск, `WEB_FETCH` и `WEB_PAGE_FETCH_*` заданы): те же таймаут и предел байт.
 * Шлюзовой, внешний или отсутствующий читатель остаётся как есть.
 */
export function projectWebPageReader(
  platform: WebPageReader | undefined,
  settings: PageFetchSettings | undefined,
): WebPageReader | undefined {
  if (!(platform instanceof DirectWebPageReader) || settings === undefined) return platform;
  return createDecodingWebPageReader(settings);
}

/** Типы xml, которые читатель карты сайта отдаёт текстом. */
const XML_MEDIA_TYPES: ReadonlySet<string> = new Set(['application/xml', 'text/xml']);

/**
 * Транспорт, выдающий ответ xml за `text/plain` (кодировка из заголовка сохраняется): читатель
 * платформы берёт только html и текст, а sitemap.xml нужна схеме сводки v2 (patch-140). Защита
 * адреса, редиректы, таймаут и предел байт остаются у читателя.
 */
export function xmlAsTextTransport(inner: HttpTransport): HttpTransport {
  return async (request) => {
    const response = await inner(request);
    const contentType = response.headers['content-type'] ?? '';
    const [media = '', ...params] = contentType.split(';');
    if (!XML_MEDIA_TYPES.has(media.trim().toLowerCase())) return response;
    const headers = {
      ...response.headers,
      'content-type': ['text/plain', ...params].join(';'),
    };
    return { ...response, headers };
  };
}

/**
 * Читатель карты сайта (sitemap.xml) для схемы сводки v2: тот же прямой читатель с
 * распаковкой, но xml отдаётся текстом (`page.html` - тело как есть). Отдельный экземпляр:
 * основной читатель xml по-прежнему не берёт, его поведение не меняется.
 */
export function createSitemapReader(
  settings: PageFetchSettings,
  network: ReaderNetwork = {},
): DirectWebPageReader {
  return createDecodingWebPageReader(settings, {
    transport: xmlAsTextTransport(network.transport ?? nodeTransport),
    ...(network.resolver === undefined ? {} : { resolver: network.resolver }),
  });
}

/** Читатель карты сайта, если основной - прямой читатель проекта (иначе карты нет). */
export function projectSitemapReader(
  platform: WebPageReader | undefined,
  settings: PageFetchSettings | undefined,
): WebPageReader | undefined {
  if (!(platform instanceof DirectWebPageReader) || settings === undefined) return undefined;
  return createSitemapReader(settings);
}
