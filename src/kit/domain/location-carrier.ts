import type { SupplierLocation } from './supplier-card-extra';

/**
 * Колонка «Для перевозчика» листа «Адреса» (patch-148, раздел 7; решение связного 09.12.2026,
 * владелец: «не знаю как лучше»). Пять полей места, нужных транспортной компании, в анкете
 * записаны одной ячейкой с подписями: «График: …; Контакт: …; Въезд: …; Погрузка: …;
 * Примечание: …». Порядок частей фиксирован, пустые части не пишутся. В модели и в базе поля
 * остаются раздельными: склеивает и разбирает только этот модуль.
 */

/** Поля места в порядке частей ячейки. */
export const CARRIER_KEYS = ['schedule', 'contact', 'entry', 'loading', 'note'] as const;
export type CarrierKey = (typeof CARRIER_KEYS)[number];

/** Подписи частей ячейки. */
export const CARRIER_LABELS: Readonly<Record<CarrierKey, string>> = {
  schedule: 'График',
  contact: 'Контакт',
  entry: 'Въезд',
  loading: 'Погрузка',
  note: 'Примечание',
};

/** Части ячейки по полям места. */
export type CarrierParts = Partial<Record<CarrierKey, string | undefined>>;

const PART_SEPARATOR = '; ';
const LABEL_MARK = ': ';

const fold = (text: string): string => text.toLowerCase().replaceAll('ё', 'е');

/** Поле по подписи без учёта регистра и «ё»: сотрудник мог набрать подпись сам. */
function keyOfLabel(label: string): CarrierKey | undefined {
  return CARRIER_KEYS.find((key) => fold(CARRIER_LABELS[key]) === fold(label));
}

const LABEL_ALTERNATIVES = CARRIER_KEYS.map((key) => CARRIER_LABELS[key]).join('|');
/** Подпись в начале ячейки: «График:». «Графики:» или «Въезд со двора:» подписью не считаются. */
const LABEL_AT_START = new RegExp(`^(${LABEL_ALTERNATIVES})\\s*:`, 'iu');
/** Граница части: «; Подпись:». */
const LABEL_BOUNDARY = new RegExp(`;\\s*(${LABEL_ALTERNATIVES})\\s*:`, 'giu');

/** Склеить поля места в ячейку «Для перевозчика». Пустые части пропускаются. */
export function joinCarrier(parts: CarrierParts): string {
  return CARRIER_KEYS.flatMap((key) => {
    const value = parts[key]?.trim() ?? '';
    return value === '' ? [] : [`${CARRIER_LABELS[key]}${LABEL_MARK}${value}`];
  }).join(PART_SEPARATOR);
}

/**
 * Разобрать ячейку «Для перевозчика» обратно в поля. Ячейка должна начинаться с подписи; новая
 * часть начинается с «; Подпись:» только если подпись идёт в порядке ячейки дальше текущей,
 * иначе это текст значения (так «;» и «:» внутри значений не режут его). Ячейка без подписи в
 * начале целиком уходит в примечание. Текст не теряется ни в одном случае: отбрасываются только
 * подписи, разделители и пробелы по краям частей.
 */
export function parseCarrier(raw: string): CarrierParts {
  const text = raw.trim();
  if (text === '') return {};
  const head = LABEL_AT_START.exec(text);
  const first = head?.[1] === undefined ? undefined : keyOfLabel(head[1]);
  if (head === null || first === undefined) return { note: text };
  const parts: CarrierParts = {};
  let current: CarrierKey = first;
  let start = head[0].length;
  const put = (key: CarrierKey, end: number): void => {
    const value = text.slice(start, end).trim();
    if (value !== '') parts[key] = value;
  };
  for (const match of text.matchAll(LABEL_BOUNDARY)) {
    if (match.index < start) continue;
    const next = match[1] === undefined ? undefined : keyOfLabel(match[1]);
    if (next === undefined || CARRIER_KEYS.indexOf(next) <= CARRIER_KEYS.indexOf(current)) continue;
    put(current, match.index);
    current = next;
    start = match.index + match[0].length;
  }
  put(current, text.length);
  return parts;
}

/** Ячейка «Для перевозчика» места. */
export function locationCarrierText(item: SupplierLocation): string {
  return joinCarrier(item);
}

/**
 * Место с полями из ячейки «Для перевозчика»: ячейка заменяет все пять полей целиком, как
 * любая ячейка анкеты заменяет значение. Пустой текст стирает их.
 */
export function withCarrier(item: SupplierLocation, text: string): SupplierLocation {
  const next: SupplierLocation = { ...item };
  for (const key of CARRIER_KEYS) delete next[key];
  const parts = parseCarrier(text);
  for (const key of CARRIER_KEYS) {
    const value = parts[key];
    if (value !== undefined) next[key] = value;
  }
  return next;
}
