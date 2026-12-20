import { beforeEach, describe, expect, test } from 'bun:test';
import { createToolContext } from '@business-ai/core';
import type { ChatEvent } from '@business-ai/core';
import type { ChatIncomingServices } from '@business-ai/core/compose';
import { ORDER_CALC_AGENT_ID } from '../../src/agents/order-calc';
import { saveIntakeRequest } from '../../src/agents/order-calc/save-intake-request';
import { projectOnIncoming } from '../../src/chat-hooks';
import { currentRequestMessages } from '../../src/request-intake-grounding';
import { buildOrderDeps, type OrderTestDeps } from '../agents/order-support';
import { messageEvent } from './chat-support';

/**
 * .82, приёмка D1: запасное окно реплик не должно захватывать прошлую заявку, когда модель
 * переименовала товар. Синтетика.
 */
const THREAD = 'order/8';
const ctx = createToolContext({ threadId: THREAD, agentId: 'test-agent', operationId: 'op-1227' });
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

async function save(items: Array<Record<string, unknown>>) {
  const saved = await saveIntakeRequest.execute({ source: 'text', items } as never, deps, ctx);
  return (await deps.requests.get(saved.requestId)) ?? null;
}

beforeEach(async () => {
  deps = await buildOrderDeps({ request: null });
});

describe('окно реплик текущей заявки: запасной случай', () => {
  test('ни одна реплика не называет позицию: берётся только последняя содержательная', () => {
    const messages = ['кто производит свечи в казани', 'нужны готовые чашки в наличии'];
    expect(currentRequestMessages(messages, ['кружка керамическая'])).toEqual([
      'нужны готовые чашки в наличии',
    ]);
  });

  test('последняя реплика - уточнение без предмета: прежняя заявка в окне остаётся', () => {
    const messages = ['кто делает чашки', 'в екатеринбурге'];
    expect(currentRequestMessages(messages, ['кружка керамическая'])).toEqual(messages);
    const refine = ['нужны чашки до 900', 'нет, до 800'];
    expect(currentRequestMessages(refine, ['кружка керамическая'])).toEqual(refine);
  });
});

describe('признаки прошлой заявки не переходят в новую', () => {
  test('makerAsk и вид: свечи у изготовителя, затем готовые чашки', async () => {
    await say('кто производит свечи в казани');
    await save([{ name: 'свечи' }]);
    await say('нужны готовые чашки в наличии');
    const next = await save([{ name: 'кружка керамическая' }]);
    expect(next?.items[0]?.makerAsk).toBeUndefined();
  });

  test('город, бюджет, цвет и объём не переходят', async () => {
    await say('кто производит свечи красные 300 мл до 500 руб в казани');
    await save([{ name: 'свечи' }]);
    await say('нужны готовые чашки в наличии');
    const next = await save([{ name: 'кружка керамическая' }]);
    const criteria = next?.items[0]?.criteria;
    expect(criteria?.city).toBeUndefined();
    expect(criteria?.maxPrice).toBeUndefined();
    expect(criteria?.colors).toBeUndefined();
    expect(criteria?.volumesMl).toBeUndefined();
  });

  test('шапки: просьба прошлой заявки, потом ежедневник', async () => {
    await say('кто в омске шьёт шапки');
    await save([{ name: 'шапки' }]);
    await say('теперь нужен ежедневник синий до 500 руб');
    const next = await save([{ name: 'органайзер датированный' }]);
    expect(next?.items[0]?.makerAsk).toBeUndefined();
    expect(next?.items[0]?.criteria?.city).toBeUndefined();
  });

  test('уточнение к той же заявке с переименованным товаром сохраняет просьбу', async () => {
    await say('кто делает чашки керамические');
    await say('в екатеринбурге');
    const same = await save([{ name: 'кружка керамическая' }]);
    expect(same?.items[0]?.makerAsk).toBe(true);
  });
});
