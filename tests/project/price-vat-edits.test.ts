import { beforeEach, describe, expect, test } from 'bun:test';
import { stableHash } from '@business-ai/core';
import { protectEmployeeEdits, saveEmployeeFileEdits } from '../../src/employee-file-edits';
import { MemoryPriceRepository } from '../../src/kit/adapters/memory/repositories.owned';
import { writeEditedPricesToDb } from '../../src/price-edit-db-write';
import { followupExpiry, saveFollowup } from '../../src/price-edit-followup';
import { commitPriceImport } from '../../src/agents/prices/commit-price-import';
import { loadConfirmedPrices, saveConfirmedPrices } from '../../src/agents/prices/confirmed-prices';
import { CONFIRMED_PRICE_NAMESPACE, PREVIEW_NAMESPACE } from '../../src/agents/prices/deps';
import {
  priceListHash,
  recordEmployeePriceUpdates,
} from '../../src/agents/prices/employee-updates';
import { previewPriceChanges } from '../../src/agents/prices/price-changes';
import { savePriceImport } from '../../src/agents/prices/save-price-import';
import { applySourceFileBackfill } from '../../src/agents/prices/source-file-backfill';
import { stagePriceRows } from '../../src/agents/prices/stage-price-rows';
import { gatherItemData } from '../../src/agents/site-export/gather-item-data';
import { readCards } from '../../src/agents/site-export/read-cards';
import { mergePriceLists } from '../../src/agents/suppliers/draft-merge';
import type { PriceItem, PriceVat } from '../../src/kit/domain/models';
import { priceItemKey } from '../../src/kit/domain/price-diff';
import {
  EMPLOYEE_THREAD,
  buildFullPricesDeps,
  employeeContext,
  skuItem,
  type FullPricesDeps,
} from '../agents/prices-support';
import { EXPORT_ID, buildSiteDeps } from '../agents/site-support';
import { PRICE_WRITER_CTX as CTX, SUPPLIER_ID, putFile } from '../agents/support';

/**
 * Признак НДС при правке цены, обновлении прайса и копировании строк: новая цена сотрудника
 * признака прежней цены не получает, а строки, которых запись не касается, его не теряют.
 */

const bolt = (over: Partial<PriceItem> = {}): PriceItem => ({
  ...skuItem('Болт', 10, 'B1'),
  priceVat: 'excluded',
  ...over,
});
const nut = (over: Partial<PriceItem> = {}): PriceItem => ({
  ...skuItem('Гайка', 5, 'G1'),
  priceVat: 'none',
  ...over,
});

let deps: FullPricesDeps;

beforeEach(async () => {
  deps = await buildFullPricesDeps();
});

const seed = (items: PriceItem[]) => deps.prices.saveImport(SUPPLIER_ID, items, 'seed' as never);

/** Строки базы: артикул (или название), цена, признак. */
async function stored(): Promise<Array<[string, number, PriceVat | undefined]>> {
  const rows = await deps.prices.listBySupplier(SUPPLIER_ID);
  return rows.map((row) => [row.sku ?? row.productName, row.price, row.priceVat]);
}

describe('отпечаток прайса', () => {
  test('прайс без признака даёт прежний отпечаток, каждый признак - свой', () => {
    const plain = [skuItem('Болт', 10, 'B1'), skuItem('Гайка', 5, 'G1')];
    const legacy = plain
      .map((item) => [priceItemKey(item), item.price, item.currency])
      .sort((a, b) => (String(a[0]) < String(b[0]) ? -1 : 1));
    expect(priceListHash(plain)).toBe(stableHash(legacy));
    const marks: Array<PriceVat | undefined> = [
      undefined, 'included', 'excluded', 'none', 'unknown',
    ];
    const hashes = new Set(marks.map((priceVat) => priceListHash([bolt({ priceVat })])));
    expect(hashes.size).toBe(marks.length);
  });

  test('признак изменился, пока правилась цена: запись от старой базы не проходит', async () => {
    const prices = new MemoryPriceRepository();
    await prices.saveImport(SUPPLIER_ID, [bolt()], 'k1' as never);
    const before = priceListHash(await prices.listBySupplier(SUPPLIER_ID));
    const isExpectedBase = (current: readonly PriceItem[]) => priceListHash(current) === before;
    await prices.saveImport(SUPPLIER_ID, [bolt({ priceVat: 'included' })], 'k2' as never);
    const write = prices.saveImport(SUPPLIER_ID, [bolt({ price: 11 })], 'k3' as never, {
      isExpectedBase,
    });
    await expect(write).rejects.toThrow();
    expect((await prices.listBySupplier(SUPPLIER_ID))[0]?.priceVat).toBe('included');
  });

  test('тот же файл с другим столбцом цены пишется снова, в том числе обратно', async () => {
    const path = 'Прайсы/болты.csv';
    putFile(deps, path, 'Наименование,Цена без НДС,Цена с НДС\nБолт,10,10');
    const base = { path, supplierId: SUPPLIER_ID, tableIndex: 0, headerRows: 1, reset: true };
    const load = async (price: number) => {
      const columns = { name: 0, price };
      const { fileHash } = await stagePriceRows.execute({ ...base, columns }, deps, CTX);
      await savePriceImport.execute({ ...base, columns, fileHash }, deps, CTX);
      return stored();
    };
    expect(await load(1)).toEqual([['Болт', 10, 'excluded']]);
    expect(await load(2)).toEqual([['Болт', 10, 'included']]);
    expect(await load(1)).toEqual([['Болт', 10, 'excluded']]);
  });
});

describe('правка цены сотрудником', () => {
  test('правка словами: у новой цены признака нет, у остальных строк он прежний', async () => {
    await seed([bolt(), nut(), skuItem('Шайба', 3, 'W1')]);
    const out = await recordEmployeePriceUpdates.execute(
      { supplierId: SUPPLIER_ID, updates: [{ sku: 'B1', price: 12, addIfMissing: false }] },
      deps,
      employeeContext('u-words', EMPLOYEE_THREAD),
    );
    const staged = await deps.staging.load(out.importId ?? '');
    expect(staged?.items.map((item) => [item.sku, item.price, item.priceVat])).toEqual([
      ['B1', 12, undefined],
      ['G1', 5, 'none'],
      ['W1', 3, undefined],
    ]);
    expect(staged?.items[0]).not.toHaveProperty('priceVat');
  });

  test('правка в базе: у новой цены признака нет, у остальных строк он прежний', async () => {
    await seed([bolt(), nut({ priceVat: 'unknown' })]);
    const now = deps.clock.now();
    const change = {
      place: 'Слайд 2',
      table: 0,
      row: 1,
      col: 1,
      rowCells: ['Болт', 'B1', '10'],
      oldPrice: 10,
      newPrice: 11,
    };
    await saveFollowup(deps.state, EMPLOYEE_THREAD, {
      createdAt: now.toISOString(),
      expiresAt: followupExpiry(now),
      sourceName: 'прайс.pptx',
      resultName: 'прайс_новые_цены.pptx',
      supplier: null,
      changes: [change],
    });
    const out = await writeEditedPricesToDb.execute(
      { supplierId: SUPPLIER_ID, matches: [{ change: 0, sku: 'B1', addIfMissing: false }] },
      deps,
      employeeContext('u-db', EMPLOYEE_THREAD),
    );
    expect(out.status).toBe('written');
    expect(await stored()).toEqual([
      ['B1', 11, undefined],
      ['G1', 5, 'unknown'],
    ]);
  });

  test('цена сотрудника не получает ни старый признак, ни признак цены из файла', () => {
    const editedAt = '2026-11-23T10:00:00.000Z';
    const row = bolt({ price: 700, date: editedAt });
    const entry = { editedAt, fileName: 'f.pptx', author: 't', price: 700 };
    const registry = { [priceItemKey(row)]: entry };
    const file = 'Прайсы/Болты_10.11.2026.xlsx';
    const incoming = [bolt({ price: 680, priceVat: 'included' }), nut()];
    const { items, kept } = protectEmployeeEdits(incoming, [row], registry, file);
    expect(kept).toBe(1);
    expect(items.map((item) => [item.price, item.priceVat])).toEqual([
      [700, undefined],
      [5, 'none'],
    ]);
  });

  test('импорт с диска: цена сотрудника без признака, соседняя - с признаком файла', async () => {
    const path = 'Прайсы/Болты_20.12.2025.csv';
    const now = deps.clock.now();
    const editedAt = now.toISOString();
    const old = bolt({ price: 700, date: editedAt, sourceFile: path });
    await seed([old]);
    const entry = { editedAt, fileName: 'f.pptx', author: 't', price: 700 };
    await saveEmployeeFileEdits(deps.state, SUPPLIER_ID, { [priceItemKey(old)]: entry }, now);
    putFile(deps, path, 'Наименование,Цена с НДС,Артикул\nБолт,680,B1\nГайка,5,G1');
    const columns = { name: 0, price: 1, sku: 2 };
    const input = { path, supplierId: SUPPLIER_ID, tableIndex: 0, headerRows: 1, columns };
    const { fileHash } = await stagePriceRows.execute({ ...input, reset: true }, deps, CTX);
    await commitPriceImport.execute({ supplierId: SUPPLIER_ID, fileHash }, deps, CTX);
    expect(await stored()).toEqual([
      ['B1', 700, undefined],
      ['G1', 5, 'included'],
    ]);
  });
});

describe('обновление, копирование и слияние строк', () => {
  test('новый файл без признака снимает его у своих строк, чужие целы', async () => {
    const path = 'Прайсы/Болты.csv';
    await seed([bolt({ sourceFile: path }), nut({ sourceFile: 'Прайсы/Гайки.csv' })]);
    putFile(deps, path, 'Наименование,Цена,Артикул\nБолт,10,B1');
    const columns = { name: 0, price: 1, sku: 2 };
    const input = { path, supplierId: SUPPLIER_ID, tableIndex: 0, headerRows: 1, columns };
    const { fileHash } = await stagePriceRows.execute({ ...input, reset: true }, deps, CTX);
    await commitPriceImport.execute({ supplierId: SUPPLIER_ID, fileHash }, deps, CTX);
    expect((await stored()).sort()).toEqual([
      ['B1', 10, undefined],
      ['G1', 5, 'none'],
    ]);
  });

  test('запись файла строкам без файла сохраняет признак', async () => {
    await seed([bolt(), nut({ priceVat: 'unknown' })]);
    const file = 'Прайсы/Болты.xlsx';
    const entry = { supplierId: SUPPLIER_ID, nullRows: 2, historyFiles: 1, file };
    const result = await applySourceFileBackfill(deps, { entries: [entry], truncated: false });
    expect(result.updated).toBe(1);
    expect(await stored()).toEqual([
      ['B1', 10, 'excluded'],
      ['G1', 5, 'unknown'],
    ]);
  });

  test('слияние берёт строку целиком: старый признак к новой цене не приклеивается', () => {
    const older = bolt({ date: '2026-01-01T00:00:00.000Z' });
    const newer = { ...skuItem('Болт', 12, 'B1'), date: '2026-06-01T00:00:00.000Z' };
    const merged = mergePriceLists('real', [older], [newer]);
    expect(merged.map((item) => [item.price, item.priceVat])).toEqual([[12, undefined]]);
    const later = bolt({ date: '2027-06-01T00:00:00.000Z' });
    expect(mergePriceLists('real', [newer], [later])[0]?.priceVat).toBe('excluded');
  });
});

describe('состояние сценариев и выгрузка на сайт', () => {
  const dump = async (namespace: string): Promise<string> =>
    JSON.stringify(await deps.state.list(namespace, null, 1000));

  test('история цен - без признака, и новый признак её не переписывает', async () => {
    await saveConfirmedPrices(deps, SUPPLIER_ID, [], [bolt(), nut()]);
    const text = await dump(CONFIRMED_PRICE_NAMESPACE);
    expect(text).toContain('Болт');
    expect(text).not.toContain('priceVat');
    const saved = await loadConfirmedPrices(deps, SUPPLIER_ID);
    let writes = 0;
    const counting = new Proxy(deps.state, {
      get(target, key, receiver) {
        if (key === 'put') writes += 1;
        const value: unknown = Reflect.get(target, key, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const next = saved.map((item): PriceItem => ({ ...item, priceVat: 'included' }));
    await saveConfirmedPrices({ ...deps, state: counting }, SUPPLIER_ID, saved, next);
    expect(writes).toBe(0);
  });

  test('сохранённое сравнение прайса - без признака', async () => {
    const path = 'Прайсы/болты.csv';
    await seed([{ ...skuItem('Шайба', 3, 'W1'), priceVat: 'none', sourceFile: path }]);
    putFile(deps, path, 'Наименование,Цена с НДС,Артикул\nБолт,10,B1');
    const columns = { name: 0, price: 1, sku: 2 };
    const staged = await stagePriceRows.execute(
      { path, supplierId: SUPPLIER_ID, tableIndex: 0, headerRows: 1, columns, reset: true },
      deps,
      CTX,
    );
    const { fileHash } = staged;
    const input = { supplierId: SUPPLIER_ID, fileHash };
    const preview = await previewPriceChanges.execute(input, deps, CTX);
    expect(preview.counts).toMatchObject({ added: 1, removed: 1 });
    const text = await dump(PREVIEW_NAMESPACE);
    expect(text).toContain('Шайба');
    expect(text).not.toContain('priceVat');
  });

  test('инструменты выгрузки отдают модели прежние поля', async () => {
    const site = await buildSiteDeps(1);
    const query = 'Шайба особая';
    const item: PriceItem = { ...skuItem(query, 3, 'W9'), supplierId: 's9', priceVat: 'excluded' };
    await site.prices.saveImport('s9', [item], 'seed-vat' as never);
    const cards = await readCards.execute({ query, cursor: 0, limit: 5 }, site, CTX);
    const data = await gatherItemData.execute({ exportId: EXPORT_ID, query }, site, CTX);
    expect(cards.cards).toHaveLength(1);
    expect(data.prices).toHaveLength(1);
    expect(JSON.stringify([cards, data])).not.toMatch(/priceVat|excluded/);
  });
});
