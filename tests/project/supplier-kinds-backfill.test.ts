import { describe, expect, test } from 'bun:test';
import type { PgClient, PgParam, PgRow } from '@business-ai/adapters';
import {
  BACKFILL_RULES,
  STOCK_SKU_MIN_ROWS,
  UPDATE_BATCH_SIZE,
  backfillReportLines,
  parseBackfillKindsArgs,
  runSupplierKindsBackfill,
  supplierKindsFromFacts,
  type PriceFileFacts,
  type SupplierKindFacts,
} from '../../src/supplier-kinds-backfill';

/** Разовое проставление вида поставщика (п.2 доработок 07.12.2026). Синтетика. */

const OPTIONS = { skuOnlyStock: true };
const CONTRACT_PATH = 'produkciya/Продукция/2_Контрактная продукция/Керамика/прайс.xlsx';
const PERSONALIZATION_PATH =
  'produkciya/Продукция/2_Контрактная продукция/1 Персонификация_Сборка/Гравёр/калькулятор.xlsx';

function facts(extra: Partial<SupplierKindFacts> = {}): SupplierKindFacts {
  return {
    id: 's1',
    kinds: [],
    categories: [],
    personalizationTypes: [],
    website: null,
    offeringKinds: [],
    priceFiles: [],
    ...extra,
  };
}
const file = (sourceFile: string | null, skuRows = 0, skuStockRows = 0): PriceFileFacts => ({
  sourceFile,
  skuRows,
  skuStockRows,
});

describe('вид по данным', () => {
  test('прайс с артикулами и остатками - складская', () => {
    expect(supplierKindsFromFacts(facts({ priceFiles: [file('a.xlsx', 5, 1)] }), OPTIONS)).toEqual(
      { kinds: ['stock'], rules: ['prices_sku_stock'] },
    );
  });

  test('артикулы без остатков: складская от порога строк и только если не выключено', () => {
    const below = facts({ priceFiles: [file('a.xlsx', STOCK_SKU_MIN_ROWS - 1)] });
    const at = facts({ priceFiles: [file('a.xlsx', STOCK_SKU_MIN_ROWS)] });
    expect(supplierKindsFromFacts(below, OPTIONS).kinds).toEqual([]);
    expect(supplierKindsFromFacts(at, OPTIONS)).toEqual({
      kinds: ['stock'],
      rules: ['prices_sku_only'],
    });
    expect(supplierKindsFromFacts(at, { skuOnlyStock: false }).kinds).toEqual([]);
  });

  test('папка «Контрактная продукция» - контрактная, даже с артикулами и остатками', () => {
    const verdict = supplierKindsFromFacts(
      facts({ priceFiles: [file(CONTRACT_PATH, 50, 50)] }),
      OPTIONS,
    );
    expect(verdict).toEqual({ kinds: ['contract'], rules: ['contract_folder'] });
  });

  test('«Персонификация» в пути - нанесение, хоть папка и внутри контрактной', () => {
    const verdict = supplierKindsFromFacts(
      facts({ priceFiles: [file(PERSONALIZATION_PATH)] }),
      OPTIONS,
    );
    expect(verdict).toEqual({ kinds: ['branding'], rules: ['personalization_folder'] });
  });

  test('виды персонификации карточки и нанесение в товарных группах - нанесение', () => {
    expect(
      supplierKindsFromFacts(facts({ personalizationTypes: ['тампопечать'] }), OPTIONS).rules,
    ).toEqual(['card_personalization_types']);
    expect(supplierKindsFromFacts(facts({ categories: ['Лазерная гравировка'] }), OPTIONS))
      .toEqual({ kinds: ['branding'], rules: ['categories_branding'] });
    expect(supplierKindsFromFacts(facts({ categories: ['Нанесение логотипа'] }), OPTIONS).kinds)
      .toEqual(['branding']);
  });

  test('товарные группы, предложения и сайт дополняют вид', () => {
    const verdict = supplierKindsFromFacts(
      facts({
        categories: ['Кружки под заказ'],
        offeringKinds: ['branding', 'неизвестный'],
        website: 'https://graver-ekb.example',
        priceFiles: [file('a.xlsx', 3, 3)],
      }),
      OPTIONS,
    );
    expect(verdict).toEqual({
      kinds: ['stock', 'contract', 'branding'],
      rules: ['prices_sku_stock', 'categories_contract', 'offerings', 'website_branding'],
    });
    expect(
      supplierKindsFromFacts(facts({ website: 'https://farfor-zavod.example' }), OPTIONS).kinds,
    ).toEqual(['contract']);
  });

  test('«для персонала» и полиграфия в товарных группах нанесением не считаются', () => {
    const verdict = supplierKindsFromFacts(
      facts({ categories: ['Униформа для персонала', 'Офсетная печать', 'Цифровая печать'] }),
      OPTIONS,
    );
    expect(verdict.rules).not.toContain('categories_branding');
  });

  test('«нанесение» - одна группа из многих: продавец товара, а не исполнитель нанесения', () => {
    const goods = ['ручки', 'зонты', 'сумки', 'кружки', 'пледы', 'блокноты', 'нанесение логотипа'];
    const verdict = supplierKindsFromFacts(facts({ categories: goods }), OPTIONS);
    expect(verdict.rules).not.toContain('categories_branding');
    expect(verdict.kinds).toEqual([]);
    // Короткий список и список из одного «нанесения» - по-прежнему исполнитель.
    const short = supplierKindsFromFacts(facts({ categories: ['сувениры', 'нанесение'] }), OPTIONS);
    expect(short.kinds).toEqual(['branding']);
    // Половина групп про нанесение - исполнитель и в длинном списке.
    const half = ['нанесение логотипа', 'брендирование', 'гравировка нанесение', 'ручки', 'сумки'];
    const halfVerdict = supplierKindsFromFacts(facts({ categories: half }), OPTIONS);
    expect(halfVerdict.kinds).toEqual(['branding']);
  });

  test('признаков нет - вид пустой: не угадывается', () => {
    const verdict = supplierKindsFromFacts(
      facts({ categories: ['Кружки'], website: 'https://shop.example', priceFiles: [file(null)] }),
      OPTIONS,
    );
    expect(verdict).toEqual({ kinds: [], rules: [] });
  });
});

/** Строка карточки в поддельной базе. */
interface FakeSupplier {
  id: string;
  kinds: string[];
  categories?: string[];
  personalizationTypes?: string[];
  website?: string | null;
  offeringKinds?: string[];
}

/**
 * Поддельная база: отвечает на три запроса прохода (карточки, сводка прайсов, запись вида) и
 * пишет так же, как условие `supplier_kinds = '{}'` в UPDATE.
 */
class FakeDb implements PgClient {
  readonly updates: Array<{ id: string; kinds: string[] }> = [];
  /** Сколько UPDATE пришло: запись идёт пачками. */
  batches = 0;
  /** Вызывается перед записью: тест «вид указали вручную во время прохода». */
  beforeUpdate: ((id: string) => void) | undefined;

  constructor(
    readonly suppliers: FakeSupplier[],
    readonly files: Array<{ supplierId: string } & PriceFileFacts>,
  ) {}

  query(text: string, params: readonly PgParam[] = []): Promise<PgRow[]> {
    if (text.startsWith('SELECT supplier_id')) {
      return Promise.resolve(
        this.files.map((item) => ({
          supplier_id: item.supplierId,
          source_file: item.sourceFile,
          sku_rows: String(item.skuRows),
          sku_stock_rows: item.skuStockRows,
        })),
      );
    }
    if (text.startsWith('SELECT id')) {
      return Promise.resolve(
        this.suppliers.map((row) => ({
          id: row.id,
          kinds: JSON.stringify(row.kinds),
          categories: JSON.stringify(row.categories ?? []),
          personalization_types: JSON.stringify(row.personalizationTypes ?? []),
          website: row.website ?? null,
          offering_kinds: JSON.stringify(row.offeringKinds ?? []),
        })),
      );
    }
    if (text.startsWith('UPDATE suppliers')) {
      this.batches += 1;
      const batch = JSON.parse(String(params[0])) as Array<{ id: string; kinds: string[] }>;
      const written: PgRow[] = [];
      for (const { id, kinds } of batch) {
        this.beforeUpdate?.(id);
        const row = this.suppliers.find((item) => item.id === id);
        if (row === undefined || row.kinds.length > 0) continue;
        row.kinds = kinds;
        this.updates.push({ id: row.id, kinds: row.kinds });
        written.push({ id: row.id });
      }
      return Promise.resolve(written);
    }
    return Promise.reject(new Error(`неожиданный запрос: ${text.slice(0, 40)}`));
  }

  transaction<T>(run: (tx: PgClient) => Promise<T>): Promise<T> {
    return run(this);
  }

  close(): Promise<void> {
    return Promise.resolve();
  }
}

/** База из пяти карточек: ручной вид, три с признаками разных видов, одна без признаков. */
function fakeDb(): FakeDb {
  return new FakeDb(
    [
      { id: 'manual', kinds: ['contract'], categories: ['Нанесение'] },
      { id: 'stock', kinds: [] },
      { id: 'contract', kinds: [] },
      { id: 'brand', kinds: [], personalizationTypes: ['вышивка'] },
      { id: 'nothing', kinds: [], categories: ['Кружки'] },
    ],
    [
      { supplierId: 'manual', ...file('m.xlsx', 50, 50) },
      { supplierId: 'stock', ...file('s.xlsx', 4, 2) },
      { supplierId: 'contract', ...file(CONTRACT_PATH, 1) },
      { supplierId: 'nothing', ...file(null, 1) },
    ],
  );
}

describe('проход по базе', () => {
  test('пробный режим ничего не пишет и даёт только числа', async () => {
    const db = fakeDb();
    const report = await runSupplierKindsBackfill(db, { ...OPTIONS, apply: false });
    expect(db.updates).toEqual([]);
    expect(report).toMatchObject({
      total: 5,
      alreadySet: 1,
      noSignals: 1,
      byKinds: { stock: 1, contract: 1, branding: 1 },
      written: 0,
      apply: false,
    });
    expect(report.byRule.prices_sku_stock).toBe(1);
    const lines = backfillReportLines(report).join('\n');
    expect(lines).toContain('Режим: пробный, в базу ничего не записано.');
    expect(lines).toContain('Получат вид: 3.');
    expect(lines).not.toContain('Записано');
    // Отчёт не называет карточки: ни id, ни других сведений о поставщиках.
    for (const id of ['manual', 'nothing']) expect(lines).not.toContain(id);
  });

  test('--apply пишет только пустой вид; ручной не трогает; повтор ничего не меняет', async () => {
    const db = fakeDb();
    const first = await runSupplierKindsBackfill(db, { ...OPTIONS, apply: true });
    expect(first.written).toBe(3);
    expect(db.updates).toEqual([
      { id: 'stock', kinds: ['stock'] },
      { id: 'contract', kinds: ['contract'] },
      { id: 'brand', kinds: ['branding'] },
    ]);
    expect(db.suppliers.find((row) => row.id === 'manual')?.kinds).toEqual(['contract']);
    const again = await runSupplierKindsBackfill(db, { ...OPTIONS, apply: true });
    expect(again.written).toBe(0);
    expect(again.alreadySet).toBe(4);
    expect(db.updates).toHaveLength(3);
  });

  test('вид указали вручную между чтением и записью: запись пропущена и посчитана', async () => {
    const db = fakeDb();
    db.beforeUpdate = (id) => {
      const row = db.suppliers.find((item) => item.id === id);
      if (id === 'contract' && row !== undefined) row.kinds = ['stock'];
    };
    const report = await runSupplierKindsBackfill(db, { ...OPTIONS, apply: true });
    expect(report.written).toBe(2);
    expect(report.skippedChanged).toBe(1);
    expect(db.suppliers.find((row) => row.id === 'contract')?.kinds).toEqual(['stock']);
    expect(backfillReportLines(report).join('\n')).toContain(
      'Пропущено (вид указали вручную во время прохода): 1.',
    );
  });

  test('много карточек пишутся пачками, каждая карточка - один раз', async () => {
    const count = UPDATE_BATCH_SIZE + 1;
    const db = new FakeDb(
      Array.from({ length: count }, (_, n) => ({ id: `s${n}`, kinds: [] })),
      Array.from({ length: count }, (_, n) => ({ supplierId: `s${n}`, ...file('a.xlsx', 1, 1) })),
    );
    const report = await runSupplierKindsBackfill(db, { ...OPTIONS, apply: true });
    expect(db.batches).toBe(2);
    expect(report.written).toBe(count);
    expect(new Set(db.updates.map((item) => item.id)).size).toBe(count);
  });

  test('отчёт перечисляет все правила', () => {
    const lines = backfillReportLines({
      total: 0,
      alreadySet: 0,
      noSignals: 0,
      byKinds: {},
      byRule: Object.fromEntries(BACKFILL_RULES.map((rule) => [rule, 0])) as never,
      written: 0,
      skippedChanged: 0,
      apply: false,
    });
    expect(lines.filter((line) => line.startsWith('  '))).toHaveLength(BACKFILL_RULES.length);
  });
});

describe('аргументы', () => {
  test('по умолчанию пробный режим; --apply и --no-sku-only; лишнее - ошибка', () => {
    expect(parseBackfillKindsArgs([])).toEqual({ apply: false, skuOnlyStock: true });
    expect(parseBackfillKindsArgs(['--apply', '--no-sku-only'])).toEqual({
      apply: true,
      skuOnlyStock: false,
    });
    expect(parseBackfillKindsArgs(['--force'])).toHaveProperty('error');
  });
});
