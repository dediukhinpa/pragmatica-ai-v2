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

const SERVICE = 'документов (перевод xls в xlsx)';
const STATUS_TOO_LARGE = 413;
const STATUS_UNPROCESSABLE = 422;

const responseSchema = z.object({
  cells: z.number().int().nonnegative(),
  pictures: z.number().int().nonnegative(),
  formulas: z.number().int().nonnegative(),
  warnings: z.array(z.string()),
  content_base64: z.string(),
});

/** Переведённый файл: байты xlsx и что в нём сверено с исходным. */
export interface ConvertedXls {
  bytes: Uint8Array<ArrayBuffer>;
  pictures: number;
  /** Макросы старого файла в xlsx не переносятся. */
  macrosDropped: boolean;
}

/** Порт: старый .xls в .xlsx с фото и оформлением. */
export interface XlsConverter {
  convert(
    request: { fileName: string; bytes: Uint8Array; signal?: AbortSignal | undefined },
  ): Promise<ConvertedXls>;
}

/** Отказы, которые повтор не исправит; остальное - обычный сбой сервиса. */
function mapRefusal(status: number): DomainError | undefined {
  if (status === STATUS_TOO_LARGE) {
    return new DomainError('invalid_input', 'файл слишком большой для перевода из xls');
  }
  if (status === STATUS_UNPROCESSABLE) {
    return new DomainError(
      'invalid_input',
      'файл не открылся или после перевода не совпал с исходным (числа, формулы или фото)',
    );
  }
  return undefined;
}

/** HTTP-клиент `POST /docx/xls-to-xlsx` сервиса документов. */
export class HttpXlsConverter implements XlsConverter {
  private readonly baseUrl: string;
  private readonly trace: HttpTrace | undefined;

  constructor(
    private readonly options: {
      baseUrl: string;
      timeoutMs: number;
      fetchFn?: FetchFn;
      telemetry?: Telemetry | undefined;
    },
  ) {
    this.baseUrl = trimBaseUrl(options.baseUrl);
    this.trace = httpTrace(options.telemetry, 'documents', true);
  }

  async convert(
    request: { fileName: string; bytes: Uint8Array; signal?: AbortSignal | undefined },
  ): Promise<ConvertedXls> {
    const data = await postDocumentsFile({
      fetchFn: this.options.fetchFn ?? fetch,
      trace: this.trace,
      service: SERVICE,
      url: `${this.baseUrl}/docx/xls-to-xlsx`,
      timeoutMs: this.options.timeoutMs,
      signal: request.signal,
      mapError: mapRefusal,
      fileName: request.fileName,
      bytes: request.bytes,
      params: { file_name: request.fileName },
    });
    const parsed = parseResponse(SERVICE, responseSchema, data);
    return {
      bytes: new Uint8Array(Buffer.from(parsed.content_base64, 'base64')),
      pictures: parsed.pictures,
      macrosDropped: parsed.warnings.includes('macros_dropped'),
    };
  }
}
