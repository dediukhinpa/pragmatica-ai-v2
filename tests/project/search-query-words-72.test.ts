import { describe, expect, test } from 'bun:test';
import { knowledgeSearch } from '../../src/agents/order-calc/search-sources';
import { noteReplyWords } from '../../src/reply-grounding';
import type { PurchaseRequest } from '../../src/kit/domain/models';
import type { SupplierCard } from '../../src/kit/domain/supplier-card';
import { CTX } from '../agents/support';
import { ORDER_REQUEST, REQUEST_ID, buildOrderDeps } from '../agents/order-support';

/**
 * Жалоба 10 (.72): у двух сотрудников на один дословный запрос разный состав. Свой query модели
 * из слов, которые уже есть в позиции («вязаные»), раньше подменял названия позиций и
 * расширял набор. Теперь первый поиск идёт только по названиям; query учитывается, когда его
 * новые слова сказал сам сотрудник. Данные выдуманные.
 */

const ASK =
  'собери шорт-лист на поставщиков вязаных индивидуальных изделий из базы , которые делают ' +
  'изделия индивидуальные под заказ. корпоративные, с логотипом';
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
  ['k1', 'Вязальня Север', ['вязаные изделия', 'шапки вязаные']],
  ['k2', 'Спицы и Нить', ['вязаные изделия под заказ', 'шарфы']],
  ['k3', 'Клубок', ['вязание', 'вязаные игрушки']],
  ['k4', 'Тёплый Дом', ['трикотаж', 'носки вязаные']],
  ['k5', 'Корпоратив Вяз', ['корпоративные подарки', 'вязаные изделия с логотипом']],
  ['k6', 'Шерстяной Двор', ['изделия из шерсти', 'варежки вязаные']],
  ['k7', 'Мастерская Лана', ['индивидуальные вязаные изделия', 'пледы вязаные']],
  ['k8', 'Сувенир Плюс', ['сувениры', 'кружки']],
  ['k9', 'Нитка', ['трикотажные изделия', 'вязаные шапки с логотипом']],
  ['k10', 'Пряжа', ['пряжа', 'вязаные аксессуары']],
];

async function search(reply: string, query?: string, itemName = 'вязаные индивидуальные изделия') {
  const request: PurchaseRequest = {
    ...ORDER_REQUEST,
    items: [{ name: itemName, quantity: 1, unit: 'шт' }],
  };
  const deps = await buildOrderDeps({ request });
  for (const [id, name, cats] of CARDS) await deps.suppliers.saveCard(card(id, name, cats));
  const events: string[] = [];
  deps.log = (event, fields) => events.push(`${event} ${JSON.stringify(fields ?? {})}`);
  await noteReplyWords(deps.state, THREAD, reply, deps.clock.now());
  let ids: string[] = [];
  await knowledgeSearch.run(
    { requestId: REQUEST_ID, ...(query === undefined ? {} : { query }) },
    deps,
    CTX,
    {
      capture: (result) => {
        ids = result.candidates.map((c) => c.supplierId ?? c.name).sort();
      },
    },
  );
  return { ids, events };
}

describe('состав кандидатов не зависит от query модели', () => {
  test('дословный запрос двух сотрудников и три разных query модели: один состав', async () => {
    const base = await search(ASK);
    expect(base.ids.length).toBeGreaterThan(0);
    for (const query of ['вязаные', 'вязаные изделия', 'индивидуальные вязаные']) {
      const other = await search(ASK, query);
      expect(other.ids).toEqual(base.ids);
      expect(other.events.some((e) => e.startsWith('search_query_ignored'))).toBe(true);
      // В журнал только счётчик, текста запроса нет.
      expect(other.events.join('|')).not.toContain(query);
    }
  });

  test('query с новым словом, которого сотрудник не писал, игнорируется', async () => {
    const base = await search(ASK);
    const other = await search(ASK, 'вязаные игрушки');
    expect(other.ids).toEqual(base.ids);
  });

  test('уточнение сотрудника с новым словом меняет поиск: названия плюс query', async () => {
    const clarified = await search('нужны ещё вязаные игрушки тоже', 'вязаные игрушки');
    const base = await search(ASK);
    expect(clarified.ids).toContain('k3');
    for (const id of base.ids) expect(clarified.ids).toContain(id);
    expect(clarified.ids.length).toBeGreaterThan(base.ids.length);
  });

  test('«ещё»: повторный поиск без query даёт тот же состав из названий', async () => {
    const first = await search(ASK);
    const again = await search('найди ещё');
    expect(again.ids).toEqual(first.ids);
  });

  test('набор из названий не меньше прежнего на имеющихся примерах', async () => {
    for (const name of ['вязаные изделия', 'индивидуальные вязаные изделия']) {
      const out = await search(ASK, undefined, name);
      expect(out.ids).toEqual(expect.arrayContaining(['k1', 'k2', 'k7']));
    }
  });
});
