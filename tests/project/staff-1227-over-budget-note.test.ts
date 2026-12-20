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
 * Приёмка .82, дополнение к D3(а): «цены нет» пишется, только если у поставщика нет подходящей
 * строки. Строка отсечена бюджетом - подпись называет причину и цену. Данные синтетические.
 */
const DATE = '2026-01-01';
const BUDGET = 550;
const card = (id: string, categories: string[]): SupplierCard => ({
  id,
  name: id,
  status: 'new',
  contacts: [{ fullName: 'Иван', email: `${id}@example.test`, isPrimary: true }],
  supplies: { categories, brands: [], regions: [] },
  terms: {},
  notes: [],
});
const allExact = (input: PriceRelevanceInput): unknown => ({
  results: input.items.map((item) => ({
    item: item.item,
    grades: item.names.map(({ key }) => ({ key, grade: 'exact', reason: 'тест' })),
  })),
});

async function run(rows: Array<[string, string, number]>) {
  const request: PurchaseRequest = {
    ...ORDER_REQUEST,
    items: [
      {
        name: 'ежедневник',
        unit: 'не указана',
        criteria: { colors: ['синий'], maxPrice: BUDGET },
      },
    ],
  };
  const deps = await buildOrderDeps({ request });
  deps.priceRelevance = new MemoryPriceRelevanceChecker(allExact);
  for (const [id, name, price] of rows) {
    await deps.suppliers.saveCard(card(id, ['ежедневники']));
    await deps.prices.saveImport(
      id,
      [{ supplierId: id, productName: name, price, currency: 'RUB', date: DATE }] as never,
      `seed-${id}`,
    );
  }
  await searchKnowledgeSuppliers.execute({ requestId: REQUEST_ID }, deps, CTX);
  await buildShortlist.execute({ requestId: REQUEST_ID }, deps, CTX);
  return (await loadProposal(deps, REQUEST_ID))?.entries ?? [];
}

describe('цена выше бюджета - не «цены нет»', () => {
  test('есть подходящий по бюджету: дорогой назван с ценой и стоит ниже', async () => {
    const entries = await run([
      ['dear', 'Ежедневник синий А5 кожзам', 900],
      ['ok', 'Ежедневник синий А5', 400],
    ]);
    const dear = entries.find((item) => item.supplierId === 'dear');
    expect(dear).toBeDefined();
    expect(dear?.reason ?? '').not.toContain('цены нет');
    expect(dear?.reason ?? '').toContain('900');
    expect(dear?.reason ?? '').toContain(`выше бюджета ${BUDGET}`);
    const ids = entries.map((item) => item.supplierId);
    expect(ids.indexOf('ok')).toBeLessThan(ids.indexOf('dear'));
  });

  test('поставщик без строк: «цены нет» остаётся', async () => {
    const request: PurchaseRequest = {
      ...ORDER_REQUEST,
      items: [{ name: 'ежедневник', unit: 'не указана', criteria: { maxPrice: BUDGET } }],
    };
    const deps = await buildOrderDeps({ request });
    deps.priceRelevance = new MemoryPriceRelevanceChecker(allExact);
    await deps.suppliers.saveCard(card('bare', ['ежедневники']));
    await searchKnowledgeSuppliers.execute({ requestId: REQUEST_ID }, deps, CTX);
    await buildShortlist.execute({ requestId: REQUEST_ID }, deps, CTX);
    const bare = (await loadProposal(deps, REQUEST_ID))?.entries.find(
      (item) => item.supplierId === 'bare',
    );
    expect(bare?.reason ?? '').toContain('цены нет');
  });
});
