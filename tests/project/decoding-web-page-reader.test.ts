import { describe, expect, test } from 'bun:test';
import {
  DirectWebPageReader,
  type HostResolver,
  type HttpTransport,
  type TransportRequest,
  type TransportResponse,
} from '@business-ai/adapters';
import type { WebPageReader } from '@business-ai/core';

import { brotliCompressSync, deflateRawSync, deflateSync, gzipSync } from 'node:zlib';

import {
  CONTENT_DECODING_FAILED,
  DECODED_BODY_MAX_BYTES,
  createDecodingWebPageReader,
  decodingTransport,
  projectWebPageReader,
} from '../../src/adapters/decoding-web-page-reader';

/**
 * Свой читатель сайтов (patch-142, п.4б): транспорт распаковывает gzip/deflate/br по
 * `content-encoding`, распакованное ограничено пределом, битое тело - ошибка, а не мусор.
 * Ответы синтетические, сети и DNS нет.
 */

const PAGE_TEXT = 'Кружки керамические с нанесением логотипа от 300 штук';
const PAGE_HTML =
  `<html><head><title>Синтетический поставщик</title></head><body><p>${PAGE_TEXT}</p>` +
  '</body></html>';
const PAGE_BYTES = new TextEncoder().encode(PAGE_HTML);
/** Адрес-заглушка: публичный, проверку служебных адресов читателя проходит, соединений нет. */
const PUBLIC_ADDRESS = { address: '93.184.215.14', family: 4 as const };
const resolver: HostResolver = async () => [PUBLIC_ADDRESS];
const SETTINGS = { timeoutMs: 5_000, maxBytes: 2 * 1024 * 1024 };
/** Кусок тела в ответе: сжатое приходит несколькими кусками, как из сети. */
const CHUNK_BYTES = 512;
const MIB = 1024 * 1024;

/** Ответ транспорта из памяти; `closed` - сколько раз его закрыли. */
interface FakeResponse extends TransportResponse {
  closed: number;
}

function fakeResponse(body: Uint8Array, encoding?: string): FakeResponse {
  const headers: Record<string, string> = { 'content-type': 'text/html; charset=utf-8' };
  if (encoding !== undefined) headers['content-encoding'] = encoding;
  const response: FakeResponse = {
    status: 200,
    headers,
    body: (async function* chunks(): AsyncGenerator<Uint8Array> {
      for (let at = 0; at < body.length; at += CHUNK_BYTES) {
        yield body.subarray(at, at + CHUNK_BYTES);
      }
    })(),
    close: () => {
      response.closed += 1;
    },
    closed: 0,
  };
  return response;
}

/** Транспорт с одним ответом на любой адрес; запросы запоминаются. */
function fixedTransport(make: () => FakeResponse): {
  transport: HttpTransport;
  requests: TransportRequest[];
  responses: FakeResponse[];
} {
  const requests: TransportRequest[] = [];
  const responses: FakeResponse[] = [];
  const transport: HttpTransport = async (request) => {
    requests.push(request);
    const response = make();
    responses.push(response);
    return response;
  };
  return { transport, requests, responses };
}

const request = (): TransportRequest => ({
  url: new URL('https://supplier.test/'),
  address: PUBLIC_ADDRESS,
  headers: {},
  signal: new AbortController().signal,
});

async function bodyOf(response: TransportResponse): Promise<Uint8Array> {
  const parts: Uint8Array[] = [];
  for await (const part of response.body) parts.push(part);
  return new Uint8Array(Buffer.concat(parts));
}

const ENCODINGS: ReadonlyArray<[string, (input: Uint8Array) => Uint8Array]> = [
  ['gzip', (input) => gzipSync(input)],
  ['x-gzip', (input) => gzipSync(input)],
  ['deflate', (input) => deflateSync(input)],
  ['br', (input) => brotliCompressSync(input)],
];

describe('распаковывающий транспорт', () => {
  for (const [encoding, compress] of ENCODINGS) {
    test(`${encoding}: тело распаковано, content-encoding снят`, async () => {
      const { transport } = fixedTransport(() => fakeResponse(compress(PAGE_BYTES), encoding));
      const response = await decodingTransport(transport)(request());
      expect(response.headers['content-encoding']).toBeUndefined();
      expect(response.headers['content-type']).toContain('text/html');
      expect(new TextDecoder().decode(await bodyOf(response))).toBe(PAGE_HTML);
    });
  }

  test('deflate без заголовка zlib («голый») тоже распаковывается', async () => {
    const { transport } = fixedTransport(() => fakeResponse(deflateRawSync(PAGE_BYTES), 'deflate'));
    const response = await decodingTransport(transport)(request());
    expect(new TextDecoder().decode(await bodyOf(response))).toBe(PAGE_HTML);
  });

  test('заголовок в другом регистре и с пробелами', async () => {
    const { transport } = fixedTransport(() => fakeResponse(gzipSync(PAGE_BYTES), ' GZIP '));
    const response = await decodingTransport(transport)(request());
    expect(new TextDecoder().decode(await bodyOf(response))).toBe(PAGE_HTML);
  });

  test('без content-encoding и с identity ответ проходит как есть', async () => {
    for (const encoding of [undefined, 'identity']) {
      const original = fakeResponse(PAGE_BYTES, encoding);
      const response = await decodingTransport(async () => original)(request());
      expect(response).toBe(original);
      expect(new TextDecoder().decode(await bodyOf(response))).toBe(PAGE_HTML);
    }
  });

  test('бомба выше предела: распаковано ровно до предела, соединение закрыто', async () => {
    const limit = MIB;
    // 64 МиБ нулей сжимаются в десятки килобайт.
    const bomb = gzipSync(new Uint8Array(64 * MIB));
    expect(bomb.length).toBeLessThan(limit);
    const { transport, responses } = fixedTransport(() => fakeResponse(bomb, 'gzip'));
    const response = await decodingTransport(transport, limit)(request());
    const body = await bodyOf(response);
    expect(body.length).toBe(limit);
    expect(responses[0]?.closed).toBeGreaterThan(0);
  });

  test('предел по умолчанию - константа DECODED_BODY_MAX_BYTES', async () => {
    const bomb = gzipSync(new Uint8Array(DECODED_BODY_MAX_BYTES + MIB));
    const { transport } = fixedTransport(() => fakeResponse(bomb, 'gzip'));
    const body = await bodyOf(await decodingTransport(transport)(request()));
    expect(body.length).toBe(DECODED_BODY_MAX_BYTES);
  });

  test('битое тело - ошибка content_decoding_failed, мусора нет', async () => {
    const broken = new TextEncoder().encode('это не gzip, а обычный текст');
    for (const encoding of ['gzip', 'deflate', 'br']) {
      const { transport, responses } = fixedTransport(() => fakeResponse(broken, encoding));
      const response = await decodingTransport(transport)(request());
      await expect(bodyOf(response)).rejects.toThrow(CONTENT_DECODING_FAILED);
      expect(responses[0]?.closed).toBeGreaterThan(0);
    }
  });

  test('обрезанное сжатое тело - ошибка, не полстраницы мусора', async () => {
    const whole = gzipSync(PAGE_BYTES);
    const cut = whole.subarray(0, whole.length - 8);
    const { transport } = fixedTransport(() => fakeResponse(cut, 'gzip'));
    const response = await decodingTransport(transport)(request());
    await expect(bodyOf(response)).rejects.toThrow(CONTENT_DECODING_FAILED);
  });

  test('пустое сжатое тело - пустой ответ без ошибки', async () => {
    const { transport } = fixedTransport(() => fakeResponse(new Uint8Array(), 'gzip'));
    const body = await bodyOf(await decodingTransport(transport)(request()));
    expect(body.length).toBe(0);
  });

  test('close читателя рвёт распаковку и соединение', async () => {
    const bomb = gzipSync(new Uint8Array(16 * MIB));
    const { transport, responses } = fixedTransport(() => fakeResponse(bomb, 'gzip'));
    const response = await decodingTransport(transport)(request());
    const iterator = response.body[Symbol.asyncIterator]();
    const first = await iterator.next();
    expect(first.done).toBe(false);
    response.close();
    expect(responses[0]?.closed).toBeGreaterThan(0);
  });
});

describe('читатель проекта: платформенный DirectWebPageReader с распаковкой', () => {
  for (const [encoding, compress] of ENCODINGS) {
    test(`${encoding}: в тексте страницы настоящий текст`, async () => {
      const { transport, requests } = fixedTransport(() =>
        fakeResponse(compress(PAGE_BYTES), encoding),
      );
      const reader = createDecodingWebPageReader(SETTINGS, { transport, resolver });
      const outcome = await reader.readSite('supplier.test');
      expect(outcome.status).toBe('ok');
      expect(outcome.pages[0]?.text).toContain(PAGE_TEXT);
      // Запрос прежний: читатель по-прежнему просит несжатое.
      expect(requests[0]?.headers['accept-encoding']).toBe('identity');
    });
  }

  test('без распаковки (платформенный транспорт) сжатая страница даёт мусор', async () => {
    const { transport } = fixedTransport(() => fakeResponse(gzipSync(PAGE_BYTES), 'gzip'));
    const reader = new DirectWebPageReader({ ...SETTINGS, transport, resolver });
    const outcome = await reader.readSite('supplier.test');
    expect(outcome.pages[0]?.text ?? '').not.toContain(PAGE_TEXT);
  });

  test('без content-encoding страница читается как раньше', async () => {
    const { transport } = fixedTransport(() => fakeResponse(PAGE_BYTES));
    const reader = createDecodingWebPageReader(SETTINGS, { transport, resolver });
    const outcome = await reader.readSite('supplier.test');
    expect(outcome.pages[0]?.text).toContain(PAGE_TEXT);
  });

  test('битое тело - страница не прочитана, мусора в тексте нет', async () => {
    const broken = new TextEncoder().encode('<html>не сжато</html>');
    const { transport } = fixedTransport(() => fakeResponse(broken, 'gzip'));
    const reader = createDecodingWebPageReader(SETTINGS, { transport, resolver });
    const outcome = await reader.readSite('supplier.test');
    expect(outcome.status).toBe('failed');
    expect(outcome.pages).toEqual([]);
  });

  test('служебный адрес отклоняется платформенной защитой до транспорта', async () => {
    const { transport, requests } = fixedTransport(() => fakeResponse(PAGE_BYTES));
    const internal: HostResolver = async () => [{ address: '10.0.0.5', family: 4 }];
    const reader = createDecodingWebPageReader(SETTINGS, { transport, resolver: internal });
    const outcome = await reader.readSite('supplier.test');
    expect(outcome.status).toBe('failed');
    expect(outcome.failureCode).toBe('url_not_allowed');
    expect(requests).toEqual([]);
  });
});

describe('подмена читателя только вместо прямого платформенного', () => {
  test('прямой читатель платформы заменяется своим', () => {
    const platform = new DirectWebPageReader(SETTINGS);
    const own = projectWebPageReader(platform, SETTINGS);
    expect(own).toBeInstanceOf(DirectWebPageReader);
    expect(own).not.toBe(platform);
  });

  test('шлюзовой (не прямой) читатель и отсутствие читателя - как есть', () => {
    const gateway: WebPageReader = {
      readSite: async () => ({
        status: 'failed',
        pages: [],
        errorCodes: [],
        interrupted: false,
        usage: { reads: 0, sourceDomains: [], estimatedCostUsd: 0 },
      }),
    };
    expect(projectWebPageReader(gateway, SETTINGS)).toBe(gateway);
    expect(projectWebPageReader(undefined, SETTINGS)).toBeUndefined();
  });

  test('без настроек WEB_PAGE_FETCH_* прямой читатель не трогается', () => {
    const platform = new DirectWebPageReader(SETTINGS);
    expect(projectWebPageReader(platform, undefined)).toBe(platform);
  });
});
