import { describe, expect, test } from 'bun:test';
import { mismatchOf } from '../../src/assembly/final-numbers-guard';
import { writeTransferAttempt } from '../../src/agents/site-export/photo-rows';
import {
  noteTransfer,
  resetTransferTally,
  transferTallyOf,
} from '../../src/assembly/site-budget-guard';
import { fileRows, transferredRows } from '../../src/assembly/site-failure-salvage';
import type { DocumentParser, ParsedDocument } from '@business-ai/core';
import { fillTemplateRows } from '../../src/agents/site-export/fill-template-rows';
import { prepareCleanTemplate } from '../../src/agents/site-export/prepare-clean-template';
import { loadWorkbook, saveWorkbook } from '../../src/agents/site-export/template-store';
import {
  isWeightText,
  looksLikePriceHeader,
  transferTemplateRows,
} from '../../src/agents/site-export/transfer-template-rows';
import { SHEET_MAIN, buildTemplateWorld } from '../agents/site-template-support';

/**
 * Стенд b5, вид retry7 (срочная 71): семь переносов подряд с «плывущими» headerRows/firstRow и
 * lastRow давали 25 строк вместо 20. Строка книги привязана к строке источника: повтор той же
 * строки заменяет её. Раскладка и данные выдуманы, шаги плана как в stub-model-failures.
 */

const COLS = 12;
const SETS = 20;
const PRICE_HEAD = 'Цена, руб./шт. в т.ч. НДС';
const PRICE_TO = 'Стоимость при минимальном тираже, руб./шт. С НДС';

/**
 * Раскладка боевого прайса (синтетика): шапка 6 строк, секция в строке 7, позиции с 8-й,
 * названия с пробелом перед запятой, «гр.», табами, переводом строки в начале и строкой размера.
 */
function priceTable(): string[][] {
  const blank = () => Array.from({ length: COLS }, () => '');
  const rows: string[][] = [];
  for (let i = 0; i < 5; i += 1) rows.push(blank());
  rows[1] = ['', 'Организация', ...Array<string>(COLS - 2).fill('')];
  const head = blank();
  head[1] = 'Подарочные наборы';
  head[4] = 'Масса нетто';
  head[5] = 'масса брутто';
  head[6] = 'Срок годности';
  head[7] = PRICE_HEAD;
  head[8] = 'Кол-во';
  head[9] = 'Сумма, руб.';
  head[10] = 'Артикул';
  rows.push(head);
  const section = (title: string) => {
    const row = blank();
    row[1] = title;
    rows.push(row);
  };
  section('Подарочные наборы');
  for (let n = 0; n < SETS; n += 1) {
    if (n === 4 || n === 8 || n === 12 || n === 15 || n === 18) section('Коробка-книжка, размер');
    const row = blank();
    row[0] = String(n + 1);
    const lead = n % 3 === 2 ? '\n' : '';
    const dot = n % 2 === 0 ? '.' : '';
    const gap = n % 2 === 0 ? '"Радость ' + n + '"' : '«Набор ' + n + '» ,';
    row[3] = `${lead}Подарочный набор ${gap} ${500 + n}гр${dot}\n1.\tШоколад «А»\n2.Мёд\n` +
      `                    Размер 24,5х17х6,5см`;
    row[4] = String(500 + n);
    row[5] = String(700 + n);
    row[6] = '10';
    row[7] = String(1000 + n);
    row[9] = '=H*I';
    row[10] = `104-${1010 + n}`;
    rows.push(row);
  }
  rows.push(Object.assign(blank(), { 3: 'Итого ' }));
  return rows;
}

const parserOf = (table: string[][]): DocumentParser =>
  ({
    async parse(): Promise<ParsedDocument> {
      return {
        text: 'x', tables: [table], needsOcr: false, hasHiddenContent: false,
        hiddenSheets: [], truncated: false, warnings: [],
      } as unknown as ParsedDocument;
    },
  }) as unknown as DocumentParser;

const MAPPING = [
  { from: 3, to: 'Название' },
  { from: 7, to: PRICE_TO, multiplier: 1.7 },
  { from: 10, to: 'Артикул' },
];
const call = { tableIndex: 0, overwrite: false, requestedByEmployee: false, stampManager: true };

async function setup(table: string[][] = priceTable()) {
  const world = await buildTemplateWorld();
  world.deps.parser = parserOf(table);
  world.setChatFile('прайс.xlsx', new Uint8Array([1]));
  const { workbookId = '' } = await prepareCleanTemplate.execute({}, world.deps, world.ctx);
  const book = async () => {
    const loaded = await loadWorkbook(world.deps, workbookId);
    const model = JSON.parse(new TextDecoder().decode(loaded.bytes)) as {
      cells: Record<string, Record<string, string | number>>;
    };
    return model.cells[SHEET_MAIN] ?? {};
  };
  const transfer = (
    extra: Record<string, unknown>,
    mapping = MAPPING,
    ctx: typeof world.ctx = world.ctx,
  ) =>
    transferTemplateRows.execute(
      { ...call, workbookId, file: 'прайс.xlsx', headerRows: 7, mapping, ...extra } as never,
      world.deps,
      ctx,
    );
  /** Ручная правка ячейки листа вне инструментов переноса. */
  const editByHand = async (ref: string, value: string) => {
    const loaded = await loadWorkbook(world.deps, workbookId);
    const model = JSON.parse(new TextDecoder().decode(loaded.bytes)) as {
      cells: Record<string, Record<string, string | number>>;
    };
    (model.cells[SHEET_MAIN] ??= {})[ref] = value;
    await saveWorkbook(
      world.deps,
      workbookId,
      { ...loaded.record, bytes: new TextEncoder().encode(JSON.stringify(model)),
        revision: loaded.record.revision + 1 },
      loaded.record.revision,
    );
  };
  /** Ячейка и метка записанного на другом листе: перенос её трогать не должен. */
  const otherSheetMark = async (sheet: string, ref: string, value: string) => {
    const loaded = await loadWorkbook(world.deps, workbookId);
    const model = JSON.parse(new TextDecoder().decode(loaded.bytes)) as {
      cells: Record<string, Record<string, string | number>>;
    };
    (model.cells[sheet] ??= {})[ref] = value;
    await saveWorkbook(
      world.deps,
      workbookId,
      { ...loaded.record, bytes: new TextEncoder().encode(JSON.stringify(model)),
        revision: loaded.record.revision + 1,
        written: [...loaded.record.written, `${sheet}!${ref}`] },
      loaded.record.revision,
    );
  };
  const rawBook = async () => {
    const loaded = await loadWorkbook(world.deps, workbookId);
    return JSON.parse(new TextDecoder().decode(loaded.bytes)) as {
      cells: Record<string, Record<string, string | number>>;
    };
  };
  const nextTurn = (turn: number) => ({ ...world.ctx, turnNumber: turn });
  return { world, workbookId, book, transfer, editByHand, nextTurn, otherSheetMark, rawBook };
}

const filledRows = (cells: Record<string, unknown>): number[] =>
  Object.keys(cells)
    .filter((ref) => /^H\d+$/.test(ref) && cells[ref] !== '' && Number(ref.slice(1)) >= 12)
    .map((ref) => Number(ref.slice(1)))
    .sort((a, b) => a - b);


const H = 6;
/** До какой строки книги сервис отдаёт примеры. */
const EXAMPLES_SHOWN_UP_TO = 14;
/** Те же семь вызовов, что у модели-имитации стенда (retry7Of). */
const RETRY7: ReadonlyArray<Record<string, unknown>> = [
  { headerRows: H },
  { headerRows: H - 1 },
  { headerRows: H + 1, lastRow: 35 },
  { headerRows: H, lastRow: 30 },
  { headerRows: H + 1, lastRow: 20 },
  { headerRows: H, lastRow: 14 },
  { headerRows: H, firstRow: H + 1 + 2 },
];

/** Строки-примеры оператора в шаблоне (12-14): их перенос трогать не должен. */
async function withExamples() {
  const ctx = await setup();
  // Сервис разбора отдаёт строки не целиком (предел примеров): дальше первых строк книга
  // по тексту не видна, и повтор по названию и артикулу найти нельзя.
  const inner = ctx.world.deps.workbook;
  if (inner === undefined) throw new Error('нет сервиса книги');
  const realInspect = inner.inspect.bind(inner);
  inner.inspect = async (args: Parameters<typeof inner.inspect>[0]) => {
    const structure = await realInspect(args);
    return {
      ...structure,
      exampleRows: structure.exampleRows.filter((row) => row.row <= EXAMPLES_SHOWN_UP_TO),
      examplesTruncated: true,
    };
  };
  for (const [i, ref] of ['12', '13', '14'].entries()) {
    await ctx.editByHand(`H${ref}`, `Пример оператора ${i + 1}`);
    await ctx.editByHand(`I${ref}`, `EX-${i + 1}`);
  }
  return ctx;
}


/** Строк книги по учёту попытки переноса (то, что показывает сводка охраны итога). */
const FIRST_FILL_ROWS = ['Набор Дополнительный 1', 'Набор Дополнительный 2'];
const PORTION_END = 14;
const PARTIAL_START = 9;
const MOVED_SMALL = 6;

describe('transferredRows: число строк, перенесённых из источника', () => {
  test('retry7: 20 из 20', async () => {
    const { world, workbookId, transfer } = await withExamples();
    for (const extra of RETRY7) await transfer(extra);
    expect(await transferredRows(world.deps, workbookId)).toBe(SETS);
  });

  test('частичный повтор: короткий диапазон, затем firstRow внутри него', async () => {
    const { world, workbookId, transfer } = await withExamples();
    await transfer({ headerRows: H, lastRow: PORTION_END });
    await transfer({ headerRows: H, firstRow: PARTIAL_START });
    expect(await transferredRows(world.deps, workbookId)).toBe(SETS);
  });

  test('продолжение порциями: 7-14, затем с 15', async () => {
    const { world, workbookId, transfer } = await withExamples();
    await transfer({ headerRows: H, lastRow: PORTION_END });
    await transfer({ headerRows: H, firstRow: PORTION_END + 1 });
    expect(await transferredRows(world.deps, workbookId)).toBe(SETS);
  });

  test('три примера под шапкой + 20 переносов: 20', async () => {
    const { world, workbookId, transfer } = await withExamples();
    await transfer({ headerRows: H });
    expect(await transferredRows(world.deps, workbookId)).toBe(SETS);
  });

  test('перенос 7-14, дозаполнение двух строк fillTemplateRows: 6, не 8', async () => {
    const { world, workbookId, transfer } = await setup();
    await transfer({ headerRows: H, lastRow: PORTION_END });
    await fillTemplateRows.execute(
      {
        workbookId,
        requestedByEmployee: false,
        confirmedByEmployee: false,
        overwrite: false,
        stampManager: true,
        items: FIRST_FILL_ROWS.map((value) => ({ cells: [{ column: 'Название', value }] })),
      },
      world.deps,
      world.ctxOf('op-fill'),
    );
    expect(await transferredRows(world.deps, workbookId)).toBe(MOVED_SMALL);
  });
});

describe('перенос ничего не записал, строки дописал fillTemplateRows', () => {
  const FILLED_ROWS = [15, 16];
  const FILL_COUNT = 2;
  const FILE_ROWS_AFTER_FILL = 8;
  const IN_FILE_TEXT = 'В файле 8 позиций.';

  test('пар нет, вызов переноса был: перенесено 0, в файле 2', async () => {
    const world = await buildTemplateWorld();
    await writeTransferAttempt(world.deps, 'wb-zero', {
      turnNumber: 1,
      source: 'прайс.xlsx#0',
      attempt: 1,
      rows: FILLED_ROWS,
      sourceRows: [],
      pairs: [],
      coverage: [],
      lastCall: { first: 7, last: 14 },
    });
    expect(await transferredRows(world.deps, 'wb-zero')).toBe(0);
    expect(await fileRows(world.deps, 'wb-zero')).toBe(FILL_COUNT);
  });

  test('6 перенесено + 2 дозаполнено: в файле 8, перенесено 6', async () => {
    const { world, workbookId, transfer } = await setup();
    await transfer({ headerRows: H, lastRow: PORTION_END });
    await fillTemplateRows.execute(
      {
        workbookId,
        requestedByEmployee: false,
        confirmedByEmployee: false,
        overwrite: false,
        stampManager: true,
        items: FIRST_FILL_ROWS.map((value) => ({ cells: [{ column: 'Название', value }] })),
      },
      world.deps,
      world.ctxOf('op-fill'),
    );
    expect(await transferredRows(world.deps, workbookId)).toBe(MOVED_SMALL);
    expect(await fileRows(world.deps, workbookId)).toBe(FILE_ROWS_AFTER_FILL);
  });

  test('верное «в файле 8 позиций» при 6+2 не заменяется сверкой', () => {
    resetTransferTally();
    noteTransfer('wb-x', { rowsRead: 6, rowsTransferred: 6, rowsNotTransferred: 0 });
    const tally = transferTallyOf('wb-x');
    if (tally === undefined) throw new Error('нет журнала');
    expect(mismatchOf(IN_FILE_TEXT, tally, 0, MOVED_SMALL)).toBeUndefined();
    expect(mismatchOf('Перенесено 6 из 6 строк. В файле 8 позиций.', tally, 0, MOVED_SMALL))
      .toBeUndefined();
  });
});
