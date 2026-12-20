import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
  FixedClock,
  MemoryChatChannel,
  MemoryDocumentParser,
  MemoryFileSource,
  MemoryIntakeStore,
  MemoryMailboxDirectory,
  MemoryTableExporter,
  MemoryWorkflowStateStore,
  type PgClient,
} from '@business-ai/adapters';
import { createToolContext, type AccessPolicy, type ToolContext } from '@business-ai/core';
import { MemoryPriceFileEditor } from '../../src/kit/adapters/memory/price-file-editor';
import { PostgresImportStaging } from '../../src/kit/adapters/postgres/import-staging';
import { PostgresPriceRepository } from '../../src/kit/adapters/postgres/price-repository';
import { PostgresSupplierRepository } from '../../src/kit/adapters/postgres/supplier-repository';
import { commitPriceImport } from '../../src/agents/prices/commit-price-import';
import { normalizePriceTable } from '../../src/agents/prices/normalize-price-table';
import { savePriceImport } from '../../src/agents/prices/save-price-import';
import { stagePriceRows } from '../../src/agents/prices/stage-price-rows';
import type { PricesDeps } from '../../src/agents/prices/deps';
import { MAX_PRICE_TIERS } from '../../src/kit/domain/models';
import { openDb } from '../lib/project-env';

/**
 * R35 (.82): повторная загрузка файла с тем же хэшем на настоящем Postgres стенда, теми же
 * инструментами, что у бота. Файл с 9 тиражами сначала грузится «старым способом» (8 столбцов),
 * затем тот же файл с 9: сначала через stagePriceRows -> commitPriceImport, затем через
 * savePriceImport. Ожидание: строк столько же, дублей нет, девятая ступень в описании. Id строк
 * после замены новые (так задумано), поэтому отдельно проверяется, что на старые id ничего не
 * ссылается: ни внешние ключи, ни столбцы с id цены в других таблицах.
 */

const SUPPLIER_ID = 'sup-e2e-r35';
const FILE_PATH = 'Прайсы/ручки.csv';
const COUNT = MAX_PRICE_TIERS + 1;
const HEAD = ['Наименование', ...Array.from({ length: COUNT }, (_, i) => `от ${(i + 1) * 10}`)];
const rowOf = (name: string): string[] => [
  name,
  ...Array.from({ length: COUNT }, (_, i) => String(90 - i)),
];
const CSV = [HEAD.join(','), rowOf('Ручка').join(','), rowOf('Папка').join(',')].join('\n');
const ROWS = 2;
const FILE_MTIME = 1_000;
const SECRET = 'e2e-file-ref-secret';
const ALLOW_ALL: AccessPolicy = { isAllowed: async () => true };
const CTX: ToolContext = createToolContext({
  threadId: 'e2e-r35',
  agentId: 'e2e-prices',
  operationId: 'op-r35',
  initiator: { kind: 'user', userId: 'price-writer' },
} as never);

const tiersOf = (count: number): Array<{ column: number; minQuantity: number }> =>
  Array.from({ length: count }, (_, i) => ({ column: i + 1, minQuantity: (i + 1) * 10 }));
const columnsOf = (count: number): { name: number; priceTiers: ReturnType<typeof tiersOf> } => ({
  name: 0,
  priceTiers: tiersOf(count),
});

let db: PgClient;
let deps: PricesDeps;

async function reset(): Promise<void> {
  await db.query('DELETE FROM price_items WHERE supplier_id = $1', [SUPPLIER_ID]);
  await db.query('DELETE FROM import_staging WHERE supplier_id = $1', [SUPPLIER_ID]);
}

interface PriceRow {
  id: string;
  product_name: string;
  description: string | null;
}

async function rows(): Promise<PriceRow[]> {
  const found = await db.query(
    'SELECT id::text AS id, product_name, description FROM price_items ' +
      'WHERE supplier_id = $1 ORDER BY product_name',
    [SUPPLIER_ID],
  );
  return found as never;
}

beforeAll(async () => {
  db = openDb();
  const clock = new FixedClock();
  const files = new MemoryFileSource();
  files.put(FILE_PATH, new TextEncoder().encode(CSV), FILE_MTIME);
  const mailboxes = new MemoryMailboxDirectory();
  const suppliers = new PostgresSupplierRepository(db);
  await suppliers.upsert({ id: SUPPLIER_ID, name: 'Поставщик R35' });
  deps = {
    files,
    fileRefSecret: SECRET,
    parser: new MemoryDocumentParser(),
    prices: new PostgresPriceRepository(db),
    staging: new PostgresImportStaging(db),
    suppliers,
    chat: new MemoryChatChannel(),
    clock,
    managerThreadId: 'e2e-manager',
    access: ALLOW_ALL,
    state: new MemoryWorkflowStateStore(),
    intake: new MemoryIntakeStore(clock),
    tableExporter: new MemoryTableExporter(),
    priceFileEditor: new MemoryPriceFileEditor(),
    mailboxes,
    mailboxOwnerUserId: 'e2e-user',
    responsibleThreadId: 'e2e-responsible',
  } as never;
  await reset();
});
afterAll(async () => {
  await reset();
  await db.query('DELETE FROM suppliers WHERE id = $1', [SUPPLIER_ID]);
  await db.close();
});

async function hashOf(): Promise<string> {
  const read = await normalizePriceTable.execute(
    normalizePriceTable.inputSchema.parse({
      path: FILE_PATH,
      supplierId: SUPPLIER_ID,
      columns: columnsOf(COUNT),
    }),
    deps,
    CTX,
  );
  return read.fileHash;
}

async function loadEight(fileHash: string): Promise<void> {
  const out = await savePriceImport.execute(
    savePriceImport.inputSchema.parse({
      path: FILE_PATH,
      supplierId: SUPPLIER_ID,
      fileHash,
      columns: columnsOf(MAX_PRICE_TIERS),
    }),
    deps,
    CTX,
  );
  expect(out.saved).toBe(ROWS);
}

describe('R35: повторная загрузка того же файла на Postgres стенда', () => {
  test('на id цен ничего не ссылается: нет внешних ключей и столбцов с id цены', async () => {
    const fks = await db.query(
      "SELECT conrelid::regclass::text AS tbl FROM pg_constraint WHERE contype = 'f' " +
        "AND confrelid = 'price_items'::regclass",
    );
    expect(fks).toEqual([]);
    const columns = await db.query(
      'SELECT table_name, column_name FROM information_schema.columns ' +
        "WHERE table_schema = 'public' " +
        "AND column_name IN ('price_item_id', 'price_id', 'price_items_id')",
    );
    expect(columns).toEqual([]);
  });

  test('8 тиражей, затем 9 через stage -> commit: строки те же, 9-я ступень в описании', async () => {
    await reset();
    const fileHash = await hashOf();
    await loadEight(fileHash);
    const before = await rows();
    expect(before).toHaveLength(ROWS);
    expect(before.every((row) => row.description === null)).toBe(true);

    const staged = await stagePriceRows.execute(
      stagePriceRows.inputSchema.parse({
        path: FILE_PATH,
        supplierId: SUPPLIER_ID,
        columns: columnsOf(COUNT),
        reset: true,
      }),
      deps,
      CTX,
    );
    expect(staged.fileHash).toBe(fileHash);
    await commitPriceImport.execute({ supplierId: SUPPLIER_ID, fileHash }, deps, CTX);
    const after = await rows();
    expect(after).toHaveLength(ROWS);
    expect(after.map((row) => row.product_name)).toEqual(before.map((row) => row.product_name));
    expect(new Set(after.map((row) => row.product_name)).size).toBe(after.length);
    for (const row of after) {
      expect(row.description).toBe(`${COUNT * 10} шт - ${90 - MAX_PRICE_TIERS} ₽`);
    }
    // Id строк новые (замена целиком): на старые ссылаться некому (проверено первым тестом).
    const oldIds = new Set(before.map((row) => row.id));
    expect(after.some((row) => oldIds.has(row.id))).toBe(false);
  });

  test('8 тиражей, затем 9 через savePriceImport: то же', async () => {
    await reset();
    const fileHash = await hashOf();
    await loadEight(fileHash);
    const before = await rows();
    const out = await savePriceImport.execute(
      savePriceImport.inputSchema.parse({
        path: FILE_PATH,
        supplierId: SUPPLIER_ID,
        fileHash,
        columns: columnsOf(COUNT),
      }),
      deps,
      CTX,
    );
    expect(out.saved).toBe(ROWS);
    const after = await rows();
    expect(after).toHaveLength(before.length);
    expect(new Set(after.map((row) => row.product_name)).size).toBe(after.length);
    for (const row of after) {
      expect(row.description).toBe(`${COUNT * 10} шт - ${90 - MAX_PRICE_TIERS} ₽`);
    }
  });
});
