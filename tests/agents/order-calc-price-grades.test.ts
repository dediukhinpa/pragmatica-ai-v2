import { describe, expect, test } from 'bun:test';
import { MemoryPriceRelevanceChecker } from '../../src/kit/adapters/memory/price-relevance';
import {
  PRICE_RELEVANCE_MAX_CALLS,
  PRICE_RELEVANCE_MAX_NAMES,
  PRICE_RELEVANCE_SPLIT_DEPTH,
  PRICE_RELEVANCE_TIMEOUT_MS,
} from '../../src/agents/order-calc/price-relevance';
import { buildShortlist } from '../../src/agents/order-calc/build-shortlist';
import { loadProposal, loadSourceResult } from '../../src/agents/order-calc/state';
import { searchKnowledgeSuppliers } from '../../src/agents/order-calc/search-sources';
import { withTimeout } from '../../src/agents/order-calc/web-enrichment';
import type { PurchaseRequest } from '../../src/kit/domain/models';
import type { SupplierCard } from '../../src/kit/domain/supplier-card';
import type { PriceRelevanceInput } from '../../src/kit/ports/price-relevance';
import { CTX } from './support';
import { ORDER_REQUEST, REQUEST_ID, buildOrderDeps, type OrderTestDeps } from './order-support';

/** Предел пачки из окружения на бою до patch-142. */
const LIVE_MAX_NAMES = 150;

/** Этап 135, тема 2: оценки exact | analog | wrong по случаям разбора 29.10. Синтетика. */

type Row = readonly [supplierId: string, productName: string, price: number];

function card(id: string, categories: string[] = []): SupplierCard {
  return {
    id,
    name: `Поставщик ${id}`,
    status: 'new',
    contacts: [{ fullName: 'Иван', email: `${id}@example.test`, isPrimary: true }],
    supplies: { categories, brands: [], regions: [] },
    terms: {},
    notes: [],
  };
}

async function seed(
  name: string,
  searchQueries: string[],
  rows: readonly Row[],
  /** Категории карточек по поставщикам: «похожий» товар ставится только с явной категорией. */
  categoriesOf: Readonly<Record<string, string[]>> = {},
): Promise<OrderTestDeps> {
  const request: PurchaseRequest = {
    ...ORDER_REQUEST,
    items: [{ name, quantity: 10, unit: 'шт', searchQueries }],
  };
  const deps = await buildOrderDeps({ request });
  const bySupplier = new Map<string, Row[]>();
  for (const row of rows) bySupplier.set(row[0], [...(bySupplier.get(row[0]) ?? []), row]);
  for (const [supplierId, own] of bySupplier) {
    await deps.suppliers.saveCard(card(supplierId, categoriesOf[supplierId]));
    await deps.prices.saveImport(
      supplierId,
      own.map(([, productName, price]) => ({
        supplierId,
        productName,
        price,
        currency: 'RUB',
        date: '2026-01-01',
      })),
      `seed-${supplierId}`,
    );
  }
  return deps;
}

/** Оценка по правилу от названия; модель отвечает по ключам из входа. */
function checkerBy(grade: (name: string) => 'exact' | 'analog' | 'wrong' | undefined) {
  return new MemoryPriceRelevanceChecker((input: PriceRelevanceInput) => ({
    results: input.items.map((item) => ({
      item: item.item,
      grades: item.names.flatMap(({ key, name }) => {
        const verdict = grade(name);
        return verdict === undefined ? [] : [{ key, grade: verdict, reason: 'тест' }];
      }),
    })),
  }));
}

async function candidatesOf(deps: OrderTestDeps) {
  await searchKnowledgeSuppliers.execute({ requestId: REQUEST_ID }, deps, CTX);
  const result = await loadSourceResult(deps, REQUEST_ID, 'knowledge');
  return result?.candidates ?? [];
}

const DIARY_ROWS: readonly Row[] = [
  ['a', 'Ежедневник датированный 2027 А5', 520],
  ['b', 'Ежедневник недатированный А5', 74.8],
  ['c', 'Ежедневник недатированный А5 серый', 90],
  ['c', 'Ежедневник датированный 2027 А5 серый', 610],
  ['d', 'Ежедневник датированный 2026 А5', 300],
];

const diaryGrade = (name: string): 'exact' | 'analog' | 'wrong' => {
  if (name.includes('2027')) return 'exact';
  if (name.includes('недатированный')) return 'analog';
  return 'wrong';
};

describe('ежедневник: датированный 2027 против недатированного', () => {
  test('лучшая строка поставщика - по оценке, а не по цене: 610 вместо 90', async () => {
    const deps = await seed('Ежедневник датированный 2027', ['ежедневник'], DIARY_ROWS);
    deps.priceRelevance = checkerBy(diaryGrade);
    const candidates = await candidatesOf(deps);
    const c = candidates.find((x) => x.supplierId === 'c');
    expect(c?.prices?.map((p) => p.amount)).toEqual([610]);
    expect(c?.prices?.[0]?.approximate).toBeUndefined();
  });


});

describe('аккумулятор: 10000 мА·ч против 2500', () => {
  const rows: readonly Row[] = [
    ['p', 'Аккумулятор внешний 2500 мА·ч', 229],
    ['p', 'Аккумулятор внешний 10000 мА·ч', 900],
    ['q', 'Аккумулятор внешний 2500 мА·ч синий', 250],
    ['r', 'Аккумулятор внешний 20000 мА·ч', 1500],
  ];
  const grade = (name: string): 'exact' | 'wrong' => (name.includes('10000') ? 'exact' : 'wrong');

});

describe('пряники: колбаса не проходит, свои не отбрасываются', () => {
  const rows: readonly Row[] = [
    ['k', 'Колбаса ИЗЮБРЬ', 400],
    ['k', 'Георгиевская лента', 20],
    ['l', 'Имбирные пряники Leupoldt', 350],
    ['l', 'Колбаса сырокопчёная', 500],
  ];


});

describe('охват проверки: все поставщики, не более трёх названий от каждого', () => {
  const ROWS_PER_SUPPLIER = 6;
  const rows: Row[] = [];
  for (let s = 1; s <= 8; s += 1) {
    for (let n = 1; n <= ROWS_PER_SUPPLIER; n += 1) {
      rows.push([`sup${s}`, `Кружка модель ${s}-${n}`, 100 + n]);
    }
  }


});

describe('этап 136, тема 3: большие пачки проверки цен', () => {
  test('patch-142: в вызов уходит не больше 40 названий, пачек не больше десяти', () => {
    expect(PRICE_RELEVANCE_MAX_NAMES).toBe(40);
    expect(PRICE_RELEVANCE_MAX_CALLS).toBe(10);
  });


  test('wrong без reason принимается: строка отбрасывается, остальные идут', async () => {
    const deps = await seed('Кружка', ['кружка'], [
      ['a', 'Кружка керамическая', 100],
      ['b', 'Ложка', 50],
    ]);
    deps.priceRelevance = new MemoryPriceRelevanceChecker((input: PriceRelevanceInput) => ({
      results: input.items.map((item) => ({
        item: item.item,
        grades: item.names.map(({ key, name }) =>
          name.startsWith('Ложка')
            ? { key, grade: 'wrong' }
            : { key, grade: 'exact', reason: 'тот же товар' },
        ),
      })),
    }));
    const candidates = await candidatesOf(deps);
    expect(candidates.map((c) => c.supplierId)).toEqual(['a']);
  });

  test('таймаут проверки цен отдельный и не меньше общего 120 с', async () => {
    expect(PRICE_RELEVANCE_TIMEOUT_MS).toBe(120_000);
    const delays: number[] = [];
    const realSetTimeout = globalThis.setTimeout;
    globalThis.setTimeout = ((handler: () => void, ms?: number) => {
      if (ms !== undefined) delays.push(ms);
      return realSetTimeout(handler, ms);
    }) as typeof setTimeout;
    try {
      const deps = await seed('Кружка', ['кружка'], [['a', 'Кружка керамическая', 100]]);
      deps.priceRelevance = checkerBy(() => 'exact');
      await candidatesOf(deps);
      await withTimeout(async () => 1, undefined);
    } finally {
      globalThis.setTimeout = realSetTimeout;
    }
    expect(delays).toContain(PRICE_RELEVANCE_TIMEOUT_MS);
    expect(delays).toContain(120_000);
    expect(PRICE_RELEVANCE_TIMEOUT_MS).toBeGreaterThanOrEqual(120_000);
  });
});
