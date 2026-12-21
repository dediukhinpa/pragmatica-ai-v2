import { describe, expect, test } from 'bun:test';
import { MemoryPriceRelevanceChecker } from '../../src/kit/adapters/memory/price-relevance';
import { searchKnowledgeSuppliers } from '../../src/agents/order-calc/search-sources';
import { loadSourceResult } from '../../src/agents/order-calc/state';
import type { SupplierCard } from '../../src/kit/domain/supplier-card';
import { CTX } from './support';
import { ORDER_REQUEST, REQUEST_ID, buildOrderDeps } from './order-support';

/**
 * .83 (Q1): вид изделия у строки прайса кодом по категориям карточки не сверяется. Раньше
 * (жалоба order/60) строка, которую модель назвала `exact`, снималась или понижалась, если
 * категории поставщика называли другое. Теперь вход -> заглушка модели с записанным ответом ->
 * показ: строка остаётся с той оценкой, что дала модель; снимает её только ответ `wrong`.
 * Данные синтетические.
 */
const POSITION = 'вязаные изделия';

const card = (id: string, name: string, categories: string[]): SupplierCard => ({
  id,
  name,
  status: 'active',
  contacts: [],
  supplies: { categories, brands: [], regions: [] },
  terms: {},
  notes: [],
});

/** Подбор по прайсам: модель отвечает записанной оценкой для каждого названия. */
async function run(
  grade: 'exact' | 'analog' | 'wrong',
  categories: string[],
): Promise<{ priced: boolean; similar: boolean | undefined }> {
  const deps = await buildOrderDeps({
    request: { ...ORDER_REQUEST, items: [{ name: POSITION, quantity: 50, unit: 'шт' }] },
  });
  await deps.suppliers.saveCard(card('sup', 'Поставщик', categories));
  await deps.prices.saveImport(
    'sup',
    [
      {
        supplierId: 'sup',
        productName: 'Носочки вязаные',
        price: 100,
        currency: 'RUB',
        date: '2026-01-01',
      },
    ],
    'seed-sup',
  );
  deps.priceRelevance = new MemoryPriceRelevanceChecker((input) => ({
    results: input.items.map((item) => ({
      item: item.item,
      grades: item.names.map(({ key }) => ({ key, grade, reason: 'модель' })),
    })),
  }));
  await searchKnowledgeSuppliers.execute({ requestId: REQUEST_ID }, deps, CTX);
  const found = await loadSourceResult(deps, REQUEST_ID, 'knowledge');
  const candidate = found?.candidates.find((item) => item.supplierId === 'sup');
  const price = candidate?.prices?.[0];
  return { priced: price !== undefined, similar: price?.similar };
}

describe('вид изделия решает модель, а не категории карточки', () => {
  test('модель сказала exact, категории другие: строка остаётся точной', async () => {
    const result = await run('exact', ['Новогодние игрушки', 'Ёлочные украшения']);
    expect(result.priced).toBe(true);
    expect(result.similar).toBeUndefined();
  });

  test('модель сказала exact, категорий нет: строка остаётся точной', async () => {
    const result = await run('exact', []);
    expect(result.priced).toBe(true);
    expect(result.similar).toBeUndefined();
  });

  test('модель сказала analog, категории называют изделие: остаётся похожим', async () => {
    const result = await run('analog', ['Вязаные изделия']);
    expect(result.priced).toBe(true);
    expect(result.similar).toBe(true);
  });

  test('модель сказала wrong: строка не показывается, как бы ни звали категории', async () => {
    const result = await run('wrong', ['Вязаные изделия']);
    expect(result.priced).toBe(false);
  });
});
