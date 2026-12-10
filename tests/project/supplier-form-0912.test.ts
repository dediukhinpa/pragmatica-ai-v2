import { beforeEach, describe, expect, test } from 'bun:test';
import { createSupplierCardService } from '../../src/agents/suppliers/card-approval';
import { cardFromFields, type SupplierCardFields } from '../../src/agents/suppliers/card-fields';
import { mergeDraftIntoCard } from '../../src/agents/suppliers/draft-merge';
import { importSuppliersFile } from '../../src/agents/suppliers/import-suppliers-file';
import { buildFormGuideSheet } from '../../src/agents/suppliers/update-form-guide';
import {
  FORM_CARDS_SHEET,
  FORM_CONTROL_HEADER,
  FORM_ID_HEADER,
  FORM_REMOVE_HEADER,
  FORM_REMOVE_HEADER_LEGACY,
  FORM_RETIRED_CARD_HEADERS,
  normalizeFormText,
} from '../../src/agents/suppliers/update-form-layout';
import { issueSupplierUpdateForm } from '../../src/agents/suppliers/update-form-tool';
import type {
  FormSheet,
  FormWorkbookBuilder,
} from '../../src/agents/suppliers/update-form-workbook';
import { buildShortlistCardsSheets } from '../../src/agents/order-calc/shortlist-cards-file';
import {
  normalizeSupplierCard,
  type SupplierCard,
  type SupplierContact,
} from '../../src/kit/domain/supplier-card';
import {
  INN_ALPHA,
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
 * patch-147, анкета 09.12 (Дополнения 2 и 3). Владелец отменил решение 7 patch-141: поля,
 * скрытые 08.12, снова не показываются ни в анкете, ни в файле карточек; «Основного контакта»
 * нет - основным система делает ответственного за работу с Прагматикой, иначе первого, и только
 * если помеченного нет; колонка удаления называется «Удалить строку (впишите «да»)», прежнее
 * название принимается; анкета .9 с лишними колонками загружается без падения, их значения не
 * пишутся.
 * Карточки, контакты и реквизиты вымышленные.
 */

const CONTEXT = { userId: 'u1', nowIso: '2026-05-01T10:00:00.000Z', source: 'chat' as const };
const CONTACTS_SHEET = 'Контакты';

/** Сборщик анкеты-заглушка: запоминает листы каждого файла. */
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

async function stored(id = 'sup-1'): Promise<SupplierCard> {
  const card = await world.suppliers.getCard(id);
  if (card === null) throw new Error('карточки нет');
  return card;
}

beforeEach(async () => {
  world = buildSupplierWorld();
  workbook = new RecordingWorkbook();
  world.deps.access = new SwitchableAccess();
  world.deps.formWorkbook = workbook;
  await save('sup-1', {
    name: 'ООО «Альфа»',
    inn: INN_ALPHA,
    website: 'alfa.example.ru',
    supplierKinds: ['branding'],
    brands: ['Альфа-Бренд'],
    regions: ['Казань'],
    contacts: [
      { fullName: 'Иванов Иван', phone: '+79001112233', roles: ['director'], isPrimary: true },
      { fullName: 'Петров Пётр', email: 'petrov@alfa.example.ru', messenger: '@petrov_old' },
    ],
  });
});

type FormInput = Parameters<typeof issueSupplierUpdateForm.execute>[0];

/** Выдать анкету и вернуть её листы таблицами (как их вернёт разбор файла). */
async function issue(input: FormInput = {}): Promise<Map<string, string[][]>> {
  await issueSupplierUpdateForm.execute(input, world.host, turnContext(USER_A, THREAD_A));
  const sheets = workbook.files.at(-1) ?? [];
  return new Map(
    sheets.map((sheet) => [
      sheet.name,
      sheet.rows.map((row) => row.map((cell) => normalizeFormText(cell.text))),
    ]),
  );
}

function table(tables: Map<string, string[][]>, name: string): string[][] {
  const found = tables.get(name);
  if (found === undefined) throw new Error(`нет листа ${name}`);
  return found;
}

/**
 * Колонка анкеты .9 со значениями: вставляется перед `before` (или в конец). Если анкета уже
 * выдала такую колонку, значения пишутся в неё, а не во вторую колонку с тем же заголовком.
 */
function addColumn(rows: string[][], header: string, values: readonly string[], before?: string) {
  const existing = rows[0]?.indexOf(header) ?? -1;
  if (existing >= 0) {
    rows.slice(1).forEach((row, index) => (row[existing] = values[index] ?? ''));
    return;
  }
  const at = before === undefined ? (rows[0]?.length ?? 0) : (rows[0]?.indexOf(before) ?? -1);
  if (at < 0) throw new Error(`нет колонки ${before}`);
  rows.forEach((row, index) => row.splice(at, 0, index === 0 ? header : (values[index - 1] ?? '')));
}

function setCell(rows: string[][], at: number, header: string, text: string): void {
  const index = rows[0]?.indexOf(header) ?? -1;
  const row = rows[at];
  if (index < 0 || row === undefined) throw new Error(`нет ячейки ${header}:${at}`);
  row[index] = text;
}

/** Строка листа «Контакты» по ФИО. */
function contactRow(rows: string[][], fullName: string): number {
  const column = rows[0]?.indexOf('ФИО') ?? -1;
  const at = rows.findIndex((row) => row[column] === fullName);
  if (at < 1) throw new Error(`нет контакта ${fullName}`);
  return at;
}

async function upload(tables: Map<string, string[][]>) {
  world.parser.tables = [...tables.values()];
  return importSuppliersFile(world.deps, {
    agentId: 'prices',
    threadId: THREAD_A,
    userId: USER_A,
    fileName: 'анкета.xlsx',
    content: new Uint8Array([1]),
  });
}

async function press() {
  const { token } = await lastShown(world.chat, THREAD_A, world.state);
  return createSupplierCardService(world.deps).press(pressOf(token, USER_A, THREAD_A, 'save'));
}

const lastText = (): string =>
  [...world.chat.outbox].reverse().find((item) => item.message !== undefined)?.message?.text ?? '';

const primaryOf = (card: SupplierCard): string | undefined =>
  card.contacts.find((contact) => contact.isPrimary)?.fullName;

describe('анкета .9 с отменёнными колонками загружается без падения', () => {
  test('лишние колонки названы, их значения не пишутся; остальное записывается', async () => {
    const tables = await issue();
    const cards = table(tables, FORM_CARDS_SHEET);
    // Раскладка .9: колонки вида, брендов и регионов на основном листе с новыми значениями.
    addColumn(cards, 'Вид поставщика', ['готовая складская продукция'], FORM_CONTROL_HEADER);
    addColumn(cards, 'Бренды', ['Чужой-Бренд'], FORM_CONTROL_HEADER);
    addColumn(cards, 'Регионы', ['Сочи'], FORM_CONTROL_HEADER);
    setCell(cards, 1, 'Сайт', 'alfa-new.example.ru');
    // Лист «Контакты» .9: мессенджер, основной контакт и прежнее название колонки удаления.
    const contacts = table(tables, CONTACTS_SHEET);
    const petrov = contactRow(contacts, 'Петров Пётр');
    const values = contacts.slice(1).map((_row, index) => (index + 1 === petrov ? '@new' : ''));
    const primary = contacts.slice(1).map((_row, index) => (index + 1 === petrov ? 'да' : ''));
    addColumn(contacts, 'Мессенджер', values, FORM_REMOVE_HEADER);
    addColumn(contacts, 'Основной контакт', primary, FORM_REMOVE_HEADER);
    setCell(contacts, 0, FORM_REMOVE_HEADER, FORM_REMOVE_HEADER_LEGACY);

    expect((await upload(tables)).kind).toBe('form_shown');
    const shown = lastText();
    expect(shown).toContain(
      'лист карточек: колонки «Вид поставщика», «Бренды», «Регионы» больше не используются, ' +
        'значения из них не записаны.',
    );
    expect(shown).toContain(
      'лист «Контакты»: колонки «Мессенджер», «Основной контакт» больше не используются',
    );
    expect(shown).toContain('alfa-new.example.ru');
    expect(shown).not.toContain('Чужой-Бренд');
    expect(shown).not.toContain('@new');
    await press();

    const after = await stored();
    expect(after.website).toBe('alfa-new.example.ru');
    expect(after.supplies.brands).toEqual(['Альфа-Бренд']);
    expect(after.supplies.regions).toEqual(['Казань']);
    expect(after.supplierKinds).toEqual(['branding']);
    const petrovAfter = after.contacts.find((item) => item.fullName === 'Петров Пётр');
    expect(petrovAfter?.messenger).toBe('@petrov_old');
    expect(primaryOf(after)).toBe('Иванов Иван');
  });

  test('одна лишняя колонка - предупреждение в единственном числе', async () => {
    const tables = await issue();
    addColumn(table(tables, FORM_CARDS_SHEET), 'Краткая сводка', ['другая сводка']);
    setCell(table(tables, FORM_CARDS_SHEET), 1, 'Сайт', 'alfa-2.example.ru');
    expect((await upload(tables)).kind).toBe('form_shown');
    expect(lastText()).toContain(
      'лист карточек: колонка «Краткая сводка» больше не используется, значения из неё не ' +
        'записаны.',
    );
  });

  test('«да» под прежним и под новым названием колонки удаляет строку', async () => {
    for (const header of [FORM_REMOVE_HEADER_LEGACY, FORM_REMOVE_HEADER]) {
      await save('sup-1', {
        name: 'ООО «Альфа»',
        inn: INN_ALPHA,
        contacts: [
          { fullName: 'Иванов Иван', roles: ['director'], isPrimary: true },
          { fullName: 'Петров Пётр', email: 'petrov@alfa.example.ru' },
        ],
      });
      const tables = await issue();
      const contacts = table(tables, CONTACTS_SHEET);
      setCell(contacts, 0, FORM_REMOVE_HEADER, header);
      setCell(contacts, contactRow(contacts, 'Петров Пётр'), header, 'да');
      expect((await upload(tables)).kind).toBe('form_shown');
      await press();
      expect((await stored()).contacts.map((item) => item.fullName)).toEqual(['Иванов Иван']);
    }
  });
});

describe('колонки анкеты и файла карточек после отмены решения 7', () => {
  test('основной лист без скрытых 08.12; «Контакты» без мессенджера и основного', async () => {
    const tables = await issue();
    const headers = table(tables, FORM_CARDS_SHEET)[0] ?? [];
    for (const header of FORM_RETIRED_CARD_HEADERS) expect(headers).not.toContain(header);
    // 7 колонок отменённого решения 7 и 2 дубля листа «Адреса» (адрес, перевозчик; patch-148).
    expect(FORM_RETIRED_CARD_HEADERS).toHaveLength(9);
    const contactHeaders = table(tables, CONTACTS_SHEET)[0] ?? [];
    expect(contactHeaders).not.toContain('Мессенджер');
    expect(contactHeaders).not.toContain('Основной контакт');
    expect(contactHeaders).toContain('Удалить строку (впишите «да»)');
    expect(contactHeaders).not.toContain(FORM_REMOVE_HEADER_LEGACY);
  });

  test('файл карточек шорт-листа без этих полей; данные в базе остаются', async () => {
    const card = await stored();
    const [cards, contacts] = buildShortlistCardsSheets([card]);
    const shown = JSON.stringify([cards?.rows, contacts?.rows]);
    for (const value of ['Альфа-Бренд', '@petrov_old', 'услуги по нанесению']) {
      expect(shown).not.toContain(value);
    }
    expect(contacts?.columns).not.toContain('Основной контакт');
    expect(card.supplies.brands).toEqual(['Альфа-Бренд']);
  });

  test('первый лист анкеты объясняет колонку удаления', () => {
    const text = buildFormGuideSheet([], ['contacts'])
      .rows.flat()
      .map((cell) => cell.text)
      .join('\n');
    expect(text).toContain(`«да» в колонке «${FORM_REMOVE_HEADER}»`);
    expect(text).toContain('убирает эту строку');
  });
});

describe('основной контакт ставит система, помеченного не сбрасывает', () => {
  const contact = (fullName: string, extra: Partial<SupplierContact> = {}): SupplierContact => ({
    fullName,
    isPrimary: false,
    ...extra,
  });
  const card = (contacts: SupplierContact[]): SupplierCard =>
    normalizeSupplierCard({ ...cardFromFields({ name: 'ООО «Проба»' }, CONTEXT, 'p'), contacts });

  test('не помечен никто: ответственный за работу с Прагматикой, иначе первый', () => {
    const managed = card([contact('Первый'), contact('Ответ', { roles: ['pragmatika_manager'] })]);
    expect(primaryOf(managed)).toBe('Ответ');
    expect(primaryOf(card([contact('Первый'), contact('Второй')]))).toBe('Первый');
  });

  test('помеченный основной остаётся, даже если есть ответственный', () => {
    const kept = card([
      contact('Отмеченный', { isPrimary: true }),
      contact('Ответ', { roles: ['pragmatika_manager'] }),
    ]);
    expect(primaryOf(kept)).toBe('Отмеченный');
  });

  test('анкета без колонки основного: новый ответственный не отнимает отметку', async () => {
    const tables = await issue();
    const contacts = table(tables, CONTACTS_SHEET);
    const header = contacts[0] ?? [];
    const row = header.map(() => '');
    row[header.indexOf(FORM_ID_HEADER)] = 'sup-1';
    row[header.indexOf('Роли контакта')] = 'ответственный за работу с Прагматикой';
    row[header.indexOf('ФИО')] = 'Сидорова Анна';
    contacts.push(row);
    expect((await upload(tables)).kind).toBe('form_shown');
    await press();
    const after = await stored();
    expect(after.contacts.map((item) => item.fullName)).toContain('Сидорова Анна');
    expect(primaryOf(after)).toBe('Иванов Иван');
  });

  test('слияние с непроверенной карточкой: без контактов основным станет ответственный', () => {
    const target = cardFromFields({ name: 'ООО «Цель»' }, CONTEXT, 't');
    const draft = card([contact('Первый'), contact('Ответ', { roles: ['pragmatika_manager'] })]);
    const merged = mergeDraftIntoCard({ ...target, contacts: [] }, draft, {
      userId: 'u1',
      nowIso: CONTEXT.nowIso,
    });
    expect(primaryOf(merged)).toBe('Ответ');
    expect(merged.contacts.filter((item) => item.isPrimary)).toHaveLength(1);
  });

  test('слияние: помеченный основной цели остаётся, ответственный донора - нет', () => {
    const target = card([contact('Отмеченный', { isPrimary: true })]);
    const draft = card([contact('Ответ', { roles: ['pragmatika_manager'] })]);
    const merged = mergeDraftIntoCard(target, draft, { userId: 'u1', nowIso: CONTEXT.nowIso });
    expect(merged.contacts.map((item) => item.fullName)).toEqual(['Отмеченный', 'Ответ']);
    expect(primaryOf(merged)).toBe('Отмеченный');
    expect(merged.contacts.filter((item) => item.isPrimary)).toHaveLength(1);
  });
});
