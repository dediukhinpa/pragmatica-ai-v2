import { beforeEach, describe, expect, test } from 'bun:test';
import { createToolContext } from '@business-ai/core';
import { noteEmployeeMessage } from '../../src/agents/documents/employee-messages';
import { saveIntakeRequest } from '../../src/agents/order-calc/save-intake-request';
import { decideRequestSupplyKind } from '../../src/kit/domain/request-supply-kind';
import { buildOrderDeps, type OrderTestDeps } from '../agents/order-support';

/**
 * Жалобы 1 и 2 (18.12): модель дописывала в требования «изготовление под заказ, нанесение
 * логотипа, stock и contract», теряла цвет и бюджет и ставила количество 1. Код оставляет
 * признаки вида только из слов сотрудника и сам берёт критерии из его сообщения. Синтетика.
 */
const THREAD = 'bot/staff-a';
const ctx = createToolContext({ threadId: THREAD, agentId: 'test-agent', operationId: 'op-a' });
let deps: OrderTestDeps;

beforeEach(async () => {
  deps = await buildOrderDeps({ request: null });
});

async function intake(employee: string, items: Array<Record<string, unknown>>) {
  await noteEmployeeMessage(deps.state, THREAD, employee);
  const saved = await saveIntakeRequest.execute(
    { source: 'text', items } as never,
    deps,
    ctx,
  );
  const request = await deps.requests.get(saved.requestId);
  return request?.items ?? [];
}

describe('выдуманные признаки вида убираются', () => {
  test('термокружки: «под заказ», «нанесение логотипа», «stock и contract» не остаются', async () => {
    const items = await intake('Найти металлические термокружки черного цвета емкостью 0,7л', [
      {
        name: 'термокружка металлическая',
        requirements:
          'чёрный цвет, ёмкость 0,7 л. Готовая продукция или изготовление под заказ ' +
          'с возможностью персонализации (нанесение логотипа). stock и contract',
      },
    ]);
    const text = `${items[0]?.name} ${items[0]?.requirements ?? ''}`;
    expect(text).not.toMatch(/заказ|нанесени|логотип|stock|contract/iu);
    expect(text).toContain('чёрный цвет');
    const decision = decideRequestSupplyKind({ products: [items[0]?.name ?? ''], details: [items[0]?.requirements ?? ''] });
    expect(decision.kind).toBe('stock');
  });

  test('другая категория: сотрудник сам просит нанесение - признак остаётся', async () => {
    const items = await intake('нужны блокноты с нанесением логотипа, 200 шт', [
      { name: 'блокнот', requirements: 'нанесение логотипа' },
    ]);
    expect(items[0]?.requirements).toContain('нанесение');
  });
});

describe('критерии из слов сотрудника', () => {
  test('ежедневник: синий и бюджет 550 попадают в заявку, даже если модель их потеряла', async () => {
    const items = await intake('нужен ежедневник с обложкой синего цвета по цене не дороже 550руб\\шт', [
      { name: 'ежедневник', quantity: 1 },
    ]);
    expect(items[0]?.criteria).toEqual({ colors: ['синий'], maxPrice: 550 });
  });

  test('гравировка в городе: город попадает в критерии', async () => {
    const items = await intake('где сделать лазерную гравировку на металле в Челябинске?', [
      { name: 'лазерная гравировка на металле' },
    ]);
    expect(items[0]?.criteria?.city).toBe('Челябинск');
  });

  test('сообщение без критериев - поля criteria нет', async () => {
    const items = await intake('нужны кружки керамические', [{ name: 'кружка керамическая' }]);
    expect(items[0]?.criteria).toBeUndefined();
  });
});
