import { describe, expect, test } from 'bun:test';
import type { PgClient, PgRow } from '@business-ai/adapters';
import { PostgresImportStaging } from '../../src/kit/adapters/postgres/import-staging';
import { PostgresPriceRepository } from '../../src/kit/adapters/postgres/price-repository';
import { priceRow } from '../../src/kit/adapters/postgres/rows.owned';
import { priceListHash } from '../../src/agents/prices/employee-updates';
import type { PriceItem } from '../../src/kit/domain/models';

/** Признак НДС в хранении. Поддельный клиент проверяет SQL и параметры, а не базу. */

const ITEM: PriceItem = {
  supplierId: 's1',
  productName: 'Ручка',
  sku: 'R-1',
  price: 100,
  currency: 'RUB',
  date: '2026-11-01T00:00:00.000Z',
};
const ROW = {
  supplier_id: 's1',
  product_name: 'Ручка',
  sku: 'R-1',
  price: '100',
  currency: 'RUB',
  price_date: ITEM.date,
  price_tiers: null,
  price_vat: 'excluded',
};
const FROM_PRICES = /FROM (?:price_items|matched|ranked|result|import_staging_items|\()/;
/** Список внешней выборки: только в нём дата остатка приведена к тексту. */
const OUTER_LIST = /AS stock_date, (?:p\.)?description, (?:p\.)?price_vat\b/;
const COMPARABLE = "(price * CASE WHEN price_vat = 'excluded' THEN 1.22 ELSE 1 END)";

interface Query {
  sql: string;
  params: readonly unknown[];
}

function fakeClient(rows: PgRow[], queries: Query[] = []): PgClient {
  const client: PgClient = {
    async query(text, params) {
      const sql = text.replace(/\s+/g, ' ');
      queries.push({ sql, params: params ?? [] });
      if (/RETURNING (?:chunk_)?key/.test(sql)) return [{ key: 'k' }];
      if (sql.includes('count(*) AS total')) return [{ total: '1' }];
      if (sql.includes('FROM import_staging WHERE')) {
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

describe('цены в Postgres', () => {
  test('вставка: ключ только у размеченной строки, столбец и значение на местах', async () => {
    const queries: Query[] = [];
    const repo = new PostgresPriceRepository(fakeClient([], queries));
    await repo.saveImport('s1', [{ ...ITEM, priceVat: 'none' }, ITEM], 'k1' as never);
    const insert = queries.find((query) => query.sql.includes('INSERT INTO price_items'));
    expect(insert?.sql).toContain(
      'stock_quantity, stock_date, description, price_vat, source_state) SELECT',
    );
    expect(insert?.sql).toContain("e.value->>'description', e.value->>'priceVat', CASE");
    const batch = JSON.parse(String(insert?.params[3])) as Array<Record<string, unknown>>;
    expect(batch[0]?.['priceVat']).toBe('none');
    expect(batch[1]).not.toHaveProperty('priceVat');
  });

  test('признак отдают все шесть выборок, а показанная цена не умножается', async () => {
    type Run = (repo: PostgresPriceRepository) => Promise<readonly PriceItem[]>;
    const runs: Array<[string, Run]> = [
      ['listBySupplier', (repo) => repo.listBySupplier('s1')],
      ['searchProducts', (repo) => repo.searchProducts('ручка', 5)],
      ['searchSuppliersByProduct', (repo) => repo.searchSuppliersByProduct('ручка', 5)],
      ['searchRankedProducts', (repo) => repo.searchRankedProducts('ручка', 5)],
      ['listBySku', (repo) => repo.listBySku('R-1', 5)],
      ['listBySkus', async (repo) => [...(await repo.listBySkus(['R-1'], 5)).values()].flat()],
    ];
    for (const [name, run] of runs) {
      const queries: Query[] = [];
      const row = name === 'listBySkus' ? { ...ROW, sku_key: 'r-1' } : ROW;
      const items = await run(new PostgresPriceRepository(fakeClient([row], queries)));
      expect([name, items[0]?.priceVat, items[0]?.price]).toEqual([name, 'excluded', 100]);
      const isSelect = ({ sql }: Query) => FROM_PRICES.test(sql) && !sql.includes('AS last_id');
      const select = queries.filter(isSelect).at(-1)?.sql ?? '';
      expect([name, OUTER_LIST.test(select)]).toEqual([name, true]);
    }
  });

  test('порядок по цене: «без НДС» дороже на ставку, «не облагается» - нет', async () => {
    const queries: Query[] = [];
    const repo = new PostgresPriceRepository(fakeClient([ROW], queries));
    await repo.searchProducts('ручка', 5);
    await repo.searchSuppliersByProduct('ручка', 5);
    const [products, suppliers] = queries.map(({ sql }) => sql);
    expect(products).toContain(`ORDER BY ${COMPARABLE}, id`);
    expect(suppliers).toContain(`ORDER BY supplier_id, currency, ${COMPARABLE}, id`);
    expect(suppliers).toContain(`PARTITION BY currency ORDER BY ${COMPARABLE}, supplier_id`);
  });

  test('сверка базы видит признак: отпечаток тот же, что у прочитанного прайса', async () => {
    const repo = new PostgresPriceRepository(fakeClient([ROW]));
    const hash = priceListHash(await repo.listBySupplier('s1'));
    expect(hash).toBe(priceListHash([priceRow.parse(ROW)]));
    const queries: Query[] = [];
    let seen: readonly PriceItem[] = [];
    await new PostgresPriceRepository(fakeClient([ROW], queries)).saveImport(
      's1',
      [ITEM],
      'k2' as never,
      {
        isExpectedBase: (current) => {
          seen = current;
          return priceListHash(current) === hash;
        },
      },
    );
    expect(seen[0]?.priceVat).toBe('excluded');
    const base = queries.find(({ sql }) => sql.endsWith('supplier_id = $1 ORDER BY id'));
    expect(base?.sql).toMatch(/\bprice_vat\b/);
  });
});

describe('промежуточная таблица', () => {
  test('признак пишется и читается', async () => {
    const queries: Query[] = [];
    const staging = new PostgresImportStaging(fakeClient([ROW], queries));
    await staging.append(
      'imp',
      { supplierId: 's1', fileHash: 'h1' },
      { key: 'c', table: '0', tableRows: 1, items: [{ ...ITEM, priceVat: 'excluded' }] },
      new Date(),
    );
    const insert = queries.find((query) => query.sql.includes('INSERT INTO import_staging_items'));
    expect(insert?.sql).toContain('stock_date, description, price_vat) SELECT');
    expect(insert?.sql).toContain("e.value->>'description', e.value->>'priceVat' FROM");
    expect(String(insert?.params[1])).toContain('"priceVat":"excluded"');
    expect((await staging.load('imp'))?.items[0]?.priceVat).toBe('excluded');
    const tail = 'FROM import_staging_items WHERE import_id = $1 ORDER';
    const select = queries.find((query) => query.sql.includes(tail));
    expect(select?.sql).toMatch(/description, price_vat FROM import_staging_items/);
  });
});
