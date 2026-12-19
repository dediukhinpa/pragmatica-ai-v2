import { describe, expect, test } from 'bun:test';
import { knowledgeSearch } from '../../src/agents/order-calc/search-sources';
import { RARE_DEFINITION_MAX_CARDS } from '../../src/product-phrase';
import type { PurchaseRequest } from '../../src/kit/domain/models';
import type { SupplierCard } from '../../src/kit/domain/supplier-card';
import { CTX } from '../agents/support';
import { ORDER_REQUEST, REQUEST_ID, buildOrderDeps } from '../agents/order-support';

/**
 * Жалоба 10в (18.12): карточки отдавались по алфавиту с пределом 10, и поставщик на «Я» не
 * попадал в выдачу, хоть и подходил. Карточки синтетические.
 */
function card(id: string, name: string): SupplierCard {
  return {
    id,
    name,
    status: 'active',
    contacts: [],
    supplies: { categories: ['пластиковые крышки'], brands: [], regions: [] },
    terms: {},
    notes: [],
  };
}

describe('поиск по карточкам не режет выдачу по алфавиту', () => {
  test('каждый запрос карточек берёт шире десяти: отбор потом, по товару и оценке', async () => {
    const request: PurchaseRequest = {
      ...ORDER_REQUEST,
      items: [{ name: 'пластиковые крышки', unit: 'шт' }],
    };
    const deps = await buildOrderDeps({ request });
    for (let n = 0; n < 20; n += 1) {
      await deps.suppliers.saveCard(card(`a${n}`, `Альфа ${String(n).padStart(2, '0')}`));
    }
    await deps.suppliers.saveCard(card('last', 'Ятрань'));
    const limits: number[] = [];
    const original = deps.suppliers.searchCards.bind(deps.suppliers);
    deps.suppliers.searchCards = async (query) => {
      // Пробы редкости определения только считают карточки (предел порога + 1) и в отбор не идут.
      if (query.limit > RARE_DEFINITION_MAX_CARDS + 1) limits.push(query.limit);
      return original(query);
    };
    await knowledgeSearch.run({ requestId: REQUEST_ID }, deps, CTX, {});
    expect(limits.length).toBeGreaterThan(0);
    expect(Math.min(...limits)).toBeGreaterThanOrEqual(60);
  });
});
