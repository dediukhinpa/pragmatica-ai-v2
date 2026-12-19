import { describe, expect, test } from 'bun:test';
import { knowledgeSearch } from '../../src/agents/order-calc/search-sources';
import type { PurchaseRequest } from '../../src/kit/domain/models';
import type { RequestCriteria } from '../../src/kit/domain/models';
import { CTX } from '../agents/support';
import { ORDER_REQUEST, REQUEST_ID, buildOrderDeps } from '../agents/order-support';

/**
 * Жалобы 1 и 2 (18.12): цвет, объём и бюджет из запроса сотрудника - приоритет и фильтр, а не
 * мягкая метка. Прежде «10 самых дешёвых» ставили выше строки с чужим цветом и объёмом.
 * Товары и поставщики синтетические.
 */
const DATE = '2026-12-01T00:00:00.000Z';

async function run(criteria: RequestCriteria | undefined, rows: Array<[string, string, number]>) {
  const request: PurchaseRequest = {
    ...ORDER_REQUEST,
    items: [
      { name: 'термокружка', unit: 'шт', ...(criteria === undefined ? {} : { criteria }) },
    ],
  };
  const deps = await buildOrderDeps({ request });
  for (const [supplierId, productName, price] of rows) {
    await deps.suppliers.upsert({ id: supplierId, name: `Поставщик ${supplierId}` });
    await deps.prices.saveImport(
      supplierId,
      [{ supplierId, productName, price, currency: 'RUB', date: DATE }],
      `seed-${supplierId}`,
    );
  }
  let order: string[] = [];
  const reasons = new Map<string, string | undefined>();
  await knowledgeSearch.run({ requestId: REQUEST_ID }, deps, CTX, {
    capture: (result) => {
      order = result.candidates.map((c) => c.supplierId ?? c.name);
      for (const c of result.candidates) {
        reasons.set(c.supplierId ?? c.name, c.prices?.[0]?.gradeReason);
      }
    },
  });
  return { order, reasons };
}

const ROWS: Array<[string, string, number]> = [
  ['cheap-other', 'Термокружка 600 мл синяя', 200],
  ['cheap-unknown', 'Термокружка', 300],
  ['exact', 'Термокружка 0,7 л чёрная', 800],
  ['over', 'Термокружка 0,7 л чёрная премиум', 1500],
];
const CRITERIA: RequestCriteria = { colors: ['чёрный'], volumesMl: [700], maxPrice: 900 };

describe('критерии сотрудника в отборе строк прайса', () => {
  test('подтверждённая строка выше более дешёвых с чужим или неназванным признаком', async () => {
    const { order } = await run(CRITERIA, ROWS);
    expect(order.indexOf('exact')).toBe(0);
    expect(order).toContain('cheap-unknown');
  });

  test('дороже бюджета - поставщик по этой строке не берётся', async () => {
    const { order } = await run(CRITERIA, ROWS);
    expect(order).not.toContain('over');
  });

  test('без критериев порядок прежний: дешевле выше', async () => {
    const { order } = await run(undefined, ROWS);
    expect(order.indexOf('cheap-other')).toBeLessThan(order.indexOf('exact'));
    expect(order).toContain('over');
  });

  test('другая категория и признаки: бутылка, красная, 500 мл', async () => {
    const rows: Array<[string, string, number]> = [
      ['a', 'Термокружка 300 мл зелёная', 100],
      ['b', 'Термокружка 500 мл красная', 400],
    ];
    const { order } = await run({ colors: ['красный'], volumesMl: [500] }, rows);
    expect(order[0]).toBe('b');
  });
});
