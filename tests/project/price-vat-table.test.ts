import { beforeEach, describe, expect, test } from 'bun:test';
import { commitPriceImport } from '../../src/agents/prices/commit-price-import';
import { normalizePriceTable } from '../../src/agents/prices/normalize-price-table';
import { savePriceImport } from '../../src/agents/prices/save-price-import';
import { stagePriceRows } from '../../src/agents/prices/stage-price-rows';
import { parseTableRows, type PriceColumns } from '../../src/agents/prices/table-rows';
import type { PriceItem } from '../../src/kit/domain/models';
import { buildFullPricesDeps, type FullPricesDeps } from '../agents/prices-support';
import { PRICE_WRITER_CTX as CTX, SUPPLIER_ID, putFile } from '../agents/support';

/** Признак НДС при разборе таблицы: столбец цены, соседняя ячейка и общая фраза. */

const NOW = '2026-12-01T09:00:00.000Z';
const ITEM = ['Ручка', '100'];
const HEAD = ['Наименование', 'Цена'];

interface Options {
  columns?: PriceColumns;
  headerRows?: number;
  soleTable?: boolean;
  range?: [number, number];
}

function parse(table: string[][], options: Options = {}) {
  const { columns = { name: 0, price: 1 }, headerRows = 1, soleTable, range = [] } = options;
  const params = {
    supplierId: 's1', headerRows, columns, defaultCurrency: 'RUB', date: NOW, soleTable,
  };
  return parseTableRows(table, params, ...(range as [number, number]));
}

const vats = (items: readonly PriceItem[]) => items.map((item) => item.priceVat);
const unclear = (count: number) => [
  expect.stringMatching(new RegExp(`^НДС не размечен.*: ${count}\\.$`, 'u')),
];

describe('заголовок столбца цены', () => {
  test('признак выбранного столбца, у столбцов с НДС и без него он свой', () => {
    const table = [
      ['Наименование', 'Цена без НДС', 'Цена с НДС', 'Цена'],
      ['Ручка', '100', '122', '130'],
    ];
    const run = (price: number) => vats(parse(table, { columns: { name: 0, price } }).items);
    expect(run(1)).toEqual(['excluded']);
    expect(run(2)).toEqual(['included']);
    expect(run(3)).toEqual([undefined]);
  });

  test('обе формулировки и «НДС 20%» - не размечено с предупреждением, цена записана', () => {
    const headers = ['Цена с НДС/без НДС', 'Цена с/без НДС', 'Цена, НДС 20%', 'Цена с НДС 0%'];
    for (const header of headers) {
      const out = parse([['Наименование', header], ITEM]);
      expect([header, vats(out.items)]).toEqual([header, [undefined]]);
      expect(out.items[0]?.price).toBe(100);
      expect(out.stockWarnings).toEqual(unclear(1));
    }
    const plain = parse([HEAD, ITEM]);
    expect(plain.items[0]).not.toHaveProperty('priceVat');
    expect(plain.stockWarnings).toEqual([]);
  });

  test('тиражи: один признак у всех столбцов либо никакого', () => {
    const columns: PriceColumns = {
      name: 0,
      priceTiers: [
        { column: 1, minQuantity: 10 },
        { column: 2, minQuantity: 50 },
      ],
    };
    const run = (first: string, second: string) =>
      vats(parse([['Наименование', first, second], ['Ручка', '100', '90']], { columns }).items);
    expect(run('от 10 с НДС', 'от 50 с НДС')).toEqual(['included']);
    expect(run('от 10 с НДС', 'от 50 без НДС')).toEqual([undefined]);
    expect(run('от 10 с НДС', 'от 50')).toEqual([undefined]);
  });

  test('шапка из двух строк: признак только из своего столбца', () => {
    const table = [
      ['Наименование', 'Цена', 'Цена'],
      ['', 'без НДС', 'розница'],
      ['Ручка', '100', '130'],
    ];
    const run = (price: number) =>
      vats(parse(table, { columns: { name: 0, price }, headerRows: 2 }).items);
    expect(run(1)).toEqual(['excluded']);
    expect(run(2)).toEqual([undefined]);
  });

  test('вторая шапка с другим признаком делает столбец неясным, с тем же - нет', () => {
    const run = (second: string) =>
      vats(
        parse([['Наименование', 'Цена с НДС'], ITEM, ['Наименование', second], ['Папка', '5']])
          .items,
      );
    expect(run('Цена без НДС')).toEqual([undefined, undefined]);
    expect(run('Цена')).toEqual([undefined, undefined]);
    expect(run('Цена, руб. с НДС')).toEqual(['included', 'included']);
  });

  test('объединённая вторая строка шапки «с НДС» относится ко всем своим столбцам', () => {
    const columns: PriceColumns = {
      name: 0,
      priceTiers: [
        { column: 1, minQuantity: 10 },
        { column: 2, minQuantity: 50 },
      ],
    };
    const table = [['Наименование', 'Цена от 10', 'Цена от 50'], ['', 'с НДС', 'с НДС']];
    const out = parse([...table, ['Ручка', '100', '90']], { columns, headerRows: 2 });
    expect(vats(out.items)).toEqual(['included']);
  });

  test('отдельная строка или ячейка ниже с другим признаком - не размечено', () => {
    const run = (row: string[]) =>
      vats(parse([['Наименование', 'Цена без НДС'], ITEM, row, ['Папка', '5']]).items);
    const none = [undefined, undefined];
    expect(run(['Кружки, цены с НДС', ''])).toEqual(none);
    expect(run(['Кружки, цены с НДС', 'Кружки, цены с НДС'])).toEqual(none);
    expect(run(['Зонт', 'по запросу, с НДС'])).toEqual(none);
    expect(run(['Кружки', ''])).toEqual(['excluded', 'excluded']);
  });

  test('реквизиты над столбцом цены - не его заголовок', () => {
    const run = (above: string[]) =>
      vats(parse([above, ['Наименование', 'Цена'], ITEM], { headerRows: 2 }).items);
    expect(run(['', 'ООО «Ромашка», без НДС'])).toEqual([undefined]);
    expect(run(['Адрес склада', 'ООО «Ромашка», без НДС'])).toEqual([undefined]);
    expect(run(['Доставка с НДС', 'Доставка с НДС'])).toEqual([undefined]);
    const wide = [
      ['', 'ООО «Ромашка», без НДС', 'Телефон'],
      ['Наименование', 'Цена', 'Цвет'],
      ['Ручка', '100', ''],
    ];
    expect(vats(parse(wide, { headerRows: 2 }).items)).toEqual([undefined]);
    const under = [HEAD, ['', 'Доставка с НДС'], ITEM];
    expect(vats(parse(under, { headerRows: 2 }).items)).toEqual([undefined]);
    const last = [['Адрес', 'Доставка с НДС'], ['Вид', 'от 10 шт'], ITEM];
    expect(vats(parse(last, { headerRows: 2 }).items)).toEqual([undefined]);
  });
});

describe('ячейка рядом с ценой', () => {
  const head = ['Наименование', 'Цена', 'Примечание'];

  test('берётся только ячейка-признак, у каждой строки свой', () => {
    const out = parse([
      head,
      ['Ручка', '100', 'с НДС'],
      ['Папка', '50', 'без НДС'],
      ['Пенал', '20', 'НДС не облагается'],
      ['Зонт', '10', 'доставка без НДС'],
      ['Брелок', '8', ''],
      ['Кружка без НДС', '7', ''],
      ['Флешка', '6', 'с/без НДС'],
    ]);
    const none = undefined;
    expect(vats(out.items)).toEqual(['included', 'excluded', 'none', none, none, none, none]);
    expect(out.stockWarnings).toEqual(unclear(1));
  });

  test('ставка и сумма налога - не признак: «Без НДС» в столбце ставки из 1С', () => {
    for (const header of ['Ставка НДС', 'Сумма НДС', 'НДС, %', 'НДС']) {
      const table = [
        ['Наименование', 'Цена', header],
        ['Ручка', '100', '20%'],
        ['Папка', '50', 'Без НДС'],
      ];
      expect([header, vats(parse(table).items)]).toEqual([header, [undefined, undefined]]);
    }
  });

  test('столбец «НДС» или «Ставка», где везде «Без НДС», и столбец с процентами - ставка', () => {
    for (const header of ['НДС', 'Ставка налога', 'Сумма']) {
      const table = [['Наименование', 'Цена', header], ['Ручка', '100', 'Без НДС']];
      expect([header, vats(parse(table).items)]).toEqual([header, [undefined]]);
    }
    const rates = [['Ручка', '100', '20%'], ['Папка', '50', 'Без НДС']];
    const table = [['Наименование', 'Цена', 'Налог'], ...rates];
    expect(vats(parse(table).items)).toEqual([undefined, undefined]);
  });

  test('ячейка между двумя ценами может относиться к другой цене и не берётся', () => {
    const table = [
      ['Наименование', 'Цена', 'Примечание', 'Цена опт'],
      ['Ручка', '100', 'без НДС', '90'],
    ];
    const run = (price: number) => vats(parse(table, { columns: { name: 0, price } }).items);
    expect(run(1)).toEqual([undefined]);
    expect(run(3)).toEqual([undefined]);
  });

  test('дальняя ячейка не берётся; спор с заголовком - не размечено', () => {
    const far = [['Наименование', 'Цена', 'Цвет', 'Примечание'], ['Ручка', '100', '', 'с НДС']];
    expect(vats(parse(far).items)).toEqual([undefined]);
    const head2 = ['Наименование', 'Цена с НДС', 'Примечание'];
    const out = parse([head2, ['Ручка', '100', 'без НДС'], ['Папка', '5', 'с НДС']]);
    expect(vats(out.items)).toEqual([undefined, 'included']);
    expect(out.stockWarnings).toEqual(unclear(1));
  });

  test('полные дубли с разным признаком: признак не берётся, даже из другого куска', () => {
    const table = [head, ['Ручка', '100', 'с НДС'], ['Ручка', '100', 'без НДС']];
    expect(vats(parse(table).items)).toEqual([undefined]);
    expect(vats(parse(table, { range: [1, 2] }).items)).toEqual([undefined]);
    const same = [head, ['Ручка', '100', 'с НДС'], ['Ручка', '100', 'с НДС']];
    expect(vats(parse(same).items)).toEqual(['included']);
  });
});

describe('общая фраза листа', () => {
  const PHRASE = ['Цены указаны без НДС', ''];
  const top = (rows: string[][], phrase = PHRASE) =>
    parse([phrase, HEAD, ...rows], { headerRows: 2 });

  test('одна фраза над таблицей относится ко всем строкам, и в объединённой ячейке', () => {
    expect(vats(top([ITEM, ['Папка', '5']]).items)).toEqual(['excluded', 'excluded']);
    const merged = ['Цены указаны без НДС', 'Цены указаны без НДС'];
    expect(vats(top([ITEM], merged).items)).toEqual(['excluded']);
  });

  test('под таблицей - только если таблица в файле одна', () => {
    const table = [HEAD, ITEM, PHRASE];
    expect(vats(parse(table, { soleTable: true }).items)).toEqual(['excluded']);
    expect(vats(parse(table).items)).toEqual([undefined]);
    // Фраза в столбце цены - не его заголовок и с ним не спорит. Объединённую ячейку разбор
    // считает строкой с негодной ценой, поэтому строка «под ценами» не доказана: не размечено.
    const [phrase = ''] = PHRASE;
    const below = (row: string[]) => vats(parse([HEAD, ITEM, row], { soleTable: true }).items);
    expect(below(['', phrase])).toEqual(['excluded']);
    expect(below([phrase, phrase])).toEqual([undefined]);
    const between = [HEAD, ITEM, PHRASE, ['Папка', '5']];
    expect(vats(parse(between, { soleTable: true }).items)).toEqual([undefined, undefined]);
  });

  test('две таблицы на листе, две фразы, противоречие - не размечено', () => {
    const cases: Array<[string, string[][]]> = [
      ['вторая шапка', [ITEM, ['Наименование', 'Цена'], ['Папка', '5']]],
      ['вторая фраза', [PHRASE, ITEM]],
      ['другой признак в строке', [ITEM, ['Папка с НДС', '5']]],
      ['пояснение с обоими признаками', [['Доставка с НДС и без НДС', ''], ITEM]],
      ['«НДС не облагается»', [['НДС не облагается', ''], ITEM]],
      ['поставщик на УСН', [['Работаем по УСН', ''], ITEM]],
    ];
    for (const [name, rows] of cases) {
      const marks = vats(top(rows).items);
      expect([name, new Set(marks)]).toEqual([name, new Set([undefined])]);
    }
  });

  test('ограниченная фраза не распространяется на таблицу', () => {
    const out = top([ITEM], ['Цены указаны без НДС, кроме кружек', '']);
    expect(vats(out.items)).toEqual([undefined]);
  });

  test('спор фразы с заголовком - не размечено, согласие - признак заголовка', () => {
    const run = (phrase: string, header: string) =>
      vats(parse([[phrase, ''], ['Наименование', header], ITEM], { headerRows: 2 }).items);
    expect(run('Цены указаны без НДС', 'Цена с НДС')).toEqual([undefined]);
    expect(run('Цены указаны с НДС', 'Цена с НДС')).toEqual(['included']);
    expect(run('НДС не облагается', 'Цена с НДС')).toEqual([undefined]);
    expect(run('Работаем по УСН', 'Цена без НДС')).toEqual([undefined]);
    expect(run('Работаем по УСН', 'Цена с НДС')).toEqual(['included']);
    // Цена «Цена» рядом с другим столбцом «Цена с НДС»: фраза с ним спорит.
    const table = [
      ['Цены указаны без НДС', '', ''],
      ['Наименование', 'Цена', 'Цена с НДС'],
      ['Ручка', '100', '122'],
    ];
    expect(vats(parse(table, { headerRows: 2 }).items)).toEqual([undefined]);
  });

  test('«НДС не облагается» строкой уточняет «без НДС» заголовка: none, а не неясно', () => {
    const run = (phrase: string, header: string) =>
      vats(parse([[phrase, ''], ['Наименование', header], ITEM], { headerRows: 2 }).items);
    // Сверху ничего не добавится: это none, как у той же пары в заголовке или соседней ячейке.
    expect(run('НДС не облагается', 'Цена без НДС')).toEqual(['none']);
    expect(run('Поставщик не является плательщиком НДС', 'Цена без НДС')).toEqual(['none']);
    // Явное «не облагается» рядом с УСН - тоже none: неясна только «без НДС» при одной УСН.
    expect(run('НДС не облагается, работаем по УСН', 'Цена без НДС')).toEqual(['none']);
    // Обратный порядок давал none и раньше.
    expect(run('Цены указаны без НДС', 'Цена (НДС не облагается)')).toEqual(['none']);
    expect(run('Цены указаны без НДС', 'Цена без НДС')).toEqual(['excluded']);
  });

  test('уточнение не снимает спора и не распространяется туда, где признака нет', () => {
    const table = (rows: string[][], header = 'Цена без НДС') =>
      vats(parse([['Наименование', header], ITEM, ...rows, ['Папка', '5']]).items);
    // Вторая строка с «с НДС» спорит с обеими: неясно, хотя «не облагается» с заголовком сошлось.
    const both = [['НДС не облагается', ''], ['Кружки, цены с НДС', '']];
    expect(table(both)).toEqual([undefined, undefined]);
    // Без признака у цены строка «не облагается» сама его не ставит: неясно, как и было.
    expect(table([['НДС не облагается', '']], 'Цена')).toEqual([undefined, undefined]);
    // В столбце цены другой признак делает весь столбец неясным (заголовки сравниваются точно).
    expect(table([['Зонт', 'по запросу, НДС не облагается']])).toEqual([undefined, undefined]);
  });
});

describe('инструменты загрузки', () => {
  const path = 'Прайсы/ндс.csv';
  let deps: FullPricesDeps;

  beforeEach(async () => {
    deps = await buildFullPricesDeps();
    putFile(deps, path, 'Наименование,Цена без НДС,Цена с НДС\nБолт,10,12.2\nГайка,5,6.1');
  });

  const input = (price: number) => ({
    path,
    supplierId: SUPPLIER_ID,
    tableIndex: 0,
    headerRows: 1,
    columns: { name: 0, price },
  });
  const stored = async () => vats(await deps.prices.listBySupplier(SUPPLIER_ID));

  test('normalizePriceTable показывает признак и сводку, savePriceImport пишет его', async () => {
    const shown = await normalizePriceTable.execute(input(2), deps, CTX);
    expect(vats(shown.items)).toEqual(['included', 'included']);
    expect(shown.vatCounts).toEqual({ included: 2, excluded: 0, none: 0, unmarked: 0 });
    await savePriceImport.execute({ ...input(2), fileHash: shown.fileHash }, deps, CTX);
    expect(await stored()).toEqual(['included', 'included']);
  });

  test('stagePriceRows -> commitPriceImport: признак доходит до базы', async () => {
    const out = await stagePriceRows.execute({ ...input(1), reset: true }, deps, CTX);
    expect(out.vatCounts).toEqual({ included: 0, excluded: 2, none: 0, unmarked: 0 });
    const { fileHash } = out;
    await commitPriceImport.execute({ supplierId: SUPPLIER_ID, fileHash }, deps, CTX);
    expect(await stored()).toEqual(['excluded', 'excluded']);
  });

  test('перезапись файлом без признака - «не размечено», старый не переносится', async () => {
    const first = await normalizePriceTable.execute(input(1), deps, CTX);
    await savePriceImport.execute({ ...input(1), fileHash: first.fileHash }, deps, CTX);
    expect(await stored()).toEqual(['excluded', 'excluded']);
    putFile(deps, path, 'Наименование,Цена\nБолт,11\nГайка,5');
    const next = await normalizePriceTable.execute(input(1), deps, CTX);
    expect(next).not.toHaveProperty('vatCounts');
    await savePriceImport.execute({ ...input(1), fileHash: next.fileHash }, deps, CTX);
    const rows = await deps.prices.listBySupplier(SUPPLIER_ID);
    expect(rows.map((row) => [row.price, row.priceVat])).toEqual([
      [11, undefined],
      [5, undefined],
    ]);
  });
});
