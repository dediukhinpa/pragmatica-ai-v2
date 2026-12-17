import { describe, expect, test } from 'bun:test';
import type { DocumentParser, ParsedDocument } from '@business-ai/core';
import { prepareCleanTemplate } from '../../src/agents/site-export/prepare-clean-template';
import { loadWorkbook, saveWorkbook } from '../../src/agents/site-export/template-store';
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

  test('ручная правка в строке прошлой попытки реально вписана и не очищается', async () => {
    const { book, transfer, editByHand } = await setup();
    await transfer({});
    await editByHand('AB30', 'ручная заметка');
    expect((await book())['AB30']).toBe('ручная заметка');
    const again = await transfer({ lastRow: 20 });
    expect(again.warnings?.join('\n')).toContain('очищены лишние строки');
    const cells = await book();
    expect(cells['AB30']).toBe('ручная заметка');
    expect(cells['H30'] ?? '').toBe('');
  });

  test('повтор не затирает чужую ячейку (перезапись не включается сама)', async () => {
    const { book, transfer, editByHand } = await setup();
    await transfer({}, MAPPING.slice(0, 2));
    await editByHand('I12', 'РУЧНОЙ');
    const again = await transfer({}, MAPPING, undefined);
    expect(again.status).not.toBe('refused');
    const cells = await book();
    expect(cells['I12']).toBe('РУЧНОЙ');
    expect(cells['I13']).toBe('104-1011');
  });

  test('нормальная многострочная шапка (заголовок цены в нижней строке) принимается', async () => {
    const { transfer } = await setup();
    const out = await transfer({ headerRows: 8 });
    expect(out.status).toBe('ok');
    expect(out.rowsTransferred).toBe(SETS);
  });

  test('цена из столбца «Срок годности» - отказ, ничего не записано', async () => {
    const { book, transfer } = await setup();
    const out = await transfer(
      {},
      [{ from: 3, to: 'Название' }, { from: 6, to: PRICE_TO, multiplier: 1.7 }],
    );
    expect(out.status).toBe('refused');
    expect(out.message).toContain('не цена');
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

  test('продолжение с firstRow в другом ходе и после служебной строки не отказывает', async () => {
    const { transfer, nextTurn } = await setup();
    await transfer({ lastRow: 14 });
    const next = await transfer({ firstRow: 15 }, MAPPING, nextTurn(7));
    expect(next.status).toBe('ok');
    expect(next.rowsTransferred).toBeGreaterThan(0);
  });

  test('firstRow после осознанно пропущенной служебной строки не отказывает', async () => {
    const world = await buildTemplateWorld();
    const table = priceTable();
    const junk = Array.from({ length: COLS }, () => '');
    junk[3] = 'Набор с нулевым артикулом';
    junk[7] = '5';
    junk[10] = '0,00';
    table.splice(11, 0, junk);
    world.deps.parser = parserOf(table);
    world.setChatFile('прайс.xlsx', new Uint8Array([1]));
    const { workbookId = '' } = await prepareCleanTemplate.execute({}, world.deps, world.ctx);
    const run = (extra: Record<string, unknown>) =>
      transferTemplateRows.execute(
        {
          ...call, workbookId, file: 'прайс.xlsx', headerRows: 7, mapping: MAPPING, ...extra,
        } as never,
        world.deps,
        { ...world.ctx, turnNumber: 9 },
      );
    await run({ lastRow: 11 });
    const out = await run({ firstRow: 13 });
    expect(out.message ?? '').not.toContain('пропускает');
    expect(out.status).not.toBe('refused');
  });

  test('повтор из другого источника не очищает и не заменяет прошлые строки', async () => {
    const { world, book, transfer } = await setup();
    await transfer({ lastRow: 14 });
    world.setChatFile('другой.xlsx', new Uint8Array([2]));
    const other = await transfer({ file: 'другой.xlsx', firstRow: 9, lastRow: 10 });
    expect(other.warnings?.join('\n') ?? '').not.toContain('очищены лишние');
    const cells = await book();
    expect(cells['H12']).toBe('Подарочный набор «Набор 1», 500 гр');
    expect(cells['H16']).toBe('Подарочный набор «Набор 5», 504 гр');
  });

  test('вес - только число: состав в ячейку веса не пишется', () => {
    expect(isWeightText('540')).toBe(true);
    expect(isWeightText('0,5 кг')).toBe(true);
    expect(isWeightText('540 гр.')).toBe(true);
    const good = ['250/500', '1 000 г', '1\u00a0000 г', '250-300 г', '250 g'];
    good.push('500 мл', '1,5 л', '10 шт');
    for (const ok of good) {
      expect(isWeightText(ok)).toBe(true);
    }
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
    for (const yes of ['Цена за шт', 'Опт', 'Розница', 'РРЦ', 'МРЦ', 'Тариф', 'Ставка', 'Прайс']) {
      expect(looksLikePriceHeader(yes)).toBe(true);
    }
    for (const no of ['Процент', 'Наценка', 'Оценка', 'Рубрика', 'Кол-во']) {
      expect(looksLikePriceHeader(no)).toBe(false);
    }
  });
});

describe('шапка цены и перенос с середины прайса', () => {
  const withHead = (upper: string, lower: string, extra?: (t: string[][]) => void) => {
    const table = priceTable();
    (table[5] as string[])[7] = upper;
    (table[6] as string[])[7] = lower;
    extra?.(table);
    return table;
  };

  test('двухуровневая шапка «Опт | Розница» над «Цена | Цена» не отказывает', async () => {
    const table = priceTable();
    (table[5] as string[])[7] = 'Опт';
    (table[5] as string[])[8] = 'Розница';
    (table[6] as string[])[7] = 'Цена';
    (table[6] as string[])[8] = 'Цена';
    const { transfer } = await setup(table);
    expect((await transfer({})).status).toBe('ok');
    expect((await transfer({}, [MAPPING[0]!, { from: 8, to: PRICE_TO, multiplier: 1 }])).status)
      .not.toBe('refused');
  });

  test('группа «Цена» над подзаголовками проходит без предупреждения о заголовке', async () => {
    for (const lower of ['с НДС', 'за шт', 'от 10 шт', 'USD', 'рублей', 'Дилерская']) {
      const { transfer } = await setup(withHead('Цена', lower));
      const out = await transfer({});
      expect(out.status).toBe('ok');
      expect(out.warnings?.join('\n') ?? '').not.toContain('не подтверждён');
    }
  });

  test('неясный заголовок цены - предупреждение, запись идёт', async () => {
    const { transfer, book } = await setup(withHead('', 'Прочее'));
    const out = await transfer({});
    expect(out.status).toBe('ok');
    expect(out.warnings?.join('\n')).toContain('Заголовок цены не подтверждён: столбец H');
    expect((await book())['AA12']).toBe(1700);
  });

  test('«перенеси строки с 13»: с просьбой сотрудника идёт, без неё отказ', async () => {
    const { transfer } = await setup();
    const denied = await transfer({ firstRow: 13 });
    expect(denied.status).toBe('refused');
    const oldFlags = await transfer({
      firstRow: 13, requestedByEmployee: true, requestQuote: 'перенеси строки с 13',
    });
    expect(oldFlags.status).toBe('refused');
    const ok = await transfer({
      firstRow: 13,
      startRequestedByEmployee: true,
      startQuote: 'перенеси строки с 13',
    });
    expect(ok.status).not.toBe('refused');
    expect(ok.warnings?.join('\n')).toContain('не переносились');
  });

  test('повтор не стирает строки продолжения, которые не перечитал', async () => {
    const { transfer, book } = await setup();
    await transfer({ lastRow: 14 });
    await transfer({ firstRow: 15, lastRow: 20 });
    const before = filledRows(await book());
    await transfer({ lastRow: 14 });
    expect(filledRows(await book())).toEqual(before);
  });

  test('метка записанного на другом листе при очистке не трогается', async () => {
    const { transfer, otherSheetMark, rawBook } = await setup();
    await transfer({});
    await otherSheetMark('Другой', 'H30', 'чужой лист');
    await transfer({ lastRow: 20 });
    expect((await rawBook()).cells['Другой']?.['H30']).toBe('чужой лист');
  });

  test('цена с неразрывным пробелом «1 250,50» разбирается', async () => {
    const table = priceTable();
    (table[8] as string[])[7] = '1\u00a0250,50';
    const { transfer, book } = await setup(table);
    expect((await transfer({})).status).toBe('ok');
    expect((await book())['AA12']).toBe(2125.85);
  });

  test('группа «Цена» над явно не ценовой нижней строкой - отказ', async () => {
    const lowers = ['Срок годности', 'Кол-во', 'Кол-во в упак.', 'Масса нетто, г', 'Годность'];
    for (const lower of lowers) {
      const { transfer, book } = await setup(withHead('Цены на 01.12', lower));
      const out = await transfer({});
      expect(out.status).toBe('refused');
      expect(filledRows(await book())).toHaveLength(0);
    }
  });

  test('многострочный не ценовой заголовок - отказ, «цена за шт» остаётся ценой', async () => {
    const { transfer } = await setup(withHead('Срок', 'годности'));
    expect((await transfer({})).status).toBe('refused');
    const ok = await setup(withHead('', 'Цена за шт.'));
    expect((await ok.transfer({})).status).toBe('ok');
  });

  test('просьба начать с середины не открывает запись в нежёлтую колонку', async () => {
    const { transfer, book } = await setup();
    const out = await transfer(
      {
        firstRow: 13, startRequestedByEmployee: true, startQuote: 'с 13 строки',
      },
      [...MAPPING, { from: 10, to: 'Раздел' }],
    );
    expect(out.status).not.toBe('refused');
    const cells = await book();
    expect(cells['A12'] ?? '').toBe('');
    expect(cells['A13'] ?? '').toBe('');
  });

  test('повтор с другим headerRows заменяет хвост прошлой попытки', async () => {
    const { transfer, book } = await setup();
    await transfer({});
    await transfer({ headerRows: 8, lastRow: 20 });
    const rows = filledRows(await book());
    expect(rows[rows.length - 1]).toBeLessThan(30);
  });

  test('цена «Итоговая сумма» в служебной строке не считается ошибкой цены', async () => {
    const table = priceTable();
    (table[table.length - 1] as string[])[7] = 'Итоговая сумма';
    const { transfer } = await setup(table);
    const out = await transfer({});
    expect(out.status).toBe('ok');
    expect(out.cellProblems).toBeUndefined();
  });
});
