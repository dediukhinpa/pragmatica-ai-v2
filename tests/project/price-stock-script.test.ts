import { beforeEach, describe, expect, test } from 'bun:test';
import type { JsonValue, ScriptRunOutcome, ScriptSandbox } from '@business-ai/core';
import { MemorySupplierPriceScripts } from '../../src/kit/adapters/memory/supplier-price-scripts';
import { commitPriceImport } from '../../src/agents/prices/commit-price-import';
import { runDataScript } from '../../src/agents/prices/run-data-script';
import {
  parseScriptItems,
  toPriceItems,
  type ScriptPriceItem,
} from '../../src/agents/prices/script-price-items';
import { collapseExactDuplicates } from '../../src/agents/prices/script-reconcile';
import { confirmScriptStock } from '../../src/agents/prices/script-stock';
import { stagePriceRows } from '../../src/agents/prices/stage-price-rows';
import type { PriceItem } from '../../src/kit/domain/models';
import { emptyStockReport, pickStockFields } from '../../src/kit/domain/price-stock';
import { buildFullPricesDeps, type FullPricesDeps } from '../agents/prices-support';
import { PRICE_WRITER_CTX as CTX, SUPPLIER_ID, putFile } from '../agents/support';

/**
 * Остаток, его дата и описание из скрипта разбора: записывается только то, что подтверждено
 * исходником, негодное снимается с предупреждением, а цены не блокирует.
 */

const NOW = '2026-12-01T09:00:00.000Z';

function items(raw: unknown[]): PriceItem[] {
  return toPriceItems(parseScriptItems(raw).items, { supplierId: 's1', date: NOW });
}

const stocks = (list: readonly PriceItem[]) => list.map(pickStockFields);

describe('контракт позиции скрипта', () => {
  test('ячейки читаются как в таблице, нет ключей - нет полей', () => {
    const list = items([
      { name: 'А', price: 1, stock: '12 шт', stock_date: '25.11.2026', description: ' Синяя ' },
      { name: 'Б', price: 2, stock: 0 },
      { name: 'В', price: 3, stock: 1.125 },
      { name: 'Г', price: 4, stock: '>100', stock_date: '25.11.2026' },
      { name: 'Д', price: 5, stock: -3 },
      { name: 'Е', price: 6, stock: null, stock_date: null, description: null },
      { name: 'Ж', price: 7 },
    ]);
    expect(stocks(list)).toEqual([
      { stockQuantity: 12, stockDate: '2026-11-25', description: 'Синяя' },
      { stockQuantity: 0 },
      { stockQuantity: 1.125 },
      {},
      {},
      {},
      {},
    ]);
  });

  test('значение не того типа снимает поле, а не позицию; прочие ключи по-прежнему ошибка', () => {
    const report = emptyStockReport();
    const parsed = parseScriptItems([
      { name: 'А', price: 1, stock: true, description: 5 },
      { name: 'Б', price: 2, stock: { value: 5 } },
      { name: 'В', price: 3, stock: 5, stock_date: 45986 },
      { name: 'Г', price: 4, quantity: 5 },
    ]);
    expect(parsed.invalid).toEqual([{ index: 4, field: 'item' }]);
    const list = toPriceItems(parsed.items, {
      supplierId: 's1',
      date: NOW,
      stockReport: report,
    });
    expect(stocks(list)).toEqual([{}, {}, { stockQuantity: 5 }]);
    expect(report).toMatchObject({ unread: 2, dateUnread: 1 });
  });

  test('длинное описание обрезается и не отказывает позиции', () => {
    const report = emptyStockReport();
    const parsed = parseScriptItems([{ name: 'А', price: 1, description: 'я'.repeat(5000) }]);
    const [item] = toPriceItems(parsed.items, { supplierId: 's1', date: NOW, stockReport: report });
    expect(item?.description).toHaveLength(1000);
    expect(report.trimmed).toBe(1);
  });

  test('точные повторы: разный остаток и разное описание снимаются с оставшейся позиции', () => {
    const base: ScriptPriceItem = { name: 'А', price: 1, stock: 5, description: 'Синяя' };
    const run = (second: Partial<ScriptPriceItem>) => {
      const report = emptyStockReport();
      const kept = collapseExactDuplicates([base, { ...base, ...second }], report);
      const list = toPriceItems(kept, { supplierId: 's1', date: NOW });
      return [stocks(list), report.conflicts];
    };
    expect(run({})).toEqual([[{ stockQuantity: 5, description: 'Синяя' }], 0]);
    expect(run({ stock: '5 шт' })).toEqual([[{ stockQuantity: 5, description: 'Синяя' }], 0]);
    expect(run({ stock: 8 })).toEqual([[{ description: 'Синяя' }], 1]);
    expect(run({ stock_date: '25.11.2026' })).toEqual([[{ description: 'Синяя' }], 1]);
    expect(run({ description: 'Красная' })).toEqual([[{ stockQuantity: 5 }], 1]);
    // Повтор без данных - тоже расхождение: какой из двух строк верить, неизвестно.
    expect(run({ stock: null })).toEqual([[{ description: 'Синяя' }], 1]);
  });
});

describe('сверка с исходником', () => {
  const HEAD = ['№', 'Наименование', 'Цена', 'Остаток на 20.11.2026', 'Мин. партия', 'Описание'];
  const TABLE = [
    HEAD,
    ['1', 'Ручка шариковая', '100', '>100', '50', 'Синяя, корпус 12 мм'],
    ['2', 'Папка картонная', '200', '7 шт', '30', 'Красная, формат А4'],
    ['3', 'Зонт складной', '300', '0', '10', ''],
  ];
  const item = (name: string, price: number, over: Partial<PriceItem>): PriceItem => ({
    supplierId: 's1',
    productName: name,
    price,
    currency: 'RUB',
    date: NOW,
    ...over,
  });
  const check = (one: PriceItem, table: string[][] = TABLE) => {
    const { items: list, unconfirmed } = confirmScriptStock([one], { tables: [table] });
    const [first] = list;
    return { fields: first === undefined ? null : pickStockFields(first), unconfirmed, first };
  };

  test('подтверждаются остаток, ноль, дата из заголовка и описание', () => {
    const full = { stockQuantity: 7, stockDate: '2026-11-20', description: 'Красная, А4' };
    expect(check(item('Папка картонная', 200, full)).fields).toEqual(full);
    const zero = check(item('Зонт складной', 300, { stockQuantity: 0 }));
    expect(zero.fields).toEqual({ stockQuantity: 0 });
    expect(zero.unconfirmed).toEqual({ stock: 0, stockDate: 0, description: 0 });
  });

  test('остаток не из ячейки остатка снимается, цена остаётся', () => {
    const wrong = [
      item('Ручка шариковая', 100, { stockQuantity: 100 }), // «>100» и сама цена.
      item('Ручка шариковая', 100, { stockQuantity: 50 }), // минимальная партия.
      item('Ручка шариковая', 100, { stockQuantity: 1 }), // номер строки.
      item('Папка картонная', 200, { stockQuantity: 0 }), // остаток чужой строки.
      item('Папка картонная', 200, { stockQuantity: 777 }), // выдумано.
      item('Зонт складной', 200, { stockQuantity: 7 }), // цена чужой строки.
    ];
    for (const one of wrong) {
      const out = check(one);
      expect([one.stockQuantity, out.fields]).toEqual([one.stockQuantity, {}]);
      expect(out.unconfirmed.stock).toBe(1);
      expect(out.first?.price).toBe(one.price);
    }
  });

  test('дата не из строки и не из заголовка остатка снимается, остаток остаётся', () => {
    const out = check(item('Папка картонная', 200, { stockQuantity: 7, stockDate: '2026-11-25' }));
    expect(out.fields).toEqual({ stockQuantity: 7 });
    expect(out.unconfirmed).toEqual({ stock: 0, stockDate: 1, description: 0 });
  });

  test('дата из ячейки строки подходит, дата поступления и цены - нет', () => {
    const table = (header: string) => [
      ['Наименование', 'Цена', 'Остаток', header],
      ['Ручка шариковая', '100', '7', '25.11.2026'],
    ];
    const one = item('Ручка шариковая', 100, { stockQuantity: 7, stockDate: '2026-11-25' });
    expect(check(one, table('Дата остатка')).fields).toEqual({
      stockQuantity: 7,
      stockDate: '2026-11-25',
    });
    for (const header of ['Дата поступления', 'Дата цены']) {
      expect(check(one, table(header)).fields).toEqual({ stockQuantity: 7 });
    }
  });

  test('без столбца остатка, с другой единицей и без заголовка остаток не подтверждается', () => {
    const one = item('Ручка шариковая', 100, { stockQuantity: 7 });
    for (const header of ['Вес', 'Остаток, тыс. шт', 'Остаток, кг', '', 'Кол-во в упаковке']) {
      const out = check(one, [
        ['Наименование', 'Цена', header],
        ['Ручка шариковая', '100', '7'],
      ]);
      expect([header, out.fields]).toEqual([header, {}]);
    }
  });

  test('ячейка цены сама себе остатком не служит, отдельная ячейка с тем же числом - да', () => {
    const one = item('Ручка шариковая', 100, { stockQuantity: 100 });
    const onlyPrice = [
      ['Наименование', 'Цена при наличии'],
      ['Ручка шариковая', '100'],
    ];
    expect(check(one, onlyPrice).fields).toEqual({});
    const both = [
      ['Наименование', 'Цена при наличии', 'Остаток'],
      ['Ручка шариковая', '100', '100'],
    ];
    expect(check(one, both).fields).toEqual({ stockQuantity: 100 });
  });

  test('одно название с двумя ценами: описание и остаток другой цены не подходят', () => {
    const table = [
      ['Наименование', 'Цена', 'Остаток', 'Описание'],
      ['Зонт складной', '300', '4', 'Чёрный'],
      ['Зонт складной', '500', '9', 'Прозрачный'],
    ];
    const wrong = { stockQuantity: 9, description: 'Прозрачный' };
    expect(check(item('Зонт складной', 300, wrong), table).fields).toEqual({});
    expect(check(item('Зонт складной', 500, wrong), table).fields).toEqual(wrong);
  });

  test('шапка из двух строк склеивается; заголовок другой таблицы не переносится', () => {
    const one = item('Ручка шариковая', 100, { stockQuantity: 7 });
    const pieces = [
      ['Наименование', 'Цена', 'Остаток'],
      ['', 'руб.', 'шт'],
      ['Ручка шариковая', '100', '7'],
    ];
    expect(check(one, pieces).fields).toEqual({ stockQuantity: 7 });
    const twoRows = [
      ['Наименование', 'Цена', 'Остаток'],
      ['', 'руб.', 'тыс. шт'],
      ['Ручка шариковая', '100', '7'],
    ];
    expect(check(one, twoRows).fields).toEqual({});
    const first = [['Наименование', 'Цена', 'Остаток'], ['Папка', '5', '1']];
    const second = [['Ручка шариковая', '100', '7']];
    const { items: list } = confirmScriptStock([one], { tables: [first, second] });
    expect(list.map(pickStockFields)).toEqual([{}]);
  });

  test('описание: чужие слова и числа снимают его, соседняя строка не подходит', () => {
    const wrong = [
      'Синяя, премиальная', // слова нет в строке.
      'Синяя, корпус 15 мм', // числа нет в строке.
      'Красная, формат А4', // описание соседней строки.
    ];
    for (const description of wrong) {
      const out = check(item('Ручка шариковая', 100, { description }));
      expect([description, out.fields]).toEqual([description, {}]);
      expect(out.unconfirmed.description).toBe(1);
    }
    const right = { description: 'Синяя, корпус 12 мм' };
    expect(check(item('Ручка шариковая', 100, right)).fields).toEqual(right);
  });

  test('предел перебора: неподтверждённое снимается, а не записывается без проверки', () => {
    const rows = TABLE.slice(1);
    const one = item('Папка картонная красная', 200, { stockQuantity: 7, description: 'Красная' });
    const run = (maxChecks: number) =>
      confirmScriptStock([one], { tables: [[HEAD, ...rows]] }, maxChecks);
    expect(run(0).items.map(pickStockFields)).toEqual([{}]);
    expect(run(0).unconfirmed).toEqual({ stock: 1, stockDate: 0, description: 1 });
    const enough = 10;
    expect(run(enough).items.map(pickStockFields)).toEqual([
      { stockQuantity: 7, description: 'Красная' },
    ]);
  });

  test('одна цена у тысяч строк: сверка укладывается в секунды и находит свою строку', () => {
    const size = 3000;
    const table = [['Наименование', 'Цена', 'Остаток', 'Описание']];
    const list: PriceItem[] = [];
    for (let index = 0; index < size; index += 1) {
      const name = `Товар ${index}`;
      table.push([name, '100', String(index), `Вид ${index}`]);
      list.push(item(name, 100, { stockQuantity: index, description: `Вид ${index}` }));
    }
    const started = performance.now();
    const out = confirmScriptStock(list, { tables: [table] });
    const limitMs = 5000;
    expect(performance.now() - started).toBeLessThan(limitMs);
    expect(out.unconfirmed).toEqual({ stock: 0, stockDate: 0, description: 0 });
  });

  test('позиции без новых полей не меняются и не проверяются', () => {
    const list = [item('Чего нет в файле', 999, {})];
    const out = confirmScriptStock(list, { tables: [TABLE] });
    expect(out.items).toEqual(list);
    expect(out.unconfirmed).toEqual({ stock: 0, stockDate: 0, description: 0 });
  });
});

describe('runDataScript и сохранённый скрипт', () => {
  const STATS = {
    durationMs: 1,
    queueMs: 0,
    codeBytes: 1,
    inBytes: 1,
    fileBytes: 0,
    outBytes: 1,
    exitCode: 0,
    uidSwitched: true,
  };
  const FILE = 'Прайсы/металл.csv';
  const NEXT_FILE = 'Прайсы/металл-новый.csv';
  const csv = (gear: string): string =>
    [
      'Наименование,Цена,Остаток,Описание',
      'Болт,10,5 шт,Оцинкованный',
      `Гайка,5,${gear},Латунная`,
    ].join('\n');
  const RESULT = [
    { name: 'Болт', price: 10, stock: '5 шт', description: 'Оцинкованный' },
    { name: 'Гайка', price: 5, stock: '100', description: 'Латунная' },
  ];
  let deps: FullPricesDeps;

  beforeEach(async () => {
    deps = await buildFullPricesDeps();
    deps.priceScripts = new MemorySupplierPriceScripts();
    const outcome: ScriptRunOutcome = {
      ok: true,
      result: RESULT as unknown as JsonValue,
      stats: STATS,
    };
    const sandbox: ScriptSandbox = { run: async () => outcome };
    deps.scriptSandbox = sandbox;
    putFile(deps, FILE, csv('>100'));
    putFile(deps, NEXT_FILE, csv('много'));
  });

  const run = () =>
    runDataScript.execute(
      {
        code: 'def run(tables, source):\n    return []\n',
        fileRef: FILE,
        resultKind: 'price_items',
        supplierId: SUPPLIER_ID,
      },
      deps,
      CTX,
    );

  test('подтверждённое доходит до базы, «>100» как 100 - нет; описания скрыты', async () => {
    const out = await run();
    expect(out).toMatchObject({ ok: true });
    const summary = out.summary as Record<string, JsonValue>;
    expect(summary).toMatchObject({
      accepted: true,
      staged: 2,
      stockCounts: { stock: 1, stockDate: 0, description: 2 },
    });
    expect(JSON.stringify(summary['sample'])).toContain('"stock":5');
    expect(JSON.stringify(summary)).not.toContain('Оцинкованный');
    expect(JSON.stringify(summary['warnings'])).toContain('не подтверждён столбцом остатка');
    const fileHash = String(summary['fileHash']);
    await commitPriceImport.execute({ supplierId: SUPPLIER_ID, fileHash }, deps, CTX);
    expect(stocks(await deps.prices.listBySupplier(SUPPLIER_ID))).toEqual([
      { stockQuantity: 5, description: 'Оцинкованный' },
      { description: 'Латунная' },
    ]);
  });

  test('сохранённый скрипт: снятый остаток не мешает разбору, предупреждение есть', async () => {
    const first = await run();
    const { fileHash } = first.summary as { fileHash: string };
    await commitPriceImport.execute({ supplierId: SUPPLIER_ID, fileHash }, deps, CTX);
    const staged = await stagePriceRows.execute(
      {
        path: NEXT_FILE,
        supplierId: SUPPLIER_ID,
        tableIndex: 0,
        headerRows: 1,
        columns: { name: 0, price: 1 },
        reset: true,
      },
      deps,
      CTX,
    );
    expect(staged).toMatchObject({ viaSavedScript: true, staged: 2 });
    expect(staged.warnings?.join(' ')).toContain('не подтверждён столбцом остатка');
    const loaded = await deps.staging.load(staged.importId);
    expect(stocks(loaded?.items ?? [])).toEqual([
      { stockQuantity: 5, description: 'Оцинкованный' },
      { description: 'Латунная' },
    ]);
  });
});
