import { describe, expect, test } from 'bun:test';
import type { PgClient, PgRow } from '@business-ai/adapters';
import { PostgresImportStaging } from '../../src/kit/adapters/postgres/import-staging';
import { PostgresPriceRepository } from '../../src/kit/adapters/postgres/price-repository';
import { priceItemRow, priceRow } from '../../src/kit/adapters/postgres/rows.owned';
import { MemoryImportStaging } from '../../src/kit/adapters/memory/import-staging';
import { MemoryPriceRepository } from '../../src/kit/adapters/memory/repositories.owned';
import type { PriceItem } from '../../src/kit/domain/models';
import { normalizeSku } from '../../src/kit/domain/price-diff';

/**
 * Остаток, его дата и описание не теряются в хранении: запись, все выборки, промежуточная
 * таблица и адаптеры в памяти. Поддельный клиент проверяет SQL и параметры, а не базу.
 */

const DATE = '2026-11-01T00:00:00.000Z';
const ROW = {
  supplier_id: 's1',
  product_name: 'Ручка',
  sku: 'R-1',
  price: '10',
  currency: 'RUB',
  price_date: DATE,
  price_tiers: null,
};
const STOCK_ROW = {
  ...ROW,
  stock_quantity: '0.000',
  stock_date: '2026-10-31',
  description: 'Синяя',
};
const ITEM: PriceItem = {
  supplierId: 's1',
  productName: 'Ручка',
  sku: 'R-1',
  price: 10,
  currency: 'RUB',
  date: DATE,
};
const STOCK_ITEM: PriceItem = {
  ...ITEM,
  stockQuantity: 0,
  stockDate: '2026-10-31',
  description: 'Синяя',
};
const STOCK_FIELDS = { stockQuantity: 0, stockDate: '2026-10-31', description: 'Синяя' };
const FROM_PRICES = /FROM (?:price_items|matched|ranked|result|import_staging_items|\()/;
const DATE_TEXT = /to_char\((?:p\.)?stock_date, 'YYYY-MM-DD'\) AS stock_date/;

interface Query {
  sql: string;
  params: readonly unknown[];
}

/** Клиент, который запоминает запросы и отдаёт строки на выборку из цен. */
function fakeClient(rows: PgRow[], queries: Query[] = []): PgClient {
  const client: PgClient = {
    async query(sql, params) {
      queries.push({ sql, params: params ?? [] });
      if (/RETURNING (?:chunk_)?key/.test(sql)) return [{ key: 'k' }];
      if (sql.includes('count(*) AS total')) return [{ total: '1' }];
      if (sql.includes('FROM import_staging\n') || sql.includes('FROM import_staging WHERE')) {
        return [{ supplier_id: 's1', file_hash: 'h1', sources: { '0': 1 } }];
      }
      if (sql.includes('count(*)::text AS n')) return [];
      return FROM_PRICES.test(sql) ? rows : [];
    },
    transaction: async (run) => run(client),
    close: async () => undefined,
  };
  return client;
}

describe('чтение строк цен', () => {
  test('остаток 0 сохраняется, NULL и отсутствие столбцов - нет полей', () => {
    expect(priceRow.parse(STOCK_ROW)).toMatchObject(STOCK_FIELDS);
    expect(priceItemRow.parse(STOCK_ROW)).toMatchObject(STOCK_FIELDS);
    const nulls = { ...ROW, stock_quantity: null, stock_date: null, description: null };
    for (const row of [ROW, nulls]) {
      const item = priceRow.parse(row);
      for (const key of Object.keys(STOCK_FIELDS)) expect(item).not.toHaveProperty(key);
    }
  });

  test('дата не текстом YYYY-MM-DD - ошибка разбора, а не сдвинутый день', () => {
    for (const stock_date of [new Date('2026-10-31'), '2026-10-31T00:00:00.000Z', '2026-02-30']) {
      expect(priceRow.safeParse({ ...STOCK_ROW, stock_date }).success).toBe(false);
    }
  });

  test('быстрый разбор отдаёт то же, что и разбор схемой', async () => {
    const rows = [STOCK_ROW, ROW, { ...ROW, stock_quantity: '12.500', stock_date: null }];
    const repo = new PostgresPriceRepository(fakeClient(rows));
    expect(await repo.listBySupplier('s1')).toEqual(rows.map((row) => priceRow.parse(row)));
    const broken = new PostgresPriceRepository(
      fakeClient([{ ...STOCK_ROW, stock_date: new Date('2026-10-31') }]),
    );
    await expect(broken.listBySupplier('s1')).rejects.toThrow();
  });
});

describe('PostgresPriceRepository: запись и выборки', () => {
  test('пакет вставки: ключи только у строк с данными, столбцы и выражения на месте', async () => {
    const queries: Query[] = [];
    const repo = new PostgresPriceRepository(fakeClient([], queries));
    await repo.saveImport('s1', [STOCK_ITEM, ITEM], 'key-1' as never);
    const insert = queries.find((query) => query.sql.includes('INSERT INTO price_items'));
    const sql = insert?.sql.replace(/\s+/g, ' ') ?? '';
    expect(sql).toContain(
      'source_file, stock_quantity, stock_date, description, price_vat, source_state) SELECT',
    );
    expect(sql).toContain(
      "COALESCE($5::text, e.value->>'sourceFile'), (e.value->>'stockQuantity')::numeric, " +
        "(e.value->>'stockDate')::date, e.value->>'description', e.value->>'priceVat', CASE",
    );
    const batch = JSON.parse(String(insert?.params[3])) as Array<Record<string, unknown>>;
    expect(batch[0]).toMatchObject(STOCK_FIELDS);
    for (const key of Object.keys(STOCK_FIELDS)) expect(batch[1]).not.toHaveProperty(key);
  });

  test('каждая выборка отдаёт поля, а дату - текстом', async () => {
    type Run = (repo: PostgresPriceRepository) => Promise<readonly PriceItem[]>;
    const runs: Array<[string, Run]> = [
      ['listBySupplier', (repo) => repo.listBySupplier('s1')],
      ['searchProducts', (repo) => repo.searchProducts('ручка', 5)],
      ['searchSuppliersByProduct', (repo) => repo.searchSuppliersByProduct('ручка', 5)],
      ['searchRankedProducts', (repo) => repo.searchRankedProducts('ручка', 5)],
      ['listBySku', (repo) => repo.listBySku('R-1', 5)],
      [
        'listBySkus',
        async (repo) => [...(await repo.listBySkus(['R-1'], 5)).values()].flat(),
      ],
    ];
    for (const [name, run] of runs) {
      const queries: Query[] = [];
      const row = { ...STOCK_ROW, sku_key: normalizeSku('R-1') };
      const items = await run(new PostgresPriceRepository(fakeClient([row], queries)));
      const select = queries.find((query) => DATE_TEXT.test(query.sql));
      expect([name, select !== undefined]).toEqual([name, true]);
      const outer = select?.sql.slice(select.sql.search(DATE_TEXT)) ?? '';
      expect([name, /\bdescription\b/.test(outer)]).toEqual([name, true]);
      expect([name, select?.sql.includes('stock_quantity')]).toEqual([name, true]);
      // Запятые внутри to_char не должны рассыпаться на «столбцы» с префиксом.
      expect([name, select?.sql.includes("p.'YYYY")]).toEqual([name, false]);
      expect([name, items[0]]).toMatchObject([name, STOCK_FIELDS]);
    }
  });

  test('внутри CTE и подзапросов дата - столбец, преобразование одно, снаружи', async () => {
    const queries: Query[] = [];
    const repo = new PostgresPriceRepository(fakeClient([STOCK_ROW], queries));
    await repo.searchSuppliersByProduct('ручка', 5);
    await repo.listBySkus(['R-1'], 5);
    for (const query of queries.filter((item) => item.sql.includes('stock_date'))) {
      expect(query.sql.split('to_char(').length - 1).toBe(1);
    }
  });

  test('сверка базы перед записью видит остаток', async () => {
    const queries: Query[] = [];
    const repo = new PostgresPriceRepository(fakeClient([STOCK_ROW], queries));
    const seen: PriceItem[][] = [];
    await repo.saveImport('s1', [ITEM], 'key-2' as never, {
      isExpectedBase: (current) => {
        seen.push([...current]);
        return true;
      },
    });
    expect(seen[0]?.[0]).toMatchObject(STOCK_FIELDS);
    const base = queries.find((query) => query.sql.endsWith('supplier_id = $1 ORDER BY id'));
    expect(base?.sql).toMatch(DATE_TEXT);
    expect(base?.sql).toMatch(/\bstock_quantity\b.*\bdescription\b/);
  });
});

describe('промежуточная таблица', () => {
  const header = { supplierId: 's1', fileHash: 'h1' };
  const chunk = { key: 'c1', table: '0', tableRows: 1, items: [STOCK_ITEM] };

  test('Postgres: запись и чтение всех трёх столбцов', async () => {
    const queries: Query[] = [];
    const staging = new PostgresImportStaging(fakeClient([STOCK_ROW], queries));
    await staging.append('i1', header, chunk, new Date(DATE));
    const insert = queries.find((query) => query.sql.includes('INSERT INTO import_staging_items'));
    const sql = insert?.sql.replace(/\s+/g, ' ') ?? '';
    expect(sql).toContain(
      'price_tier_basis, stock_quantity, stock_date, description, price_vat) SELECT',
    );
    expect(sql).toContain(
      "(e.value->>'stockQuantity')::numeric, (e.value->>'stockDate')::date, " +
        "e.value->>'description', e.value->>'priceVat' FROM",
    );
    expect(JSON.parse(String(insert?.params[1]))).toEqual([STOCK_ITEM]);
    const loaded = await staging.load('i1');
    expect(loaded?.items[0]).toEqual(STOCK_ITEM);
    const read = queries.find((query) => DATE_TEXT.test(query.sql));
    expect(read?.sql).toContain('FROM import_staging_items');
    expect(read?.sql).toContain('stock_quantity');
    expect(read?.sql).toMatch(/AS stock_date, description\b/);
  });

  test('память: staging -> прайс -> все выборки без потерь', async () => {
    const staging = new MemoryImportStaging();
    await staging.append('i1', header, chunk, new Date(DATE));
    const staged = await staging.load('i1');
    expect(staged?.items).toEqual([STOCK_ITEM]);
    const prices = new MemoryPriceRepository();
    await prices.saveImport('s1', staged?.items ?? [], 'k1' as never, {
      sourceFile: 'Прайсы/ручки.xlsx',
    });
    const found = [
      ...(await prices.listBySupplier('s1')),
      ...(await prices.searchProducts('ручка', 5)),
      ...(await prices.searchSuppliersByProduct('ручка', 5)),
      ...(await prices.searchRankedProducts('ручка', 5)),
      ...(await prices.listBySku('R-1', 5)),
      ...((await prices.listBySkus(['R-1'], 5)).get('R-1') ?? []),
    ];
    const expectedRows = 6;
    expect(found).toHaveLength(expectedRows);
    for (const item of found) expect(item).toMatchObject(STOCK_FIELDS);
  });
});
