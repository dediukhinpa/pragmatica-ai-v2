import { describe, expect, test } from 'bun:test';
import { createToolContext } from '@business-ai/core';
import { buildShortlist } from '../../src/agents/order-calc/build-shortlist';
import { searchKnowledgeSuppliers } from '../../src/agents/order-calc/search-sources';
import { loadProposal } from '../../src/agents/order-calc/state';
import { MAIL_OWNER, ORDER_REQUEST, REQUEST_ID, buildOrderDeps } from '../agents/order-support';
import { MANAGER_THREAD } from '../agents/support';
import { StubCandidateVerdictChecker } from './candidate-verdict-stub';

/** .82, R32: определение запроса («объёмные») подтверждает карточка, а не только предмет. */
async function order(name: string, cards: Array<{ id: string; categories: string[] }>) {
  const items = [{ name, quantity: 10, unit: 'шт' }];
  const deps = await buildOrderDeps({ request: { ...ORDER_REQUEST, items } });
  deps.candidateVerdict = new StubCandidateVerdictChecker((text) =>
    /стикер|наклейк|свеч/iu.test(text) ? 'same' : 'foreign');
  for (const card of cards) {
    await deps.suppliers.saveCard({
      id: card.id,
      name: `Поставщик ${card.id}`,
      status: 'active',
      contacts: [],
      supplies: { categories: card.categories, brands: [], regions: [] },
      terms: {},
      notes: [],
    });
  }
  const ctx = createToolContext({
    threadId: MANAGER_THREAD,
    agentId: 'order-calc',
    operationId: 'op-vol',
    initiator: { kind: 'user', userId: MAIL_OWNER },
    turnNumber: 1,
  });
  await searchKnowledgeSuppliers.execute({ requestId: REQUEST_ID }, deps, ctx);
  await buildShortlist.execute({ requestId: REQUEST_ID, source: 'base' }, deps, ctx);
  const entries = (await loadProposal(deps, REQUEST_ID))?.entries ?? [];
  return entries.map((entry) => entry.supplierId);
}

describe('R32: определение запроса поднимает подтвердившую его карточку', () => {
  test('объёмные стикеры: поставщик объёмных выше «стикертач»', async () => {
    const ids = await order('объёмные стикеры', [
      { id: 'touch', categories: ['джиббитсы', 'стикертач', 'стикеры'] },
      { id: 'volume', categories: ['объёмные стикеры', 'наклейки'] },
    ]);
    expect(ids[0]).toBe('volume');
  });

  test('другой товар и порядок слов: свечи ароматические', async () => {
    const ids = await order('ароматические свечи', [
      { id: 'plain', categories: ['свечи', 'подсвечники'] },
      { id: 'aroma', categories: ['свечи ароматические'] },
    ]);
    expect(ids[0]).toBe('aroma');
  });

  test('без определения порядок по алфавиту не навязывается: оба в списке', async () => {
    const ids = await order('стикеры', [
      { id: 'a', categories: ['стикертач'] },
      { id: 'b', categories: ['объёмные стикеры'] },
    ]);
    expect(ids.sort()).toEqual(['a', 'b']);
  });
});

describe('R32: оба поставщика в выдаче, у одного подтверждено определение', () => {
  test('предмет есть у обоих, «объёмные» только у одного: он выше при любых id', async () => {
    for (const [first, second] of [['a', 'z'], ['z', 'a']] as const) {
      const ids = await order('объёмные стикеры', [
        { id: first, categories: ['стикеры', 'стикертач'] },
        { id: second, categories: ['стикеры', 'объёмные наклейки'] },
        { id: 'r1', categories: ['объёмные фигуры'] },
      ]);
      expect(ids[0]).toBe(second);
    }
  });
});
