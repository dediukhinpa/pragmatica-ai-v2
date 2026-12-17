import { z } from 'zod';
import { defineTool } from '@business-ai/core';
import type { SiteExportDeps } from './deps';

/**
 * Имена файлов фото для сайта (решение владельца, этап 158): основное фото - `<артикул>`,
 * дальше `<артикул>-1`, `-2`, `-3`, затем расширение (по умолчанию .jpg). Нет артикула - то же
 * по короткому названию позиции (`тюбинг`, `тюбинг-1`). Артикул даёт только человек.
 */

/** Фото на позицию: основное и три дополнительных (колонки «Основное фото», «Допфото 1-3»). */
export const SITE_PHOTO_MAX = 4;
/** Расширение по умолчанию. */
export const SITE_PHOTO_DEFAULT_EXTENSION = 'jpg';
/** Предел длины основы имени файла. */
export const SITE_PHOTO_BASE_MAX_CHARS = 60;
/** Предел позиций за один вызов (с запасом над 300 позиций в задаче). */
const PHOTO_ITEMS_MAX = 300;
/** Предел длины расширения. */
const EXTENSION_MAX_CHARS = 5;
/** Названия слотов фото как в шапке шаблона. */
export const SITE_PHOTO_SLOTS = ['Основное фото', 'Допфото 1', 'Допфото 2', 'Допфото 3'] as const;

// eslint-disable-next-line no-control-regex
const FORBIDDEN = /[\u0000-\u001F\u007F<>:"|?*\\/]/g;

/** Основа имени файла: без запрещённых знаков и пробелов, не длиннее предела. */
export function sanitizePhotoBase(raw: string): string {
  const cleaned = raw
    .replace(FORBIDDEN, ' ')
    .trim()
    .replace(/\s+/g, '_')
    .replace(/^[._-]+|[._-]+$/g, '');
  return cleaned.slice(0, SITE_PHOTO_BASE_MAX_CHARS);
}

/** Расширение без точки, строчными; странное заменяется расширением по умолчанию. */
export function sanitizeExtension(raw: string | undefined): string {
  const ext = (raw ?? '').replace(/^\./, '').toLowerCase();
  return /^[a-z0-9]{1,5}$/.test(ext) && ext.length <= EXTENSION_MAX_CHARS
    ? ext
    : SITE_PHOTO_DEFAULT_EXTENSION;
}

/** Длины штрихкодов: EAN-8, UPC-A, EAN-13, GTIN-14. */
const BARCODE_LENGTHS: ReadonlySet<number> = new Set([8, 12, 13, 14]);
/** Вес цифры контрольной суммы GS1 через одну, считая справа от контрольной цифры. */
const GS1_WEIGHT_ODD = 3;
const DECIMAL = 10;

/** Штрихкод: только цифры (без дефисов и пробелов), длина 8/12/13/14, контрольная цифра GS1. */
function isBarcode(raw: string): boolean {
  if (!/^\d+$/.test(raw) || !BARCODE_LENGTHS.has(raw.length)) return false;
  const digits = [...raw].map(Number);
  const check = digits.pop() ?? 0;
  const sum = digits
    .reverse()
    .reduce((total, digit, index) => total + digit * (index % 2 === 0 ? GS1_WEIGHT_ODD : 1), 0);
  return (DECIMAL - (sum % DECIMAL)) % DECIMAL === check;
}

/**
 * Основа имени файла по артикулу или `undefined`: артикул пуст или не годится для имени файла
 * либо это штрихкод (тогда имя берётся по названию). Пробелы перед проверкой убираются
 * («4 610 093 055 793»), дефисы нет: в штрихкоде их нет, значит «104-10100» - артикул.
 */
export function articleBaseOf(sku: string | undefined): string | undefined {
  const raw = (sku ?? '').trim();
  if (raw === '' || isBarcode(raw.replace(/\s+/g, ''))) return undefined;
  const base = sanitizePhotoBase(raw);
  return base === '' ? undefined : base;
}

/** Имя файла слота: основное фото - основа, дальше `основа-1`, `основа-2`. */
export function slotFileName(base: string, slotIndex: number, extension: string): string {
  return `${base}${slotIndex === 0 ? '' : `-${slotIndex}`}.${extension}`;
}

const itemSchema = z.object({
  /** Артикул, который назвал человек. Не угадывай его. */
  sku: z.string().optional(),
  /** Короткое название позиции для имени, когда артикула нет (одно-два слова). */
  shortName: z.string().optional(),
  /** Сколько фото у позиции (1-4); по умолчанию 1. */
  photoCount: z.number().int().min(1).max(SITE_PHOTO_MAX).default(1),
  /** Расширение для этой позиции, например png; по умолчанию jpg. */
  extension: z.string().optional(),
});

const inputSchema = z.object({
  items: z.array(itemSchema).min(1).max(PHOTO_ITEMS_MAX),
});

const outputItemSchema = z.object({
  index: z.number().int(),
  status: z.enum(['ok', 'no_name']),
  /** Откуда основа имени: артикул или название. */
  basedOn: z.enum(['sku', 'short_name']).optional(),
  /** Имена файлов по слотам: основное, допфото 1, 2, 3. */
  photos: z.array(z.object({ slot: z.string(), fileName: z.string() })),
  /** Основа совпала с другой позицией, добавлен суффикс _N. */
  deduplicated: z.boolean().optional(),
});

const outputSchema = z.object({
  items: z.array(outputItemSchema),
});

type PhotoItemInput = z.infer<typeof itemSchema>;
type PhotoItemOutput = z.infer<typeof outputItemSchema>;

/**
 * Имена фото для списка позиций. Повторяющаяся основа у разных позиций получает суффикс
 * `_2`, `_3`, чтобы файлы не затирали друг друга в одной папке.
 */
export function namePhotos(items: readonly PhotoItemInput[]): PhotoItemOutput[] {
  const used = new Map<string, number>();
  return items.map((item, position): PhotoItemOutput => {
    const sku = sanitizePhotoBase(item.sku ?? '');
    const short = sanitizePhotoBase(item.shortName ?? '');
    const base = sku !== '' ? sku : short;
    const index = position + 1;
    if (base === '') return { index, status: 'no_name', photos: [] };
    const seen = used.get(base.toLowerCase()) ?? 0;
    used.set(base.toLowerCase(), seen + 1);
    const unique = seen === 0 ? base : `${base}_${seen + 1}`;
    const ext = sanitizeExtension(item.extension);
    const photos = SITE_PHOTO_SLOTS.slice(0, item.photoCount).map((slot, slotIndex) => ({
      slot,
      fileName: slotFileName(unique, slotIndex, ext),
    }));
    return {
      index,
      status: 'ok',
      basedOn: sku !== '' ? 'sku' : 'short_name',
      photos,
      ...(seen === 0 ? {} : { deduplicated: true }),
    };
  });
}

/** Имена файлов фото по артикулу или короткому названию. */
export const nameSitePhotos = defineTool<
  z.infer<typeof inputSchema>,
  z.infer<typeof outputSchema>,
  SiteExportDeps
>({
  name: 'nameSitePhotos',
  description:
    'Имена файлов фото для сайта по позициям (items): основное фото - артикул, дальше ' +
    'артикул-1, артикул-2, артикул-3 и расширение (по умолчанию .jpg). Нет артикула - те же ' +
    'имена по короткому названию позиции (shortName: «тюбинг», «тюбинг-1»). Артикул даёт ' +
    'только человек: не придумывай его, без артикула передай только shortName. Имена идут в ' +
    'ячейки колонок «Основное фото» и «Допфото 1-3» через fillTemplateRows (слот совпадает ' +
    'с названием колонки). Сами файлы фото этот инструмент не переименовывает и не отправляет.',
  inputSchema,
  outputSchema,
  async execute(input) {
    return { items: namePhotos(input.items) };
  },
});
