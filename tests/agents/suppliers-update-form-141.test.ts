import { beforeEach, describe, expect, test } from 'bun:test';
import { z } from 'zod';
import { CONTACT_ROLE_LABELS, type SupplierCard } from '../../src/kit/domain/supplier-card';
import { createSupplierCardService } from '../../src/agents/suppliers/card-approval';
import { SUPPLIER_BATCH_MAX_ROWS } from '../../src/agents/suppliers/deps';
import { importSuppliersFile } from '../../src/agents/suppliers/import-suppliers-file';
import {
  cardFromFields,
  supplierCardFieldsSchema,
  type SupplierCardFields,
} from '../../src/agents/suppliers/card-fields';
import { parseSupplierCells } from '../../src/agents/suppliers/import-row';
import { applyFormChanges } from '../../src/agents/suppliers/update-form-changes';
import {
  FORM_EXAMPLE_HEADER,
  FORM_GUIDE_SHEET,
  FORM_GUIDE_TITLE,
  FORM_RECORD_EXAMPLES,
  FORM_REFERENCE_SHEET,
} from '../../src/agents/suppliers/update-form-guide';
import {
  FORM_CARDS_SHEET,
  FORM_CARD_COLUMNS,
  FORM_CODE_HEADER,
  FORM_CONTROL_HEADER,
  FORM_EXAMPLE_MARK,
  FORM_EXCLUDED_FIELDS,
  FORM_ID_HEADER,
  FORM_RECORD_LAYOUTS,
  FORM_RECORD_SHEETS,
  FORM_RESTORED_COLUMN_KEYS,
  formCardExample,
  formCardText,
  normalizeFormText,
  type FormRecordSheet,
} from '../../src/agents/suppliers/update-form-layout';
import {
  formSentText,
  issueSupplierUpdateForm,
} from '../../src/agents/suppliers/update-form-tool';
import type {
  FormSheet,
  FormWorkbookBuilder,
} from '../../src/agents/suppliers/update-form-workbook';
import {
  SwitchableAccess,
  THREAD_A,
  USER_A,
  buildSupplierWorld,
  lastShown,
  pressOf,
  turnContext,
  type SupplierWorld,
} from './suppliers-support';

/**
 * Анкета поставщиков, patch-141 (решение владельца 08.12.2026 по п.13): все редактируемые поля
 * карточки в анкете или явно исключены с причиной.
 */

const CONTEXT = { userId: 'u1', nowIso: '2026-05-01T10:00:00.000Z', source: 'chat' as const };

/** Ключ поля правки карточки, который даёт лист записей анкеты. */
const RECORD_FIELDS: Readonly<Record<FormRecordSheet, string>> = {
  contacts: 'contacts',
  locations: 'locations',
  offerings: 'offerings',
};

/** Схема объекта под обёртками (необязательность, список, проверка); null - не объект. */
function objectShape(schema: z.ZodTypeAny): Record<string, z.ZodTypeAny> | null {
  let current = schema;
  for (;;) {
    if (current instanceof z.ZodOptional || current instanceof z.ZodNullable) {
      current = current.unwrap();
    } else if (current instanceof z.ZodArray) {
      current = current.element;
    } else if (current instanceof z.ZodEffects) {
      current = current.innerType();
    } else {
      break;
    }
  }
  return current instanceof z.ZodObject ? (current.shape as Record<string, z.ZodTypeAny>) : null;
}

/** Все поля правки карточки: верхние и вложенные через точку. */
function editablePaths(): string[] {
  const shape = supplierCardFieldsSchema.shape as Record<string, z.ZodTypeAny>;
  return Object.entries(shape).flatMap(([key, schema]) => {
    const nested = objectShape(schema);
    return [key, ...Object.keys(nested ?? {}).map((sub) => `${key}.${sub}`)];
  });
}

/** Поля, которые дал разбор ячейки: верхние и вложенные через точку. */
function parsedPaths(fields: Record<string, unknown>): string[] {
  return Object.entries(fields).flatMap(([key, value]) => {
    const items: unknown[] = Array.isArray(value) ? value : [value];
    const nested = items.flatMap((item) =>
      item !== null && typeof item === 'object'
        ? Object.keys(item).map((sub) => `${key}.${sub}`)
        : [],
    );
    return [key, ...nested];
  });
}

/** Что правит анкета: разбор примера каждой колонки и колонки листов записей. */
function formPaths(): Set<string> {
  const covered = new Set<string>();
  for (const column of FORM_CARD_COLUMNS) {
    const example = formCardExample(column.key);
    const { fields } = parseSupplierCells((key) => (key === column.key ? example : undefined));
    for (const path of parsedPaths(fields)) covered.add(path);
  }
  for (const sheet of FORM_RECORD_SHEETS) {
    const field = RECORD_FIELDS[sheet];
    covered.add(field);
    for (const column of FORM_RECORD_LAYOUTS[sheet].columns) covered.add(`${field}.${column.key}`);
  }
  return covered;
}

describe('поля анкеты: полнота (п.13, patch-141)', () => {
  test('каждое поле правки карточки есть в анкете или исключено с причиной', () => {
    const covered = formPaths();
    const excluded = new Set(Object.keys(FORM_EXCLUDED_FIELDS));
    const top = (path: string): string => path.split('.')[0] ?? path;
    // Поле, исключённое целиком, исключает и свои вложенные поля.
    const missing = editablePaths().filter(
      (path) => !covered.has(path) && !excluded.has(path) && !excluded.has(top(path)),
    );
    expect(missing).toEqual([]);
    // Причина у каждого исключения, исключённое поле действительно есть и в анкете его нет.
    const paths = new Set(editablePaths());
    for (const [path, reason] of Object.entries(FORM_EXCLUDED_FIELDS)) {
      expect(reason.length).toBeGreaterThan(0);
      expect(paths.has(path)).toBe(true);
      expect(covered.has(path)).toBe(false);
    }
  });

  test('поля, которых не было после 26.11, теперь в анкете', () => {
    const covered = formPaths();
    for (const path of [
      'supplierKinds',
      'brands',
      'regions',
      'productionCity',
      'agencyDiscountPercent',
      'exclusivity',
      'materials',
      'materials.kind',
      'materials.ref',
      'pricingSystem',
      'contacts.roles',
      // patch-142 (решение 7): сводка и мессенджер снова в анкете.
      'analytics',
      'contacts.messenger',
    ]) {
      expect(covered.has(path)).toBe(true);
    }
    const headers = FORM_CARD_COLUMNS.map((column) => column.header);
    for (const header of [
      'Вид поставщика',
      'Скидка для агентства, %',
      'Бренды',
      'Регионы',
      'Город производства',
      'Эксклюзивное партнёрство',
    ]) {
      expect(headers).toContain(header);
    }
    expect(FORM_RESTORED_COLUMN_KEYS).toHaveLength(7);
  });

  test('пример каждой колонки принимается проверкой и попадает в карточку', () => {
    const card = cardFromFields({ name: 'ООО «Проба»' }, CONTEXT, 'sup-probe');
    const cells = FORM_CARD_COLUMNS.map((column) => ({
      key: column.key,
      text: formCardExample(column.key),
    }));
    const result = applyFormChanges(card, { cells, records: [] }, CONTEXT);
    expect(result.warnings).toEqual([]);
    for (const column of FORM_CARD_COLUMNS) {
      expect(formCardExample(column.key)).not.toBe('');
      if (column.key === 'note') continue;
      expect(formCardText(result.card, column.key)).not.toBe('');
    }
    expect(result.card.notes.map((note) => note.text)).toContain(formCardExample('note'));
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

/** Лист файла по названию. */
function sheetOf(file: readonly FormSheet[] | undefined, name: string): FormSheet {
  const found = file?.find((sheet) => sheet.name === name);
  if (found === undefined) throw new Error(`нет листа ${name}`);
  return found;
}

const headersOf = (sheet: FormSheet): string[] =>
  (sheet.rows[0] ?? []).map((cell) => normalizeFormText(cell.text));

beforeEach(async () => {
  world = buildSupplierWorld();
  workbook = new RecordingWorkbook();
  world.deps.access = new SwitchableAccess();
  world.deps.formWorkbook = workbook;
  await save('sup-1', {
    name: 'ООО «Альфа»',
    supplierKinds: ['stock', 'branding'],
    brands: ['Альфа-Бренд'],
    regions: ['Казань'],
    productionCity: 'Казань',
    agencyDiscountPercent: 7,
    exclusivity: 'по ручкам',
  });
});

describe('выдача анкеты с возвращёнными полями', () => {
  test('вся карточка: новые колонки заполнены значениями карточки', async () => {
    await issueSupplierUpdateForm.execute({}, world.host, turnContext(USER_A, THREAD_A));
    const cards = sheetOf(workbook.files[0], FORM_CARDS_SHEET);
    const headers = headersOf(cards);
    const value = (header: string): string => cards.rows[1]?.[headers.indexOf(header)]?.text ?? '';
    expect(value('Вид поставщика')).toBe('готовая складская продукция; услуги по нанесению');
    expect(value('Бренды')).toBe('Альфа-Бренд');
    expect(value('Регионы')).toBe('Казань');
    expect(value('Город производства')).toBe('Казань');
    expect(value('Скидка для агентства, %')).toBe('7');
    expect(value('Эксклюзивное партнёрство')).toBe('по ручкам');
  });

  test('сотрудник назвал возвращённые поля словами: они в анкете', async () => {
    await issueSupplierUpdateForm.execute(
      { fields: ['бренды', 'вид поставщика', 'сайт'] },
      world.host,
      turnContext(USER_A, THREAD_A),
    );
    const cards = sheetOf(workbook.files[0], FORM_CARDS_SHEET);
    expect(headersOf(cards)).toEqual([
      FORM_ID_HEADER,
      'Название',
      'Вид поставщика',
      'ИНН',
      'Сайт',
      'Бренды',
      FORM_CONTROL_HEADER,
    ]);
  });
});

/** Листы файла таблицами, как их вернёт разбор документа (пустые строки он выбрасывает). */
function tablesOf(file: readonly FormSheet[]): Map<string, string[][]> {
  return new Map(
    file.map((sheet) => [
      sheet.name,
      sheet.rows
        .filter((row) => row.some((cell) => cell.text !== ''))
        .map((row) => row.map((cell) => normalizeFormText(cell.text))),
    ]),
  );
}

function tableOf(tables: ReadonlyMap<string, string[][]>, name: string): string[][] {
  const found = tables.get(name);
  if (found === undefined) throw new Error(`нет листа ${name}`);
  return found;
}

/** Записать ячейку строки листа по заголовку колонки. */
function put(table: string[][], at: number, header: string, text: string): void {
  const index = table[0]?.indexOf(header) ?? -1;
  const row = table[at];
  if (index < 0 || row === undefined) throw new Error(`нет ячейки ${header}:${at}`);
  row[index] = text;
}

/** Выдать анкету в отдельной операции хода; показанный кодом текст - в `shown`. */
async function issue(
  input: Parameters<typeof issueSupplierUpdateForm.execute>[0] = {},
  operationId = 'op-form',
  shown: string[] = [],
) {
  const context = {
    ...turnContext(USER_A, THREAD_A),
    operationId,
    noteShown: (text: string) => shown.push(text),
  };
  return issueSupplierUpdateForm.execute(input, world.host, context);
}

async function upload(tables: ReadonlyMap<string, string[][]>) {
  world.parser.tables = [...tables.values()];
  return importSuppliersFile(world.deps, {
    agentId: 'prices',
    threadId: THREAD_A,
    userId: USER_A,
    fileName: 'анкета.xlsx',
    content: new Uint8Array([1]),
  });
}

const texts = (): string[] =>
  world.chat.outbox.flatMap((item) => (item.message === undefined ? [] : [item.message.text]));
const lastText = (): string => texts().at(-1) ?? '';

async function stored(id: string): Promise<SupplierCard> {
  const card = await world.suppliers.getCard(id);
  if (card === null) throw new Error('карточки нет');
  return card;
}

describe('лист «Как заполнить» и справочник колонок', () => {
  test('первый лист: заголовок, шаги 1-2-3, листы файла, пример каждого листа', async () => {
    await issue();
    const [guide, ...rest] = workbook.files[0] ?? [];
    expect(guide?.name).toBe(FORM_GUIDE_SHEET);
    expect(rest.at(-1)?.name).toBe(FORM_REFERENCE_SHEET);
    expect(guide?.rows[0]?.[0]).toEqual({ text: FORM_GUIDE_TITLE, style: 'title' });
    const cells = guide?.rows.flat() ?? [];
    const sections = cells.filter((cell) => cell.style === 'section').map((cell) => cell.text);
    expect(sections.filter((text) => text.startsWith('Шаг '))).toHaveLength(3);
    const all = cells.map((cell) => cell.text).join('\n');
    for (const phrase of [
      'выделены пустые поля',
      'Пустая ячейка - без изменений',
      'Слово «удалить» в ячейке стирает значение',
      'Серые колонки с пометкой «(не менять)»',
      'пришлите боту в тот чат, где получили анкету',
      'спросит подтверждение',
    ]) {
      expect(all).toContain(phrase);
    }
    for (const title of ['Карточки', 'Контакты', 'Адреса', 'Продукция и услуги']) {
      expect(sections.some((text) => text.startsWith(`Лист «${title}»`))).toBe(true);
    }
    // Пометка у каждой строки-примера; роли, виды из списков, формат телефона и даты.
    const marks = (guide?.rows ?? []).filter((row) => row[0]?.text === FORM_EXAMPLE_MARK);
    const expected = FORM_RECORD_SHEETS.reduce(
      (sum, sheet) => sum + FORM_RECORD_EXAMPLES[sheet].length,
      0,
    );
    expect(marks).toHaveLength(expected);
    const examples = cells.filter((cell) => cell.style === 'example').map((cell) => cell.text);
    for (const role of Object.values(CONTACT_ROLE_LABELS)) expect(examples).toContain(role);
    for (const value of ['склад', 'нанесение', '+7 900 000-00-01', '01.12.2026', 'действующий']) {
      expect(examples).toContain(value);
    }
    expect(cells.some((cell) => cell.text === FORM_ID_HEADER)).toBe(false);
  });

  test('справочник: по листам, перенос текста и ширина колонок', async () => {
    await issue({ sections: ['contacts'], fields: ['сайт'] });
    const sheets = workbook.files[0] ?? [];
    expect(sheets.map((sheet) => sheet.name)).toEqual([
      FORM_GUIDE_SHEET,
      FORM_CARDS_SHEET,
      'Контакты',
      FORM_REFERENCE_SHEET,
    ]);
    const reference = sheets.at(-1);
    expect(reference?.columns.map((column) => column.width)).toEqual([36, 100]);
    const sections = (reference?.rows ?? [])
      .flat()
      .filter((cell) => cell.style === 'section')
      .map((cell) => cell.text);
    expect(sections).toEqual(['Лист «Карточки»', 'Лист «Контакты»']);
    const hint = (reference?.rows ?? []).find((row) => row[0]?.text === 'Сайт');
    expect(hint?.[1]).toEqual({ text: 'Адрес сайта, например example.ru.', style: 'text' });
    // Примеры только листов этого файла.
    const guide = sheets[0];
    const guideSections = (guide?.rows ?? []).flat().filter((cell) => cell.style === 'section');
    expect(guideSections.some((cell) => cell.text.includes('«Адреса»'))).toBe(false);
  });

  test('примеры листов записей заполнены правильно: разбор принимает их без замечаний', () => {
    const card = cardFromFields({ name: 'ООО «Проба»' }, CONTEXT, 'sup-probe');
    const records = FORM_RECORD_SHEETS.flatMap((sheet) =>
      FORM_RECORD_EXAMPLES[sheet].map((cells) => ({ sheet, cells: { ...cells } })),
    );
    const result = applyFormChanges(card, { cells: [], records }, CONTEXT);
    expect(result.warnings).toEqual([]);
    expect(result.card.contacts.map((contact) => contact.roles)).toEqual([
      ['director'],
      ['owner'],
      ['pragmatika_manager'],
    ]);
    expect(result.card.contacts[0]?.phone).toBe('+79000000001');
    expect(result.card.locations).toHaveLength(FORM_RECORD_EXAMPLES.locations.length);
    expect(result.card.offerings).toHaveLength(FORM_RECORD_EXAMPLES.offerings.length);
  });

  test('примеры при загрузке не читаются, даже скопированные на листы анкеты', async () => {
    await issue();
    const tables = tablesOf(workbook.files[0] ?? []);
    const guide = tableOf(tables, FORM_GUIDE_SHEET);
    // Сотрудник стёр шаги и вписал в пример настоящий id: лист всё равно не читается.
    const header = guide.findIndex((row) => row[0] === FORM_EXAMPLE_HEADER);
    guide.splice(1, header - 1);
    const [, headers = [], example = []] = guide;
    headers[0] = FORM_ID_HEADER;
    example[0] = 'sup-1';
    example[headers.indexOf('ФИО')] = 'Новый Человек';
    // Строки-примеры с пометкой вместо id скопированы на лист карточек и лист контактов.
    const cards = tableOf(tables, FORM_CARDS_SHEET);
    const card = (cards[0] ?? []).map(() => '');
    card[0] = FORM_EXAMPLE_MARK;
    cards.push(card);
    put(cards, cards.length - 1, 'Название', 'ООО «Ромашка»');
    put(cards, cards.length - 1, 'Сайт', 'romashka.example.ru');
    const contacts = tableOf(tables, 'Контакты');
    const contact = (contacts[0] ?? []).map(() => '');
    contact[0] = FORM_EXAMPLE_MARK;
    contacts.push(contact);
    put(contacts, contacts.length - 1, 'ФИО', 'Иванов Иван Иванович');
    put(contacts, contacts.length - 1, FORM_CODE_HEADER, '');
    const before = await stored('sup-1');
    expect((await upload(tables)).kind).toBe('form_nothing');
    expect(lastText()).toBe('Анкета поставщиков: изменений нет, записывать нечего.');
    expect(await stored('sup-1')).toEqual(before);
  });
});

describe('сообщение после отправки анкеты пишет код', () => {
  test('1002 поставщика: три файла по 500, листы и первый лист с примерами', async () => {
    for (let index = 0; index < 2 * SUPPLIER_BATCH_MAX_ROWS + 1; index += 1) {
      await save(`x-${index}`, { name: `Поставщик ${index}` });
    }
    const shown: string[] = [];
    const out = await issue({}, 'op-many', shown);
    expect(out).toMatchObject({ status: 'sent', suppliers: 1002, files: 3 });
    const kinds = world.chat.outbox.map((item) => (item.file === undefined ? 'text' : 'file'));
    expect(kinds).toEqual(['file', 'file', 'file', 'text']);
    const text = lastText();
    expect(text).toContain('поставщиков 1002, файлов 3 (по файлам: 500, 500, 2)');
    expect(text).toContain('потому что в одном файле не больше 500 поставщиков');
    expect(text).toContain('В каждом файле первый лист «Как заполнить» - шаги и примеры');
    expect(text).toContain(
      'Дальше отдельные листы: «Карточки», «Контакты», «Адреса», «Продукция и услуги»',
    );
    expect(text).toContain('последний - «Справочник колонок»');
    // Модель не пишет своё: текст ушёл от кода, записан как показанный, ход заканчивается.
    expect(shown).toEqual([text]);
    expect(out.message).toContain(text);
    expect(out.message).toContain('Не пересказывай');
    expect(issueSupplierUpdateForm.endsTurn).toBe(true);
    expect(issueSupplierUpdateForm.endsTurnWhen?.(out)).toBe(true);
  });

  test('один файл; деление по размеру вложения названо своей причиной', () => {
    const single = formSentText([7], []);
    expect(single).toContain('Анкета поставщиков отправлена: один файл, поставщиков 7.');
    expect(single).toContain('В файле первый лист «Как заполнить»');
    expect(single).toContain('листы: «Карточки»; последний');
    expect(single).not.toContain('Файлов несколько');
    const bySize = formSentText([250, 250], ['contacts']);
    expect(bySize).toContain('файлов 2 (по файлам: 250, 250)');
    expect(bySize).toContain('не больше предела размера вложения чата');
    expect(bySize).toContain('листы: «Карточки», «Контакты»;');
  });

  test('отказ: сообщения нет, ход не заканчивается', async () => {
    world.deps.access = undefined;
    await expect(issue()).rejects.toMatchObject({ code: 'access_denied' });
    expect(texts()).toEqual([]);
  });
});

describe('сквозной путь: выгрузка - заполнение - загрузка - показ - подтверждение', () => {
  test('каждое возвращённое поле и контакты с ролями доходят до карточки', async () => {
    await save('sup-2', { name: 'ООО «Бета»' });
    await issue({ query: 'бета' });
    const tables = tablesOf(workbook.files[0] ?? []);
    const cards = tableOf(tables, FORM_CARDS_SHEET);
    const restored = FORM_CARD_COLUMNS.filter((column) =>
      FORM_RESTORED_COLUMN_KEYS.some((key) => key === column.key),
    );
    for (const column of restored) put(cards, 1, column.header, formCardExample(column.key));
    // Заготовки недостающих ролей заполнены по примерам листа «Как заполнить».
    const contacts = tableOf(tables, 'Контакты');
    const layout = FORM_RECORD_LAYOUTS.contacts.columns;
    for (let at = 1; at < contacts.length; at += 1) {
      const role = contacts[at]?.[contacts[0]?.indexOf('Роли контакта') ?? -1] ?? '';
      const example = FORM_RECORD_EXAMPLES.contacts.find((item) => item['roles'] === role);
      if (example === undefined) throw new Error(`нет примера роли ${role}`);
      for (const column of layout) put(contacts, at, column.header, example[column.key] ?? '');
    }
    expect(contacts).toHaveLength(4);
    const before = await stored('sup-2');
    expect((await upload(tables)).kind).toBe('form_shown');
    // Показ «было - станет» до записи, карточка не изменилась.
    const preview = lastText();
    for (const column of restored) {
      expect(preview).toContain(
        `${column.header}: было пусто, станет «${formCardExample(column.key)}»`,
      );
    }
    expect(preview.match(/Контакт: новая запись/g)).toHaveLength(3);
    expect(await stored('sup-2')).toEqual(before);
    const { token } = await lastShown(world.chat, THREAD_A, world.state);
    const outcome = await createSupplierCardService(world.deps).press(
      pressOf(token, USER_A, THREAD_A, 'save'),
    );
    expect(outcome).toMatchObject({ kind: 'batch_done', updated: 1, failed: [] });
    const after = await stored('sup-2');
    expect(after).toMatchObject({
      supplierKinds: ['contract', 'branding'],
      supplies: {
        categories: [],
        brands: ['Ромашка Про', 'Василёк'],
        regions: ['Москва', 'Санкт-Петербург'],
      },
      productionCity: 'Казань',
      agencyDiscountPercent: 10,
      exclusivity: 'по направлению «ручки»',
    });
    expect(after.contacts).toEqual([
      expect.objectContaining({
        fullName: 'Иванов Иван Иванович',
        phone: '+79000000001',
        email: 'director@romashka.example.ru',
        roles: ['director'],
        isPrimary: false,
      }),
      expect.objectContaining({
        fullName: 'Петров Пётр Петрович',
        roles: ['owner'],
        source: 'выписка из реестра на 01.12.2026',
        isPrimary: false,
      }),
      expect.objectContaining({
        fullName: 'Сидорова Анна Сергеевна',
        roles: ['pragmatika_manager'],
        isPrimary: true,
      }),
    ]);
    // Анкета, выданная снова, показывает записанное: ячейки совпадают с заполненными.
    for (const column of restored) {
      expect(formCardText(after, column.key)).toBe(formCardExample(column.key));
    }
  });
});
