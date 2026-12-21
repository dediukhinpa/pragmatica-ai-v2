import { describe, expect, test } from 'bun:test';

import { planRetryWebQueries } from '../../src/agents/order-calc/web-enrichment';
import { MemoryWebQueryPlanner } from '../../src/kit/adapters/memory/web-candidate-model';
import type { PurchaseRequest } from '../../src/kit/domain/models';
import { ORDER_REQUEST, buildOrderDeps } from '../agents/order-support';

/** R7 (.82): повтор поиска другими словами, когда все сайты отвергнуты. Данные выдуманные. */

const requestFor = (
  name: string,
  extra: Partial<PurchaseRequest['items'][number]> = {},
): PurchaseRequest => ({
  ...ORDER_REQUEST,
  items: [{ ...(ORDER_REQUEST.items[0] as PurchaseRequest['items'][number]), name, ...extra }],
});

async function retry(request: PurchaseRequest, used: string[], answer: () => unknown) {
  const deps = await buildOrderDeps();
  const planner = new MemoryWebQueryPlanner(answer);
  deps.webQueryPlanner = planner;
  const queries = await planRetryWebQueries(deps, request, used, undefined);
  return { queries, seen: planner.seen };
}

describe('planRetryWebQueries', () => {
  for (const [word, used, again, fresh] of [
    ['обвесы', ['обвесы оптом сувенирная продукция'], 'Обвесы   оптом', 'подвески для брелоков'],
    ['шильды', ['шильды оптом'], 'ШИЛЬДЫ оптом.', 'таблички шильдики на заказ'],
    ['ленты', ['ленты для бейджей'], 'ленты для бейджей', 'ланьярды с логотипом'],
  ] as const) {
    test(`«${word}»: повтор запроса отбрасывается, новые слова остаются`, async () => {
      const { queries, seen } = await retry(requestFor(word), [...used], () => [again, fresh]);
      expect(queries?.every((query) => !query.toLowerCase().startsWith(again.toLowerCase()))).toBe(
        true,
      );
      expect(queries?.[0]).toContain(fresh);
      // Модель знает, что уже искали.
      expect(seen[0]?.avoid).toEqual([...used]);
    });
  }

  test('модель дала только прежние запросы: null, повтора не будет', async () => {
    const { queries } = await retry(requestFor('обвесы'), ['обвесы оптом'], () => ['обвесы оптом']);
    expect(queries).toBeNull();
  });

  test('небезопасные запросы отбрасываются той же проверкой', async () => {
    const { queries } = await retry(requestFor('обвесы'), [], () => ['звони +7 999 000-11-22']);
    expect(queries).toBeNull();
  });

  test('просьба изготовителя и город попадают в запрос модели и в запросы', async () => {
    const request = requestFor('шоперы', {
      makerAsk: true,
      criteria: { city: 'Екатеринбург', webOnly: true },
    });
    const { queries, seen } = await retry(request, [], () => ['пошив сумок на заказ']);
    expect(seen[0]?.makerAsk).toBe(true);
    expect(queries?.[0]).toContain('Екатеринбург');
  });

  test('запросов немного: не больше двух', async () => {
    const answer = (): string[] => ['а1 значки', 'б2 значки', 'в3 значки'];
    const { queries } = await retry(requestFor('пины'), [], answer);
    expect(queries).toHaveLength(2);
  });

  test('нет планировщика: null', async () => {
    const deps = await buildOrderDeps();
    deps.webQueryPlanner = undefined;
    expect(await planRetryWebQueries(deps, requestFor('пины'), [], undefined)).toBeNull();
  });
});
