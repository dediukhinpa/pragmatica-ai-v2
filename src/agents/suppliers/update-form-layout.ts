import {
  CONTACT_ROLE_LABELS,
  type SupplierCard,
  type SupplierContact,
} from '../../kit/domain/supplier-card';
import {
  LOCATION_KIND_LABELS,
  LOCATION_TEXT_KEYS,
  OFFERING_KIND_LABELS,
  OFFERING_TEXT_KEYS,
  type SupplierLocation,
  type SupplierOffering,
} from '../../kit/domain/supplier-card-extra';
import { stableHash } from '@business-ai/core';
import { cardCellValue } from './card-cells';
import { supplierTypeUnknown } from './card-follow-ups';
import {
  HIDDEN_SUPPLIER_COLUMN_KEYS,
  SUPPLIER_FILE_COLUMNS,
  normalizeHeader,
  type SupplierColumnKey,
  type SupplierTemplateColumn,
} from './supplier-template';

/**
 * Раскладка анкеты обновления: листы, колонки, тексты ячеек и отпечатки исходных значений.
 * Общая для сборки файла, разбора и расчёта изменений: тексты и отпечатки обязаны совпадать.
 */

/** Слово, которым сотрудник стирает значение: пустая ячейка ничего не меняет. */
export const FORM_ERASE_WORD = 'удалить';
/** Ответ «да» в колонке «Удалить строку». */
export const FORM_YES_WORD = 'да';

export const FORM_ID_HEADER = 'ID карточки (не менять)';
export const FORM_CONTROL_HEADER = 'Контроль (не менять)';
export const FORM_CODE_HEADER = 'Код записи (не менять)';
/**
 * Колонка удаления на листах записей (patch-147, решение владельца 09.12: название подсказывает,
 * что писать). Прежнее название из анкет .9 при загрузке по-прежнему принимается.
 */
export const FORM_REMOVE_HEADER = 'Удалить строку (впишите «да»)';
/** Название колонки удаления в анкетах, выданных до patch-147. */
export const FORM_REMOVE_HEADER_LEGACY = 'Удалить запись';
/** Название поставщика на листах записей: подсказка сотруднику, при загрузке не читается. */
export const FORM_SUPPLIER_HEADER = 'Поставщик';
export const FORM_CARDS_SHEET = 'Карточки';
/**
 * Пометка строк-примеров листа «Как заполнить» (patch-141). Строка с ней в колонке id при загрузке
 * пропускается молча: так пример, скопированный на лист с карточками, ничего не меняет.
 */
export const FORM_EXAMPLE_MARK = 'пример, не заполнять';

const ITEM_SEPARATOR = '; ';
/** Числовая ячейка Excel с хвостом `.0`: то же правило, что у загрузки шаблона. */
const TRAILING_ZERO = /^(\d+)\.0+$/;
/** Переводы строк, которые сервис разбора сводит к одному виду. */
const LINE_BREAKS = /<br>|[\v\f\u001c-\u001e\u0085\u2028\u2029]/g;
/** Знаки, которых не бывает в XML: файл с ними не откроется. */
// eslint-disable-next-line no-control-regex
const NOT_XML = /[\u0000-\u0008\u000e-\u001f\ufffe\uffff]/g;
/** Короткий отпечаток: в скрытой ячейке их десятки, полный хэш раздул бы файл. */
const SHORT_HASH_LENGTH = 8;

/**
 * Текст ячейки в том виде, в каком он вернётся после Excel и сервиса разбора. Без этого любая
 * разница в переводах строк выглядела бы как правка сотрудника.
 */
export function normalizeFormText(raw: string): string {
  return raw
    .replaceAll('\r', '')
    .replace(LINE_BREAKS, '\n')
    .replace(NOT_XML, '')
    .trim()
    .replace(TRAILING_ZERO, '$1');
}

/** Отпечаток текста ячейки: по нему видно, менял ли её сотрудник. */
export function formHash(text: string): string {
  return stableHash(normalizeFormText(text)).slice(-SHORT_HASH_LENGTH);
}

/** Колонки контактов шаблона: в анкете контакты на своём листе, их может быть несколько. */
export const FORM_CONTACT_COLUMN_KEYS = [
  'contactName',
  'contactPosition',
  'phone',
  'email',
  'messenger',
  'contactRoles',
] as const satisfies readonly SupplierColumnKey[];
type FormContactColumnKey = (typeof FORM_CONTACT_COLUMN_KEYS)[number];

/** Колонка основного листа анкеты. */
export type FormCardKey = Exclude<SupplierColumnKey, FormContactColumnKey>;

function isCardKey(key: SupplierColumnKey): key is FormCardKey {
  return !FORM_CONTACT_COLUMN_KEYS.some((item) => item === key);
}

/** Заголовок колонки основного листа: заметка только добавляется, поэтому названа новой. */
export function formCardHeader(column: SupplierTemplateColumn): string {
  return column.key === 'note' ? 'Новая заметка' : column.header.replace('*', '');
}

export interface FormCardColumn {
  key: FormCardKey;
  header: string;
  hint: string;
}

/**
 * Колонки основного листа анкеты .9 (patch-141/142, решение 7), которых в анкете больше нет:
 * решение 7 отменено владельцем 09.12 (patch-147), поля, скрытые 08.12, снова скрыты, как в
 * шаблоне (HIDDEN_SUPPLIER_COLUMN_KEYS). Данные в базе остаются. По этому списку загрузка старой
 * анкеты называет лишние колонки и не пишет их значения. Мессенджер и основной контакт были
 * колонками листа «Контакты» (`FORM_RETIRED_RECORD_HEADERS`).
 */
export const FORM_RETIRED_CARD_KEYS = [
  'supplierKinds',
  'agencyDiscount',
  'brands',
  'regions',
  'productionCity',
  'exclusivity',
  'analytics',
] as const satisfies readonly SupplierColumnKey[];

function isFormColumn(key: SupplierColumnKey): boolean {
  return !HIDDEN_SUPPLIER_COLUMN_KEYS.includes(key);
}

/** Все колонки основного листа в порядке шаблона. */
export const FORM_CARD_COLUMNS: readonly FormCardColumn[] = SUPPLIER_FILE_COLUMNS.flatMap(
  (column) =>
    isCardKey(column.key) && isFormColumn(column.key)
      ? [{ key: column.key, header: formCardHeader(column), hint: column.hint }]
      : [],
);

/** Заголовки этих колонок в анкете .9 - так их писал `formCardHeader`. */
export const FORM_RETIRED_CARD_HEADERS: readonly string[] = SUPPLIER_FILE_COLUMNS.filter(
  (column) => FORM_RETIRED_CARD_KEYS.some((key) => key === column.key),
).map(formCardHeader);

/** Колонки листа «Контакты» анкеты .9, которых больше нет: значения из них не пишутся. */
export const FORM_RETIRED_CONTACT_HEADERS: readonly string[] = ['Мессенджер', 'Основной контакт'];

/**
 * Примеры значений для листа «Как заполнить» там, где пример шаблона пуст или не годится
 * (название шаблона просит удалить строку, бренды - настоящие марки). Реквизиты вымышленные, но
 * с верными контрольными суммами: пример должен проходить ту же проверку, что значение сотрудника.
 */
const FORM_EXAMPLE_OVERRIDES: Partial<Record<FormCardKey, string>> = {
  name: 'ООО «Ромашка»',
  brands: 'Ромашка Про; Василёк',
  status: 'действующий',
  kpp: '123401001',
  ogrn: '1021234567892',
  legalAddress: 'г. Казань, ул. Примерная, д. 1',
  bankName: 'АО «Банк Пример»',
  bik: '044500001',
  settlementAccount: '40702810000000000005',
  correspondentAccount: '30101810000000000004',
};

/** Пример правильно заполненной ячейки основного листа. */
export function formCardExample(key: FormCardKey): string {
  const column = SUPPLIER_FILE_COLUMNS.find((item) => item.key === key);
  return FORM_EXAMPLE_OVERRIDES[key] ?? column?.example ?? '';
}

/**
 * Поля правки карточки (вход `supplierCardFieldsSchema`, вложенные - через точку), у которых в
 * анкете нет своей колонки, и почему. Остальные поля анкета обязана править: тест полноты
 * сверяет вход правки с колонками анкеты и этим списком, новое поле без колонки и без причины
 * здесь - красный тест.
 */
/** Почему в анкете нет полей, скрытых 08.12. */
const HIDDEN_0812_REASON =
  'скрыто 08.12: решение 7 patch-141 отменено владельцем 09.12 (patch-147); данные в базе ' +
  'остаются, поиск по брендам и регионам - как прежде.';

export const FORM_EXCLUDED_FIELDS: Readonly<Record<string, string>> = {
  supplierKinds: HIDDEN_0812_REASON,
  analytics: HIDDEN_0812_REASON,
  brands: HIDDEN_0812_REASON,
  regions: HIDDEN_0812_REASON,
  productionCity: HIDDEN_0812_REASON,
  agencyDiscountPercent: HIDDEN_0812_REASON,
  exclusivity: HIDDEN_0812_REASON,
  'contacts.messenger': HIDDEN_0812_REASON,
  'contacts.isPrimary':
    'основного ставит система (patch-147): ответственный за работу с Прагматикой, иначе ' +
    'первый; помеченного не меняет.',
  status: 'тот же тип, что statuses: колонка «Тип поставщика» записывает набор типов.',
  turnoverRub: 'та же колонка «Оборот по годам, руб.»: одна сумма без года.',
  directorName:
    'отдельной колонки нет (решение 17): руководитель - контакт с ролью «генеральный директор» ' +
    'на листе «Контакты»; руководитель из реквизитов без такого контакта выводится там же ' +
    'заготовкой с этой ролью (`directorFieldContact`).',
  'materials.title':
    'название файла: анкета правит ссылки, названия прежних ссылок сохраняются.',
  clear: 'операция правки: в анкете значение стирает слово «удалить» в ячейке.',
  removeContacts: 'операция правки: в анкете - «да» в колонке «Удалить строку».',
  removeLocations: 'операция правки: в анкете - «да» в колонке «Удалить строку».',
  removeOfferings: 'операция правки: в анкете - «да» в колонке «Удалить строку».',
  removeCategories: 'операция правки: в анкете список в ячейке заменяется целиком.',
  removeBrands: 'операция правки; бренды в анкете не показываются (patch-147).',
  removeRegions: 'операция правки; регионы в анкете не показываются (patch-147).',
};

/**
 * Текст ячейки основного листа. Тип, который никто не называл, показывается пустым: в карточке
 * стоит значение по умолчанию, и заполненная ячейка скрыла бы, что тип нужно уточнить. Заметки
 * только добавляются, поэтому прежние в анкету не выводятся.
 */
export function formCardText(card: SupplierCard, key: FormCardKey): string {
  if (key === 'note') return '';
  if (key === 'status' && supplierTypeUnknown(card)) return '';
  const value = cardCellValue(card, key);
  return value === null ? '' : normalizeFormText(String(value));
}

/** Лист записей: у поставщика их несколько, каждая в своей строке. */
export const FORM_RECORD_SHEETS = ['contacts', 'locations', 'offerings'] as const;
export type FormRecordSheet = (typeof FORM_RECORD_SHEETS)[number];

/** Тексты ячеек одной записи по ключам колонок. */
export type FormRecordCells = Record<string, string>;

export interface FormRecordColumn {
  key: string;
  header: string;
  hint: string;
  width: number;
  /** Пустую ячейку не выделять: заполнять её необязательно. */
  optional?: boolean;
}

export interface FormRecordLayout {
  sheet: FormRecordSheet;
  /** Название листа. Лист узнаётся не по нему, а по колонке-признаку. */
  title: string;
  /** Колонка, которая есть только на этом листе. */
  markerKey: string;
  /** Как назвать запись в показе изменений. */
  noun: string;
  columns: readonly FormRecordColumn[];
}

const NARROW = 18;
const MIDDLE = 26;
const WIDE = 40;

const HINT_PLACE_KIND = `${Object.values(LOCATION_KIND_LABELS).join(', ')}: одно значение.`;
const HINT_OFFER_KIND = `${Object.values(OFFERING_KIND_LABELS).join(' или ')}: одно значение.`;
const HINT_ROLES =
  `${Object.values(CONTACT_ROLE_LABELS).join('; ')}. Несколько ролей - через точку с запятой; ` +
  'другим контактам роль не нужна.';

export const FORM_RECORD_LAYOUTS: Readonly<Record<FormRecordSheet, FormRecordLayout>> = {
  contacts: {
    sheet: 'contacts',
    title: 'Контакты',
    markerKey: 'roles',
    noun: 'Контакт',
    columns: [
      { key: 'roles', header: 'Роли контакта', hint: HINT_ROLES, width: WIDE, optional: true },
      { key: 'fullName', header: 'ФИО', hint: 'Полностью.', width: MIDDLE },
      { key: 'position', header: 'Должность', hint: 'Должность контакта.', width: MIDDLE },
      { key: 'phone', header: 'Телефон', hint: 'Например +7 900 000-00-00.', width: NARROW },
      { key: 'email', header: 'Email', hint: 'Адрес электронной почты.', width: MIDDLE },
      // Мессенджера и «Основного контакта» на листе нет (patch-147: решение 7 patch-141
      // отменено владельцем 09.12). Основного ставит система (`normalizeSupplierCard`).
      {
        key: 'source',
        header: 'Источник контакта',
        hint: 'Откуда контакт, если его назвал не сотрудник.',
        width: MIDDLE,
        optional: true,
      },
    ],
  },
  locations: {
    sheet: 'locations',
    title: 'Адреса',
    markerKey: 'kind',
    noun: 'Адрес',
    columns: [
      { key: 'kind', header: 'Вид места', hint: HINT_PLACE_KIND, width: NARROW },
      { key: 'city', header: 'Город', hint: 'Город.', width: NARROW },
      { key: 'address', header: 'Адрес места', hint: 'Улица, дом, корпус.', width: WIDE },
      { key: 'schedule', header: 'График работы', hint: 'Когда принимают машины.', width: MIDDLE },
      { key: 'contact', header: 'Контакт на месте', hint: 'Кому звонить водителю.', width: MIDDLE },
      { key: 'entry', header: 'Въезд', hint: 'Пропуск, габариты, тоннаж.', width: MIDDLE },
      { key: 'loading', header: 'Погрузка', hint: 'Рампа, погрузчик, время.', width: MIDDLE },
      {
        key: 'note',
        header: 'Примечание к адресу',
        hint: 'Что ещё важно.',
        width: MIDDLE,
        optional: true,
      },
    ],
  },
  offerings: {
    sheet: 'offerings',
    title: 'Продукция и услуги',
    markerKey: 'kind',
    noun: 'Предложение',
    columns: [
      { key: 'kind', header: 'Вид предложения', hint: HINT_OFFER_KIND, width: MIDDLE },
      {
        key: 'name',
        header: 'Продукция или технология',
        hint: 'Тип продукции (контрактная) или технология (нанесение).',
        width: MIDDLE,
      },
      {
        key: 'description',
        header: 'Описание, материалы и технологии',
        hint: 'Что делают, из каких материалов и как.',
        width: WIDE,
      },
      {
        key: 'terms',
        header: 'Условия выполнения заказов',
        hint: 'Тиражи, сроки, требования к макетам.',
        width: WIDE,
      },
      { key: 'prices', header: 'Ориентиры по ценам', hint: 'Цены или прайс.', width: MIDDLE },
      { key: 'cases', header: 'КП и кейсы', hint: 'Ссылки или краткое описание.', width: MIDDLE },
      {
        key: 'salesPoints',
        header: 'Аргументы для продаж',
        hint: 'Почему выбрать этого поставщика.',
        width: MIDDLE,
      },
      {
        key: 'source',
        header: 'Источник сведений',
        hint: 'Страница, файл или письмо.',
        width: MIDDLE,
        optional: true,
      },
      {
        key: 'date',
        header: 'Дата сведений',
        hint: 'На какую дату сведения верны.',
        width: NARROW,
        optional: true,
      },
    ],
  },
};

function compact(cells: FormRecordCells): FormRecordCells {
  const result: FormRecordCells = {};
  for (const [key, raw] of Object.entries(cells)) {
    const text = normalizeFormText(raw);
    if (text !== '') result[key] = text;
  }
  return result;
}

/**
 * Ячейки контакта для кода записи и сравнения. Мессенджер и отметка основного здесь остаются,
 * хотя колонок на листе нет (patch-147): код записи - отпечаток всех ячеек, и анкеты .9 с этими
 * колонками сохраняют свои коды. На лист попадают только колонки раскладки.
 */
export function contactCells(contact: SupplierContact): FormRecordCells {
  return compact({
    roles: (contact.roles ?? []).map((role) => CONTACT_ROLE_LABELS[role]).join(ITEM_SEPARATOR),
    fullName: contact.fullName ?? '',
    position: contact.position ?? '',
    phone: contact.phone ?? '',
    email: contact.email ?? '',
    messenger: contact.messenger ?? '',
    isPrimary: contact.isPrimary ? FORM_YES_WORD : '',
    source: contact.source ?? '',
  });
}

export function locationCells(item: SupplierLocation): FormRecordCells {
  const texts = LOCATION_TEXT_KEYS.map((key): [string, string] => [key, item[key] ?? '']);
  return compact({ kind: LOCATION_KIND_LABELS[item.kind], ...Object.fromEntries(texts) });
}

export function offeringCells(item: SupplierOffering): FormRecordCells {
  const texts = OFFERING_TEXT_KEYS.map((key): [string, string] => [key, item[key] ?? '']);
  return compact({
    kind: OFFERING_KIND_LABELS[item.kind],
    name: item.name,
    ...Object.fromEntries(texts),
  });
}

/** Записи карточки, которые попадают на лист. */
export function cardRecordCells(card: SupplierCard, sheet: FormRecordSheet): FormRecordCells[] {
  if (sheet === 'contacts') return card.contacts.map(contactCells);
  if (sheet === 'locations') return (card.locations ?? []).map(locationCells);
  return (card.offerings ?? []).map(offeringCells);
}

/** Отпечаток содержимого записи; пустые ячейки на него не влияют. */
export function recordHash(cells: FormRecordCells): string {
  return stableHash(compact(cells));
}

/**
 * Коды записей карточки. Код - отпечаток исходного содержимого: если запись после выдачи анкеты
 * изменили, код не найдётся и чужая правка не затрётся. Одинаковым записям добавляется номер.
 */
export function recordCodes(records: readonly FormRecordCells[]): string[] {
  const seen = new Map<string, number>();
  return records.map((cells) => {
    const hash = recordHash(cells);
    const count = (seen.get(hash) ?? 0) + 1;
    seen.set(hash, count);
    return count === 1 ? hash : `${hash}-${count}`;
  });
}

const CONTROL_SEPARATOR = ';';
const CONTROL_PAIR = '=';

/** Отпечатки исходных значений строки: ключ колонки -> отпечаток. */
export type FormControl = ReadonlyMap<string, string>;

/**
 * Скрытая контрольная ячейка: отпечаток id и отпечатки непустых значений. Колонки без отпечатка
 * были пустыми. Отпечаток id ловит строки, перепутанные сортировкой одной колонки.
 */
export function encodeFormControl(card: SupplierCard, keys: readonly FormCardKey[]): string {
  const pairs = keys.flatMap((key) => {
    const text = formCardText(card, key);
    return text === '' ? [] : [`${key}${CONTROL_PAIR}${formHash(text)}`];
  });
  return [formHash(card.id), ...pairs].join(CONTROL_SEPARATOR);
}

/**
 * Прочитать контрольную ячейку. `missing` - ячейки нет (сравнивать придётся с текущей
 * карточкой), `mismatch` - она от другой карточки.
 */
export function decodeFormControl(
  raw: string,
  id: string,
): FormControl | 'missing' | 'mismatch' {
  const [owner, ...pairs] = raw.split(CONTROL_SEPARATOR).map((item) => item.trim());
  if (owner === undefined || owner === '') return 'missing';
  if (owner !== formHash(id)) return 'mismatch';
  const control = new Map<string, string>();
  for (const pair of pairs) {
    const [key, hash] = pair.split(CONTROL_PAIR);
    if (key !== undefined && hash !== undefined) control.set(key, hash);
  }
  return control;
}
