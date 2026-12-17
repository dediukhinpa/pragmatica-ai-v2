import { describe, expect, test } from 'bun:test';
import type { DocumentParser, ParsedDocument } from '@business-ai/core';
import { prepareCleanTemplate } from '../../src/agents/site-export/prepare-clean-template';
import { loadWorkbook } from '../../src/agents/site-export/template-store';
import {
  isWeightText,
  looksLikePriceHeader,
  transferTemplateRows,
} from '../../src/agents/site-export/transfer-template-rows';
import { SHEET_MAIN, buildTemplateWorld } from '../agents/site-template-support';

/**
 * Ход 2 живого теста .67 (задача .69): тот же прайс переносится несколько раз подряд, часть
 * попыток с неверной шапкой или столбцами. Раскладка как в боевом прайсе, данные выдуманы.
 */

const COLS = 12;
const SETS = 20;
const PRICE_HEAD = 'Цена, руб./шт. в т.ч. НДС';
const PRICE_TO = 'Стоимость при минимальном тираже, руб./шт. С НДС';

/** Шапка в строке 7 (названия в D, шапка-объединение в B), секция в строке 8, позиции с 9. */
function priceTable(): string[][] {
  const blank = () => Array.from({ length: COLS }, () => '');
  const rows: string[][] = [];
  for (let i = 0; i < 6; i += 1) rows.push(blank());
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
  const section = blank();
  section[1] = 'Подарочные наборы';
  rows.push(section);
  for (let n = 0; n < SETS; n += 1) {
    if (n === 4 || n === 12) {
      const title = blank();
      title[1] = n === 4 ? 'Подарочные наборы' : 'Коробка-книжка, размер 28х22х5 см';
      rows.push(title);
    }
    const row = blank();
    row[0] = String(n + 1);
    row[3] = `Подарочный набор «Набор ${n + 1}», ${500 + n} гр.\n1. Шоколад «А», 25 гр\n2. Мёд «Б»`;
    row[4] = String(500 + n);
    row[5] = String(700 + n);
    row[6] = '10';
    row[7] = String(1000 + n);
    row[9] = '=H*I';
    row[10] = `104-${1010 + n}`;
    rows.push(row);
  }
  const total = blank();
  total[3] = 'Итого';
  rows.push(total);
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

async function setup() {
  const world = await buildTemplateWorld();
  world.deps.parser = parserOf(priceTable());
  world.setChatFile('прайс.xlsx', new Uint8Array([1]));
  const { workbookId = '' } = await prepareCleanTemplate.execute({}, world.deps, world.ctx);
  const book = async () => {
    const loaded = await loadWorkbook(world.deps, workbookId);
    const model = JSON.parse(new TextDecoder().decode(loaded.bytes)) as {
      cells: Record<string, Record<string, string | number>>;
    };
    return model.cells[SHEET_MAIN] ?? {};
  };
  const transfer = (extra: Record<string, unknown>, mapping = MAPPING) =>
    transferTemplateRows.execute(
      { ...call, workbookId, file: 'прайс.xlsx', headerRows: 7, mapping, ...extra } as never,
      world.deps,
      world.ctx,
    );
  return { world, workbookId, book, transfer };
}

const filledRows = (cells: Record<string, unknown>): number[] =>
  Object.keys(cells)
    .filter((ref) => /^H\d+$/.test(ref) && cells[ref] !== '' && Number(ref.slice(1)) >= 12)
    .map((ref) => Number(ref.slice(1)))
    .sort((a, b) => a - b);

describe('повторный перенос в том же ходе', () => {
  test('верный перенос: 20 строк, названия чистые, вес и цена числом, артикулы', async () => {
    const { book, transfer } = await setup();
    const out = await transfer({});
    expect(out.status).toBe('ok');
    expect(out.rowsTransferred).toBe(SETS);
    const cells = await book();
    expect(filledRows(cells)).toHaveLength(SETS);
    expect(cells['H12']).toBe('Подарочный набор «Набор 1», 500 гр');
    expect(cells['AA12']).toBe(1700);
    expect(cells['AA31']).toBe(Math.round(1019 * 1.7 * 100) / 100);
    expect(cells['I12']).toBe('104-1010');
    expect(cells['I31']).toBe('104-1029');
  });

  test('короткая повторная попытка заменяет длинную, лишние строки очищены', async () => {
    const { book, transfer } = await setup();
    await transfer({});
    const again = await transfer({ lastRow: 20 });
    expect(again.status).toBe('ok');
    expect(again.warnings?.join('\n')).toContain('очищены лишние строки');
    const cells = await book();
    const rows = filledRows(cells);
    expect(rows[0]).toBe(12);
    expect(rows.length).toBeLessThan(SETS);
    for (const row of [30, 31, 32]) expect(cells[`H${row}`] ?? '').toBe('');
    expect(Object.keys(cells).some((ref) => /^[A-Z]+3[0-9]$/.test(ref) && cells[ref] !== '')).toBe(
      false,
    );
  });

  test('чужая ручная правка в строке прошлой попытки не очищается', async () => {
    const { book, transfer } = await setup();
    await transfer({});
    const again = await transfer({ lastRow: 20 });
    expect(again.warnings?.join('\n')).not.toContain('не очищены');
    expect((await book())['A12'] ?? '').toBe('');
  });

  test('цена из столбца «Срок годности» - отказ, ничего не записано', async () => {
    const { book, transfer } = await setup();
    const out = await transfer(
      {},
      [{ from: 3, to: 'Название' }, { from: 6, to: PRICE_TO, multiplier: 1.7 }],
    );
    expect(out.status).toBe('refused');
    expect(out.message).toContain('не похож на цену');
    expect(filledRows(await book())).toHaveLength(0);
  });

  test('headerRows съедает строки с данными - отказ с номерами и артикулами', async () => {
    const { book, transfer } = await setup();
    const out = await transfer({ headerRows: 10 });
    expect(out.status).toBe('refused');
    expect(out.message).toContain('9 (артикул 104-1010)');
    expect(out.message).toContain('10 (артикул 104-1011)');
    expect(filledRows(await book())).toHaveLength(0);
  });

  test('firstRow пропускает данные - отказ; после переноса с начала можно продолжать', async () => {
    const { transfer } = await setup();
    const skipped = await transfer({ firstRow: 11 });
    expect(skipped.status).toBe('refused');
    expect(skipped.message).toContain('104-1010');
    await transfer({ lastRow: 12 });
    const next = await transfer({ firstRow: 13 });
    expect(next.status).not.toBe('refused');
  });

  test('вес - только число: состав в ячейку веса не пишется', () => {
    expect(isWeightText('540')).toBe(true);
    expect(isWeightText('0,5 кг')).toBe(true);
    expect(isWeightText('540 гр.')).toBe(true);
    expect(isWeightText('1. Шоколад «А», 25 гр\n2. Мёд')).toBe(false);
    expect(isWeightText('Подарочный набор «Набор 1»')).toBe(false);
  });

  test('пустое название и артикул из нулей - служебные строки', async () => {
    const world = await buildTemplateWorld();
    const table = priceTable();
    const junk = Array.from({ length: COLS }, () => '');
    junk[7] = '5';
    junk[10] = '0';
    table.splice(9, 0, junk);
    world.deps.parser = parserOf(table);
    world.setChatFile('прайс.xlsx', new Uint8Array([1]));
    const { workbookId = '' } = await prepareCleanTemplate.execute({}, world.deps, world.ctx);
    const out = await transferTemplateRows.execute(
      { ...call, workbookId, file: 'прайс.xlsx', headerRows: 7, mapping: MAPPING } as never,
      world.deps,
      world.ctx,
    );
    expect(out.rowsTransferred).toBe(SETS);
  });

  test('заголовки цены: общий список', () => {
    expect(looksLikePriceHeader(PRICE_HEAD)).toBe(true);
    expect(looksLikePriceHeader('Price')).toBe(true);
    expect(looksLikePriceHeader('Срок годности')).toBe(false);
    expect(looksLikePriceHeader('Сумма, руб.')).toBe(false);
  });
});
