import { readFileSync } from 'node:fs';
import { describe, expect, test } from 'bun:test';

import { buildShortlist } from '../../src/agents/order-calc/build-shortlist';
import { searchKnowledgeSuppliers } from '../../src/agents/order-calc/search-sources';
import { loadProposal } from '../../src/agents/order-calc/state';
import { precisionBandOf } from '../../src/kit/domain/shortlist-compare';
import type { PriceItem, PurchaseRequest } from '../../src/kit/domain/models';
import type { SupplierCard } from '../../src/kit/domain/supplier-card';
import { CTX } from '../agents/support';
import { ORDER_REQUEST, REQUEST_ID, buildOrderDeps } from '../agents/order-support';

/**
 * R11 (.82), живой случай S1.1 «подвесы и обвесы, Екатеринбург»: копии настоящих карточек базы
 * (без контактов, адресов и файлов) и настоящие строки прайса со словами подвес/обвес/брелок.
 * D17: нет критериев товара - точная категория карточки даёт полосу 0 и не уступает «похожему».
 */

interface Fixture {
  cards: SupplierCard[];
  prices: Array<{ supplierId: string; productName: string; price: number }>;
}

const FIXTURE = JSON.parse(
  readFileSync(new URL('./fixtures/p82-s5-s1-real.json', import.meta.url), 'utf8'),
) as Fixture;

const HARDWICK = 'sup-cc205f0d9a70dce7';
const SUVENIRKA = 'sup-2f9a76439c6db30d';
const TOPCATALOG = 'sup-52508c237fa8d686';
/** Карточки, у которых в прайсе лишь «похожий (не тот же) товар» (полоса 1). */
const SIMILAR_ONLY = ['Мега Тойс (ООО ПК Лидер)', 'Фабрика игрушек «Мякиши»'];
const PRICE_DATE = '2026-01-01';

async function run(criteria: Record<string, unknown>) {
  const item = (name: string, queries: string[]) => ({
    name,
    quantity: 100,
    unit: 'шт',
    searchQueries: queries,
    criteria: { city: 'Екатеринбург', ...criteria },
    makerAsk: true,
  });
  const request = {
    ...ORDER_REQUEST,
    items: [item('подвесы', ['подвесы', 'подвески']), item('обвесы', ['обвесы', 'обвески'])],
  } as unknown as PurchaseRequest;
  const deps = await buildOrderDeps({ request });
  for (const card of FIXTURE.cards) await deps.suppliers.saveCard(card);
  const bySupplier = new Map<string, PriceItem[]>();
  for (const row of FIXTURE.prices) {
    const item: PriceItem = {
      supplierId: row.supplierId,
      productName: row.productName,
      price: row.price,
      currency: 'RUB',
      date: PRICE_DATE,
    };
    bySupplier.set(row.supplierId, [...(bySupplier.get(row.supplierId) ?? []), item]);
  }
  for (const [id, items] of bySupplier) {
    await deps.prices.saveImport(id, items, `seed-${id}` as never);
  }
  const input = { requestId: REQUEST_ID };
  const found = await searchKnowledgeSuppliers.execute(input, deps, CTX);
  await buildShortlist.execute(input, deps, CTX);
  const proposal = await loadProposal(deps, REQUEST_ID);
  const entries = proposal?.entries ?? [];
  const nameOf = (id: string) => FIXTURE.cards.find((card) => card.id === id)?.name ?? id;
  return { found, entries, nameOf };
}

describe('R11: точная категория без критериев товара (D17), копии настоящих карточек', () => {
  test('HARDWICK, SuvenirkaWOW и Топкаталог в списке и выше «похожего товара»', async () => {
    const { found, entries, nameOf } = await run({});
    // Кандидатов больше предела показа: предел не должен резать точную категорию.
    expect((found as { found: number }).found).toBeGreaterThan(10);
    const order = entries.map((entry) => entry.supplierId);
    for (const id of [HARDWICK, SUVENIRKA, TOPCATALOG]) expect(order).toContain(id);
    const similar = entries.filter((entry) => SIMILAR_ONLY.includes(nameOf(entry.supplierId)));
    for (const exact of [HARDWICK, SUVENIRKA, TOPCATALOG]) {
      for (const other of similar) {
        expect(order.indexOf(exact)).toBeLessThan(order.indexOf(other.supplierId));
      }
    }
    // Полоса точной категории - нулевая, как у «того же товара».
    for (const entry of entries.filter((item) => [HARDWICK, SUVENIRKA].includes(item.supplierId))) {
      expect(precisionBandOf(entry)).toBe(0);
    }
  });

  test('цвет назван: категория без цвета не обгоняет подтверждённую строку', async () => {
    const { entries, nameOf } = await run({ colors: ['красный'] });
    const order = entries.map((entry) => nameOf(entry.supplierId));
    // D35: керамические подвесы без признака области больше не «тот же товар»; подтверждённая
    // строка с цветом - «Брелок-обвес ... красный» у Топкаталога.
    const confirmed = order.indexOf('Топкаталог');
    expect(confirmed).toBeGreaterThanOrEqual(0);
    const hardwick = entries.findIndex((entry) => entry.supplierId === HARDWICK);
    if (hardwick >= 0) expect(hardwick).toBeGreaterThan(confirmed);
    const own = entries.find((entry) => entry.supplierId === HARDWICK);
    // Цвет у карточки неизвестен - «не проверенное».
    if (own !== undefined) expect(precisionBandOf(own)).toBe(2);
  });
});
