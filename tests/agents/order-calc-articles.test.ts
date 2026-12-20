import { describe, expect, test } from 'bun:test';
import { MemoryPriceRelevanceChecker } from '../../src/kit/adapters/memory/price-relevance';
import { buildShortlist } from '../../src/agents/order-calc/build-shortlist';
import { loadProposal, loadSourceResult } from '../../src/agents/order-calc/state';
import { searchKnowledgeSuppliers } from '../../src/agents/order-calc/search-sources';
import type { PriceItem, PurchaseRequest } from '../../src/kit/domain/models';
import type { SupplierCard } from '../../src/kit/domain/supplier-card';
import type { SupplierKind } from '../../src/kit/domain/supplier-card-full';
import type { PriceRelevanceInput } from '../../src/kit/ports/price-relevance';
import { CTX } from './support';
import { ORDER_REQUEST, REQUEST_ID, buildOrderDeps, type OrderTestDeps } from './order-support';

/** Артикулы готовой продукции в шорт-листе (п.9, 01.12.2026): какие строки прайса берутся. */

type Row = Partial<PriceItem> & { productName: string; price: number };

const POSITION = 'Кружка керамическая';

function card(
  id: string,
  kinds: SupplierKind[] | undefined,
  categories: string[] = [],
): SupplierCard {
  return {
    id,
    name: `Поставщик ${id}`,
    status: 'active',
    contacts: [{ fullName: 'Иван', email: `${id}@example.test`, isPrimary: true }],
    supplies: { categories, brands: [], regions: [] },
    terms: {},
    notes: [],
    ...(kinds === undefined ? {} : { supplierKinds: kinds }),
  };
}

async function seed(
  suppliers: Array<{ id: string; kinds?: SupplierKind[]; rows: Row[]; categories?: string[] }>,
): Promise<OrderTestDeps> {
  const request: PurchaseRequest = {
    ...ORDER_REQUEST,
    items: [{ name: POSITION, quantity: 10, unit: 'шт', searchQueries: ['кружка'] }],
  };
  const deps = await buildOrderDeps({ request });
  for (const { id, kinds, rows, categories } of suppliers) {
    await deps.suppliers.saveCard(card(id, kinds, categories));
    await deps.prices.saveImport(
      id,
      rows.map((row) => ({ supplierId: id, currency: 'RUB', date: '2026-01-01', ...row })),
      `seed-${id}`,
    );
  }
  return deps;
}

const MUGS: Row[] = [
  {
    productName: 'Кружка керамическая белая',
    sku: 'K-100',
    price: 150,
    priceVat: 'included',
    stockQuantity: 0,
    stockDate: '2025-12-20',
    description: 'Объём 330 мл,\nматовая',
  },
  { productName: 'Кружка керамическая синяя', sku: 'K-200', price: 120 },
  // Материал не назван: стеклянная кружка на керамическую с patch-163 уходит как другой материал.
  { productName: 'Кружка белая', sku: 'G-1', price: 10 },
];

function checkerBy(grade: (name: string) => 'exact' | 'analog' | 'wrong') {
  return new MemoryPriceRelevanceChecker((input: PriceRelevanceInput) => ({
    results: input.items.map((item) => ({
      item: item.item,
      grades: item.names.map(({ key, name }) => ({ key, grade: grade(name), reason: 'тест' })),
    })),
  }));
}

async function candidateOf(deps: OrderTestDeps, id: string) {
  await searchKnowledgeSuppliers.execute({ requestId: REQUEST_ID }, deps, CTX);
  const result = await loadSourceResult(deps, REQUEST_ID, 'knowledge');
  return result?.candidates.find((candidate) => candidate.supplierId === id);
}

describe('артикулы из прайса', () => {
  test('несколько артикулов с остатком, датой и описанием; цена строки одна', async () => {
    const deps = await seed([{ id: 'a', kinds: ['stock'], rows: MUGS }]);
    deps.priceRelevance = checkerBy((name) => (name.includes('керам') ? 'exact' : 'wrong'));
    const found = await candidateOf(deps, 'a');
    expect(found?.articles?.map((sample) => sample.sku)).toEqual(['K-200', 'K-100']);
    expect(found?.articles?.[1]).toMatchObject({
      amount: 150,
      vat: 'included',
      stockQuantity: 0,
      stockDate: '2025-12-20',
      description: 'Объём 330 мл, матовая',
    });
    // Остаток не указан - его нет, и дата прайса датой остатка не становится.
    expect(found?.articles?.[0]).not.toHaveProperty('stockQuantity');
    expect(found?.articles?.[0]).not.toHaveProperty('stockDate');
    expect(found?.prices?.map((price) => price.amount)).toEqual([120]);
    expect(found?.prices?.[0]).not.toHaveProperty('sku');
  });

  test('модель не ответила: артикулов и цен нет, подбора по словам нет (patch-142)', async () => {
    const deps = await seed([{ id: 'a', kinds: ['stock'], rows: MUGS }]);
    deps.priceRelevance = new MemoryPriceRelevanceChecker(() => {
      throw new Error('модель недоступна');
    });
    const found = await candidateOf(deps, 'a');
    expect(found?.articles ?? []).toEqual([]);
    expect(found?.prices ?? []).toEqual([]);
    expect(found?.goodsUnchecked).toBe(true);
  });

  test('часть строк не проверена: артикул и цена - только у проверенных строк', async () => {
    const deps = await seed([{ id: 'a', kinds: ['stock'], rows: MUGS }]);
    const graded = checkerBy((name) => (name.includes('керам') ? 'exact' : 'wrong'));
    deps.priceRelevance = new MemoryPriceRelevanceChecker((input: PriceRelevanceInput) => {
      // Пачка с синей кружкой не отвечает и после деления: её строка - `unverified`.
      const names = input.items.flatMap((item) => item.names.map((entry) => entry.name));
      if (names.some((name) => name.includes('синяя'))) throw new Error('timeout');
      return graded.check(input, { signal: new AbortController().signal });
    });
    const found = await candidateOf(deps, 'a');
    expect(found?.articles?.map((sample) => sample.sku)).toEqual(['K-100']);
    expect(found?.prices?.map((sample) => sample.amount)).toEqual([150]);
    expect(found?.goodsUnchecked).toBeUndefined();
  });

  test('строка прайса, ставшая ценой, - и артикул, не «Артикулы: нет данных»', async () => {
    const deps = await seed([{ id: 'a', kinds: ['stock'], rows: MUGS }]);
    // Проверять нечем: цена - строка с лучшим покрытием слов позиции (приёмка .82, D3), а не самая
    // дешёвая («Кружка белая» за 10 слов «керамическая» не называет); при равном покрытии - дешевле.
    deps.priceRelevance = undefined;
    const found = await candidateOf(deps, 'a');
    expect(found?.prices?.map((price) => price.amount)).toEqual([120]);
    expect(found?.articles?.map((sample) => sample.sku)).toContain('K-200');
    expect(found?.articles?.find((sample) => sample.sku === 'K-200')).toMatchObject({ amount: 120 });
  });

  test('похожий товар - только без точных и с пометкой, отвергнутый - никогда', async () => {
    const deps = await seed([
      { id: 'a', kinds: ['stock'], rows: MUGS },
      {
        id: 'b',
        kinds: ['stock'],
        // «Похожий» ставится только с явной категорией поставщика (order/60).
        categories: ['Кружки керамические'],
        rows: [{ productName: 'Кружка белая', sku: 'G-2', price: 9 }],
      },
    ]);
    deps.priceRelevance = checkerBy((name) => (name.includes('керам') ? 'exact' : 'analog'));
    const exact = await candidateOf(deps, 'a');
    expect(exact?.articles?.map((sample) => sample.sku)).toEqual(['K-200', 'K-100']);
    const similar = await candidateOf(deps, 'b');
    expect(similar?.articles).toMatchObject([{ sku: 'G-2', similar: true, approximate: true }]);
  });

  test('вид не «готовая продукция» или не указан - артикулов нет, цена остаётся', async () => {
    const deps = await seed([
      { id: 'a', kinds: ['contract', 'branding'], rows: MUGS },
      { id: 'b', rows: MUGS },
      { id: 'c', kinds: ['branding', 'stock'], rows: MUGS },
    ]);
    deps.priceRelevance = checkerBy((name) => (name.includes('керам') ? 'exact' : 'wrong'));
    for (const id of ['a', 'b']) {
      const found = await candidateOf(deps, id);
      expect(found).not.toHaveProperty('articles');
      expect(found?.prices).toHaveLength(1);
    }
    expect((await candidateOf(deps, 'c'))?.articles).toHaveLength(2);
  });

  test('названный поставщик: артикулы только со всеми словами позиции, с остатком', async () => {
    const deps = await seed([{ id: 'a', kinds: ['stock'], rows: MUGS }]);
    // Поиск отверг все строки: артикулы могут прийти только из прайса названной карточки.
    deps.priceRelevance = checkerBy(() => 'wrong');
    await searchKnowledgeSuppliers.execute({ requestId: REQUEST_ID }, deps, CTX);
    await buildShortlist.execute(
      { requestId: REQUEST_ID, namedSuppliers: ['Поставщик a'] },
      deps,
      CTX,
    );
    const entry = (await loadProposal(deps, REQUEST_ID))?.entries.find(
      (candidate) => candidate.supplierId === 'a',
    );
    expect(entry?.namedByManager).toBe(true);
    expect(entry?.prices?.map((price) => price.amount)).toEqual([120]);
    expect(entry?.articles?.map((sample) => sample.sku)).toEqual(['K-200', 'K-100']);
    expect(entry?.articles?.[1]?.stockQuantity).toBe(0);
  });
});
