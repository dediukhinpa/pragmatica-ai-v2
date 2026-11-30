import { z } from 'zod';
import { DomainError, type Telemetry } from '@business-ai/core';
import {
  httpTrace,
  parseResponse,
  postDocumentsFile,
  trimBaseUrl,
  type FetchFn,
  type HttpTrace,
} from '@business-ai/adapters';

const SERVICE = 'документов (новая колонка цены)';
const STATUS_TOO_LARGE = 413;
const STATUS_UNPROCESSABLE = 422;

/** Итоги по листу: добавлена ли колонка и почему нет. */
export const COLUMN_STATUSES = [
  'added',
  'no_prices',
  'several_price_columns',
  'column_exists',
] as const;

const responseSchema = z.object({
  sheets: z.array(
    z.object({
      sheet: z.string(),
      status: z.enum(COLUMN_STATUSES),
      column: z.string(),
      written: z.number().int().nonnegative(),
      without_vat_rows: z.array(z.number().int()),
      vat_unknown_rows: z.array(z.number().int()),
    }),
  ),
  content_base64: z.string().optional(),
});

/** Итог по листу. */
export interface PriceColumnSheet {
  sheet: string;
  status: (typeof COLUMN_STATUSES)[number];
  column: string;
  written: number;
  withoutVatRows: number[];
  vatUnknownRows: number[];
}

/** Запрос новой колонки. */
export interface PriceColumnRequest {
  fileName: string;
  bytes: Uint8Array;
  title: string;
  factor: number;
  signal?: AbortSignal | undefined;
}

/** Порт: добавить в xlsx колонку «цена × коэффициент»; `bytes` нет - цен не нашлось. */
export interface PriceColumnClient {
  add(
    request: PriceColumnRequest,
  ): Promise<{ sheets: PriceColumnSheet[]; bytes?: Uint8Array<ArrayBuffer> }>;
}

/** Параметры HTTP-клиента. */
export interface HttpPriceColumnClientOptions {
  baseUrl: string;
  timeoutMs: number;
  fetchFn?: FetchFn;
  telemetry?: Telemetry | undefined;
}

/** Отказы, которые повтор не исправит; остальное - обычный сбой сервиса. */
function mapRefusal(status: number): DomainError | undefined {
  if (status === STATUS_TOO_LARGE) {
    return new DomainError('invalid_input', 'Файл больше предела сервиса документов.');
  }
  if (status === STATUS_UNPROCESSABLE) {
    return new DomainError('invalid_input', 'Колонку добавить не удалось: xlsx не обработан.');
  }
  return undefined;
}

/** HTTP-клиент `POST /docx/xlsx-price-column` сервиса документов. */
export class HttpPriceColumnClient implements PriceColumnClient {
  private readonly baseUrl: string;
  private readonly trace: HttpTrace | undefined;

  constructor(private readonly options: HttpPriceColumnClientOptions) {
    this.baseUrl = trimBaseUrl(options.baseUrl);
    this.trace = httpTrace(options.telemetry, 'documents', true);
  }

  async add(
    request: PriceColumnRequest,
  ): Promise<{ sheets: PriceColumnSheet[]; bytes?: Uint8Array<ArrayBuffer> }> {
    const data = await postDocumentsFile({
      fetchFn: this.options.fetchFn ?? fetch,
      trace: this.trace,
      service: SERVICE,
      url: `${this.baseUrl}/docx/xlsx-price-column`,
      timeoutMs: this.options.timeoutMs,
      signal: request.signal,
      mapError: mapRefusal,
      fileName: request.fileName,
      bytes: request.bytes,
      params: { file_name: request.fileName, title: request.title, factor: request.factor },
    });
    const parsed = parseResponse(SERVICE, responseSchema, data);
    const sheets = parsed.sheets.map((item) => ({
      sheet: item.sheet,
      status: item.status,
      column: item.column,
      written: item.written,
      withoutVatRows: item.without_vat_rows,
      vatUnknownRows: item.vat_unknown_rows,
    }));
    if (parsed.content_base64 === undefined) return { sheets };
    return { sheets, bytes: new Uint8Array(Buffer.from(parsed.content_base64, 'base64')) };
  }
}
