import { z } from 'zod';
import { trimBaseUrl, type FetchFn } from '@business-ai/adapters';

/**
 * HTTP-клиент маршрутов `POST /docx/pdf-layout` и `POST /docx/pdf-crop` сервиса документов
 * (задача .63, контракт - services/documents-docx/CONTRACT-63.md). Сервис отдаёт только
 * примитивы: строки текста с рамками и картинки страницы, а потом вырезает области страницы;
 * привязку названий к подписям и выбор областей делает приложение. Сбой любого вызова - не
 * исключение, а `ok: false` с причиной: вызывающий откатывается на прежнюю нарезку.
 */

/** Предел страниц в одном ответе раскладки (контракт). */
export const PDF_LAYOUT_MAX_PAGES = 200;
/** Предел строк текста на страницу (контракт): сверх - сервис ставит `truncated`. */
export const PDF_LAYOUT_MAX_LINES = 400;
/** Предел картинок на страницу (контракт). */
export const PDF_LAYOUT_MAX_IMAGES = 100;
/** Предел областей в одном запросе вырезки (контракт). */
export const PDF_CROP_MAX_REGIONS = 400;
/** Предел суммарного размера PNG в одном ответе, байт (контракт: 40 МБ). */
export const PDF_CROP_MAX_BYTES = 40 * 1024 * 1024;
/** Срок запроса раскладки по умолчанию, мс. */
export const PDF_LAYOUT_TIMEOUT_MS = 90_000;
/** Срок запроса вырезки по умолчанию, мс: отрисовка областей дольше разбора текста. */
export const PDF_CROP_TIMEOUT_MS = 180_000;
/** Причина отказа, по которой вызывающий делит порцию областей пополам. */
export const CROPS_TOO_LARGE = 'crops_too_large';
const STATUS_OK = 200;
const STATUS_UNPROCESSABLE = 422;
const FILE_FIELD = 'file';
const PARAMS_FIELD = 'params';
const BASE64_RATIO = 4 / 3;
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;
const JPEG_SIGNATURE = [0xff, 0xd8, 0xff] as const;
/** Формат фото, который просит приложение у `/docx/pdf-crop`; расширение файла - от него. */
export const PHOTO_FORMAT = 'jpeg';
export const PHOTO_EXTENSION = '.jpg';

const lineSchema = z.object({
  text: z.string(),
  x0: z.number(),
  top: z.number(),
  x1: z.number(),
  bottom: z.number(),
});
const imageSchema = z.object({
  x0: z.number(),
  top: z.number(),
  x1: z.number(),
  bottom: z.number(),
  width_px: z.number().int().nonnegative(),
  height_px: z.number().int().nonnegative(),
});
const pageSchema = z.object({
  number: z.number().int().min(1),
  width: z.number().positive(),
  height: z.number().positive(),
  lines: z.array(lineSchema).max(PDF_LAYOUT_MAX_LINES),
  images: z.array(imageSchema).max(PDF_LAYOUT_MAX_IMAGES),
});
const layoutSchema = z.object({
  page_count: z.number().int().nonnegative(),
  pages: z.array(pageSchema).max(PDF_LAYOUT_MAX_PAGES),
  truncated: z.boolean(),
});
const cropSchema = z.discriminatedUnion('status', [
  z.object({
    id: z.string(),
    status: z.literal('ok'),
    mime_type: z.enum(['image/png', 'image/jpeg']),
    content_base64: z.string().min(1),
    width: z.number().int().positive(),
    height: z.number().int().positive(),
    dpi: z.number().positive(),
  }),
  z.object({ id: z.string(), status: z.literal('failed'), reason: z.string() }),
]);
const cropsSchema = z.object({ crops: z.array(cropSchema).max(PDF_CROP_MAX_REGIONS) });
const errorSchema = z.object({ detail: z.object({ error: z.string() }) });

/** Строка текста страницы с рамкой в пунктах PDF (начало слева сверху). */
export type PdfLine = z.infer<typeof lineSchema>;
/** Рамка картинки страницы. */
export type PdfImageBox = z.infer<typeof imageSchema>;
/** Страница раскладки. */
export type PdfLayoutPage = z.infer<typeof pageSchema>;

/** Область страницы для вырезки; `page` считается с единицы. */
export interface CropRegion {
  id: string;
  page: number;
  x0: number;
  top: number;
  x1: number;
  bottom: number;
}

/** Итог вырезки одной области. */
export type CropOutcome =
  | { id: string; status: 'ok'; bytes: Uint8Array; width: number; height: number; dpi: number }
  | { id: string; status: 'failed'; reason: string };

export type PdfLayoutResult =
  | { ok: true; pageCount: number; pages: PdfLayoutPage[]; truncated: boolean }
  | { ok: false; reason: string };

export type PdfCropResult = { ok: true; crops: CropOutcome[] } | { ok: false; reason: string };

/** Порт сервиса раскладки и вырезки PDF. */
export interface PdfLayoutPort {
  layout(file: PdfFile, signal?: AbortSignal): Promise<PdfLayoutResult>;
  crop(file: PdfFile, regions: readonly CropRegion[], signal?: AbortSignal): Promise<PdfCropResult>;
}

export interface PdfFile {
  name: string;
  bytes: Uint8Array;
}

/** Параметры HTTP-клиента. */
export interface HttpPdfLayoutClientOptions {
  baseUrl: string;
  layoutTimeoutMs?: number;
  cropTimeoutMs?: number;
  fetchFn?: FetchFn;
  /** Причина отказа без имени и содержимого файла: для журнала, не для сотрудника. */
  onFailure?: (reason: string) => void;
}

/** Это PNG или JPEG по сигнатуре: ответ сервиса проверяется, а не принимается на веру. */
export function isPhoto(bytes: Uint8Array): boolean {
  const starts = (signature: readonly number[]): boolean =>
    signature.every((value, index) => bytes[index] === value);
  return starts(PNG_SIGNATURE) || starts(JPEG_SIGNATURE);
}

function blobOf(bytes: Uint8Array): Blob {
  return new Blob([new Uint8Array(bytes)]);
}

/** Клиент по HTTP; ответ проверяется схемой, пределы контракта проверяются здесь же. */
export class HttpPdfLayoutClient implements PdfLayoutPort {
  private readonly baseUrl: string;
  private readonly layoutTimeoutMs: number;
  private readonly cropTimeoutMs: number;
  private readonly fetchFn: FetchFn;
  private readonly onFailure: ((reason: string) => void) | undefined;

  constructor(options: HttpPdfLayoutClientOptions) {
    this.baseUrl = trimBaseUrl(options.baseUrl);
    this.layoutTimeoutMs = options.layoutTimeoutMs ?? PDF_LAYOUT_TIMEOUT_MS;
    this.cropTimeoutMs = options.cropTimeoutMs ?? PDF_CROP_TIMEOUT_MS;
    this.fetchFn = options.fetchFn ?? fetch;
    this.onFailure = options.onFailure;
  }

  async layout(file: PdfFile, signal?: AbortSignal): Promise<PdfLayoutResult> {
    const body = await this.post(
      (init) => this.fetchFn(`${this.baseUrl}/docx/pdf-layout`, { method: 'POST', ...init }),
      file,
      { file_name: file.name },
      this.layoutTimeoutMs,
      signal,
    );
    if (!body.ok) return body;
    const parsed = layoutSchema.safeParse(body.json);
    if (!parsed.success) return this.fail('invalid response');
    const { page_count: pageCount, pages, truncated } = parsed.data;
    return { ok: true, pageCount, pages, truncated };
  }

  async crop(
    file: PdfFile,
    regions: readonly CropRegion[],
    signal?: AbortSignal,
  ): Promise<PdfCropResult> {
    if (regions.length > PDF_CROP_MAX_REGIONS) return this.fail('too many regions');
    const body = await this.post(
      (init) => this.fetchFn(`${this.baseUrl}/docx/pdf-crop`, { method: 'POST', ...init }),
      file,
      { file_name: file.name, regions, trim: true, format: PHOTO_FORMAT },
      this.cropTimeoutMs,
      signal,
    );
    if (!body.ok) return body;
    const parsed = cropsSchema.safeParse(body.json);
    if (!parsed.success) return this.fail('invalid response');
    const asked = new Set(regions.map((region) => region.id));
    const seen = new Set<string>();
    const crops: CropOutcome[] = [];
    let total = 0;
    for (const crop of parsed.data.crops) {
      // Чужой или повторный id - ответу не доверяем целиком, а не угадываем соответствие.
      if (!asked.has(crop.id) || seen.has(crop.id)) return this.fail('unexpected region id');
      seen.add(crop.id);
      if (crop.status === 'failed') {
        crops.push({ id: crop.id, status: 'failed', reason: crop.reason });
        continue;
      }
      if (crop.content_base64.length > PDF_CROP_MAX_BYTES * BASE64_RATIO) {
        return this.fail('crop over limit');
      }
      const bytes = new Uint8Array(Buffer.from(crop.content_base64, 'base64'));
      total += bytes.length;
      if (total > PDF_CROP_MAX_BYTES) return this.fail('crops over limit');
      if (!isPhoto(bytes)) {
        crops.push({ id: crop.id, status: 'failed', reason: 'not_image' });
        continue;
      }
      crops.push({
        id: crop.id,
        status: 'ok',
        bytes,
        width: crop.width,
        height: crop.height,
        dpi: crop.dpi,
      });
    }
    return { ok: true, crops };
  }

  private async post(
    send: (init: { body: FormData; signal: AbortSignal }) => Promise<Response>,
    file: PdfFile,
    params: Record<string, unknown>,
    timeoutMs: number,
    signal: AbortSignal | undefined,
  ): Promise<{ ok: true; json: unknown } | { ok: false; reason: string }> {
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    const guard =
      signal === undefined ? controller.signal : AbortSignal.any([controller.signal, signal]);
    try {
      const form = new FormData();
      form.append(FILE_FIELD, blobOf(file.bytes), file.name);
      form.append(PARAMS_FIELD, JSON.stringify(params));
      const response = await send({ body: form, signal: guard });
      if (response.status !== STATUS_OK) return this.fail(await rejectReasonOf(response));
      return { ok: true, json: await response.json() };
    } catch (error) {
      if (timedOut) return this.fail('timeout');
      if (signal?.aborted === true) return this.fail('cancelled');
      return this.fail(error instanceof Error ? `${error.name}: ${error.message}` : 'unknown');
    } finally {
      clearTimeout(timer);
    }
  }

  private fail(reason: string): { ok: false; reason: string } {
    try {
      this.onFailure?.(reason);
    } catch {
      // Журнал причины не должен ломать выдачу фото.
    }
    return { ok: false, reason };
  }
}

/** Причина отказа: код из `detail.error` (422), иначе статус. */
async function rejectReasonOf(response: Response): Promise<string> {
  if (response.status === STATUS_UNPROCESSABLE) {
    try {
      const parsed = errorSchema.safeParse(await response.json());
      if (parsed.success) return parsed.data.detail.error;
    } catch {
      // Тело не JSON: остаётся статус.
    }
  }
  return `status ${response.status}`;
}
