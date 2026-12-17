import { describe, expect, test } from 'bun:test';
import { knowledgeSearch } from '../../src/agents/order-calc/search-sources';
import { noteReplyWords } from '../../src/reply-grounding';
import type { PurchaseRequest } from '../../src/kit/domain/models';
import type { SupplierCard } from '../../src/kit/domain/supplier-card';
import { CTX } from '../agents/support';
import { ORDER_REQUEST, REQUEST_ID, buildOrderDeps } from '../agents/order-support';

/**
 * Ревью .72, жалоба 10: бот спросил «каких искать?», сотрудник ответил коротко («только
 * игрушки», «ПНД») - короткая реплика считалась подтверждением, слово признавалось чужим, и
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
  ['p1', 'Вязальня Север', ['вязаные изделия']],
  ['p2', 'Спицы и Нить', ['вязаные изделия под заказ']],
  ['w1', 'Клубок', ['вязаные игрушки']],
  ['b1', 'Изделия из полимера', ['изделия из ПНД']],
];

async function search(reply: string, query: string, itemName = 'вязаные изделия') {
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
  test('«только игрушки» по позиции «вязаные изделия»: слово берётся в поиск', async () => {
    const found = await search('только игрушки', 'вязаные игрушки');
    expect(found.ids).toContain('w1');
    expect(found.out.queryNote).toBeUndefined();
  });

  test('«добавь игрушки» из двух слов - тоже запрос', async () => {
    expect((await search('добавь игрушки', 'вязаные игрушки')).ids).toContain('w1');
  });

  test('позиция из слова-тары «пакеты»: запрос «ПНД пакеты» не теряется', async () => {
    const found = await search('пакеты ПНД', 'ПНД пакеты', 'пакеты');
    expect(found.ids).toContain('b1');
  });

  test('подтверждение: два разных query на одну реплику дают один состав', async () => {
    for (const reply of ['да', 'ищи', 'давай, ищи']) {
      const first = await search(reply, 'вязаные игрушки');
      const second = await search(reply, 'вязаные шапки');
      expect(first.ids).toEqual(second.ids);
      expect(first.ids).not.toContain('w1');
      expect(first.out.queryNote).toContain('поиск шёл по названиям позиций');
    }
  });
});
