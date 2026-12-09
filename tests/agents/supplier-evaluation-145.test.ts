import { beforeEach, describe, expect, test } from 'bun:test';
import type { SupplierCard } from '../../src/kit/domain/supplier-card';
import {
  SHORTLIST_CARD_FIELDS,
  SHORTLIST_EVALUATION_FIELDS,
  buildShortlistCardsSheet,
} from '../../src/agents/order-calc/shortlist-cards-file';
import { createSupplierCardService } from '../../src/agents/suppliers/card-approval';
import { cardFromFields, type SupplierCardFields } from '../../src/agents/suppliers/card-fields';
import { importSuppliersFile } from '../../src/agents/suppliers/import-suppliers-file';
import {
  EVALUATION_BLOCK_TITLE,
  EVALUATION_COLUMN_KEYS,
  SUPPLIER_FILE_COLUMNS,
  evaluationColumnHeader,
  type EvaluationColumnKey,
} from '../../src/agents/suppliers/supplier-template';
import {
  FORM_EVALUATION_SECTION,
  FORM_EXAMPLE_HEADER,
  FORM_GUIDE_SHEET,
  FORM_REFERENCE_SHEET,
} from '../../src/agents/suppliers/update-form-guide';
import {
  FORM_CARDS_SHEET,
  FORM_CARD_COLUMNS,
  formCardExample,
  normalizeFormText,
} from '../../src/agents/suppliers/update-form-layout';
import { issueSupplierUpdateForm } from '../../src/agents/suppliers/update-form-tool';
import type {
  FormCell,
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
 * Блок «Оценка поставщика» (patch-145, раздел 9 инструкции; решение владельца 09.12.2026): в
 * файле карточек после шорт-листа и в анкете поставщиков, с загрузкой анкеты в карточку. Только
 * синтетика.
 */

// Карточки заведены раньше «сейчас» мира: иначе запись после показа сочтётся чужой правкой.
const CONTEXT = { userId: 'u1', nowIso: '2026-05-01T10:00:00.000Z', source: 'chat' as const };

/** Восемь пунктов раздела 9 и колонки блока за ними: брак и рекламации - две соседние. */
const ITEMS: ReadonlyArray<readonly [string, readonly EvaluationColumnKey[]]> = [
  ['сильные стороны', ['strengths']],
  ['слабые стороны', ['weaknesses']],
  ['брак и рекламации', ['defectRatePercent', 'claimsHandling']],
  ['конкурентные преимущества', ['competitiveAdvantages']],
  ['заказчики', ['customers']],
  ['оборот', ['turnover']],
  ['основной ОКВЭД', ['okved']],
  ['численность', ['employeeCount']],
];
const ITEM_COUNT = 8;

/** Синтетическая карточка, где заполнены все поля блока. */
const FULL_FIELDS: SupplierCardFields = {
  name: 'ООО «Синтетика Оценка»',
  strengths: 'тиражи от 1000',
  weaknesses: 'срочные заказы',
  defectRatePercent: 1.5,
  claimsHandling: 'замена за 10 дней',
  competitiveAdvantages: 'своё производство',
  customers: 'сети магазинов',
  turnoverByYear: [
    { year: 2025, rub: 150_000_000 },
    { year: 2024, rub: 120_000_000 },
  ],
  turnoverRub: 90_000_000,
  okved: '32.99',
  employeeCount: 120,
};

/** Значения блока у этой карточки - в файле карточек (числа - числами) и в анкете. */
const FULL_VALUES: Readonly<Record<EvaluationColumnKey, string | number>> = {
  strengths: 'тиражи от 1000',
  weaknesses: 'срочные заказы',
  defectRatePercent: 1.5,
  claimsHandling: 'замена за 10 дней',
  competitiveAdvantages: 'своё производство',
  customers: 'сети магазинов',
  // Обороты по годам есть - прежняя сумма без года не показывается.
  turnover: '2025: 150000000; 2024: 120000000',
  okved: '32.99',
  employeeCount: 120,
};

const cardOf = (fields: SupplierCardFields, id = 'sup-eval'): SupplierCard =>
  cardFromFields(fields, CONTEXT, id);

describe('блок «Оценка поставщика»: состав', () => {
  test('восемь пунктов раздела 9 = колонки блока по порядку = раздел 10.9 шаблона', () => {
    expect(ITEMS).toHaveLength(ITEM_COUNT);
    expect(ITEMS.flatMap(([, keys]) => keys)).toEqual([...EVALUATION_COLUMN_KEYS]);
    const section = SUPPLIER_FILE_COLUMNS.filter((column) => column.section.startsWith('10.9'));
    expect(section.map((column) => column.key)).toEqual([...EVALUATION_COLUMN_KEYS]);
    // Банка и заметок в блоке нет.
    for (const key of ['bankName', 'bik', 'settlementAccount', 'note']) {
      expect(EVALUATION_COLUMN_KEYS.some((item) => item === key)).toBe(false);
    }
  });
});

describe('файл карточек шорт-листа: блок после остальных колонок', () => {
  const block = (card: SupplierCard): unknown[] =>
    (buildShortlistCardsSheet([card]).rows[0] ?? []).slice(SHORTLIST_CARD_FIELDS.length);

  test('все поля заполнены: колонки блока в конце листа, значения карточки', () => {
    const sheet = buildShortlistCardsSheet([cardOf(FULL_FIELDS)]);
    expect(sheet.columns).toHaveLength(
      SHORTLIST_CARD_FIELDS.length + EVALUATION_COLUMN_KEYS.length,
    );
    // Блок виден по названию в начале заголовка; дальше - колонка анкеты (полностью - в
    // тесте состава столбцов файла).
    const titles = sheet.columns.slice(SHORTLIST_CARD_FIELDS.length);
    titles.forEach((title, index) => {
      const header = evaluationColumnHeader(EVALUATION_COLUMN_KEYS[index] ?? 'strengths');
      expect(title.toLowerCase()).toBe(`${EVALUATION_BLOCK_TITLE}: ${header}`.toLowerCase());
    });
    expect(block(cardOf(FULL_FIELDS))).toEqual(
      EVALUATION_COLUMN_KEYS.map((key) => FULL_VALUES[key]),
    );
    expect(SHORTLIST_EVALUATION_FIELDS).toHaveLength(EVALUATION_COLUMN_KEYS.length);
  });

  test('пустые поля - пустые ячейки, колонки блока есть всегда', () => {
    const sheet = buildShortlistCardsSheet([cardOf({ name: 'ООО «Пусто»' })]);
    expect(sheet.columns).toHaveLength(
      SHORTLIST_CARD_FIELDS.length + EVALUATION_COLUMN_KEYS.length,
    );
    expect(block(cardOf({ name: 'ООО «Пусто»' }))).toEqual(
      EVALUATION_COLUMN_KEYS.map(() => null),
    );
    // Пробелы - тоже пусто, а не ячейка с пробелами.
    expect(block(cardOf({ name: 'ООО «Пробел»', strengths: '   ' }))[0]).toBeNull();
  });

  test('оборот: без лет - прежняя сумма числом; брака 0% - ноль, а не пусто', () => {
    const turnover = EVALUATION_COLUMN_KEYS.indexOf('turnover');
    const defect = EVALUATION_COLUMN_KEYS.indexOf('defectRatePercent');
    const old = block(cardOf({ name: 'ООО «Старый оборот»', turnoverRub: 5_000_000 }));
    expect(old[turnover]).toBe(5_000_000);
    const zero = block(cardOf({ name: 'ООО «Без брака»', defectRatePercent: 0 }));
    expect(zero[defect]).toBe(0);
  });

  test('ячейка блока не становится формулой', () => {
    const [cell] = block(cardOf({ name: 'ООО «Формула»', strengths: '=1+1' }));
    expect(cell).toBe("'=1+1");
  });
});

/** Сборщик-заглушка: запоминает листы каждого файла анкеты. */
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
  return world.suppliers.saveCard(cardOf(fields, id));
}

function sheetOf(file: readonly FormSheet[] | undefined, name: string): FormSheet {
  const found = file?.find((sheet) => sheet.name === name);
  if (found === undefined) throw new Error(`нет листа ${name}`);
  return found;
}

type FormInput = Parameters<typeof issueSupplierUpdateForm.execute>[0];

async function issue(input: FormInput): Promise<void> {
  await issueSupplierUpdateForm.execute(input, world.host, turnContext(USER_A, THREAD_A));
}

/** Заголовки колонок блока в анкете - как в шаблоне, без названия блока. */
const BLOCK_HEADERS = EVALUATION_COLUMN_KEYS.map(evaluationColumnHeader);

beforeEach(() => {
  world = buildSupplierWorld();
  workbook = new RecordingWorkbook();
  world.deps.access = new SwitchableAccess();
  world.deps.formWorkbook = workbook;
});

describe('анкета: блок на листе «Карточки», в «Как заполнить» и в справочнике', () => {
  test('все поля заполнены: колонки блока подряд, значения карточки', async () => {
    await save('sup-full', FULL_FIELDS);
    await issue({});
    const cards = sheetOf(workbook.files[0], FORM_CARDS_SHEET);
    const headers = (cards.rows[0] ?? []).map((cell) => cell.text);
    const start = headers.indexOf(BLOCK_HEADERS[0] ?? '');
    expect(start).toBeGreaterThan(0);
    expect(headers.slice(start, start + BLOCK_HEADERS.length)).toEqual(BLOCK_HEADERS);
    const row = (cards.rows[1] ?? []).slice(start, start + BLOCK_HEADERS.length);
    expect(row.map((cell) => cell.text)).toEqual(
      EVALUATION_COLUMN_KEYS.map((key) => String(FULL_VALUES[key])),
    );
  });

  test('пустые поля - пустые ячейки, выделенные для заполнения', async () => {
    await save('sup-empty', { name: 'ООО «Пусто»' });
    await issue({});
    const cards = sheetOf(workbook.files[0], FORM_CARDS_SHEET);
    const headers = (cards.rows[0] ?? []).map((cell) => cell.text);
    const cells = BLOCK_HEADERS.map((header) => cards.rows[1]?.[headers.indexOf(header)]);
    expect(cells).toEqual(BLOCK_HEADERS.map((): FormCell => ({ text: '', style: 'empty' })));
  });

  test('«Как заполнить»: блок отдельным примером; справочник - отдельным разделом', async () => {
    await save('sup-full', FULL_FIELDS);
    await issue({});
    const file = workbook.files[0];
    const guide = sheetOf(file, FORM_GUIDE_SHEET).rows;
    const section = `${FORM_EVALUATION_SECTION}: пример (не заполнять)`;
    const at = guide.findIndex((row) => row[0]?.text === section);
    expect(at).toBeGreaterThan(0);
    const header = guide.findIndex((row, index) => index > at && row[0]?.text === 'Колонка');
    expect(guide[header]?.[1]?.text).toBe(FORM_EXAMPLE_HEADER);
    const examples = guide.slice(header + 1, header + 1 + BLOCK_HEADERS.length);
    expect(examples.map((row) => row.map((cell) => cell.text))).toEqual(
      EVALUATION_COLUMN_KEYS.map((key) => [evaluationColumnHeader(key), formCardExample(key)]),
    );
    for (const row of examples) {
      expect(row[1]?.style).toBe('example');
      expect(row[1]?.text).not.toBe('');
    }
    // Пример остальных колонок блок не повторяет; в «Листах файла» блок назван.
    const before = guide.slice(0, at).map((row) => row[0]?.text ?? '');
    for (const title of BLOCK_HEADERS) expect(before).not.toContain(title);
    const notes = guide.flat().map((cell) => cell.text);
    expect(notes.some((text) => text.includes(`блок «${EVALUATION_BLOCK_TITLE}»`))).toBe(true);
    const reference = sheetOf(file, FORM_REFERENCE_SHEET).rows;
    const sections = reference.flat().filter((cell) => cell.style === 'section');
    expect(sections.map((cell) => cell.text).slice(0, 2)).toEqual([
      `Лист «${FORM_CARDS_SHEET}»`,
      FORM_EVALUATION_SECTION,
    ]);
    const blockAt = reference.findIndex((row) => row[0]?.text === FORM_EVALUATION_SECTION);
    const hints = reference.slice(blockAt + 2, blockAt + 2 + BLOCK_HEADERS.length);
    expect(hints.map((row) => row[0]?.text)).toEqual(BLOCK_HEADERS);
  });

  test('анкета без колонок блока: ни примера, ни раздела справочника', async () => {
    await save('sup-full', FULL_FIELDS);
    await issue({ fields: ['сайт'] });
    const file = workbook.files[0];
    const texts = [FORM_GUIDE_SHEET, FORM_REFERENCE_SHEET].flatMap((name) =>
      sheetOf(file, name).rows.flat().map((cell) => cell.text),
    );
    expect(texts.some((text) => text.includes(EVALUATION_BLOCK_TITLE))).toBe(false);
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

describe('загрузка заполненной анкеты: блок пишется в карточку', () => {
  test('примеры блока -> «было - станет» -> подтверждение -> карточка и файл', async () => {
    await save('sup-new', { name: 'ООО «Новая Оценка»' });
    await issue({ query: 'новая оценка' });
    const tables = tablesOf(workbook.files[0] ?? []);
    const cards = tables.get(FORM_CARDS_SHEET);
    const headers = cards?.[0] ?? [];
    const row = cards?.[1];
    if (row === undefined) throw new Error('нет строки карточки');
    const columns = FORM_CARD_COLUMNS.filter((column) =>
      EVALUATION_COLUMN_KEYS.some((key) => key === column.key),
    );
    expect(columns).toHaveLength(EVALUATION_COLUMN_KEYS.length);
    for (const column of columns) row[headers.indexOf(column.header)] = formCardExample(column.key);
    world.parser.tables = [...tables.values()];
    const outcome = await importSuppliersFile(world.deps, {
      agentId: 'prices',
      threadId: THREAD_A,
      userId: USER_A,
      fileName: 'анкета.xlsx',
      content: new Uint8Array([1]),
    });
    expect(outcome.kind).toBe('form_shown');
    const shown = world.chat.outbox.flatMap((item) => item.message?.text ?? []).at(-1) ?? '';
    // Показ до записи: каждая колонка блока, число брака - в виде, в каком запишется.
    for (const column of columns) expect(shown).toContain(`${column.header}: было пусто, станет «`);
    expect(shown).toContain('Процент брака: было пусто, станет «1.5»');
    // До подтверждения карточка не меняется.
    expect((await world.suppliers.getCard('sup-new'))?.strengths).toBeUndefined();
    const { token } = await lastShown(world.chat, THREAD_A, world.state);
    const pressed = await createSupplierCardService(world.deps).press(
      pressOf(token, USER_A, THREAD_A, 'save'),
    );
    expect(pressed).toMatchObject({ kind: 'batch_done', updated: 1, failed: [] });
    const after = await world.suppliers.getCard('sup-new');
    expect(after).toMatchObject({
      strengths: 'крупные тиражи',
      weaknesses: 'срочные заказы',
      defectRatePercent: 1.5,
      claimsHandling: 'замена за свой счёт за 10 дней',
      competitiveAdvantages: 'свои станки',
      customers: 'крупный ритейл',
      turnoverByYear: [
        { year: 2025, rub: 150_000_000 },
        { year: 2024, rub: 120_000_000 },
        { year: 2023, rub: 100_000_000 },
      ],
      okved: '32.99',
      employeeCount: 120,
    });
    // Записанное из анкеты видно в блоке файла карточек.
    if (after === null) throw new Error('карточки нет');
    const fileRow = buildShortlistCardsSheet([after]).rows[0] ?? [];
    expect(fileRow.slice(SHORTLIST_CARD_FIELDS.length)).toEqual([
      'крупные тиражи',
      'срочные заказы',
      1.5,
      'замена за свой счёт за 10 дней',
      'свои станки',
      'крупный ритейл',
      '2025: 150000000; 2024: 120000000; 2023: 100000000',
      '32.99',
      120,
    ]);
  });
});
