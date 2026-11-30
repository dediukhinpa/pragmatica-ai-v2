import { z } from 'zod';
import { DomainError, type Telemetry } from '@business-ai/core';
import {
  httpTrace,
  parseResponse,
  postDocumentsFile,
  requestJson,
  trimBaseUrl,
  type FetchFn,
  type HttpTrace,
} from '@business-ai/adapters';
import type { RegistryCompany } from './minpromtorg-registry';

/**
 * Клиент сервиса документов для реестра Минпромторга: забор с источника
 * (`/docx/minpromtorg-fetch`) и разбор присланного файла (`/docx/minpromtorg-index`). Обе ручки
 * возвращают один разбор - индекс по ИНН. Дату и источник проставляет вызывающий при сохранении.
 */

const SERVICE = 'документов (реестр Минпромторга)';
const STATUS_UNPROCESSABLE = 422;
const STATUS_UNAVAILABLE = 503;
const STATUS_TOO_LARGE = 413;
/** Умолчание таймаута: забор ~60 МБ и разбор ~500 тыс. строк идут минутами. */
const DEFAULT_TIMEOUT_MS = 600_000;

const companySchema = z.object({
  inn: z.string(),
  name: z.string(),
  product_count: z.number().int().nonnegative(),
  products: z.array(z.string()),
});

const responseSchema = z.object({
  sheet: z.string(),
  row_count: z.number().int().nonnegative(),
  inn_count: z.number().int().nonnegative(),
  by_inn: z.record(z.string(), companySchema),
});

/** Разобранный реестр без метки загрузки: по ИНН - производитель и продукция. */
export interface ParsedRegistry {
  sheet: string;
  rowCount: number;
  innCount: number;
  byInn: Record<string, RegistryCompany>;
}

/** Параметры забора реестра с источника (поля переопределяют умолчания сервиса). */
export interface FetchRegistryRequest {
  url?: string | undefined;
  userAgent?: string | undefined;
  signal?: AbortSignal | undefined;
}

/** Параметры разбора присланного файла реестра. */
export interface IndexRegistryFileRequest {
  fileName: string;
  bytes: Uint8Array;
  signal?: AbortSignal | undefined;
}

/** Порт: забрать реестр с источника или разобрать присланный файл в индекс по ИНН. */
export interface MinpromtorgClient {
  fetchIndex(request: FetchRegistryRequest): Promise<ParsedRegistry>;
  indexFile(request: IndexRegistryFileRequest): Promise<ParsedRegistry>;
}

/** Параметры HTTP-клиента. */
export interface HttpMinpromtorgClientOptions {
  baseUrl: string;
  timeoutMs?: number | undefined;
  fetchFn?: FetchFn;
  telemetry?: Telemetry | undefined;
}

/** Отказы, которые повтор не исправит; остальное - обычный сбой сервиса. */
function mapRefusal(status: number): DomainError | undefined {
  if (status === STATUS_UNAVAILABLE) {
    return new DomainError('external_failure', 'Источник реестра не отдал файл.');
  }
  if (status === STATUS_UNPROCESSABLE) {
    return new DomainError('invalid_input', 'Файл реестра не распознан.');
  }
  if (status === STATUS_TOO_LARGE) {
    return new DomainError('invalid_input', 'Файл больше предела сервиса документов.');
  }
  return undefined;
}

function toParsed(data: unknown): ParsedRegistry {
  const parsed = parseResponse(SERVICE, responseSchema, data);
  const byInn: Record<string, RegistryCompany> = {};
  for (const [inn, company] of Object.entries(parsed.by_inn)) {
    byInn[inn] = {
      inn: company.inn,
      name: company.name,
      productCount: company.product_count,
      products: company.products,
    };
  }
  return { sheet: parsed.sheet, rowCount: parsed.row_count, innCount: parsed.inn_count, byInn };
}

/** HTTP-клиент ручек реестра Минпромторга сервиса документов. */
export class HttpMinpromtorgClient implements MinpromtorgClient {
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly fetchFn: FetchFn;
  private readonly trace: HttpTrace | undefined;

  constructor(options: HttpMinpromtorgClientOptions) {
    this.baseUrl = trimBaseUrl(options.baseUrl);
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.fetchFn = options.fetchFn ?? fetch;
    this.trace = httpTrace(options.telemetry, 'documents', true);
  }

  async fetchIndex(request: FetchRegistryRequest): Promise<ParsedRegistry> {
    const body: Record<string, string> = {};
    if (request.url !== undefined) body['url'] = request.url;
    if (request.userAgent !== undefined) body['user_agent'] = request.userAgent;
    const data = await requestJson({
      fetchFn: this.fetchFn,
      trace: this.trace,
      service: SERVICE,
      url: `${this.baseUrl}/docx/minpromtorg-fetch`,
      method: 'POST',
      body,
      mapError: mapRefusal,
      timeoutMs: this.timeoutMs,
      signal: request.signal,
      // Забор и разбор идут в сервисе документов минутами: ожидание срок хода не тратит.
      holdTurnClock: true,
    });
    return toParsed(data);
  }

  async indexFile(request: IndexRegistryFileRequest): Promise<ParsedRegistry> {
    const data = await postDocumentsFile({
      fetchFn: this.fetchFn,
      trace: this.trace,
      service: SERVICE,
      url: `${this.baseUrl}/docx/minpromtorg-index`,
      timeoutMs: this.timeoutMs,
      signal: request.signal,
      mapError: mapRefusal,
      fileName: request.fileName,
      bytes: request.bytes,
      params: { file_name: request.fileName },
    });
    return toParsed(data);
  }
}
