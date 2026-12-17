import { describe, expect, test } from 'bun:test';
import { knowledgeSearch } from '../../src/agents/order-calc/search-sources';
import { noteReplyWords } from '../../src/reply-grounding';
import type { PurchaseRequest } from '../../src/kit/domain/models';
import type { SupplierCard } from '../../src/kit/domain/supplier-card';
import { CTX } from '../agents/support';
import { ORDER_REQUEST, REQUEST_ID, buildOrderDeps } from '../agents/order-support';

/**
 * Ревью .72, жалоба 10: бот спросил «каких искать?», сотрудник ответил коротко («только
 * стеклянные», «ПНД») - короткая реплика считалась подтверждением, слово признавалось чужим, и
 * query терялся. Теперь подтверждение - только «да/ищи/давай» без товарных слов. Данные выдуманные.
 */

const THREAD = CTX.threadId;

function card(id: string, name: string, categories: string[]): SupplierCard {
  return {
    id,
    name,
    status: 'active',
    contacts: [],
    supplies: { categories, brands: [], regions: [] },
    terms: {},
    notes: [],
  };
}
const CARDS: Array<[string, string, string[]]> = [
  ['p1', 'Посуда Опт', ['посуда']],
  ['p2', 'Домашний Стол', ['посуда для дома']],
  ['g1', 'Стеклодув', ['стеклянные изделия']],
  ['b1', 'Упаковка ПНД', ['пакеты ПНД']],
];

async function search(reply: string, query: string, itemName = 'посуда') {
  const request: PurchaseRequest = {
    ...ORDER_REQUEST,
    items: [{ name: itemName, quantity: 1, unit: 'шт' }],
  };
  const deps = await buildOrderDeps({ request });
  for (const [id, name, cats] of CARDS) await deps.suppliers.saveCard(card(id, name, cats));
  await noteReplyWords(deps.state, THREAD, reply, deps.clock.now());
  let ids: string[] = [];
  const out = await knowledgeSearch.run({ requestId: REQUEST_ID, query }, deps, CTX, {
    capture: (result) => {
      ids = result.candidates.map((c) => c.supplierId ?? c.name).sort();
    },
  });
  return { ids, out };
}

describe('короткое уточнение с товарным словом - новый запрос', () => {
  test('«только стеклянные» после вопроса бота: слово берётся в поиск', async () => {
    const found = await search('только стеклянные', 'стеклянные');
    expect(found.ids).toContain('g1');
    expect(found.out.queryNote).toBeUndefined();
  });

  test('«добавь стеклянные» из двух слов - тоже запрос', async () => {
    expect((await search('добавь стеклянные', 'стеклянные')).ids).toContain('g1');
  });

  test('сокращение короче значимого слова не теряется: «ПНД»', async () => {
    const found = await search('пакеты ПНД', 'ПНД пакеты', 'пакеты');
    expect(found.ids).toContain('b1');
  });

  test('подтверждение «да» и «ищи»: query модели не берётся, ответ это сообщает', async () => {
    for (const reply of ['да', 'ищи', 'давай, ищи']) {
      const found = await search(reply, 'стеклянные');
      expect(found.ids).not.toContain('g1');
      expect(found.out.queryNote).toContain('поиск шёл по названиям позиций');
    }
  });
});
