import { beforeEach, describe, expect, test } from 'bun:test';
import type { MemoryWorkflowStateStore } from '@business-ai/adapters';
import { stableHash } from '@business-ai/core';
import { saveEmployeeFileEdits, protectEmployeeEdits } from '../../src/employee-file-edits';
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
import type { PriceItem } from '../../src/kit/domain/models';
import { priceItemKey } from '../../src/kit/domain/price-diff';
import { pickStockFields, type PriceStockFields } from '../../src/kit/domain/price-stock';
import {
  EMPLOYEE_THREAD,
  buildFullPricesDeps,
  employeeContext,
  skuItem,
  type FullPricesDeps,
} from '../agents/prices-support';
import { EXPORT_ID, buildSiteDeps } from '../agents/site-support';
import { PRICE_WRITER_CTX, SUPPLIER_ID, putFile } from '../agents/support';

/**
 * Остаток, его дата и описание при правке цен, обновлении прайса и копировании строк: правка
 * цены их не теряет и не «освежает», а новый файл без этих столбцов не оставляет старый остаток.
 */

const STOCK = { stockQuantity: 5, stockDate: '2025-12-20', description: 'Оцинкованный' };
const CTX = PRICE_WRITER_CTX;

const bolt = (over: Partial<PriceItem> = {}): PriceItem => ({
  ...skuItem('Болт', 10, 'B1'),
  ...STOCK,
  ...over,
});
const nut = (): PriceItem => ({ ...skuItem('Гайка', 5, 'G1'), stockQuantity: 0 });

let deps: FullPricesDeps;

beforeEach(async () => {
  deps = await buildFullPricesDeps();
});

/** Строка базы для сравнения: цена и поля этого этапа. */
interface StoredRow extends PriceStockFields {
  price: number;
}

async function stored(): Promise<Record<string, StoredRow>> {
  const rows = await deps.prices.listBySupplier(SUPPLIER_ID);
  return Object.fromEntries(
    rows.map((row) => [row.sku ?? row.productName, { price: row.price, ...pickStockFields(row) }]),
  );
}

describe('отпечаток прайса', () => {
  test('прайс без новых полей даёт прежний отпечаток', () => {
    const items = [skuItem('Болт', 10, 'B1'), skuItem('Гайка', 5, 'G1')];
    const legacy = items
      .map((item) => [priceItemKey(item), item.price, item.currency])
      .sort((a, b) => (String(a[0]) < String(b[0]) ? -1 : 1));
    expect(priceListHash(items)).toBe(stableHash(legacy));
  });

  test('любое новое поле меняет отпечаток, и поля не путаются между собой', () => {
    const variants = [
      skuItem('Болт', 10, 'B1'),
      bolt(),
      bolt({ stockQuantity: 0 }),
      bolt({ stockDate: undefined }),
      bolt({ stockDate: '2025-12-21' }),
      bolt({ description: undefined }),
      bolt({ description: 'Чёрный' }),
      { ...skuItem('Болт', 10, 'B1'), stockDate: '2025-12-20' },
      { ...skuItem('Болт', 10, 'B1'), description: '2025-12-20' },
    ];
    const hashes = new Set(variants.map((item) => priceListHash([item])));
    expect(hashes.size).toBe(variants.length);
  });

  test('повторный импорт того же файла с исправленным столбцом остатка записывается', async () => {
    const path = 'Прайсы/болты.csv';
    putFile(deps, path, 'Наименование,Цена,Казань,Москва\nБолт,10,3,8');
    const base = {
      path,
      supplierId: SUPPLIER_ID,
      tableIndex: 0,
      headerRows: 1,
      reset: true,
    };
    const load = async (stock: number): Promise<StoredRow | undefined> => {
      const columns = { name: 0, price: 1, stock };
      const { fileHash } = await stagePriceRows.execute({ ...base, columns }, deps, CTX);
      await savePriceImport.execute({ ...base, columns, fileHash }, deps, CTX);
      return (await stored())['Болт'];
    };
    // Возврат к прежнему столбцу - тоже новая запись, а не повтор первой.
    expect(await load(2)).toEqual({ price: 10, stockQuantity: 3 });
    expect(await load(3)).toEqual({ price: 10, stockQuantity: 8 });
    expect(await load(2)).toEqual({ price: 10, stockQuantity: 3 });
  });

  test('остаток обновился, пока правилась цена: запись от старой базы не проходит', async () => {
    const prices = new MemoryPriceRepository();
    await prices.saveImport(SUPPLIER_ID, [bolt()], 'k1' as never);
    const before = priceListHash(await prices.listBySupplier(SUPPLIER_ID));
    await prices.saveImport(SUPPLIER_ID, [bolt({ stockQuantity: 1 })], 'k2' as never);
    const write = prices.saveImport(SUPPLIER_ID, [bolt({ price: 11 })], 'k3' as never, {
      isExpectedBase: (current) => priceListHash(current) === before,
    });
    await expect(write).rejects.toThrow();
    expect((await prices.listBySupplier(SUPPLIER_ID))[0]?.stockQuantity).toBe(1);
  });
});

describe('правка цены сотрудником', () => {
  const NOW_DAY = '2026-01-01';

  test('правка в базе сохраняет остаток, его прежнюю дату и описание', async () => {
    await deps.prices.saveImport(SUPPLIER_ID, [bolt(), nut()], 'seed' as never);
    const now = deps.clock.now();
    await saveFollowup(deps.state, EMPLOYEE_THREAD, {
      createdAt: now.toISOString(),
      expiresAt: followupExpiry(now),
      sourceName: 'прайс.pptx',
      resultName: 'прайс_новые_цены.pptx',
      supplier: null,
      changes: [
        {
          place: 'Слайд 2',
          table: 0,
          row: 1,
          col: 1,
          rowCells: ['Болт', 'B1', '10'],
          oldPrice: 10,
          newPrice: 11,
        },
      ],
    });
    const out = await writeEditedPricesToDb.execute(
      { supplierId: SUPPLIER_ID, matches: [{ change: 0, sku: 'B1', addIfMissing: false }] },
      deps,
      employeeContext('u-db', EMPLOYEE_THREAD),
    );
    expect(out.status).toBe('written');
    expect(JSON.stringify(out)).not.toContain(STOCK.description);
    expect(await stored()).toEqual({
      B1: { price: 11, ...STOCK },
      G1: { price: 5, stockQuantity: 0 },
    });
    const [row] = await deps.prices.listBySupplier(SUPPLIER_ID);
    expect(row?.date.startsWith(NOW_DAY)).toBe(true);
  });

  test('правка словами переносит остаток всех строк в новый набор', async () => {
    await deps.prices.saveImport(SUPPLIER_ID, [bolt(), nut()], 'seed' as never);
    const out = await recordEmployeePriceUpdates.execute(
      { supplierId: SUPPLIER_ID, updates: [{ sku: 'B1', price: 12, addIfMissing: false }] },
      deps,
      employeeContext('u-words', EMPLOYEE_THREAD),
    );
    expect(JSON.stringify(out)).not.toContain(STOCK.description);
    const staged = await deps.staging.load(out.importId ?? '');
    expect(staged?.items.map((item) => [item.price, pickStockFields(item)])).toEqual([
      [12, STOCK],
      [5, { stockQuantity: 0 }],
    ]);
  });
});

describe('цена сотрудника и более старый файл', () => {
  const EDITED_AT = '2026-11-23T10:00:00.000Z';
  const FILE = 'Прайсы/Болты_10.11.2026.xlsx';
  const row = bolt({ price: 700, date: EDITED_AT });
  const registry = {
    [priceItemKey(row)]: { editedAt: EDITED_AT, fileName: 'f.pptx', author: 't', price: 700 },
  };

  test('цена остаётся от сотрудника, остаток и описание - из нового файла', () => {
    const fresh = { stockQuantity: 2, stockDate: '2026-11-09', description: 'Новый' };
    const out = protectEmployeeEdits([bolt({ price: 680, ...fresh })], [row], registry, FILE);
    expect(out.kept).toBe(1);
    expect(out.items).toEqual([{ ...row, ...fresh }]);
  });

  test('в новом файле остатка нет - «нет данных», прежний не остаётся', async () => {
    const plain = skuItem('Болт', 680, 'B1');
    const [kept] = protectEmployeeEdits([plain], [row], registry, FILE).items;
    expect(kept?.price).toBe(700);
    expect(pickStockFields(kept ?? {})).toEqual({});
  });

  test('весь путь импорта с диска: цена сотрудника и остаток файла вместе', async () => {
    const path = 'Прайсы/Болты_20.12.2025.csv';
    const now = deps.clock.now();
    const editedAt = now.toISOString();
    const old = bolt({ price: 700, date: editedAt, sourceFile: path });
    await deps.prices.saveImport(SUPPLIER_ID, [old], 'seed' as never);
    const entry = { editedAt, fileName: 'f.pptx', author: 't', price: 700 };
    await saveEmployeeFileEdits(deps.state, SUPPLIER_ID, { [priceItemKey(old)]: entry }, now);
    putFile(deps, path, 'Наименование,Цена,Артикул,Остаток\nБолт,680,B1,9');
    const columns = { name: 0, price: 1, sku: 2, stock: 3 };
    const input = { path, supplierId: SUPPLIER_ID, tableIndex: 0, headerRows: 1, columns };
    const { fileHash } = await stagePriceRows.execute({ ...input, reset: true }, deps, CTX);
    await commitPriceImport.execute({ supplierId: SUPPLIER_ID, fileHash }, deps, CTX);
    expect(await stored()).toEqual({ B1: { price: 700, stockQuantity: 9 } });
  });
});

describe('обновление, копирование и слияние строк', () => {
  test('новый прайс без столбцов: прежний остаток снят, строки других файлов целы', async () => {
    const path = 'Прайсы/Болты.csv';
    const other = { ...nut(), sourceFile: 'Прайсы/Гайки.csv' };
    await deps.prices.saveImport(
      SUPPLIER_ID,
      [bolt({ sourceFile: path }), other],
      'seed' as never,
    );
    putFile(deps, path, 'Наименование,Цена,Артикул\nБолт,10,B1');
    const columns = { name: 0, price: 1, sku: 2 };
    const input = { path, supplierId: SUPPLIER_ID, tableIndex: 0, headerRows: 1, columns };
    const { fileHash } = await stagePriceRows.execute({ ...input, reset: true }, deps, CTX);
    await commitPriceImport.execute({ supplierId: SUPPLIER_ID, fileHash }, deps, CTX);
    expect(await stored()).toEqual({
      B1: { price: 10 },
      G1: { price: 5, stockQuantity: 0 },
    });
  });

  test('запись файла строкам без файла сохраняет поля', async () => {
    await deps.prices.saveImport(SUPPLIER_ID, [bolt()], 'seed' as never);
    const file = 'Прайсы/Болты.xlsx';
    const entry = { supplierId: SUPPLIER_ID, nullRows: 1, historyFiles: 1, file };
    const result = await applySourceFileBackfill(deps, { entries: [entry], truncated: false });
    expect(result.updated).toBe(1);
    const [row] = await deps.prices.listBySupplier(SUPPLIER_ID);
    expect(row).toMatchObject({ ...STOCK, sourceFile: file });
  });

  test('слияние берёт строку целиком: старый остаток к новой цене не приклеивается', () => {
    const older = bolt({ date: '2026-01-01T00:00:00.000Z' });
    const newer = skuItem('Болт', 12, 'B1');
    const merged = mergePriceLists('real', [older], [
      { ...newer, date: '2026-06-01T00:00:00.000Z' },
    ]);
    expect(merged).toHaveLength(1);
    expect(merged[0]?.price).toBe(12);
    expect(pickStockFields(merged[0] ?? {})).toEqual({});
    const kept = mergePriceLists('real', [newer], [
      bolt({ date: '2027-06-01T00:00:00.000Z' }),
    ]);
    expect(pickStockFields(kept[0] ?? {})).toEqual(STOCK);
  });
});

describe('состояние сценариев', () => {
  /** Все записи хранилища одной строкой. */
  async function dump(state: MemoryWorkflowStateStore, namespace: string): Promise<string> {
    const limit = 1000;
    return JSON.stringify(await state.list(namespace, null, limit));
  }

  test('подтверждённые цены - без остатка, новый остаток их не переписывает', async () => {
    await saveConfirmedPrices(deps, SUPPLIER_ID, [], [bolt(), nut()]);
    const text = await dump(deps.state, CONFIRMED_PRICE_NAMESPACE);
    expect(text).toContain('Болт');
    expect(text).not.toContain('stockQuantity');
    expect(text).not.toContain(STOCK.description);
    const saved = await loadConfirmedPrices(deps, SUPPLIER_ID);
    expect(saved.map((item) => item.price).sort()).toEqual([10, 5]);

    let writes = 0;
    const counting = new Proxy(deps.state, {
      get(target, key, receiver) {
        if (key === 'put') writes += 1;
        const value: unknown = Reflect.get(target, key, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const next = saved.map((item) => ({ ...item, stockQuantity: 77, description: 'Другое' }));
    await saveConfirmedPrices({ ...deps, state: counting }, SUPPLIER_ID, saved, next);
    expect(writes).toBe(0);
    const dearer = saved.map((item) => ({ ...item, price: item.price + 1 }));
    await saveConfirmedPrices({ ...deps, state: counting }, SUPPLIER_ID, saved, dearer);
    expect(writes).toBeGreaterThan(0);
  });

  test('сравнение прайса хранится и показывается модели без описания', async () => {
    const path = 'Прайсы/болты.csv';
    await deps.prices.saveImport(
      SUPPLIER_ID,
      [{ ...skuItem('Шайба', 3, 'W1'), ...STOCK, sourceFile: path }],
      'seed' as never,
    );
    putFile(deps, path, 'Наименование,Цена,Артикул,Остаток,Описание\nБолт,10,B1,5,Оцинкованный');
    const columns = { name: 0, price: 1, sku: 2, stock: 3, description: 4 };
    const staged = await stagePriceRows.execute(
      { path, supplierId: SUPPLIER_ID, tableIndex: 0, headerRows: 1, columns, reset: true },
      deps,
      CTX,
    );
    const { fileHash } = staged;
    const preview = await previewPriceChanges.execute(
      { supplierId: SUPPLIER_ID, fileHash },
      deps,
      CTX,
    );
    expect(preview.counts).toMatchObject({ added: 1, removed: 1 });
    expect(JSON.stringify(preview)).not.toContain(STOCK.description);
    const text = await dump(deps.state, PREVIEW_NAMESPACE);
    expect(text).toContain('Шайба');
    expect(text).not.toContain(STOCK.description);
    expect(text).not.toContain('stockQuantity');
  });
});

describe('выгрузка на сайт', () => {
  test('инструменты отдают модели прежние поля, без остатка и описания', async () => {
    const site = await buildSiteDeps(1);
    const query = 'Шайба особая';
    await site.prices.saveImport(
      's9',
      [{ ...skuItem(query, 3, 'W9'), supplierId: 's9', ...STOCK }],
      'seed-stock' as never,
    );
    const cards = await readCards.execute({ query, cursor: 0, limit: 5 }, site, CTX);
    const data = await gatherItemData.execute({ exportId: EXPORT_ID, query }, site, CTX);
    expect(cards.cards).toHaveLength(1);
    expect(data.prices).toHaveLength(1);
    const text = JSON.stringify([cards, data]);
    expect(text).not.toContain(STOCK.description);
    expect(text).not.toContain(STOCK.stockDate);
    expect(text).not.toContain('stockQuantity');
  });
});
