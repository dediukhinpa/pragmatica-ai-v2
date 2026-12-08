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
/** Ответ «да» в колонках «Удалить запись» и «Основной». */
export const FORM_YES_WORD = 'да';

export const FORM_ID_HEADER = 'ID карточки (не менять)';
export const FORM_CONTROL_HEADER = 'Контроль (не менять)';
export const FORM_CODE_HEADER = 'Код записи (не менять)';
export const FORM_REMOVE_HEADER = 'Удалить запись';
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
 * Колонки, скрытые из шаблона новых поставщиков (HIDDEN_SUPPLIER_COLUMN_KEYS), которые анкета всё
 * равно выводит (решение владельца 08.12.2026 по п.13, patch-141): анкета правит всю карточку,
 * а без этих колонок вид поставщика, бренды, регионы, город производства, скидку для агентства
 * и эксклюзивность нельзя было поправить файлом. С patch-142 сюда же краткая сводка (решение 7:
 * скрытые 08.12 поля показываются в анкете и файле карточек). Мессенджер - колонка листа
 * «Контакты», руководитель - контакт с ролью (решение 17), отдельной колонки у них нет. Разбор,
 * проверка и показ «было - станет» у них те же, что у остальных колонок.
 */
export const FORM_RESTORED_COLUMN_KEYS = [
  'supplierKinds',
  'agencyDiscount',
  'brands',
  'regions',
  'productionCity',
  'exclusivity',
  'analytics',
] as const satisfies readonly FormCardKey[];

function isFormColumn(key: SupplierColumnKey): boolean {
  const restored: readonly SupplierColumnKey[] = FORM_RESTORED_COLUMN_KEYS;
  return !HIDDEN_SUPPLIER_COLUMN_KEYS.includes(key) || restored.includes(key);
}

/** Все колонки основного листа в порядке шаблона. */
export const FORM_CARD_COLUMNS: readonly FormCardColumn[] = SUPPLIER_FILE_COLUMNS.flatMap(
  (column) =>
    isCardKey(column.key) && isFormColumn(column.key)
      ? [{ key: column.key, header: formCardHeader(column), hint: column.hint }]
      : [],
);

/**
 * Колонка, которая есть только в анкете (FORM_RESTORED_COLUMN_KEYS), по слову сотрудника: ключ,
 * заголовок или синоним. Общий разбор полей выгрузки таких колонок не знает: они скрыты из неё.
 */
export function restoredFormColumn(raw: string): FormCardColumn | undefined {
  const wanted = normalizeHeader(raw);
  const column = SUPPLIER_FILE_COLUMNS.find(
    (item) =>
      FORM_RESTORED_COLUMN_KEYS.some((key) => key === item.key) &&
      (item.key === raw.trim() ||
        [item.header, ...item.aliases].some((name) => normalizeHeader(name) === wanted)),
  );
  return FORM_CARD_COLUMNS.find((item) => item.key === column?.key);
}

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
export const FORM_EXCLUDED_FIELDS: Readonly<Record<string, string>> = {
  status: 'тот же тип, что statuses: колонка «Тип поставщика» записывает набор типов.',
  turnoverRub: 'та же колонка «Оборот по годам, руб.»: одна сумма без года.',
  directorName:
    'отдельной колонки нет (решение 17): руководитель - контакт с ролью «генеральный директор» ' +
    'на листе «Контакты»; руководитель из реквизитов без такого контакта выводится там же ' +
    'заготовкой с этой ролью (`directorFieldContact`).',
  'materials.title':
    'название файла: анкета правит ссылки, названия прежних ссылок сохраняются.',
  clear: 'операция правки: в анкете значение стирает слово «удалить» в ячейке.',
  removeContacts: 'операция правки: в анкете - «удалить» в колонке «Удалить запись».',
  removeLocations: 'операция правки: в анкете - «удалить» в колонке «Удалить запись».',
  removeOfferings: 'операция правки: в анкете - «удалить» в колонке «Удалить запись».',
  removeCategories: 'операция правки: в анкете список в ячейке заменяется целиком.',
  removeBrands: 'операция правки: в анкете список в ячейке заменяется целиком.',
  removeRegions: 'операция правки: в анкете список в ячейке заменяется целиком.',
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
      // Мессенджер снова в анкете (решение 7 patch-141: скрытые 08.12 поля - показывать).
      {
        key: 'messenger',
        header: 'Мессенджер',
        hint: 'Telegram, WhatsApp и т.п.: ник или номер.',
        width: MIDDLE,
        optional: true,
      },
      {
        key: 'isPrimary',
        header: 'Основной контакт',
        hint: '«да» у одного контакта.',
        width: NARROW,
        optional: true,
      },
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
