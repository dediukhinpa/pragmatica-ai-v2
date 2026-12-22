import type { SupplierCardFields } from './agents/suppliers/card-fields';
import {
  CATEGORIES_FIELD_LABEL,
  type SupplierCard,
  type SupplierContact,
} from './kit/domain/supplier-card';

/**
 * D28 (R28): что меняет ждущая правка карточки, по-русски: поле, было, стало. Берётся только то,
 * что правка назвала; поля, скрытые от сотрудника (вид поставщика, руководитель, скидка для
 * агентства, город производства, бренды, регионы), не показываются. Ничего не пишется в журнал.
 */

/** Одно изменение: подпись поля как в карточке, прежнее и новое значение. */
export interface EditChange {
  label: string;
  was: string;
  now: string;
}

/** Значение, которого в карточке нет. */
const NO_VALUE = 'нет';
/** Самое длинное значение в строке выбора (знаки): длинное сокращается. */
const VALUE_MAX_CHARS = 80;

const short = (text: string): string =>
  Array.from(text).length <= VALUE_MAX_CHARS
    ? text
    : `${Array.from(text).slice(0, VALUE_MAX_CHARS).join('')}…`;

/** Простые поля карточки: ключ правки, подпись и откуда взять прежнее значение. */
const PLAIN_FIELDS: ReadonlyArray<
  readonly [keyof SupplierCardFields, string, (card: SupplierCard) => string | undefined]
> = [
  ['name', 'Название', (card) => card.name],
  ['inn', 'ИНН', (card) => card.inn],
  ['website', 'Сайт', (card) => card.website],
  ['address', 'Адрес склада и производства', (card) => card.address],
  ['strengths', 'Сильные стороны', (card) => card.strengths],
  ['weaknesses', 'Слабые стороны', (card) => card.weaknesses],
  ['kpp', 'Реквизит: КПП', (card) => card.kpp],
  ['ogrn', 'Реквизит: ОГРН', (card) => card.ogrn],
  ['legalAddress', 'Реквизит: юридический адрес', (card) => card.legalAddress],
  ['bankName', 'Реквизит: банк', (card) => card.bankName],
  ['bik', 'Реквизит: БИК', (card) => card.bik],
  ['settlementAccount', 'Реквизит: расчётный счёт', (card) => card.settlementAccount],
  ['correspondentAccount', 'Реквизит: корр. счёт', (card) => card.correspondentAccount],
];

/** Условия: ключ, подпись. */
const TERM_LABELS = [
  ['payment', 'Оплата'],
  ['delivery', 'Доставка'],
  ['minBatch', 'Минимальная партия'],
  ['leadTime', 'Срок'],
  ['discounts', 'Скидки'],
] as const;

const normal = (text: string | undefined): string => (text ?? '').trim().toLowerCase();

/** Контакт карточки, к которому относится контакт правки: по почте, иначе по ФИО. */
function matchedContact(
  existing: readonly SupplierContact[],
  incoming: { email?: string | undefined; fullName?: string | undefined },
): SupplierContact | undefined {
  const email = normal(incoming.email);
  const name = normal(incoming.fullName);
  return (
    (email === '' ? undefined : existing.find((item) => normal(item.email) === email)) ??
    (name === '' ? undefined : existing.find((item) => normal(item.fullName) === name))
  );
}

/** Подпись контакта: ФИО, иначе почта; без обоих - пусто. */
const whoOf = (
  contact: { fullName?: string | undefined; email?: string | undefined } | undefined,
): string => contact?.fullName ?? contact?.email ?? '';

/** Контактные поля правки: ключ, подпись. */
const CONTACT_LABELS = [
  ['phone', 'телефон'],
  ['email', 'почта'],
  ['fullName', 'контакт'],
  ['position', 'должность'],
] as const;

/**
 * Изменения правки относительно карточки базы. Пусто - правка ничего видимого не меняет (поля
 * вне перечня: такая правка показывается строкой «прочие поля карточки»).
 */
export function editChanges(card: SupplierCard, fields: SupplierCardFields): EditChange[] {
  const out: EditChange[] = [];
  const add = (label: string, was: string | undefined, now: string): void => {
    const before = was === undefined || was === '' ? NO_VALUE : was;
    out.push({ label, was: short(before), now: short(now) });
  };
  for (const [key, label, read] of PLAIN_FIELDS) {
    const value = fields[key];
    if (typeof value === 'string') add(label, read(card), value);
  }
  if (fields.defectRatePercent !== undefined) {
    const was = card.defectRatePercent === undefined ? undefined : `${card.defectRatePercent}%`;
    add('Процент брака', was, `${fields.defectRatePercent}%`);
  }
  for (const [key, label] of TERM_LABELS) {
    const value = fields.terms?.[key];
    if (value !== undefined) add(label, card.terms[key], value);
  }
  if (fields.categories !== undefined && fields.categories.length > 0) {
    add(CATEGORIES_FIELD_LABEL, card.supplies.categories.join(', '), [
      ...card.supplies.categories,
      ...fields.categories.filter((item) => !card.supplies.categories.includes(item)),
    ].join(', '));
  }
  for (const incoming of fields.contacts ?? []) {
    const existing = matchedContact(card.contacts, incoming);
    const who = whoOf(existing ?? incoming);
    for (const [key, label] of CONTACT_LABELS) {
      const value = incoming[key];
      if (value === undefined) continue;
      const suffix = who === '' || key === 'fullName' ? '' : ` (${who})`;
      add(`${label}${suffix}`, existing?.[key], value);
    }
  }
  if (fields.note !== undefined) add('Заметка', undefined, fields.note);
  return out;
}

/** Правка меняет те же поля (по подписи), что и другая: «обе» их записать не может. */
export function sharedLabels(a: readonly EditChange[], b: readonly EditChange[]): string[] {
  const left = new Set(a.map((item) => item.label));
  return b.filter((item) => left.has(item.label)).map((item) => item.label);
}

/** Строка правки для выбора: «поле: было -> стало; поле: было -> стало». */
export function changesText(changes: readonly EditChange[]): string {
  if (changes.length === 0) return 'прочие поля карточки';
  return changes.map((item) => `${item.label}: ${item.was} -> ${item.now}`).join('; ');
}
