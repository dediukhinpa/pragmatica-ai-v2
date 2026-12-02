import { describe, expect, test } from 'bun:test';
import type { JsonValue, ScriptRunOutcome, ScriptSandbox } from '@business-ai/core';
import { MemorySupplierPriceScripts } from '../../src/kit/adapters/memory/supplier-price-scripts';
import { commitPriceImport } from '../../src/agents/prices/commit-price-import';
import { runDataScript } from '../../src/agents/prices/run-data-script';
import { parseScriptItems } from '../../src/agents/prices/script-price-items';
import { markScriptVat } from '../../src/agents/prices/script-vat';
import { stagePriceRows } from '../../src/agents/prices/stage-price-rows';
import type { PriceItem } from '../../src/kit/domain/models';
import { buildFullPricesDeps } from '../agents/prices-support';
import { PRICE_WRITER_CTX as CTX, SUPPLIER_ID, putFile } from '../agents/support';

/** Признак НДС позиций скрипта: его ставит код по исходнику, а не скрипт. */

const item = (productName: string, price: number, over: Partial<PriceItem> = {}): PriceItem => ({
  supplierId: 's1', productName, price, currency: 'RUB', date: '2026-12-01T09:00:00.000Z', ...over,
});

function mark(items: PriceItem[], tables: string[][][], maxChecks?: number) {
  const out = markScriptVat(items, { tables, fileName: 'прайс.xlsx' }, maxChecks);
  return { vats: out.items.map((one) => one.priceVat), unclear: out.unclear };
}

describe('признак по исходнику', () => {
  const TWO = [
    ['Наименование', 'Цена без НДС', 'Цена с НДС', 'Мин. партия'],
    ['Ручка шариковая', '100', '122', '100'],
    ['Папка картонная', '50', '61', '10'],
  ];

  test('у каждой цены признак её столбца, чужое число в другом столбце не мешает', () => {
    const items = [item('Ручка шариковая', 100), item('Папка картонная', 61)];
    expect(mark(items, [TWO])).toEqual({ vats: ['excluded', 'included'], unclear: 0 });
  });

  test('чужой признак снимается: ставит его только код', () => {
    const own = item('Ручка шариковая', 100, { priceVat: 'included' });
    expect(mark([own], [TWO]).vats).toEqual(['excluded']);
    const plain = [['Наименование', 'Цена'], ['Ручка шариковая', '100']];
    expect(mark([own], [plain])).toEqual({ vats: [undefined], unclear: 0 });
  });

  test('НДС, названный скриптом, отбрасывается и позицию не отклоняет', () => {
    const named = [{ vat: 'included' }, { price_vat: 7 }, { priceVat: null }];
    const parsed = parseScriptItems(named.map((over) => ({ name: 'Ручка', price: 1, ...over })));
    expect(parsed.invalid).toEqual([]);
    expect(parsed.items).toEqual(named.map(() => ({ name: 'Ручка', price: 1 })));
    const other = parseScriptItems([{ name: 'Ручка', price: 1, nds: 'с НДС' }]);
    expect(other.invalid).toEqual([{ index: 1, field: 'item' }]);
  });

  test('цены из разных столбцов, одинаковые числа и ненайденная строка - не размечено', () => {
    const tiers = item('Ручка шариковая', 100, {
      priceTiers: [
        { minQuantity: 1, price: 100 },
        { minQuantity: 50, price: 122 },
      ],
    });
    expect(mark([tiers], [TWO])).toEqual({ vats: [undefined], unclear: 1 });
    const same = [['Наименование', 'Цена', 'Цена с НДС'], ['Ручка шариковая', '100', '100']];
    expect(mark([item('Ручка шариковая', 100)], [same])).toEqual({ vats: [undefined], unclear: 1 });
    expect(mark([item('Зонт складной', 100)], [TWO])).toEqual({ vats: [undefined], unclear: 1 });
    const twice = [...TWO, ['Наименование', 'Цена с НДС'], ['Ручка шариковая', '100']];
    expect(mark([item('Ручка шариковая', 100)], [twice]).vats).toEqual([undefined]);
  });

  test('вторая шапка относится только к строкам под ней', () => {
    const table = [
      ['Наименование', 'Цена с НДС'],
      ['Ручка шариковая', '100'],
      ['Наименование', 'Цена без НДС'],
      ['Папка картонная', '50'],
    ];
    const items = [item('Ручка шариковая', 100), item('Папка картонная', 50)];
    expect(mark(items, [table]).vats).toEqual(['included', 'excluded']);
  });

  test('шапка после названия группы заменяет прежнюю, а не дописывается к ней', () => {
    const table = [
      ['Наименование', 'Цена с НДС'],
      ['Ручка шариковая', '100'],
      ['Канцелярия', ''],
      ['Наименование', 'Цена'],
      ['Папка картонная', '50'],
    ];
    const items = [item('Ручка шариковая', 100), item('Папка картонная', 50)];
    expect(mark(items, [table]).vats).toEqual(['included', undefined]);
    const unknown = [...table.slice(0, 3), ['Вид', 'Цена'], ['Папка картонная', '50']];
    expect(mark(items, [unknown]).vats).toEqual(['included', undefined]);
  });

  test('название группы и товар без цены шапку не меняют, реквизиты в неё не входят', () => {
    const table = [
      ['Адрес склада', 'ООО «Ромашка», без НДС'],
      ['Наименование', 'Цена'],
      ['Зонт складной', 'по запросу, без НДС'],
      ['Ручка шариковая', '100'],
    ];
    expect(mark([item('Ручка шариковая', 100)], [table]).vats).toEqual([undefined]);
    const group = [
      ['Наименование', 'Цена с НДС'],
      ['Канцелярия', ''],
      ['Ручка шариковая', '100'],
      ['Зонт складной', 'по запросу'],
      ['Папка картонная', '50'],
    ];
    const items = [item('Ручка шариковая', 100), item('Папка картонная', 50)];
    expect(mark(items, [group]).vats).toEqual(['included', 'included']);
  });

  test('соседняя ячейка и общая фраза; фраза к другой таблице не относится', () => {
    const near = [
      ['Наименование', 'Цена', 'Примечание'],
      ['Ручка шариковая', '100', 'с НДС'],
      ['Папка картонная', '50', 'Кроме доставки без НДС'],
    ];
    const items = [item('Ручка шариковая', 100), item('Папка картонная', 50)];
    expect(mark(items, [near]).vats).toEqual(['included', undefined]);
    const first = [
      ['Цены указаны без НДС', ''],
      ['Наименование', 'Цена'],
      ['Ручка шариковая', '100'],
    ];
    const second = [['Наименование', 'Цена'], ['Папка картонная', '50']];
    expect(mark(items, [first, second]).vats).toEqual(['excluded', undefined]);
    const footer = [['Наименование', 'Цена'], ['Ручка шариковая', '100'], ['Цены с НДС', '']];
    expect(mark([items[0] as PriceItem], [footer]).vats).toEqual(['included']);
    expect(mark(items, [footer, second]).vats).toEqual([undefined, undefined]);
  });

  test('предел перебора: по части строк вывод не делается', () => {
    const ids = Array.from({ length: 50 }, (_, index) => `${index}`);
    const rows = ids.map((id) => [`Кружка керамическая ${id}`, '100']);
    const table = [['Наименование', 'Цена с НДС'], ...rows];
    const one = [item('Керамическая кружка', 100)];
    expect(mark(one, [table])).toEqual({ vats: ['included'], unclear: 0 });
    expect(mark(one, [table], 10)).toEqual({ vats: [undefined], unclear: 1 });
  });

  test('3000 строк с одной ценой и неточными названиями разбираются быстро', () => {
    const rows = Array.from({ length: 3000 }, (_, n) => [`Кружка керамическая ${n}`, '100']);
    const items = rows.map(([name], n) => item(`${name?.split(' ')[0]} керамика ${n}`, 100));
    const started = performance.now();
    const out = mark(items, [[['Наименование', 'Цена с НДС'], ...rows]]);
    expect(out.vats).toHaveLength(3000);
    expect(performance.now() - started).toBeLessThan(15_000);
  });
});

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

describe('runDataScript и сохранённый скрипт', () => {
  const FILE = 'Прайсы/металл.csv';
  const NEXT = 'Прайсы/металл-новый.csv';
  const csv = 'Наименование,Цена без НДС,Цена с НДС\nБолт,10,12.2\nГайка,5,6.1';
  // Скрипт назвал НДС неверно: верный признак код берёт из исходника.
  const RESULT = [{ name: 'Болт', price: 12.2, vat: 'excluded' }, { name: 'Гайка', price: 6.1 }];

  test('признак доходит до базы, в сводке есть числа; старый скрипт тоже его даёт', async () => {
    const deps = await buildFullPricesDeps();
    deps.priceScripts = new MemorySupplierPriceScripts();
    const outcome: ScriptRunOutcome = { ok: true, result: RESULT, stats: STATS };
    const sandbox: ScriptSandbox = { run: async () => outcome };
    deps.scriptSandbox = sandbox;
    putFile(deps, FILE, csv);
    putFile(deps, NEXT, csv.replace('12.2', '12.2 '));
    const out = await runDataScript.execute(
      {
        code: 'def run(tables, source):\n    return []\n',
        fileRef: FILE,
        resultKind: 'price_items',
        supplierId: SUPPLIER_ID,
      },
      deps,
      CTX,
    );
    const summary = out.summary as Record<string, JsonValue>;
    expect(summary['vatCounts']).toEqual({ included: 2, excluded: 0, none: 0, unmarked: 0 });
    expect(JSON.stringify(summary['sample'])).toContain('"vat":"included"');
    const fileHash = String(summary['fileHash']);
    await commitPriceImport.execute({ supplierId: SUPPLIER_ID, fileHash }, deps, CTX);
    const rows = await deps.prices.listBySupplier(SUPPLIER_ID);
    expect(rows.map((row) => row.priceVat)).toEqual(['included', 'included']);
    const staged = await stagePriceRows.execute(
      {
        path: NEXT,
        supplierId: SUPPLIER_ID,
        tableIndex: 0,
        headerRows: 1,
        columns: { name: 0, price: 1 },
        reset: true,
      },
      deps,
      CTX,
    );
    expect(staged.viaSavedScript).toBe(true);
    const loaded = await deps.staging.load(staged.importId);
    expect(loaded?.items.map((one) => one.priceVat)).toEqual(['included', 'included']);
  });
});
