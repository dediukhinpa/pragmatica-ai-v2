import { describe, expect, test } from 'bun:test';
import { loadSourceResult } from '../../src/agents/order-calc/state';
import { searchKnowledgeSuppliers } from '../../src/agents/order-calc/search-sources';
import { cardRequiredTokens } from '../../src/product-phrase';
import type { SupplierCard } from '../../src/kit/domain/supplier-card';
import { CTX } from '../agents/support';
import { ORDER_REQUEST, REQUEST_ID, buildOrderDeps } from '../agents/order-support';

/**
 * Пакет 75 (order/2508 18.12, «вязаные изделия» дважды: 3 и 10 поставщиков). Позиция с общим
 * предметом («изделия») требовала от карточки оба слова, поэтому поставщики с категориями о
 * конкретных вещах («Шарфы вязаные») находились, только если модель сама дописала синонимы в
 * searchQueries. Число кандидатов зависело от формулировки модели. Карточки и слова выдуманные.
 */

const POSITION = 'вязаные изделия';
const CATEGORIES = [
  'Шарфы вязаные',
  'Шапки вязаные',
  'Вязаные носки',
  'Вязаные пледы',
  'Вязаные изделия ручной работы',
];
const OTHER = ['Шоколад', 'Фарфоровые вазы'];

const card = (id: string, categories: string[]): SupplierCard => ({
  id,
  name: `Поставщик ${id}`,
  status: 'active',
  contacts: [],
  supplies: { categories, brands: [], regions: [] },
  terms: {},
  notes: [],
});

async function found(searchQueries?: string[]): Promise<string[]> {
  const deps = await buildOrderDeps({
    request: {
      ...ORDER_REQUEST,
      items: [
        { name: POSITION, quantity: 10, unit: 'шт', ...(searchQueries ? { searchQueries } : {}) },
      ],
    },
  });
  for (const [index, category] of [...CATEGORIES, ...OTHER].entries()) {
    await deps.suppliers.saveCard(card(`s${index}`, [category]));
  }
  await searchKnowledgeSuppliers.execute({ requestId: REQUEST_ID }, deps, CTX);
  const result = await loadSourceResult(deps, REQUEST_ID, 'knowledge');
  return (result?.candidates ?? []).map((item) => item.supplierId ?? '').sort();
}

describe('общий предмет позиции: состав не зависит от синонимов модели', () => {
  test('без searchQueries находятся все пять карточек и ни одной чужой', async () => {
    expect(await found()).toEqual(['s0', 's1', 's2', 's3', 's4']);
  });

  test('с синонимами состав тот же', async () => {
    expect(await found(['шарф', 'шапка', 'варежки'])).toEqual(await found());
  });

  test('обязательные слова: общий предмет не требуется, обычный остаётся', () => {
    expect(cardRequiredTokens('вязаные изделия', ['вязаные', 'изделия'])).toEqual(['вязаные']);
    expect(cardRequiredTokens('фарфоровые вазы', ['фарфоровые', 'вазы'])).toEqual([
      'фарфоровые',
      'вазы',
    ]);
    expect(cardRequiredTokens('изделия', ['изделия'])).toEqual(['изделия']);
  });
});
