import { normalizeProductName } from './price-diff';
import type { PriceSourceState } from './models';
import { priceSourceRank } from './product-search';

/**
 * Свежая цена позиции (этап 161). Раньше из истории прайсов поставщика брался минимум по цене,
 * и старая дешёвая строка вытесняла актуальную. Теперь по каждой позиции каждого поставщика
 * берётся строка самого свежего прайса, а цена, лестница тиражей, диапазон и НДС остаются из
 * этой же строки. Здесь только чистые функции.
 */

/** Через сколько месяцев цена считается устаревшей: «прайс старше года». */
export const STALE_PRICE_MONTHS = 12;

/** Пометка устаревшей цены в строке шорт-листа. */
export const STALE_PRICE_NOTE = 'прайс старше года';

const DATE_PART_PAD = 2;

/** Минимум полей строки прайса, нужных для выбора свежей. */
export interface DatedPriceRow {
  supplierId: string;
  productName: string;
  sku?: string | undefined;
  currency: string;
  /** Дата прайса (`price_date`), ISO. */
  date: string;
  /** Момент записи строки (`created_at`), ISO; решает спор строк с одной датой прайса. */
  createdAt?: string | undefined;
  /** Файл прайса: по нему отличается диск от почты (приоритет этапа 150). */
  sourceFile?: string | undefined;
}

/** Метка времени строки; нечитаемая дата считается самой старой. */
function stamp(value: string | undefined): number {
  if (value === undefined) return Number.NEGATIVE_INFINITY;
  const time = Date.parse(value);
  return Number.isNaN(time) ? Number.NEGATIVE_INFINITY : time;
}

/** Ключ позиции поставщика: одна позиция в одной валюте, с учётом артикула. */
export function priceLineKey(row: DatedPriceRow): string {
  const name = normalizeProductName(row.productName);
  return [row.supplierId, row.currency, name, (row.sku ?? '').trim().toLowerCase()].join('\u0000');
}

/**
 * Строка `candidate` строго свежее `current`: по дате прайса; при равной дате цена с диска
 * остаётся выше почтовой (этап 150), затем более поздняя запись (`created_at`).
 */
export function isFresherPrice(candidate: DatedPriceRow, current: DatedPriceRow): boolean {
  const byDate = stamp(candidate.date) - stamp(current.date);
  if (byDate !== 0 && !Number.isNaN(byDate)) return byDate > 0;
  const byOrigin = priceSourceRank(candidate.sourceFile) - priceSourceRank(current.sourceFile);
  if (byOrigin !== 0) return byOrigin < 0;
  return stamp(candidate.createdAt) > stamp(current.createdAt);
}

/**
 * Оставить по каждой позиции каждого поставщика одну строку - самую свежую. Порядок результата
 * - порядок первых вхождений позиций; при полном равенстве остаётся строка, стоящая раньше во
 * входе (выдача уже упорядочена: диск выше почты, затем цена).
 */
export function latestPerLine<T>(rows: readonly T[], rowOf: (value: T) => DatedPriceRow): T[] {
  const latest = new Map<string, T>();
  for (const value of rows) {
    const key = priceLineKey(rowOf(value));
    const current = latest.get(key);
    if (current === undefined || isFresherPrice(rowOf(value), rowOf(current))) {
      latest.set(key, value);
    }
  }
  return [...latest.values()];
}

/** Дата прайса для показа: ДД.ММ.ГГГГ (по UTC, как хранится в базе); нечитаемая - пусто. */
export function formatPriceDate(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  const pad = (n: number): string => String(n).padStart(DATE_PART_PAD, '0');
  return `${pad(date.getUTCDate())}.${pad(date.getUTCMonth() + 1)}.${date.getUTCFullYear()}`;
}

/** Цена старше порога `STALE_PRICE_MONTHS` месяцев на момент `now`. */
export function isStalePrice(iso: string, now: Date): boolean {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return false;
  const limit = new Date(now.getTime());
  limit.setUTCMonth(limit.getUTCMonth() - STALE_PRICE_MONTHS);
  return date.getTime() < limit.getTime();
}

/**
 * Пометки прайса, файла которого нет на диске (решение владельца 19.12, D9). Текст и состояние -
 * в одном месте: код ставит пометку у цены в шорт-листе, Excel и ответе о ценах, модель её не
 * пересказывает и не теряет. Внутренняя: поставщику и клиенту она не уходит.
 */
export const PRICE_SOURCE_DELETED_NOTE =
  'файл прайса удалён с диска К, поэтому уточните цену у поставщика';
export const PRICE_SOURCE_ARCHIVED_NOTE =
  'прайс перенесён в архив, поэтому уточните цену у поставщика';
export const PRICE_SOURCE_NOTES: Readonly<Record<PriceSourceState, string>> = {
  deleted: PRICE_SOURCE_DELETED_NOTE,
  archived: PRICE_SOURCE_ARCHIVED_NOTE,
};

/** Пометка по состоянию источника; `undefined` - файл на месте. */
export function priceSourceNote(state: PriceSourceState | undefined): string | undefined {
  return state === undefined ? undefined : PRICE_SOURCE_NOTES[state];
}

/** Худшее состояние источника среди цен: «удалён» важнее «в архиве»; нет - у всех на месте. */
export function worstSourceState(
  states: Iterable<PriceSourceState | undefined>,
): PriceSourceState | undefined {
  let worst: PriceSourceState | undefined;
  for (const state of states) {
    if (state === 'deleted') return 'deleted';
    if (state === 'archived') worst = 'archived';
  }
  return worst;
}

/** Пометки источника, найденные в тексте (по константам). */
export function sourceNotesIn(text: string): string[] {
  return Object.values(PRICE_SOURCE_NOTES).filter((note) => text.includes(note));
}

/** Текст без пометок источника: вместе с разделителем перед ними («, » или «: »). */
export function withoutSourceNotes(text: string): string {
  return Object.values(PRICE_SOURCE_NOTES).reduce(
    (out, note) => out.replaceAll(`, ${note}`, '').replaceAll(`: ${note}`, '').replaceAll(note, ''),
    text,
  );
}

/**
 * Обрезать текст по пределу знаков, не теряя пометку источника: пометка остаётся целиком, режется
 * только остальное.
 */
export function cutKeepingSourceNotes(
  text: string,
  limit: number,
  cut: (value: string, limit: number) => string,
): string {
  const notes = sourceNotesIn(text);
  if (notes.length === 0) return cut(text, limit);
  const tail = notes.map((note) => `, ${note}`).join('');
  const head = withoutSourceNotes(text).replace(/[.,;:\s]+$/u, '');
  return `${cut(head, Math.max(1, limit - Array.from(tail).length))}${tail}`;
}

/**
 * Пометки для строки шорт-листа: «прайс от 31.03.2025», при давности больше года «прайс старше
 * года» и, если файла нет на диске, пометка источника (всегда последняя).
 */
export function priceDateNotes(
  iso: string | undefined,
  stale: boolean,
  sourceState?: PriceSourceState | undefined,
): string[] {
  const text = iso === undefined ? '' : formatPriceDate(iso);
  const notes = text === '' ? [] : [`прайс от ${text}`];
  const dated = stale && text !== '' ? [...notes, STALE_PRICE_NOTE] : notes;
  const source = priceSourceNote(sourceState);
  return source === undefined ? dated : [...dated, source];
}
