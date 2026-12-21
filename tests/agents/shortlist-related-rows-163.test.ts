import { describe, expect, test } from 'bun:test';
import { MemoryPriceRelevanceChecker } from '../../src/kit/adapters/memory/price-relevance';
import { loadSourceResult } from '../../src/agents/order-calc/state';
import {
  searchKnowledgeSuppliers,
} from '../../src/agents/order-calc/search-sources';
import type { PriceItem, PurchaseRequest } from '../../src/kit/domain/models';
import type { PriceRelevanceInput } from '../../src/kit/ports/price-relevance';
import type { SupplierCard } from '../../src/kit/domain/supplier-card';
import { CTX } from './support';
import { ORDER_REQUEST, REQUEST_ID, buildOrderDeps, type OrderTestDeps } from './order-support';

/*
 * patch-163, живой запрос 10.12 «фарфоровые вазы»: векторная ветка поиска приносит пасту
 * «Фарфалле» и пластиковую вазу. С .83 их убирает ответ модели (`wrong`), а не код по общему
 * слову и материалу: вход -> заглушка модели -> показ. Поставщики и товары вымышленные.
 */

const REQUEST: PurchaseRequest = {
  ...ORDER_REQUEST,
  items: [{ name: 'Фарфоровые вазы', quantity: 20, unit: 'шт' }],
};

const ROWS: ReadonlyArray<readonly [string, string]> = [
  ['porcelain', 'Ваза фарфоровая 30 см'],
  ['pasta', 'Фарфалле FANTASIA BELLA ITALIA, паста'],
  ['plastic', 'Ваза (пласт)'],
  ['small', 'Вазочка фарфоровая'],
];

function card(id: string): SupplierCard {
  return {
    id,
    name: `Поставщик ${id}`,
    status: 'new',
    contacts: [{ fullName: 'Иван', email: `${id}@example.test`, isPrimary: true }],
    supplies: { categories: [], brands: [], regions: [] },
    terms: {},
    notes: [],
  };
}

/**
 * Заглушка модели с записанным ответом: фарфоровая ваза - тот же товар, вазочка - похожий,
 * паста и пластиковая ваза - другой товар (`wrong`). Код этот ответ не перебивает.
 */
function grades(input: PriceRelevanceInput): unknown {
  const gradeOf = (name: string): string =>
    name.startsWith('Ваза фарфоровая') ? 'exact' : name.startsWith('Вазочка') ? 'analog' : 'wrong';
  return {
    results: input.items.map((item) => ({
      item: item.item,
      grades: item.names.map(({ key, name }) => ({ key, grade: gradeOf(name), reason: 'тест' })),
    })),
  };
}

async function seed(): Promise<OrderTestDeps> {
  const deps = await buildOrderDeps({ request: REQUEST });
  const items: PriceItem[] = [];
  for (const [supplierId, productName] of ROWS) {
    await deps.suppliers.saveCard(card(supplierId));
    const row = { supplierId, productName, price: 500, currency: 'RUB', date: '2026-01-01' };
    await deps.prices.saveImport(supplierId, [row], `seed-${supplierId}`);
    items.push(...(await deps.prices.listBySupplier(supplierId)));
  }
  // Как векторная ветка гибридного поиска: близкие по буквам строки приходят все.
  deps.prices.searchRankedProducts = async () => items;
  deps.priceRelevance = new MemoryPriceRelevanceChecker(grades);
  return deps;
}

describe('шорт-лист «фарфоровые вазы»: паста и пластик не «похожий товар»', () => {
  test('паста «Фарфалле» и «Ваза (пласт)» уходят, фарфор остаётся', async () => {
    const deps = await seed();
    await searchKnowledgeSuppliers.execute({ requestId: REQUEST_ID }, deps, CTX);
    const result = await loadSourceResult(deps, REQUEST_ID, 'knowledge');
    const candidates = result?.candidates ?? [];
    expect(candidates.map((item) => item.supplierId).sort()).toEqual(['porcelain', 'small']);
    const shown = JSON.stringify(candidates);
    expect(shown).not.toContain('Фарфалле');
    expect(shown).not.toContain('пласт');
    expect(shown).toContain('Вазочка фарфоровая');
  });
});
