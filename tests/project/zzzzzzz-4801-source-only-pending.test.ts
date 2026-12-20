import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createToolContext } from '@business-ai/core';
import type { ChatEvent } from '@business-ai/core';
import type { ChatIncomingServices } from '@business-ai/core/compose';
import { ORDER_CALC_AGENT_ID } from '../../src/agents/order-calc';
import { saveIntakeRequest } from '../../src/agents/order-calc/save-intake-request';
import { projectOnIncoming } from '../../src/chat-hooks';
import { clearPragmatikaRuntime, setPragmatikaRuntime } from '../../src/runtime';
import type { PragmatikaRuntime } from '../../src/runtime';
import { freshPending } from '../../src/search-mode-intent';
import { MAIL_OWNER, buildOrderDeps, type OrderTestDeps } from '../agents/order-support';
import { messageEvent } from './chat-support';
import { resetAssemblyGuards } from './guards-reset';

// Охраны сборки глобальны на весь процесс: после файла возвращаем исходное состояние.
afterAll(resetAssemblyGuards);

/** S6.5: реплика только про источник помечается `sourceOnly`; условия меняет - без метки. */
const THREAD = 'order/s65';
const ctx = createToolContext({
  threadId: THREAD,
  agentId: 'order-calc',
  operationId: 'op-s65',
  initiator: { kind: 'user', userId: MAIL_OWNER },
  turnNumber: 1,
});
let deps: OrderTestDeps;

async function say(text: string): Promise<void> {
  const services: ChatIncomingServices = {
    state: deps.state,
    agentId: ORDER_CALC_AGENT_ID,
    log: () => undefined,
  };
  await projectOnIncoming(
    messageEvent(text, { threadId: THREAD, userId: MAIL_OWNER }) as Extract<
      ChatEvent,
      { kind: 'message' }
    >,
    services,
  );
}

beforeEach(async () => {
  deps = await buildOrderDeps({ request: null });
  setPragmatikaRuntime({
    clock: deps.clock,
    state: deps.state,
    orderCalc: deps,
  } as unknown as PragmatikaRuntime);
  await say('найди поставщика календарей с объемными шапками');
  await saveIntakeRequest.execute(
    { source: 'text', items: [{ name: 'календари с объемными шапками' }] } as never,
    deps,
    ctx,
  );
});
afterEach(() => clearPragmatikaRuntime());

describe('метка sourceOnly в записи уточнения', () => {
  test('«давай начнем с 1С» - только источник', async () => {
    await say('давай начнем с 1С');
    const pending = await freshPending(deps.state, THREAD, deps.clock.now());
    expect(pending?.kind).toBe('base');
    expect(pending?.sourceOnly).toBe(true);
  });

  test('«в базе, только красные» - условия меняются, метки нет', async () => {
    await say('ищи в нашей базе, только красные');
    const pending = await freshPending(deps.state, THREAD, deps.clock.now());
    expect(pending?.sourceOnly).toBeUndefined();
  });
});
