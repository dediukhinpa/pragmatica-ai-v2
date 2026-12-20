import { describe, expect, test } from 'bun:test';
import { MemoryPriceRelevanceChecker } from '../../src/kit/adapters/memory/price-relevance';
import { buildShortlist } from '../../src/agents/order-calc/build-shortlist';
import { loadProposal } from '../../src/agents/order-calc/state';
import { searchKnowledgeSuppliers } from '../../src/agents/order-calc/search-sources';
import type { PurchaseRequest } from '../../src/kit/domain/models';
import type { SupplierCard } from '../../src/kit/domain/supplier-card';
import type { PriceRelevanceInput } from '../../src/kit/ports/price-relevance';
import { CTX } from '../agents/support';
import { ORDER_REQUEST, REQUEST_ID, buildOrderDeps } from '../agents/order-support';

/**
 * Приёмка .82, D3: из поставщиков по пределу побеждает лучшее совпадение названия со словами
 * позиции, а не самая дешёвая строка; «цены нет» не пишется поставщику с подходящей строкой,
 * отрезанной пределом; цена в списке - ступень тиража заявки. Данные синтетические.
 */
const DATE = '2026-01-01';
const CHEAP_SUPPLIERS = 12;

function card(id: string, name: string, categories: string[]): SupplierCard {
  return {
    id,
    name,
    status: 'new',
    contacts: [{ fullName: 'Иван', email: `${id}@example.test`, isPrimary: true }],
    supplies: { categories, brands: [], regions: [] },
    terms: {},
    notes: [],
  };
}

/** Двойник проверки строк: `exact` всем (худший случай). */
const allExact = (input: PriceRelevanceInput): unknown => ({
  results: input.items.map((item) => ({
    item: item.item,
    grades: item.names.map(({ key }) => ({ key, grade: 'exact', reason: 'тест' })),
  })),
});

/** Двойник «строгий»: `exact`, если все значимые слова позиции есть в названии строки. */
const strict = (input: PriceRelevanceInput): unknown => ({
  results: input.items.map((item) => {
    const words = item.position
      .toLowerCase()
      .split(/[^\p{L}]+/u)
      .filter((word) => word.length >= 4)
      .map((word) => word.slice(0, 5));
    return {
      item: item.item,
      grades: item.names.map(({ key, name }) => ({
        key,
        grade: words.every((word) => name.toLowerCase().includes(word)) ? 'exact' : 'analog',
        reason: 'тест',
      })),
    };
  }),
});

async function setup(
  request: PurchaseRequest,
  checker: (input: PriceRelevanceInput) => unknown,
  rows: Array<{ id: string; name: string; categories: string[]; products: unknown[] }>,
) {
  const deps = await buildOrderDeps({ request });
  deps.priceRelevance = new MemoryPriceRelevanceChecker(checker);
  for (const row of rows) {
    await deps.suppliers.saveCard(card(row.id, row.name, row.categories));
    await deps.prices.saveImport(row.id, row.products as never, `seed-${row.id}`);
  }
  // Гибридный поиск боя отдаёт и строки с частью слов; память по началу слов их не вернула бы.
  const all = (await Promise.all(rows.map((row) => deps.prices.listBySupplier(row.id)))).flat();
  deps.prices.searchRankedProducts = async () => all;
  await searchKnowledgeSuppliers.execute({ requestId: REQUEST_ID }, deps, CTX);
  await buildShortlist.execute({ requestId: REQUEST_ID }, deps, CTX);
  return (await loadProposal(deps, REQUEST_ID))?.entries ?? [];
}

function cheapRows(price: number) {
  return Array.from({ length: CHEAP_SUPPLIERS }, (_, at) => ({
    id: `cheap${at}`,
    name: `Склад ${at}`,
    categories: ['игрушки'],
    products: [
      {
        supplierId: `cheap${at}`,
        productName: 'Брелок',
        price: price + at,
        currency: 'RUB',
        date: DATE,
      },
    ],
  }));
}

const KEYCHAIN = 'брелок из флуор акрила';
const request = (quantity: number): PurchaseRequest => ({
  ...ORDER_REQUEST,
  items: [{ name: KEYCHAIN, quantity, unit: 'не указана' }],
});
const target = (
  price: number,
  tiers?: Array<{ minQuantity: number; price: number }>,
  categories: string[] = ['акриловые изделия'],
) => ({
  id: 'target',
  name: 'Акриловая мастерская',
  categories,
  products: [
    {
      supplierId: 'target',
      productName: 'Брелок из флуор акрила (светится под УФ)',
      price,
      currency: 'RUB',
      date: DATE,
      ...(tiers === undefined ? {} : { priceTiers: tiers }),
    },
  ],
});

describe('отбор поставщиков по пределу: название выше цены', () => {
  for (const [mode, checker] of [
    ['exact', allExact],
    ['strict', strict],
  ] as const) {
    test(`режим ${mode}: дословная строка дороже штучных остаётся в списке с ценой`, async () => {
      const entries = await setup(request(300), checker, [...cheapRows(37), target(725)]);
      const found = entries.find((item) => item.supplierId === 'target');
      expect(found).toBeDefined();
      expect(found?.reason ?? '').not.toContain('цены нет');
      expect(found?.prices?.[0]?.amount).toBe(725);
    });
  }
});

describe('поставщик с подходящей строкой не получает «цены нет»', () => {
  test('строка отрезана пределом, но карточка найдена по категории: цена есть', async () => {
    // Все 12 дешёвых названы дословно и дешевле; целевой - дороже, лимит 10 его режет.
    const full = Array.from({ length: CHEAP_SUPPLIERS }, (_, at) => ({
      id: `full${at}`,
      name: `Полный ${at}`,
      categories: ['игрушки'],
      products: [
        {
          supplierId: `full${at}`,
          productName: 'Брелок из флуор акрила',
          price: 40 + at,
          currency: 'RUB',
          date: DATE,
        },
      ],
    }));
    const entries = await setup(request(300), allExact, [
      ...full,
      target(725, undefined, ['брелоки']),
    ]);
    const found = entries.find((item) => item.supplierId === 'target');
    expect(found).toBeDefined();
    expect(found?.reason ?? '').not.toContain('цены нет');
    expect(found?.prices?.[0]?.amount).toBe(725);
  });
});

describe('цена в списке - ступень тиража заявки', () => {
  const ladder = [
    { minQuantity: 60, price: 1100 },
    { minQuantity: 100, price: 985 },
    { minQuantity: 200, price: 950 },
  ];
  test.each([
    [100, 985],
    [150, 985],
    [200, 950],
    [60, 1100],
    [30, 1100],
  ])('тираж %i -> %i', async (quantity, expected) => {
    const entries = await setup(request(quantity), strict, [target(1100, ladder)]);
    const found = entries.find((item) => item.supplierId === 'target');
    expect(found?.prices?.[0]?.amount).toBe(expected);
  });

  test('300 шт по ступеням 100:725, 300:555 - своя ступень', async () => {
    const entries = await setup(request(300), strict, [
      target(725, [
        { minQuantity: 100, price: 725 },
        { minQuantity: 300, price: 555 },
      ]),
    ]);
    expect(entries.find((item) => item.supplierId === 'target')?.prices?.[0]?.amount).toBe(555);
  });

  test('тираж не назван - цена как прежде', async () => {
    const noQuantity: PurchaseRequest = {
      ...ORDER_REQUEST,
      items: [{ name: KEYCHAIN, unit: 'не указана' }],
    };
    const entries = await setup(noQuantity, strict, [target(1100, ladder)]);
    expect(entries.find((item) => item.supplierId === 'target')?.prices?.[0]?.amount).toBe(1100);
  });
});
