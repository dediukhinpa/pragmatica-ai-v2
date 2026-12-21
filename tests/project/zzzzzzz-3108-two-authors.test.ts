import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createToolContext } from '@business-ai/core';
import type { ChatEvent } from '@business-ai/core';
import type { ChatIncomingServices } from '@business-ai/core/compose';
import { ORDER_CALC_AGENT_ID } from '../../src/agents/order-calc';
import { saveIntakeRequest } from '../../src/agents/order-calc/save-intake-request';
import { projectOnIncoming } from '../../src/chat-hooks';
import { clearPragmatikaRuntime, setPragmatikaRuntime } from '../../src/runtime';
import type { PragmatikaRuntime } from '../../src/runtime';
import { buildOrderDeps, type OrderTestDeps } from '../agents/order-support';
import { messageEvent } from './chat-support';

/**
 * .82 R37 (поток 1): в общем чате критерии двух авторов не смешиваются. А просит зелёные ручки,
 * Б - красные ручки до 80 и блокноты: заявка А берёт слова А, заявка Б - слова Б. Синтетика.
 */
const THREAD = 'order/shared';
const AUTHOR_A = 'user-a';
const AUTHOR_B = 'user-b';
let deps: OrderTestDeps;

async function say(userId: string, text: string): Promise<void> {
  const services: ChatIncomingServices = {
    state: deps.state,
    agentId: ORDER_CALC_AGENT_ID,
    log: () => undefined,
  };
  await projectOnIncoming(
    messageEvent(text, { threadId: THREAD, userId }) as Extract<ChatEvent, { kind: 'message' }>,
    services,
  );
}

function requestIdOf(request: { id: string }): string {
  return request.id;
}

async function save(userId: string, names: string[]) {
  const ctx = createToolContext({
    threadId: THREAD,
    agentId: 'test-agent',
    operationId: `op-${userId}`,
    initiator: { kind: 'user', userId },
  });
  const saved = await saveIntakeRequest.execute(
    { source: 'text', items: names.map((name) => ({ name })) } as never,
    deps,
    ctx,
  );
  return (await deps.requests.get(saved.requestId))!;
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

describe('два автора в одном треде', () => {
  test('один товар у обоих: критерии каждого остаются при нём', async () => {
    await say(AUTHOR_A, 'нужны ручки зелёные');
    await say(AUTHOR_B, 'нужны ручки красные до 80 рублей');
    const requestA = await save(AUTHOR_A, ['ручки']);
    const criteriaA = requestA.items[0]?.criteria;
    expect(criteriaA?.colors).toEqual(['зелёный']);
    expect(criteriaA?.maxPrice).toBeUndefined();
    const requestB = await save(AUTHOR_B, ['ручки']);
    expect(requestB.items[0]?.criteria?.colors).toEqual(['красный']);
    expect(requestB.items[0]?.criteria?.maxPrice).toBe(80);
  });

  test('разные товары: бюджет Б не попадает в заявку А', async () => {
    await say(AUTHOR_A, 'нужны ручки зелёные');
    await say(AUTHOR_B, 'нужны блокноты до 100 рублей');
    const requestA = await save(AUTHOR_A, ['ручки']);
    expect(requestA.items[0]?.criteria?.colors).toEqual(['зелёный']);
    expect(requestA.items[0]?.criteria?.maxPrice).toBeUndefined();
  });

  // R37 (.82, хвост ревью 2): прежнее ожидание «автор без своих слов берёт слова треда»
  // закрепляло смешение: заявка user-c брала «красные» автора Б. Слова одного автора не
  // подтверждают критерии другого, поэтому у автора без своих слов критерия нет.
  test('автор без своих слов, в треде чужие слова: чужие критерии не берутся', async () => {
    await say(AUTHOR_B, 'нужны ручки красные до 80 рублей');
    const request = await save('user-c', ['ручки']);
    expect(request.items[0]?.criteria?.colors).toBeUndefined();
    expect(request.items[0]?.criteria?.maxPrice).toBeUndefined();
  });

  test('тред с единственным автором: слова берутся, как раньше', async () => {
    await say(AUTHOR_B, 'нужны ручки красные');
    const request = await save(AUTHOR_B, ['ручки']);
    expect(request.items[0]?.criteria?.colors).toEqual(['красный']);
  });
});

describe('уточнение идёт в заявку своего автора', () => {
  test('А сделал заявку, потом Б; «нет, до 800» от А уходит в заявку А, не Б', async () => {
    const { loadClarifications } = await import(
      '../../src/agents/order-calc/request-clarifications'
    );
    await say(AUTHOR_A, 'нужны ручки зелёные');
    const requestA = await save(AUTHOR_A, ['ручки']);
    await say(AUTHOR_B, 'нужны блокноты в клетку');
    const requestB = await save(AUTHOR_B, ['блокноты']);
    await say(AUTHOR_A, 'нет, до 800');
    const forA = await loadClarifications(deps, requestIdOf(requestA));
    const forB = await loadClarifications(deps, requestIdOf(requestB));
    expect(forA.join(' ')).toContain('до 800');
    expect(forB.join(' ')).not.toContain('800');
  });

  // R37 (.82, ревью 2): прежнее ожидание «у автора своей заявки нет: уточнение идёт в активную
  // общую» закрепляло смешение: «до 800» автора Б попадало в заявку автора А. Критерии двух
  // авторов не смешиваются, поэтому слова автора без своей заявки чужую заявку не меняют.
  test('у автора своей заявки нет: слова не вписываются в чужую заявку', async () => {
    const { loadClarifications } = await import(
      '../../src/agents/order-calc/request-clarifications'
    );
    await say(AUTHOR_A, 'нужны ручки зелёные');
    const requestA = await save(AUTHOR_A, ['ручки']);
    await say(AUTHOR_B, 'нужны блокноты в клетку');
    await say(AUTHOR_B, 'до 800');
    const forA = await loadClarifications(deps, requestIdOf(requestA));
    expect(forA.join(' ')).not.toContain('800');
    const savedA = await deps.requests.get(requestIdOf(requestA));
    expect(savedA?.items[0]?.criteria?.colors).toEqual(['зелёный']);
    expect(savedA?.items[0]?.criteria?.maxPrice).toBeUndefined();
  });

  test('личный чат: уточнение идёт в свою активную заявку, как раньше', async () => {
    const { loadClarifications } = await import(
      '../../src/agents/order-calc/request-clarifications'
    );
    await say(AUTHOR_A, 'нужны ручки зелёные');
    const requestA = await save(AUTHOR_A, ['ручки']);
    await say(AUTHOR_A, 'до 800');
    const forA = await loadClarifications(deps, requestIdOf(requestA));
    expect(forA.join(' ')).toContain('до 800');
  });
});

describe('личный чат: возврат к прежней заявке и отложенная заявка', () => {
  async function clarificationsOf(request: { id: string }): Promise<string> {
    const { loadClarifications } = await import(
      '../../src/agents/order-calc/request-clarifications'
    );
    return (await loadClarifications(deps, request.id)).join(' ');
  }

  test('вернулся к первой заявке: «нет, до 800» идёт в первую, не во вторую', async () => {
    await say(AUTHOR_A, 'нужны ручки зелёные');
    const first = await save(AUTHOR_A, ['ручки']);
    await say(AUTHOR_A, 'нужны блокноты в клетку');
    const second = await save(AUTHOR_A, ['блокноты']);
    await say(AUTHOR_A, 'вернёмся к ручкам');
    await say(AUTHOR_A, 'нет, до 800');
    expect(await clarificationsOf(first)).toContain('до 800');
    expect(await clarificationsOf(second)).not.toContain('800');
  });

  test('отложенная заявка не получает уточнений через запись автора', async () => {
    await say(AUTHOR_A, 'нужны ручки зелёные');
    const first = await save(AUTHOR_A, ['ручки']);
    await say(AUTHOR_A, 'нужны блокноты в клетку');
    await say(AUTHOR_A, 'до 800');
    expect(await clarificationsOf(first)).not.toContain('800');
  });
});
