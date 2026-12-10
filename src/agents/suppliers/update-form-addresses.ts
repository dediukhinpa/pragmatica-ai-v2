import { LOCATION_KIND_LABELS, type SupplierLocation } from '../../kit/domain/supplier-card-extra';
import { CARRIER_LABELS, joinCarrier, withCarrier } from '../../kit/domain/location-carrier';
import type { FormRecordCells, FormRecordColumn } from './update-form-layout';
import type { FormRecordChange } from './update-form-schema';

/**
 * Лист «Адреса» анкеты в четыре колонки (patch-148, раздел 7): вид места, город, адрес и «Для
 * перевозчика» - график, контакт на месте, въезд, погрузка и примечание одной ячейкой с
 * подписями (`location-carrier.ts`). Анкеты, выданные раньше, с восемью колонками принимаются:
 * колонки узнаются по заголовкам, значения склеиваются тем же правилом, коды записей переводятся
 * в новые. Модуль не зависит от раскладки анкеты во время выполнения: раскладка берёт из него
 * колонки листа.
 */

/** Ключ колонки «Для перевозчика». */
export const FORM_CARRIER_KEY = 'carrier';

const NARROW = 18;
const WIDE = 40;
const WIDEST = 60;

const HINT_PLACE_KIND = `${Object.values(LOCATION_KIND_LABELS).join(', ')}: одно значение.`;
const HINT_CARRIER =
  `${Object.values(CARRIER_LABELS).map((label) => `${label}: …`).join('; ')}. ` +
  'Подписи и порядок - как здесь, ненужные части не пишите. Текст без подписей запишется ' +
  'примечанием.';

/** Колонки листа «Адреса». */
export const FORM_LOCATION_COLUMNS: readonly FormRecordColumn[] = [
  { key: 'kind', header: 'Вид места', hint: HINT_PLACE_KIND, width: NARROW },
  { key: 'city', header: 'Город', hint: 'Город.', width: NARROW },
  { key: 'address', header: 'Адрес', hint: 'Улица, дом, корпус.', width: WIDE },
  {
    key: FORM_CARRIER_KEY,
    header: 'Для перевозчика',
    hint: HINT_CARRIER,
    width: WIDEST,
    optional: true,
  },
];

/**
 * Колонки листа «Адреса» анкет до patch-148 (ключ - поле места). «Вид места» и «Город» те же,
 * что сейчас.
 */
export const LEGACY_LOCATION_COLUMNS: ReadonlyArray<readonly [key: string, header: string]> = [
  ['address', 'Адрес места'],
  ['schedule', 'График работы'],
  ['contact', 'Контакт на месте'],
  ['entry', 'Въезд'],
  ['loading', 'Погрузка'],
  ['note', 'Примечание к адресу'],
];

/** Поля места: в прежней анкете - отдельные колонки, теперь - в «Для перевозчика». */
const LEGACY_CARRIER_KEYS = ['schedule', 'contact', 'entry', 'loading', 'note'] as const;

/** Ячейки места на листе (до сжатия пустых). */
export function locationFormCells(item: SupplierLocation): FormRecordCells {
  return {
    kind: LOCATION_KIND_LABELS[item.kind],
    city: item.city ?? '',
    address: item.address ?? '',
    [FORM_CARRIER_KEY]: joinCarrier(item),
  };
}

/** Ячейки места в раскладке анкет до patch-148: по ним считались коды выданных записей. */
export function legacyLocationCells(item: SupplierLocation): FormRecordCells {
  return {
    kind: LOCATION_KIND_LABELS[item.kind],
    city: item.city ?? '',
    address: item.address ?? '',
    schedule: item.schedule ?? '',
    contact: item.contact ?? '',
    entry: item.entry ?? '',
    loading: item.loading ?? '',
    note: item.note ?? '',
  };
}

/**
 * Строка прежней анкеты в новых ячейках: отдельные колонки склеиваются в «Для перевозчика» тем
 * же правилом, что выгрузка. Если в строке есть и новая колонка, она главнее.
 */
export function foldLegacyLocationCells(values: FormRecordCells): FormRecordCells {
  const result: FormRecordCells = {};
  const parts: Partial<Record<(typeof LEGACY_CARRIER_KEYS)[number], string>> = {};
  for (const [key, text] of Object.entries(values)) {
    const legacy = LEGACY_CARRIER_KEYS.find((item) => item === key);
    if (legacy === undefined) result[key] = text;
    else parts[legacy] = text;
  }
  const joined = joinCarrier(parts);
  if (result[FORM_CARRIER_KEY] === undefined && joined !== '') result[FORM_CARRIER_KEY] = joined;
  return result;
}

/**
 * Коды записей прежней анкеты -> коды тех же мест сейчас. Код - отпечаток ячеек; у прежней
 * анкеты ячеек было восемь, поэтому без перевода каждая её строка выглядела бы как запись,
 * изменённая после выдачи. Перевод по номеру места: `codesOf` нумерует повторы так же.
 */
export function translateLegacyLocationCodes(
  current: readonly SupplierLocation[],
  changes: readonly FormRecordChange[],
  codesOf: (records: readonly FormRecordCells[]) => string[],
): FormRecordChange[] {
  const fresh = codesOf(current.map(locationFormCells));
  const legacy = codesOf(current.map(legacyLocationCells));
  return changes.map((change) => {
    if (change.code === undefined || fresh.includes(change.code)) return change;
    const code = fresh[legacy.indexOf(change.code)];
    return code === undefined ? change : { ...change, code };
  });
}

/** Ячейка «Для перевозчика» места: заменяет пять полей целиком. */
export function setLocationCarrier(source: SupplierLocation, text: string): SupplierLocation {
  return withCarrier(source, text);
}
