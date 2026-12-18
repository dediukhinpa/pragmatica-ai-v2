import { describe, expect, test } from 'bun:test';
import { searchKnowledgeSuppliers } from '../../src/agents/order-calc/search-sources';
import { noteReplyWords } from '../../src/reply-grounding';
import type { SupplierCard } from '../../src/kit/domain/supplier-card';
import { CTX } from '../agents/support';
import { ORDER_REQUEST, REQUEST_ID, buildOrderDeps } from '../agents/order-support';

/**
 * Диагностическое событие поиска по базе: одно за вызов, только числа и флаги, без слов запроса
 * и без id заявки. Карточки выдуманные.
 */

const POSITION = 'вязаные изделия';
const SECRET_QUERY = 'шарф вязаный секретное слово';

const card = (id: string, categories: string[]): SupplierCard => ({
  id,
  name: `Поставщик ${id}`,
  status: 'active',
  contacts: [],
  supplies: { categories, brands: [], regions: [] },
  terms: {},
  notes: [],
});

type Logged = Array<{ event: string; fields: Record<string, unknown> }>;

async function run(query: string | undefined, reply?: string) {
  const deps = await buildOrderDeps({
    request: { ...ORDER_REQUEST, items: [{ name: POSITION, quantity: 10, unit: 'шт' }] },
  });
  for (const [index, category] of ['Вязаные изделия', 'Вязаные изделия ручной работы'].entries()) {
    await deps.suppliers.saveCard(card(`s${index}`, [category]));
  }
  await deps.suppliers.saveCard(card('far', ['Шоколад']));
  const logged: Logged = [];
  deps.log = (event, fields) => {
    logged.push({ event, fields: { ...fields } });
  };
  if (reply !== undefined) await noteReplyWords(deps.state, CTX.threadId, reply, deps.clock.now());
  await searchKnowledgeSuppliers.execute(
    { requestId: REQUEST_ID, ...(query === undefined ? {} : { query }) },
    deps,
    CTX,
  );
  return logged.filter((item) => item.event === 'knowledge_search_done');
}

describe('событие knowledge_search_done', () => {
  test('без query: одно событие, числа верны, query не было', async () => {
    const events = await run(undefined);
    expect(events).toHaveLength(1);
    expect(events[0]?.fields).toMatchObject({
      hadQuery: false,
      queryDropped: false,
      newWords: 0,
      withNames: false,
      cardsFound: 2,
      cardsKept: 2,
      candidates: 2,
      onlySource: 'none',
    });
    expect(String(events[0]?.fields['request'])).toHaveLength(12);
  });

  test('чужие слова query отброшены: bool и число новых слов, слов нет', async () => {
    const events = await run(SECRET_QUERY);
    expect(events).toHaveLength(1);
    expect(events[0]?.fields).toMatchObject({ hadQuery: true, queryDropped: true });
    expect(Number(events[0]?.fields['newWords'])).toBeGreaterThan(0);
    expect(JSON.stringify(events)).not.toContain('секретное');
    expect(JSON.stringify(events)).not.toContain(REQUEST_ID);
  });

  test('слова сказал сотрудник: query принят, withNames=true', async () => {
    const events = await run(SECRET_QUERY, SECRET_QUERY);
    expect(events[0]?.fields).toMatchObject({
      hadQuery: true,
      queryDropped: false,
      withNames: true,
    });
  });
});
