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
import { bytesOf } from './kit/adapters/buffer-view.owned';
import { DEFAULT_CONTRACT_TIMEOUT_MS } from './kit/adapters/http/http-contract-amender';

/**
 * Клиент ручек спецификаций и форм сервиса документов (п.11 доработок 01.12): вырезать приложение
 * из нашего шаблона, собрать спецификацию по форме из договора, показать и заполнить поля формы.
 * Контракт - `services/documents-docx/CONTRACT-SPEC.md`. Приложение и сервис выкатываются по
 * частям: 404 старого образа - понятный отказ `service_outdated`, а не сбой хода.
 */

const SERVICE = 'документов (спецификации и формы)';
const STATUS_NOT_FOUND = 404;
const STATUS_TOO_LARGE = 413;
const STATUS_UNPROCESSABLE = 422;
const STATUS_UNAVAILABLE = 503;
/** Код временного сбоя: на томе сервиса нет места для конвертации. */
const SPOOL_UNAVAILABLE = 'spool_unavailable';

/** Коды отказа, которые называет сам сервис (`detail.error`). */
const SERVICE_REFUSALS = [
  'bad_request',
  'unsupported_format',
  'pdf_not_fillable',
  'conversion_failed',
  'conversion_unavailable',
  'appendix_not_found',
  'appendix_ambiguous',
  'appendix_unbalanced',
  'items_table_not_found',
  'items_table_ambiguous',
  'items_table_merged',
  'macros_not_allowed',
  'external_links_not_allowed',
  'embedded_document_not_allowed',
  'tracked_changes',
  'verification_failed',
  SPOOL_UNAVAILABLE,
] as const;

/** Причины отказа: коды сервиса и то, что клиент выводит из статуса ответа. */
export const DOCUMENT_FORM_REFUSALS = [
  ...SERVICE_REFUSALS,
  'damaged_file',
  'file_too_large',
  'service_outdated',
] as const;
export type DocumentFormRefusal = (typeof DOCUMENT_FORM_REFUSALS)[number];

/** Сервис отказал по понятной причине: инструмент объясняет её сотруднику, файла нет. */
export class DocumentFormRefusedError extends DomainError {
  constructor(readonly reason: DocumentFormRefusal) {
    super('invalid_input', `Файл не обработан: ${reason}.`);
    this.name = 'DocumentFormRefusedError';
  }
}

/** Файл, который отдаёт сервис. */
export interface ProducedFile {
  fileName: string;
  mimeType: string;
  bytes: Uint8Array;
}

/** Из какого формата файл приведён к docx; `null` - приводить не пришлось. */
export type ConvertedFrom = 'doc' | 'rtf' | null;

/** Исходный файл запроса. */
interface SourceFile {
  fileName: string;
  bytes: Uint8Array;
  signal?: AbortSignal | undefined;
}

/** Приложение нашего шаблона отдельным файлом. */
export interface ExtractedAppendix extends ProducedFile {
  /** Метки `{{...}}` приложения: только их пропуски относятся к спецификации. */
  placeholders: string[];
}

/** Позиция спецификации: все значения посчитаны и отформатированы кодом. */
export interface SpecificationLine {
  name: string;
  quantity: string;
  unitPrice: string;
  lineSum: string;
  characteristics?: string | undefined;
  term?: string | undefined;
}

/** Данные новой спецификации; чего нет, на том месте сервис ставит маркер. */
export interface RefillRequest extends SourceFile {
  appendixNumber?: number | undefined;
  lines: readonly SpecificationLine[];
  total: string;
  totalText: string;
  totalWords: string;
  vatRate?: string | undefined;
  vatSum?: string | undefined;
  specNumber?: string | undefined;
  specDate?: string | undefined;
  contractNumber?: string | undefined;
  contractDate?: string | undefined;
}

/** Новая спецификация по форме договора и отчёт о ней. */
export interface RefilledSpecification extends ProducedFile {
  convertedFrom: ConvertedFrom;
  filled: string[];
  gaps: string[];
  notPlaced: string[];
  kept: string[];
  keptTotal: number;
  oldNamesLeft: number;
  imagesKept: number;
  imagesRemoved: number;
  hiddenRemoved: number;
  choicesKept: number;
}

/** Поле формы: `current` занятого поля - данные файла, модели они не показываются. */
export interface FormField {
  id: string;
  label: string;
  kind: string;
  current: string;
  options: string[];
}

/** Места формы, которые код не заполняет (подпись, защищённая ячейка и прочее): вид -> число. */
type Unsupported = Record<string, number>;

/** Поля формы: свободные и занятые. Пустые `fields` - форма не распознана. */
export interface FormFields {
  convertedFrom: ConvertedFrom;
  fields: FormField[];
  occupied: FormField[];
  unsupported: Unsupported;
  /** Показаны не все поля: сказать об этом обязательно. */
  truncated: boolean;
}

/** Значение поля; `replaceCurrent` - нынешнее значение занятого поля, которое просят заменить. */
export interface FormValue {
  id: string;
  label: string;
  value: string;
  replaceCurrent?: string | undefined;
}

/** Итог заполнения; `file` нет, если не записано ни одно поле. */
export interface FilledForm {
  file: ProducedFile | undefined;
  convertedFrom: ConvertedFrom;
  filled: string[];
  skipped: { id: string; label: string; reason: string }[];
  remaining: string[];
  unsupported: Unsupported;
  truncated: boolean;
}

/** Порт ручек спецификаций и форм. */
export interface DocumentFormsClient {
  extractAppendix(request: SourceFile & { number: number }): Promise<ExtractedAppendix>;
  refillSpecification(request: RefillRequest): Promise<RefilledSpecification>;
  formFields(request: SourceFile): Promise<FormFields>;
  fillForm(request: SourceFile & { values: readonly FormValue[] }): Promise<FilledForm>;
}

const count = z.number().int().nonnegative();
const convertedFrom = z.enum(['doc', 'rtf']).nullable();
const producedFile = {
  file_name: z.string().min(1),
  mime_type: z.string().min(1),
  content_base64: z.string().min(1),
};
const unsupported = z.record(z.string(), count);

const extractResponse = z.object({ ...producedFile, placeholders: z.array(z.string()) });

const refillResponse = z.object({
  ...producedFile,
  converted_from: convertedFrom,
  filled: z.array(z.string()),
  gaps: z.array(z.string()),
  not_placed: z.array(z.string()),
  kept: z.array(z.string()),
  kept_total: count,
  old_names_left: count,
  images_kept: count,
  images_removed: count,
  hidden_removed: count,
  choices_kept: count,
});

const fieldSchema = z.object({
  id: z.string().min(1),
  label: z.string(),
  kind: z.string(),
  current: z.string().nullish(),
  options: z.array(z.string()).nullish(),
});

const fieldsResponse = z.object({
  converted_from: convertedFrom,
  fields: z.array(fieldSchema),
  occupied: z.array(fieldSchema),
  unsupported,
  truncated: z.boolean(),
});

const labelled = z.object({ id: z.string(), label: z.string() });

const fillResponse = z.object({
  file_name: z.string().min(1),
  mime_type: z.string().min(1),
  content_base64: z.string().nullish(),
  converted_from: convertedFrom,
  filled: z.array(labelled),
  skipped: z.array(labelled.extend({ reason: z.string() })),
  remaining: z.array(labelled),
  unsupported,
  truncated: z.boolean(),
});

const errorBody = z.object({ detail: z.unknown() });
const codedDetail = z.object({ error: z.enum(SERVICE_REFUSALS) });

/** Отказ сервиса по статусу и телу; `undefined` - обычный сбой, его повторяет общий слой. */
function mapRefusal(status: number, body: unknown): DomainError | undefined {
  if (status === STATUS_NOT_FOUND) return new DocumentFormRefusedError('service_outdated');
  if (status === STATUS_TOO_LARGE) return new DocumentFormRefusedError('file_too_large');
  const parsed = errorBody.safeParse(body);
  const detail = parsed.success ? parsed.data.detail : undefined;
  const coded = codedDetail.safeParse(detail);
  const code = coded.success ? coded.data.error : undefined;
  if (status === STATUS_UNAVAILABLE) {
    return code === SPOOL_UNAVAILABLE ? new DocumentFormRefusedError(code) : undefined;
  }
  if (status !== STATUS_UNPROCESSABLE) return undefined;
  if (code !== undefined) return new DocumentFormRefusedError(code);
  // Текст без кода - файл не открылся; список - ошибка схемы запроса, файл тут ни при чём.
  return new DocumentFormRefusedError(typeof detail === 'string' ? 'damaged_file' : 'bad_request');
}

/** Файл из ответа сервиса. */
function fileOf(data: {
  file_name: string;
  mime_type: string;
  content_base64: string;
}): ProducedFile {
  return {
    fileName: data.file_name,
    mimeType: data.mime_type,
    bytes: bytesOf(Buffer.from(data.content_base64, 'base64')),
  };
}

/** Поле ответа с пустыми значениями вместо `null`. */
function fieldOf(field: z.infer<typeof fieldSchema>): FormField {
  return { ...field, current: field.current ?? '', options: field.options ?? [] };
}

/** Параметры без незаданных полей: лишнее поле и `undefined` сервис отклоняет. */
function defined(params: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(params).filter(([, value]) => value !== undefined));
}

/** Параметры HTTP-клиента. */
export interface HttpDocumentFormsClientOptions {
  baseUrl: string;
  /** Срок включает очередь сервиса, поэтому он такой же, как у договорных ручек. */
  timeoutMs?: number | undefined;
  fetchFn?: FetchFn;
  telemetry?: Telemetry | undefined;
}

/** HTTP-клиент ручек `/docx/*` спецификаций и форм. */
export class HttpDocumentFormsClient implements DocumentFormsClient {
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly fetchFn: FetchFn;
  private readonly trace: HttpTrace | undefined;

  constructor(options: HttpDocumentFormsClientOptions) {
    this.baseUrl = trimBaseUrl(options.baseUrl);
    this.timeoutMs = options.timeoutMs ?? DEFAULT_CONTRACT_TIMEOUT_MS;
    this.fetchFn = options.fetchFn ?? fetch;
    this.trace = httpTrace(options.telemetry, 'documents', true);
  }

  async extractAppendix(
    request: SourceFile & { number: number },
  ): Promise<ExtractedAppendix> {
    const data = await postDocumentsFile({
      ...this.call(request),
      url: `${this.baseUrl}/docx/appendix-extract`,
      params: { file_name: request.fileName, number: request.number },
    });
    const parsed = parseResponse(SERVICE, extractResponse, data);
    return { ...fileOf(parsed), placeholders: parsed.placeholders };
  }

  async refillSpecification(request: RefillRequest): Promise<RefilledSpecification> {
    const data = await postDocumentsFile({
      ...this.call(request),
      url: `${this.baseUrl}/docx/spec-refill`,
      params: defined({
        file_name: request.fileName,
        appendix_number: request.appendixNumber,
        lines: request.lines.map((line) =>
          defined({
            name: line.name,
            quantity: line.quantity,
            unit_price: line.unitPrice,
            line_sum: line.lineSum,
            characteristics: line.characteristics,
            term: line.term,
          }),
        ),
        total: request.total,
        total_text: request.totalText,
        total_words: request.totalWords,
        vat_rate: request.vatRate,
        vat_sum: request.vatSum,
        spec_number: request.specNumber,
        spec_date: request.specDate,
        contract_number: request.contractNumber,
        contract_date: request.contractDate,
      }),
    });
    const parsed = parseResponse(SERVICE, refillResponse, data);
    return {
      ...fileOf(parsed),
      convertedFrom: parsed.converted_from,
      filled: parsed.filled,
      gaps: parsed.gaps,
      notPlaced: parsed.not_placed,
      kept: parsed.kept,
      keptTotal: parsed.kept_total,
      oldNamesLeft: parsed.old_names_left,
      imagesKept: parsed.images_kept,
      imagesRemoved: parsed.images_removed,
      hiddenRemoved: parsed.hidden_removed,
      choicesKept: parsed.choices_kept,
    };
  }

  async formFields(request: SourceFile): Promise<FormFields> {
    const data = await postDocumentsFile({
      ...this.call(request),
      url: `${this.baseUrl}/docx/form-fields`,
      params: { file_name: request.fileName },
    });
    const parsed = parseResponse(SERVICE, fieldsResponse, data);
    return {
      convertedFrom: parsed.converted_from,
      fields: parsed.fields.map(fieldOf),
      occupied: parsed.occupied.map(fieldOf),
      unsupported: parsed.unsupported,
      truncated: parsed.truncated,
    };
  }

  async fillForm(
    request: SourceFile & { values: readonly FormValue[] },
  ): Promise<FilledForm> {
    const data = await postDocumentsFile({
      ...this.call(request),
      url: `${this.baseUrl}/docx/form-fill`,
      params: {
        file_name: request.fileName,
        values: request.values.map((item) =>
          defined({
            id: item.id,
            label: item.label,
            value: item.value,
            replace_current: item.replaceCurrent,
          }),
        ),
      },
    });
    const parsed = parseResponse(SERVICE, fillResponse, data);
    const content = parsed.content_base64 ?? '';
    return {
      file: content === '' ? undefined : fileOf({ ...parsed, content_base64: content }),
      convertedFrom: parsed.converted_from,
      filled: parsed.filled.map((item) => item.label),
      skipped: parsed.skipped,
      remaining: parsed.remaining.map((item) => item.label),
      unsupported: parsed.unsupported,
      truncated: parsed.truncated,
    };
  }

  /** Общая часть вызова: транспорт, срок, отмена и разбор отказов. */
  private call(request: SourceFile) {
    return {
      fetchFn: this.fetchFn,
      trace: this.trace,
      service: SERVICE,
      timeoutMs: this.timeoutMs,
      signal: request.signal,
      mapError: mapRefusal,
      fileName: request.fileName,
      bytes: request.bytes,
    };
  }
}
