import { describe, expect, test } from 'bun:test';
import type { DocumentParser, ParsedDocument } from '@business-ai/core';
import { fillTemplateRows } from '../../src/agents/site-export/fill-template-rows';
import { sendTemplateFile } from '../../src/agents/site-export/send-template-file';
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

describe('retry7: семь переносов с плывущими параметрами', () => {
  test('в книге ровно 20 строк, у каждой строки источника одна строка книги', async () => {
    const { book, transfer } = await withExamples();
    for (const extra of RETRY7) await transfer(extra);
    const cells = await book();
    const rows = filledRows(cells);
    expect(rows.filter((row) => row > 14)).toHaveLength(SETS);
    const names = rows.filter((row) => row > 14).map((row) => String(cells[`H${row}`]));
    expect(new Set(names).size).toBe(SETS);
    const skus = rows.filter((row) => row > 14).map((row) => String(cells[`I${row}`]));
    expect(new Set(skus).size).toBe(SETS);
  });

  test('две последние попытки: короткий диапазон и явный firstRow внутри него', async () => {
    const { book, transfer } = await withExamples();
    await transfer({ headerRows: H, lastRow: 14 });
    await transfer({ headerRows: H, firstRow: 9 });
    const cells = await book();
    const rows = filledRows(cells).filter((row) => row > 14);
    expect(rows).toHaveLength(SETS);
    const skus = rows.map((row) => String(cells[`I${row}`]));
    expect(new Set(skus).size).toBe(SETS);
  });

  test('служебные строки (секции, «Итого») в книге не остались', async () => {
    const { book, transfer } = await withExamples();
    for (const extra of RETRY7) await transfer(extra);
    const cells = await book();
    const text = Object.values(cells).map(String).join('|');
    expect(text).not.toContain('Итого');
    expect(text).not.toContain('Коробка-книжка');
  });

  test('после retry7 без обрезки примеров файл уходит, строк 20', async () => {
    const { world, workbookId, book, transfer } = await setup();
    for (const extra of RETRY7) await transfer(extra);
    expect(filledRows(await book())).toHaveLength(SETS);
    const sent = await sendTemplateFile.execute({ workbookId }, world.deps, world.ctxOf('op-s'));
    expect(sent.delivered).toBe(true);
  });

  test('порции 7-14 и 15 и дальше: 20 строк, файл уходит', async () => {
    const { world, workbookId, book, transfer } = await setup();
    await transfer({ headerRows: H, lastRow: 14 });
    await transfer({ headerRows: H, firstRow: 15 });
    expect(filledRows(await book())).toHaveLength(SETS);
    const sent = await sendTemplateFile.execute({ workbookId }, world.deps, world.ctxOf('op-s'));
    expect(sent.delivered).toBe(true);
  });

  test('явный startRow у новых строк при привязанных не теряется', async () => {
    const { book, transfer } = await setup();
    await transfer({ headerRows: H, lastRow: 14 });
    await transfer({ headerRows: H, firstRow: 15, startRow: 40 });
    const rows = filledRows(await book());
    expect(rows).toContain(40);
    expect(rows.filter((row) => row >= 40)).toHaveLength(SETS - 6);
  });

  test('привязанные строки и явный startRow: новая не затирает чужую (20 артикулов)', async () => {
    const { world, workbookId, book, transfer } = await setup();
    await transfer({ headerRows: H, lastRow: 14 });
    await transfer({ headerRows: H, firstRow: 9, startRow: 12 });
    const cells = await book();
    const rows = filledRows(cells);
    expect(rows).toHaveLength(SETS);
    expect(new Set(rows.map((row) => String(cells[`I${row}`]))).size).toBe(SETS);
    const sent = await sendTemplateFile.execute({ workbookId }, world.deps, world.ctxOf('op-s'));
    expect(sent.delivered).toBe(true);
  });

  test('перенос 7-14 дважды, дозаполнение двух строк, отправка: файл уходит', async () => {
    const { world, workbookId, book, transfer } = await setup();
    await transfer({ headerRows: H, lastRow: 14 });
    await transfer({ headerRows: H, lastRow: 14 });
    await fillTemplateRows.execute(
      {
        workbookId,
        requestedByEmployee: false,
        confirmedByEmployee: false,
        overwrite: false,
        stampManager: true,
        items: ['Набор Дополнительный 1', 'Набор Дополнительный 2'].map((value) => ({
          cells: [{ column: 'Название', value }],
        })),
      },
      world.deps,
      world.ctxOf('op-fill'),
    );
    expect(filledRows(await book())).toHaveLength(8);
    const sent = await sendTemplateFile.execute({ workbookId }, world.deps, world.ctxOf('op-s'));
    expect(sent.delivered).toBe(true);
  });

  test('partial_then_rest стенда: примеры 12-14 заняты, startRow=12 на них не пишет', async () => {
    const { world, workbookId, book, transfer, editByHand } = await setup();
    for (const [i, ref] of ['12', '13', '14'].entries()) {
      await editByHand(`H${ref}`, `Пример оператора ${i + 1}`);
      await editByHand(`I${ref}`, `EX-${i + 1}`);
    }
    await transfer({ headerRows: H, lastRow: 14 });
    await transfer({ headerRows: H, firstRow: 9, startRow: 12 });
    const cells = await book();
    const rows = filledRows(cells).filter((row) => row > 14);
    expect(rows).toHaveLength(SETS);
    expect(new Set(rows.map((row) => String(cells[`I${row}`]))).size).toBe(SETS);
    for (const ref of ['12', '13', '14']) expect(String(cells[`H${ref}`])).toContain('Пример');
    const sent = await sendTemplateFile.execute({ workbookId }, world.deps, world.ctxOf('op-s'));
    expect(sent.delivered).toBe(true);
  });

  test('название не записалось (строка занята): не перенесено, чужое цело', async () => {
    const { book, transfer, editByHand } = await setup();
    for (const [i, ref] of ['12', '13', '14'].entries()) {
      await editByHand(`H${ref}`, `Пример оператора ${i + 1}`);
      await editByHand(`I${ref}`, `EX-${i + 1}`);
      await editByHand(`AA${ref}`, '1');
    }
    const out = (await transfer({ headerRows: H, startRow: 12 })) as {
      rowsTransferred?: number;
      rowsNotTransferred?: number;
      notTransferredByReason?: Array<{ reason: string; count: number }>;
    };
    expect(out.rowsNotTransferred).toBe(3);
    expect(out.rowsTransferred).toBe(SETS - 3);
    const reasons = out.notTransferredByReason ?? [];
    expect(reasons.some((entry) => entry.reason === 'cell_not_empty')).toBe(true);
    const cells = await book();
    for (const ref of ['12', '13', '14']) {
      expect(String(cells[`H${ref}`])).toContain('Пример');
      expect(String(cells[`R${ref}`] ?? '')).toBe('');
    }
  });

  test('чужое название и категория прошлого хода: категория остаётся', async () => {
    const { book, transfer, editByHand, otherSheetMark } = await setup();
    await editByHand('H12', 'Название сотрудника');
    await editByHand('I12', 'MAN-1');
    // Категория, дозаполненная ботом в прошлом ходе: метка записанного уже есть.
    await otherSheetMark(SHEET_MAIN, 'C12', 'Подарочные наборы');
    const out = (await transfer({ headerRows: H, startRow: 12 })) as {
      rowsNotTransferred?: number;
    };
    expect(out.rowsNotTransferred).toBe(1);
    const cells = await book();
    expect(String(cells.H12)).toBe('Название сотрудника');
    expect(String(cells.C12)).toBe('Подарочные наборы');
    expect(String(cells.R12 ?? '')).toBe('');
  });
});
