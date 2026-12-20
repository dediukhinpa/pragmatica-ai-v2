import { beforeEach, describe, expect, test } from 'bun:test';
import { commitPriceImport } from '../../src/agents/prices/commit-price-import';
import { normalizePriceTable } from '../../src/agents/prices/normalize-price-table';
import { priceImportValidator, savePriceImport } from '../../src/agents/prices/save-price-import';
import { stagePriceRows } from '../../src/agents/prices/stage-price-rows';
import { parseTableRows, type PriceColumns } from '../../src/agents/prices/table-rows';
import { MAX_PRICE_TIERS } from '../../src/kit/domain/models';
import type { PriceStockFields } from '../../src/kit/domain/price-stock';
import { buildFullPricesDeps, type FullPricesDeps } from '../agents/prices-support';
import { PRICE_WRITER_CTX as CTX, SUPPLIER_ID, putFile } from '../agents/support';

/** Столбцы остатка, его даты и описания в разборе таблицы и в трёх инструментах загрузки. */

const NOW = '2026-12-01T09:00:00.000Z';
const HEAD = ['Наименование', 'Цена', 'Остаток', 'Дата остатка', 'Описание'];
const COLUMNS: PriceColumns = { name: 0, price: 1, stock: 2, stockDate: 3, description: 4 };

function parse(
  rows: string[][],
  columns: PriceColumns = COLUMNS,
  head: string[] = HEAD,
  range: [number, number] | [] = [],
) {
  const params = {
    supplierId: 's1',
    headerRows: 1,
    columns,
    defaultCurrency: 'RUB',
    date: NOW,
  };
  return parseTableRows([head, ...rows], params, ...range);
}

/** Только поля этого этапа: остальное сверяют прежние тесты. */
function stockOf(item: PriceStockFields | undefined): PriceStockFields {
  const { stockQuantity, stockDate, description } = item ?? {};
  return {
    ...(stockQuantity === undefined ? {} : { stockQuantity }),
    ...(stockDate === undefined ? {} : { stockDate }),
    ...(description === undefined ? {} : { description }),
  };
}

describe('разбор строк', () => {
  test('все три поля, ноль, слова и пустые ячейки; цена от них не зависит', () => {
    const out = parse([
      ['Ручка', '10', '12 шт', '2026-11-25 00:00:00', 'Синяя'],
      ['Папка', '20', '0', '25.11.2026', ''],
      ['Блокнот', '30', '>100', '25.11.2026', 'А5'],
      ['Кружка', '40', 'под заказ', '', '-'],
      ['Зонт', '50', '', '', ''],
      ['Флешка', '60', '7', '31.02.2026', ''],
      ['Пенал', '70', '8', '02.12.2026', ''],
      ['Линейка', '80', '9', '01.12.2026', ''],
    ]);
    expect(out.items.map((item) => item.price)).toEqual([10, 20, 30, 40, 50, 60, 70, 80]);
    expect(out.items.map(stockOf)).toEqual([
      { stockQuantity: 12, stockDate: '2026-11-25', description: 'Синяя' },
      { stockQuantity: 0, stockDate: '2026-11-25' },
      { description: 'А5' },
      {},
      {},
      { stockQuantity: 7 },
      {},
      { stockQuantity: 9, stockDate: '2026-12-01' },
    ]);
    expect(out.rejected).toEqual([]);
    expect(out.stockWarnings).toHaveLength(3);
    expect(out.stockWarnings[0]).toMatch(/не числом.*Строк: 2\.$/);
    expect(out.stockWarnings[1]).toMatch(/в будущем.*Строк: 1\.$/);
    expect(out.stockWarnings[2]).toMatch(/не распознана.*Строк: 1\.$/);
  });

  test('без новых столбцов позиции и предупреждения прежние', () => {
    const out = parse([['Ручка', '10', '12', '25.11.2026', 'Синяя']], { name: 0, price: 1 });
    expect(out.items).toEqual([
      { supplierId: 's1', productName: 'Ручка', price: 10, currency: 'RUB', date: NOW },
    ]);
    expect(out.stockWarnings).toEqual([]);
  });

  test('дата цен за дату остатка не выдаётся', () => {
    const out = parse([['Ручка', '10', '12', '', '']], { name: 0, price: 1, stock: 2 });
    expect(out.items[0]).toMatchObject({ date: NOW, stockQuantity: 12 });
    expect(out.items[0]).not.toHaveProperty('stockDate');
  });

  test('дата из заголовка столбца остатка; ячейка даты точнее заголовка', () => {
    const head = ['Наименование', 'Цена', 'Остаток на 20.11.2026', 'Дата остатка', 'Описание'];
    const rows = [
      ['Ручка', '10', '12', '', ''],
      ['Папка', '20', '5', '25.11.2026', ''],
      ['Зонт', '30', 'много', '', ''],
    ];
    expect(parse(rows, COLUMNS, head).items.map(stockOf)).toEqual([
      { stockQuantity: 12, stockDate: '2026-11-20' },
      { stockQuantity: 5, stockDate: '2026-11-25' },
      {},
    ]);
    const future = ['Наименование', 'Цена', 'Остаток на 20.12.2026', '', ''];
    const out = parse(rows, { name: 0, price: 1, stock: 2 }, future);
    expect(out.items.map(stockOf)).toEqual([{}, {}, {}]);
    expect(out.stockWarnings.some((line) => /в будущем.*Строк: 2\.$/.test(line))).toBe(true);
  });

  test('столбец с другой единицей или другим смыслом не читается, предупреждение есть', () => {
    const rows = [['Ручка', '10', '5', '25.11.2026', '']];
    for (const header of ['Остаток, тыс. шт', 'Кол-во в упаковке', 'Остаток, кг', 'В пути']) {
      const out = parse(rows, COLUMNS, ['Наименование', 'Цена', header, 'Дата остатка', '']);
      expect([header, stockOf(out.items[0])]).toEqual([header, {}]);
      expect([header, out.stockWarnings.length]).toEqual([header, 1]);
      expect(out.stockWarnings[0]).toContain('Остаток: столбец 2 не взят');
    }
    for (const header of ['Дата прайса', 'Дата поступления', 'Годен до']) {
      const out = parse(rows, COLUMNS, ['Наименование', 'Цена', 'Остаток', header, '']);
      expect([header, stockOf(out.items[0])]).toEqual([header, { stockQuantity: 5 }]);
      expect(out.stockWarnings[0]).toContain('Дата остатка: столбец 3 не взят');
    }
  });

  test('столбец, занятый ценой, артикулом или вариантом, остатком и описанием не служит', () => {
    const rows = [['Ручка', '10', 'A7', '3', '100']];
    const head = ['Наименование', 'Цена', 'Артикул', 'Размер', 'Опт'];
    const bad: PriceColumns[] = [
      { name: 0, price: 1, stock: 1 },
      { name: 0, price: 1, sku: 3, stock: 3 },
      { name: 0, price: 1, variantColumns: [3], stock: 3 },
      { name: 0, price: 1, group: 3, stock: 3 },
      { name: 0, price: 1, currency: 3, stock: 3 },
      { name: 0, price: 1, description: 0 },
      {
        name: 0,
        priceTiers: [
          { column: 1, minQuantity: 10 },
          { column: 4, minQuantity: 100 },
        ],
        stock: 4,
      },
    ];
    for (const columns of bad) {
      const out = parse(rows, columns, head);
      expect([columns, out.items.map(stockOf)]).toEqual([columns, out.items.map(() => ({}))]);
      expect([columns, out.stockWarnings.length]).toEqual([columns, 1]);
      expect(out.stockWarnings[0]).toContain('уже занят');
    }
    // Тираж сверх предела отброшен из цен, но его столбец всё равно с ценами, а не с остатком.
    const extra = MAX_PRICE_TIERS + 1;
    const priceTiers = Array.from({ length: extra }, (_, index) => ({
      column: index + 1,
      minQuantity: (index + 1) * 10,
    }));
    const prices = priceTiers.map((_, index) => String(extra * 10 - index));
    const many = parse([['Ручка', ...prices]], { name: 0, priceTiers, stock: extra }, [
      'Наименование',
      ...priceTiers.map((tier) => `от ${tier.minQuantity}`),
    ]);
    expect(many.items).toHaveLength(1);
    // Остаток не взят из столбца цен; описание - только приписка о тираже сверх предела (R35).
    expect(many.items.map(stockOf)).toEqual([{ description: '90 шт - 82 ₽' }]);
    // Один столбец не может быть и остатком, и описанием.
    const twice = parse(rows, { name: 0, price: 1, stock: 3, description: 3 }, head);
    expect(stockOf(twice.items[0])).toEqual({ stockQuantity: 3 });
  });

  test('полные дубли: одинаковое остаётся, разное не складывается и не выбирается', () => {
    const same = parse([
      ['Ручка', '10', '5', '25.11.2026', 'Синяя'],
      ['Ручка', '10', '5 шт', '2026-11-25', ' Синяя '],
    ]);
    expect(same.items.map(stockOf)).toEqual([
      { stockQuantity: 5, stockDate: '2026-11-25', description: 'Синяя' },
    ]);
    expect(same.stockWarnings).toEqual([]);

    const cases: Array<[string[], PriceStockFields]> = [
      [['7', '25.11.2026', 'Синяя'], { description: 'Синяя' }],
      [['5', '24.11.2026', 'Синяя'], { description: 'Синяя' }],
      [['', '25.11.2026', 'Синяя'], { description: 'Синяя' }],
      [['5', '25.11.2026', 'Красная'], { stockQuantity: 5, stockDate: '2026-11-25' }],
    ];
    for (const [cells, expected] of cases) {
      const out = parse([
        ['Ручка', '10', '5', '25.11.2026', 'Синяя'],
        ['Ручка', '10', ...cells],
      ]);
      expect([cells, out.items.map(stockOf)]).toEqual([cells, [expected]]);
      expect(out.sourceRowCount).toBe(1);
      expect(out.stockWarnings).toHaveLength(1);
      expect(out.stockWarnings[0]).toMatch(/разные остаток.*Строк: 1\.$/);
    }
  });

  test('дубль из другого куска файла снимает остаток у строки первого куска', () => {
    const rows = [
      ['Ручка', '10', '5', '', ''],
      ['Папка', '20', '6', '', ''],
      ['Ручка', '10', '9', '', ''],
    ];
    const first = parse(rows, COLUMNS, HEAD, [1, 2]);
    expect(first.items.map(stockOf)).toEqual([{}]);
    expect(first.stockWarnings).toHaveLength(1);
  });

  test('тот же лист с другим столбцом остатка разбирается заново, а не из кэша', () => {
    const table = [
      ['Наименование', 'Цена', 'Москва', 'Казань'],
      ['Ручка', '10', '5', '5'],
      ['Ручка', '10', '5', '8'],
    ];
    const run = (stock: number) =>
      parseTableRows(table, {
        supplierId: 's1',
        headerRows: 1,
        columns: { name: 0, price: 1, stock },
        defaultCurrency: 'RUB',
        date: NOW,
      }).items.map(stockOf);
    expect(run(2)).toEqual([{ stockQuantity: 5 }]);
    expect(run(3)).toEqual([{}]);
  });
});

describe('три инструмента загрузки', () => {
  const PATH = 'Прайсы/МеталлТорг/прайс.csv';
  const CSV = [
    'Наименование,Цена,Остаток,Дата остатка,Описание',
    'Ручка,10,12 шт,25.12.2025,Синяя тел. +7 900 000-00-00',
    'Папка,20,>100,25.12.2025,',
    'Зонт,30,0,,Чёрный',
  ].join('\n');
  const FIELDS = [
    {
      stockQuantity: 12,
      stockDate: '2025-12-25',
      description: 'Синяя тел. +7 900 000-00-00',
    },
    {},
    { stockQuantity: 0, description: 'Чёрный' },
  ];
  const COUNTS = { stock: 2, stockDate: 1, description: 2 };
  let deps: FullPricesDeps;

  beforeEach(async () => {
    deps = await buildFullPricesDeps();
    putFile(deps, PATH, CSV);
  });

  const input = (columns: PriceColumns = COLUMNS) => ({
    path: PATH,
    supplierId: SUPPLIER_ID,
    tableIndex: 0,
    headerRows: 1,
    columns: { ...columns, priceTiers: undefined, variantColumns: undefined },
  });

  test('normalizePriceTable: остаток и дата видны модели, описание - только числом', async () => {
    const out = await normalizePriceTable.execute(input(), deps, CTX);
    expect(out.items.map(stockOf)).toEqual(
      FIELDS.map(({ description: _description, ...rest }) => rest),
    );
    expect(out.stockCounts).toEqual(COUNTS);
    expect(JSON.stringify(out)).not.toContain('900 000');
    expect(JSON.stringify(out)).not.toContain('Чёрный');
    expect(out.warnings.some((line) => line.includes('не числом'))).toBe(true);
  });

  test('savePriceImport: всё в базе, предупреждение есть, запись не заблокирована', async () => {
    const { fileHash } = await normalizePriceTable.execute(input(), deps, CTX);
    const args = { ...input(), fileHash };
    expect(await priceImportValidator.validate(args, deps, CTX)).toEqual([]);
    const out = await savePriceImport.execute(args, deps, CTX);
    expect(out).toMatchObject({ saved: 3, changed: 3 });
    expect(out.warnings?.some((line) => line.includes('не числом'))).toBe(true);
    expect(JSON.stringify(out)).not.toContain('900 000');
    expect((await deps.prices.listBySupplier(SUPPLIER_ID)).map(stockOf)).toEqual(FIELDS);
  });

  test('stagePriceRows -> commitPriceImport: всё доходит до базы', async () => {
    const staged = await stagePriceRows.execute({ ...input(), reset: true }, deps, CTX);
    expect(staged.stockCounts).toEqual(COUNTS);
    expect(staged.warnings?.some((line) => line.includes('не числом'))).toBe(true);
    expect(JSON.stringify(staged)).not.toContain('900 000');
    await commitPriceImport.execute(
      { supplierId: SUPPLIER_ID, fileHash: staged.fileHash },
      deps,
      CTX,
    );
    expect((await deps.prices.listBySupplier(SUPPLIER_ID)).map(stockOf)).toEqual(FIELDS);
  });

  test('без столбцов ответы прежние: счётчиков и предупреждений об остатке нет', async () => {
    const plain = input({ name: 0, price: 1 });
    const out = await normalizePriceTable.execute(plain, deps, CTX);
    expect(out).not.toHaveProperty('stockCounts');
    expect(out.warnings).toEqual([]);
    const staged = await stagePriceRows.execute({ ...plain, reset: true }, deps, CTX);
    expect(staged).not.toHaveProperty('stockCounts');
    expect(staged.warnings ?? []).toEqual([]);
  });
});
