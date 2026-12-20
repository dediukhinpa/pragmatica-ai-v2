import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createToolContext } from '@business-ai/core';
import type { ChatEvent } from '@business-ai/core';
import type { ChatIncomingServices } from '@business-ai/core/compose';
import { ORDER_CALC_AGENT_ID } from '../../src/agents/order-calc';
import { withClarifiedCriteria } from '../../src/agents/order-calc/request-criteria-update';
import { saveIntakeRequest } from '../../src/agents/order-calc/save-intake-request';
import { projectOnIncoming } from '../../src/chat-hooks';
import { clearPragmatikaRuntime, setPragmatikaRuntime } from '../../src/runtime';
import type { PragmatikaRuntime } from '../../src/runtime';
import { buildOrderDeps, type OrderTestDeps } from '../agents/order-support';
import { messageEvent } from './chat-support';

/**
 * .82 R3, R4 (поток 1): признаки прошлой заявки не переходят в новую, критерии верны и после
 * уточнения; сценарии S2-S5 через вход чата, один тред подряд. Синтетика.
 */
const THREAD = 'order/8';
const ctx = createToolContext({ threadId: THREAD, agentId: 'test-agent', operationId: 'op-3105' });
let deps: OrderTestDeps;

async function say(text: string): Promise<void> {
  const services: ChatIncomingServices = {
    state: deps.state,
    agentId: ORDER_CALC_AGENT_ID,
    log: () => undefined,
  };
  await projectOnIncoming(
    messageEvent(text, { threadId: THREAD }) as Extract<ChatEvent, { kind: 'message' }>,
    services,
  );
}

async function save(items: Array<Record<string, unknown>>, extra: Record<string, unknown> = {}) {
  const saved = await saveIntakeRequest.execute(
    { source: 'text', items, ...extra } as never,
    deps,
    ctx,
  );
  return saved.requestId;
}

async function clarified(requestId: string) {
  return withClarifiedCriteria(deps, (await deps.requests.get(requestId))!);
}

beforeEach(async () => {
  deps = await buildOrderDeps({ request: null });
  setPragmatikaRuntime({
    clock: deps.clock,
    state: deps.state,
    orderCalc: deps,
  } as unknown as PragmatikaRuntime);
});
afterEach(() => clearPragmatikaRuntime());

describe('R3: три шага D1 и режимы поиска не переходят в новую заявку', () => {
  test('шаг 1-3: изготовитель свечей, готовые чашки, шапки, ежедневник', async () => {
    await say('кто производит свечи в казани');
    const candles = await save([{ name: 'свечи' }]);
    await say('нужны готовые чашки в наличии');
    const cups = await save([{ name: 'кружка керамическая' }]);
    await say('кто в омске шьёт шапки');
    await save([{ name: 'шапки' }]);
    await say('теперь нужен ежедневник синий до 500 руб');
    const diary = await save([{ name: 'органайзер датированный' }]);
    expect((await deps.requests.get(candles))?.items[0]?.makerAsk).toBe(true);
    expect((await deps.requests.get(cups))?.items[0]?.makerAsk).toBeUndefined();
    expect((await deps.requests.get(diary))?.items[0]?.makerAsk).toBeUndefined();
    expect((await deps.requests.get(diary))?.items[0]?.criteria?.city).toBeUndefined();
  });

  test('«только этот город» и «только интернет» не переходят в следующую заявку', async () => {
    await say('найди кто в екатеринбурге делает подвесы');
    const first = await save([{ name: 'подвесы' }]);
    await say('другие регионы не нужны');
    await say('ищи через интернет');
    expect((await clarified(first)).items[0]?.criteria?.cityOnly).toBe(true);
    await say('теперь нужны кружки в казани');
    const next = await save([{ name: 'кружка' }]);
    const criteria = (await clarified(next)).items[0]?.criteria;
    expect(criteria?.cityOnly).toBeUndefined();
    expect(criteria?.webOnly).toBeUndefined();
    expect(criteria?.city).toBe('Казань');
  });
});

describe('R4: S2-S5 одним тредом через вход чата', () => {
  test('S2 термокружки: цвет и объём', async () => {
    await say('Найти металлические термокружки черного цвета емкостью 0,7л');
    const id = await save([{ name: 'термокружка металлическая' }]);
    expect((await deps.requests.get(id))?.items[0]?.criteria).toEqual({
      colors: ['чёрный'],
      volumesMl: [700],
    });
  });

  test('S3 ежедневник: бюджет и уточнение «нет, до 800» кодом, без записи моделью', async () => {
    await say('нужен ежедневник с обложкой синего цвета по цене не дороже 550руб\\шт');
    const id = await save([{ name: 'ежедневник' }]);
    expect((await clarified(id)).items[0]?.criteria).toEqual({ colors: ['синий'], maxPrice: 550 });
    await say('нет, до 800');
    expect((await clarified(id)).items[0]?.criteria).toEqual({ colors: ['синий'], maxPrice: 800 });
  });

  test('S4 гравировка в Челябинске: город есть, просьбы изготовителя нет', async () => {
    await say('где сделать лазерную гравирвку на металле в Челябинске?');
    const id = await save([{ name: 'лазерная гравировка на металле' }]);
    const item = (await deps.requests.get(id))?.items[0];
    expect(item?.criteria?.city).toBe('Челябинск');
    expect(item?.makerAsk).toBeUndefined();
  });

  test('S5 готовые кружки в Москве: прошлые признаки не перешли', async () => {
    await say('где сделать лазерную гравирвку на металле в Челябинске?');
    await save([{ name: 'лазерная гравировка на металле' }]);
    await say('Найти металлические термокружки черного цвета емкостью 0,7л');
    await save([{ name: 'термокружка металлическая' }]);
    await say('нужны готовые кружки в наличии в Москве');
    const id = await save([{ name: 'кружка' }]);
    const item = (await deps.requests.get(id))?.items[0];
    expect(item?.criteria).toEqual({ city: 'Москва' });
    expect(item?.makerAsk).toBeUndefined();
  });

  test('голый бюджет при нескольких позициях: меняется позиция с бюджетом', async () => {
    await say('нужны ежедневники синие не дороже 550 руб и ручки');
    const id = await save([{ name: 'ежедневник' }, { name: 'ручка' }]);
    await say('нет, до 800');
    const items = (await clarified(id)).items;
    expect(items[0]?.criteria?.maxPrice).toBe(800);
    expect(items[1]?.criteria?.maxPrice).toBeUndefined();
  });

  test('голый бюджет: у нескольких позиций бюджеты - называется позиция', async () => {
    await say('нужны ежедневники не дороже 550 руб и ручки не дороже 50 руб');
    const id = await save([{ name: 'ежедневник' }, { name: 'ручка' }]);
    // Реплика называет товар: уточнение к заявке сохраняет модель (comment), как на бою.
    await say('ручки до 80');
    await saveIntakeRequest.execute(
      { source: 'text', requestId: id, comment: 'ручки до 80' } as never,
      deps,
      ctx,
    );
    const items = (await clarified(id)).items;
    expect(items[0]?.criteria?.maxPrice).toBe(550);
    expect(items[1]?.criteria?.maxPrice).toBe(80);
  });
});
