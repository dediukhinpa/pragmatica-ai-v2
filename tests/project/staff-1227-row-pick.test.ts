import { describe, expect, test } from 'bun:test';
import { StubCandidateVerdictChecker } from './candidate-verdict-stub';
import { buildShortlist } from '../../src/agents/order-calc/build-shortlist';
import { loadProposal } from '../../src/agents/order-calc/state';
import { searchKnowledgeSuppliers } from '../../src/agents/order-calc/search-sources';
import type { PurchaseRequest } from '../../src/kit/domain/models';
import type { SupplierCard } from '../../src/kit/domain/supplier-card';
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

/**
 * Запись ответа модели оценки: строка с «флуор» в названии - тот же товар, общая строка
 * («Брелок») - чужой. Вердикты ставит заглушка, а не слова кода.
 */
const strict = 'модель: строки без «флуор» - чужие';

async function setup(
  request: PurchaseRequest,
  _recorded: string,
  rows: Array<{ id: string; name: string; categories: string[]; products: unknown[] }>,
) {
  const deps = await buildOrderDeps({ request });
  deps.candidateVerdict = new StubCandidateVerdictChecker((text) =>
    /флуор/iu.test(text) ? 'same' : 'foreign');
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
  test('дословная строка дороже штучных: чужие ушли по вердикту, она в списке', async () => {
    const entries = await setup(request(300), strict, [...cheapRows(37), target(725)]);
    const found = entries.find((item) => item.supplierId === 'target');
    expect(found).toBeDefined();
    expect(found?.reason ?? '').not.toContain('цены нет');
    expect(found?.prices?.[0]?.amount).toBe(725);
  });
});

// .83: тест «строка отрезана пределом, но карточка поднята категорией (кодовый вердикт вида)»
// удалён: категории карточки код как подтверждение товара больше не считает.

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
