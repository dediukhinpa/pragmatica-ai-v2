import { lookup } from 'node:dns/promises';
import https from 'node:https';
import type { IncomingMessage } from 'node:http';
import { brotliDecompressSync, gunzipSync, inflateSync } from 'node:zlib';

import {
  WEB_PAGE_USER_AGENT,
  isForbiddenAddress,
  type ResolvedAddress,
} from '@business-ai/adapters';

/**
 * Узкий HTTPS-клиент к реестрам юрлиц (patch-143, Z2). Нужен там, где читатель страниц
 * платформы не годится: ЕГРЮЛ отвечает JSON и ищет POST-запросом, robots.txt читается до
 * страниц. Защита как у читателя платформы: только https и порт 443, только хосты из списка,
 * все адреса имени проверяются `isForbiddenAddress`, соединение идёт на проверенный адрес
 * (второго DNS-запроса нет), предел тела и таймаут. Редиректы не выполняются: решает
 * вызывающий код.
 */

/** Запрос к реестру. */
export interface RegistryHttpRequest {
  url: string;
  method: 'GET' | 'POST';
  /** Поля формы для POST (`application/x-www-form-urlencoded`). */
  form?: Readonly<Record<string, string>>;
  /** Заголовок Accept. */
  accept: string;
  signal?: AbortSignal | undefined;
}

/** Ответ реестра: тело текстом (UTF-8), заголовки в нижнем регистре. */
export interface RegistryHttpResponse {
  status: number;
  headers: Readonly<Record<string, string>>;
  body: string;
}

/** Запрос на уже проверенный адрес; в тестах подменяется. */
export interface PinnedRequest {
  url: URL;
  address: ResolvedAddress;
  method: 'GET' | 'POST';
  headers: Readonly<Record<string, string>>;
  body?: string | undefined;
  maxBytes: number;
  signal: AbortSignal;
}

/** Ответ на проверенный адрес: тело байтами, уже не длиннее предела. */
export interface PinnedResponse {
  status: number;
  headers: Readonly<Record<string, string>>;
  body: Uint8Array;
}

export type PinnedSend = (request: PinnedRequest) => Promise<PinnedResponse>;
export type RegistryResolver = (hostname: string) => Promise<ResolvedAddress[]>;
export type RegistryHttp = (request: RegistryHttpRequest) => Promise<RegistryHttpResponse>;

/** Коды отказа клиента: без адресов и текста ответа. */
export const REGISTRY_HTTP_FAILURE = {
  notAllowed: 'registry_url_not_allowed',
  dnsFailed: 'registry_dns_failed',
  tooLarge: 'registry_body_too_large',
  timeout: 'registry_timeout',
} as const;

/** Ошибка клиента с кодом из {@link REGISTRY_HTTP_FAILURE}. */
export class RegistryHttpError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = 'RegistryHttpError';
  }
}

export interface RegistryHttpOptions {
  /** Хосты, к которым клиент ходит (без порта, в нижнем регистре). */
  allowedHosts: ReadonlySet<string>;
  timeoutMs: number;
  maxBytes: number;
  resolver?: RegistryResolver;
  send?: PinnedSend;
}

const HTTPS_PORT = '443';
/** Сколько адресов пробуем при сбое соединения (как у читателя платформы). */
const MAX_CONNECT_ATTEMPTS = 2;

const systemResolver: RegistryResolver = async (hostname) => {
  const found = await lookup(hostname, { all: true, verbatim: true });
  return found.map((item) => ({ address: item.address, family: item.family === 6 ? 6 : 4 }));
};

/** Распаковка тела, сжатого вопреки `accept-encoding: identity` (так делал checko в Z1). */
function decoded(encoding: string, body: Uint8Array, maxBytes: number): Uint8Array {
  const limit = { maxOutputLength: maxBytes };
  try {
    if (encoding === 'gzip' || encoding === 'x-gzip') return gunzipSync(body, limit);
    if (encoding === 'deflate') return inflateSync(body, limit);
    if (encoding === 'br') return brotliDecompressSync(body, limit);
  } catch {
    // Битое сжатие или тело больше предела после распаковки - как слишком большое тело.
    throw new RegistryHttpError(REGISTRY_HTTP_FAILURE.tooLarge);
  }
  return body;
}

/** Дочитать ответ до предела; длиннее - отказ (обрезанный JSON или robots.txt опаснее). */
function collect(
  response: IncomingMessage,
  maxBytes: number,
  resolve: (value: PinnedResponse) => void,
  reject: (error: unknown) => void,
): void {
  const chunks: Buffer[] = [];
  let total = 0;
  response.on('data', (chunk: Buffer) => {
    total += chunk.length;
    if (total > maxBytes) {
      response.destroy();
      reject(new RegistryHttpError(REGISTRY_HTTP_FAILURE.tooLarge));
      return;
    }
    chunks.push(chunk);
  });
  response.on('error', reject);
  response.on('end', () => {
    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(response.headers)) {
      headers[name.toLowerCase()] = Array.isArray(value) ? value.join(', ') : (value ?? '');
    }
    resolve({
      status: response.statusCode ?? 0,
      headers,
      body: new Uint8Array(Buffer.concat(chunks)),
    });
  });
}

/** Боевая отправка: `node:https` с `lookup`, который отдаёт только проверенный адрес. */
export const pinnedHttpsSend: PinnedSend = (request) =>
  new Promise<PinnedResponse>((resolve, reject) => {
    const { url, address, signal } = request;
    const pinnedLookup = (
      _hostname: string,
      options: { all?: boolean },
      callback: (...args: unknown[]) => void,
    ): void => {
      if (options.all === true) {
        callback(null, [{ address: address.address, family: address.family }]);
      } else {
        callback(null, address.address, address.family);
      }
    };
    const options: https.RequestOptions = {
      protocol: 'https:',
      hostname: url.hostname,
      path: `${url.pathname}${url.search}`,
      method: request.method,
      headers: { ...request.headers },
      // Заглушка lookup: имя не разрешается второй раз, адрес уже проверен.
      lookup: pinnedLookup as https.RequestOptions['lookup'],
      // Без общего пула: соединение привязано к одному проверенному адресу.
      agent: false,
      servername: url.hostname,
      signal,
    };
    const req = https.request(options, (response) =>
      collect(response, request.maxBytes, resolve, reject),
    );
    req.on('error', reject);
    if (request.body !== undefined) req.write(request.body);
    req.end();
  });

/** Адрес годится: https, порт 443, без учётных данных, хост из списка. */
function allowedUrl(raw: string, hosts: ReadonlySet<string>): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new RegistryHttpError(REGISTRY_HTTP_FAILURE.notAllowed);
  }
  const portOk = url.port === '' || url.port === HTTPS_PORT;
  const plain = url.username === '' && url.password === '';
  if (url.protocol !== 'https:' || !portOk || !plain || !hosts.has(url.hostname.toLowerCase())) {
    throw new RegistryHttpError(REGISTRY_HTTP_FAILURE.notAllowed);
  }
  return url;
}

/** Клиент реестров с проверкой адреса, пределом тела и таймаутом. */
export function createRegistryHttp(options: RegistryHttpOptions): RegistryHttp {
  const resolver = options.resolver ?? systemResolver;
  const send = options.send ?? pinnedHttpsSend;
  return async (request) => {
    const url = allowedUrl(request.url, options.allowedHosts);
    const timeout = AbortSignal.timeout(options.timeoutMs);
    const signal =
      request.signal === undefined ? timeout : AbortSignal.any([timeout, request.signal]);
    let addresses: ResolvedAddress[];
    try {
      addresses = await resolver(url.hostname);
    } catch {
      throw new RegistryHttpError(REGISTRY_HTTP_FAILURE.dnsFailed);
    }
    if (addresses.length === 0) throw new RegistryHttpError(REGISTRY_HTTP_FAILURE.dnsFailed);
    // Хотя бы один служебный адрес - отказ целиком, как у читателя платформы.
    if (addresses.some((item) => isForbiddenAddress(item.address))) {
      throw new RegistryHttpError(REGISTRY_HTTP_FAILURE.notAllowed);
    }
    const body =
      request.form === undefined ? undefined : new URLSearchParams(request.form).toString();
    const headers: Record<string, string> = {
      'user-agent': WEB_PAGE_USER_AGENT,
      accept: request.accept,
      'accept-encoding': 'identity',
      ...(body === undefined
        ? {}
        : { 'content-type': 'application/x-www-form-urlencoded; charset=UTF-8' }),
    };
    let lastError: unknown = new RegistryHttpError(REGISTRY_HTTP_FAILURE.dnsFailed);
    for (const address of addresses.slice(0, MAX_CONNECT_ATTEMPTS)) {
      try {
        const response = await send({
          url,
          address,
          method: request.method,
          headers,
          body,
          maxBytes: options.maxBytes,
          signal,
        });
        const encoding = (response.headers['content-encoding'] ?? '').trim().toLowerCase();
        const raw = decoded(encoding, response.body, options.maxBytes);
        return {
          status: response.status,
          headers: response.headers,
          body: new TextDecoder().decode(raw),
        };
      } catch (error) {
        if (error instanceof RegistryHttpError) throw error;
        if (timeout.aborted) throw new RegistryHttpError(REGISTRY_HTTP_FAILURE.timeout);
        if (request.signal?.aborted === true) throw error;
        lastError = error;
      }
    }
    throw lastError;
  };
}
