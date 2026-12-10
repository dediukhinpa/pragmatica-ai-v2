import { beforeEach, describe, expect, test } from 'bun:test';
import {
  CARRIER_KEYS,
  joinCarrier,
  parseCarrier,
} from '../../src/kit/domain/location-carrier';
import {
  cardPlace,
  cardSearchCity,
  type SupplierLocation,
} from '../../src/kit/domain/supplier-card-extra';
import type { SupplierCard } from '../../src/kit/domain/supplier-card';
import { createSupplierCardService } from '../../src/agents/suppliers/card-approval';
import { cardFromFields, type SupplierCardFields } from '../../src/agents/suppliers/card-fields';
import { describeCardForModel } from '../../src/agents/suppliers/card-view';
import { importSuppliersFile } from '../../src/agents/suppliers/import-suppliers-file';
import {
  SUPPLIER_FILE_COLUMNS,
  SUPPLIER_TEMPLATE_COLUMNS,
  buildSupplierTemplateRows,
} from '../../src/agents/suppliers/supplier-template';
import { ADDRESS_DUPLICATE_COLUMN_KEYS } from '../../src/agents/suppliers/address-columns';
import { legacyLocationCells } from '../../src/agents/suppliers/update-form-addresses';
import {
  FORM_CARDS_SHEET,
  FORM_CARD_COLUMNS,
  FORM_CODE_HEADER,
  FORM_ID_HEADER,
  FORM_RECORD_LAYOUTS,
  FORM_REMOVE_HEADER,
  FORM_RETIRED_CARD_HEADERS,
  FORM_SUPPLIER_HEADER,
  locationCells,
  normalizeFormText,
  recordCodes,
} from '../../src/agents/suppliers/update-form-layout';
import { issueSupplierUpdateForm } from '../../src/agents/suppliers/update-form-tool';
import type {
  FormSheet,
  FormWorkbookBuilder,
} from '../../src/agents/suppliers/update-form-workbook';
import {
  SHORTLIST_CARD_FIELDS,
  SHORTLIST_CARD_FILE_EXCLUDED,
} from '../../src/agents/order-calc/shortlist-cards-file';
import { planAddressTransfer } from '../../src/supplier-address-transfer';
import {
  SwitchableAccess,
  THREAD_A,
  USER_A,
  buildSupplierWorld,
  lastShown,
  pressOf,
  turnContext,
  type SupplierWorld,
} from '../agents/suppliers-support';

/**
 * Раздел 7 «Адреса» в четыре колонки (patch-148): склейка «Для перевозчика», приём новых и
 * прежних анкет, маскирование контакта на месте, дубли адресов сняты, город шорт-листа прежний.
 * Данные синтетические.
 */

const CONTEXT = { userId: 'u1', nowIso: '2026-05-01T10:00:00.000Z', source: 'chat' as const };
const ADDRESSES = 'Адреса';
const SITE_PHONE = '+7 900 000-00-04';

/** Склад со всеми сведениями для перевозчика. */
const WAREHOUSE: SupplierLocation = {
  kind: 'warehouse',
  city: 'Казань',
  address: 'ул. Складская, д. 5',
  schedule: 'пн-пт 9:00-18:00',
  contact: `кладовщик, ${SITE_PHONE}`,
  entry: 'пропуск на КПП; машины до 10 т',
  loading: 'рампа',
  note: 'звонить заранее',
};

describe('ячейка «Для перевозчика»', () => {
  test('склейка: подписи, фиксированный порядок, пустые части пропущены', () => {
    expect(joinCarrier(WAREHOUSE)).toBe(
      'График: пн-пт 9:00-18:00; Контакт: кладовщик, +7 900 000-00-04; ' +
        'Въезд: пропуск на КПП; машины до 10 т; Погрузка: рампа; Примечание: звонить заранее',
    );
    expect(joinCarrier({ note: 'x', schedule: ' ', entry: 'ворота 3' })).toBe(
      'Въезд: ворота 3; Примечание: x',
    );
    expect(joinCarrier({})).toBe('');
  });

  test('обратный разбор: «;» и «:» внутри значений текст не режут', () => {
    const parsed = parseCarrier(joinCarrier(WAREHOUSE));
    for (const key of CARRIER_KEYS) expect(parsed[key]).toBe(WAREHOUSE[key]);
    // Подпись не по порядку - часть значения, а не новая часть.
    expect(parseCarrier('Въезд: со двора; График: как договоримся; Погрузка: ручная')).toEqual({
      entry: 'со двора; График: как договоримся',
      loading: 'ручная',
    });
    expect(parseCarrier('график:  8:00-17:00 ;ВЪЕЗД: свободный')).toEqual({
      schedule: '8:00-17:00',
      entry: 'свободный',
    });
  });

  test('без подписи в начале - целиком в примечание, текст не теряется', () => {
    for (const text of ['въезд со двора: ворота 3; пропуск', 'Графики: 9-18', 'просто текст']) {
      expect(parseCarrier(text)).toEqual({ note: text });
    }
    expect(parseCarrier('  ')).toEqual({});
  });
});

describe('дубли адресов сняты', () => {
  const duplicates: readonly string[] = ADDRESS_DUPLICATE_COLUMN_KEYS;

  test('основной лист анкеты и файл шаблона: без адреса, транспорта, города производства', () => {
    expect([...duplicates].sort()).toEqual(['address', 'productionCity', 'transportInfo']);
    const form = FORM_CARD_COLUMNS.map((column) => column.key);
    const template = buildSupplierTemplateRows()[0]?.columns ?? [];
    const headerOf = (key: string): string =>
      SUPPLIER_FILE_COLUMNS.find((column) => column.key === key)?.header ?? key;
    for (const key of duplicates) {
      expect(form).not.toContain(key);
      expect(template).not.toContain(headerOf(key));
      // Файл прежнего шаблона эти колонки по-прежнему узнаёт.
      expect<string[]>(SUPPLIER_FILE_COLUMNS.map((column) => column.key)).toContain(key);
    }
    // Выгрузка списка по полям адрес и сведения для перевозчика по-прежнему знает.
    for (const key of ['address', 'transportInfo']) {
      expect<string[]>(SUPPLIER_TEMPLATE_COLUMNS.map((column) => column.key)).toContain(key);
    }
    const headers = FORM_CARD_COLUMNS.map((column) => column.header);
    for (const header of ['Адрес склада и производства', 'Для транспортных компаний']) {
      expect(headers).not.toContain(header);
    }
  });

  test('файл карточек шорт-листа: колонок нет, причина записана', () => {
    const titles = SHORTLIST_CARD_FIELDS.map((field) => field.title);
    for (const title of ['Адрес', 'Город производства', 'Для транспортной компании']) {
      expect(titles).not.toContain(title);
    }
    expect(titles).toContain('Офисы, склады, производства');
    for (const key of ['address', 'transportInfo']) {
      expect(SHORTLIST_CARD_FILE_EXCLUDED[key]).toContain('дубль');
    }
    // Город производства скрыт ещё отменой решения 7 (patch-147): причина - та, что там.
    expect(SHORTLIST_CARD_FILE_EXCLUDED['productionCity']?.length ?? 0).toBeGreaterThan(0);
  });
});

/** Сборщик-заглушка: запоминает листы каждого файла. */
class RecordingWorkbook implements FormWorkbookBuilder {
  files: FormSheet[][] = [];
  build(sheets: readonly FormSheet[]): Uint8Array {
    this.files.push([...sheets]);
    return new Uint8Array([this.files.length]);
  }
}

let world: SupplierWorld;
let workbook: RecordingWorkbook;

async function save(id: string, fields: SupplierCardFields): Promise<SupplierCard> {
  return world.suppliers.saveCard(cardFromFields(fields, CONTEXT, id));
}

async function stored(id: string): Promise<SupplierCard> {
  const card = await world.suppliers.getCard(id);
  if (card === null) throw new Error('карточки нет');
  return card;
}

/** Лист выданной анкеты таблицей, как её вернёт разбор документа. */
function issuedTable(name: string): string[][] {
  const sheet = workbook.files[0]?.find((item) => item.name === name);
  if (sheet === undefined) throw new Error(`нет листа ${name}`);
  return sheet.rows
    .filter((row) => row.some((cell) => cell.text !== ''))
    .map((row) => row.map((cell) => normalizeFormText(cell.text)));
}

function put(table: string[][], at: number, header: string, text: string): void {
  const index = table[0]?.indexOf(header) ?? -1;
  const row = table[at];
  if (index < 0 || row === undefined) throw new Error(`нет ячейки ${header}:${at}`);
  row[index] = text;
}

async function upload(tables: readonly string[][][]) {
  world.parser.tables = [...tables];
  return importSuppliersFile(world.deps, {
    agentId: 'prices',
    threadId: THREAD_A,
    userId: USER_A,
    fileName: 'анкета.xlsx',
    content: new Uint8Array([1]),
  });
}

const lastText = (): string =>
  world.chat.outbox.flatMap((item) => (item.message === undefined ? [] : [item.message.text]))
    .at(-1) ?? '';

async function confirm(): Promise<void> {
  const { token } = await lastShown(world.chat, THREAD_A, world.state);
  const outcome = await createSupplierCardService(world.deps).press(
    pressOf(token, USER_A, THREAD_A, 'save'),
  );
  expect(outcome).toMatchObject({ kind: 'batch_done', updated: 1, failed: [] });
}

/** Лист «Адреса» анкеты до patch-148: восемь колонок, коды - по прежним ячейкам. */
function legacyTable(id: string, places: readonly SupplierLocation[]): string[][] {
  const keys = ['kind', 'city', 'address', 'schedule', 'contact', 'entry', 'loading', 'note'];
  const codes = recordCodes(places.map(legacyLocationCells));
  return [
    [
      FORM_ID_HEADER,
      FORM_SUPPLIER_HEADER,
      'Вид места',
      'Город',
      'Адрес места',
      'График работы',
      'Контакт на месте',
      'Въезд',
      'Погрузка',
      'Примечание к адресу',
      FORM_CODE_HEADER,
      FORM_REMOVE_HEADER,
    ],
    ...places.map((place, index) => [
      id,
      'ООО «Альфа»',
      ...keys.map((key) => legacyLocationCells(place)[key] ?? ''),
      codes[index] ?? '',
      '',
    ]),
  ];
}

describe('анкета: лист «Адреса» в четыре колонки', () => {
  beforeEach(async () => {
    world = buildSupplierWorld();
    workbook = new RecordingWorkbook();
    world.deps.access = new SwitchableAccess();
    world.deps.formWorkbook = workbook;
    await save('sup-1', { name: 'ООО «Альфа»', locations: [WAREHOUSE] });
  });

  test('выгрузка: четыре колонки, «Для перевозчика» склеена', async () => {
    expect(FORM_RECORD_LAYOUTS.locations.columns.map((column) => column.header)).toEqual([
      'Вид места',
      'Город',
      'Адрес',
      'Для перевозчика',
    ]);
    await issueSupplierUpdateForm.execute({}, world.host, turnContext(USER_A, THREAD_A));
    const table = issuedTable(ADDRESSES);
    const headers = table[0] ?? [];
    for (const header of ['График работы', 'Контакт на месте', 'Въезд', 'Погрузка']) {
      expect(headers).not.toContain(header);
    }
    const cell = table[1]?.[headers.indexOf('Для перевозчика')];
    expect(cell).toBe(joinCarrier(WAREHOUSE));
    expect(locationCells(WAREHOUSE)['carrier']).toBe(joinCarrier(WAREHOUSE));
  });

  test('приём 4 колонок: нетронутая строка без изменений, правка - в поля', async () => {
    await issueSupplierUpdateForm.execute({}, world.host, turnContext(USER_A, THREAD_A));
    const table = issuedTable(ADDRESSES);
    expect((await upload([table])).kind).toBe('form_nothing');
    put(table, 1, 'Для перевозчика', 'График: круглосуточно; Въезд: ворота 3: со двора');
    expect((await upload([table])).kind).toBe('form_shown');
    expect(lastText()).toContain('Для перевозчика');
    await confirm();
    const [place] = (await stored('sup-1')).locations ?? [];
    expect(place).toEqual({
      kind: 'warehouse',
      city: 'Казань',
      address: 'ул. Складская, д. 5',
      schedule: 'круглосуточно',
      entry: 'ворота 3: со двора',
    });
  });

  test('приём 8 колонок прежней анкеты: склейка тем же правилом', async () => {
    const table = legacyTable('sup-1', [WAREHOUSE]);
    expect((await upload([table])).kind).toBe('form_nothing');
    put(table, 1, 'Въезд', 'свободный');
    table.push([
      'sup-1',
      'ООО «Альфа»',
      'офис',
      'Москва',
      'ул. Примерная, д. 1',
      'пн-пт',
      '',
      '',
      '',
      'через ресепшн',
      '',
      '',
    ]);
    expect((await upload([table])).kind).toBe('form_shown');
    await confirm();
    const places = (await stored('sup-1')).locations ?? [];
    expect(places).toEqual([
      { ...WAREHOUSE, entry: 'свободный' },
      {
        kind: 'office',
        city: 'Москва',
        address: 'ул. Примерная, д. 1',
        schedule: 'пн-пт',
        note: 'через ресепшн',
      },
    ]);
  });

  test('новая строка 4 колонок: подписи разобраны, без подписей - примечание', async () => {
    await issueSupplierUpdateForm.execute({}, world.host, turnContext(USER_A, THREAD_A));
    const table = issuedTable(ADDRESSES);
    const headers = table[0] ?? [];
    const row = headers.map(() => '');
    row[headers.indexOf(FORM_ID_HEADER)] = 'sup-1';
    row[headers.indexOf('Вид места')] = 'производство';
    row[headers.indexOf('Город')] = 'Тула';
    row[headers.indexOf('Для перевозчика')] = 'въезд с ул. Заводской; только газели';
    table.push(row);
    expect((await upload([table])).kind).toBe('form_shown');
    await confirm();
    const places = (await stored('sup-1')).locations ?? [];
    expect(places[1]).toEqual({
      kind: 'production',
      city: 'Тула',
      note: 'въезд с ул. Заводской; только газели',
    });
  });

  test('прежняя анкета с адресом на основном листе: колонка названа, не пишется', async () => {
    await save('sup-2', { name: 'ООО «Бета»', address: 'г. Тула, ул. Старая, 1' });
    await issueSupplierUpdateForm.execute({}, world.host, turnContext(USER_A, THREAD_A));
    const cards = issuedTable(FORM_CARDS_SHEET);
    const header = FORM_RETIRED_CARD_HEADERS.find((item) => item.startsWith('Адрес склада'));
    if (header === undefined) throw new Error('нет прежнего заголовка адреса');
    cards.forEach((row, index) => row.push(index === 0 ? header : 'г. Тула, ул. Новая, 2'));
    await upload([cards]);
    expect(lastText()).toContain(`колонка «${header}» больше не используется`);
    expect((await stored('sup-2')).address).toBe('г. Тула, ул. Старая, 1');
  });
});

describe('контакт на месте модель не видит', () => {
  test('описание карточки для модели: «есть», без телефона и склеенной строки', () => {
    const card = cardFromFields({ name: 'ООО «Альфа»', locations: [WAREHOUSE] }, CONTEXT, 's1');
    const text = describeCardForModel(card);
    expect(text).toContain('есть');
    expect(text).not.toContain(SITE_PHONE);
    expect(text).not.toContain('кладовщик');
    expect(text).not.toContain(joinCarrier(WAREHOUSE));
    expect(text).not.toContain('Контакт: ');
  });
});

describe('город шорт-листа - из «Адресов», как раньше', () => {
  test('склады и производства, не офис; поиск - город производства или первый город', () => {
    const office: SupplierLocation = { kind: 'office', city: 'Москва', address: 'ул. Примерная' };
    expect(cardPlace({ locations: [office, WAREHOUSE] })).toEqual({
      city: 'Казань',
      address: 'ул. Складская, д. 5',
    });
    expect(cardSearchCity({ locations: [office, WAREHOUSE] })).toBe('Москва');
    expect(cardSearchCity({ locations: [WAREHOUSE], productionCity: 'Тула' })).toBe('Тула');
  });

  test('перенос прежнего адреса не меняет город шорт-листа', () => {
    const before = { productionCity: 'Тула', address: 'г. Тула, ул. Заводская, 1' };
    const plan = planAddressTransfer({
      id: 's1',
      address: before.address,
      transportInfo: 'въезд со двора',
      productionCity: before.productionCity,
      locations: null,
    });
    if (plan?.kind !== 'add') throw new Error('перенос не запланирован');
    const after = { ...before, locations: [plan.location] };
    expect(cardPlace(after).address).toBe(cardPlace(before).address);
    expect(cardSearchCity(after)).toBe(cardSearchCity(before));
    // Город для шорт-листа прежний: у нового места города нет, остаётся город производства.
    expect(cardPlace(after).city).toBe('Тула');
  });
});
