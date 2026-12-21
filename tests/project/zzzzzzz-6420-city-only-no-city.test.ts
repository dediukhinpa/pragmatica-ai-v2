import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createToolContext } from '@business-ai/core';
import type { ChatEvent } from '@business-ai/core';
import type { ChatIncomingServices } from '@business-ai/core/compose';
import { ORDER_CALC_AGENT_ID } from '../../src/agents/order-calc';
import { withClarifiedCriteria } from '../../src/agents/order-calc/request-criteria-update';
import { saveIntakeRequest } from '../../src/agents/order-calc/save-intake-request';
import { projectOnIncoming } from '../../src/chat-hooks';
import { setIncomingReader, type IncomingReader } from '../../src/incoming-reading-model';
import { clearPragmatikaRuntime, setPragmatikaRuntime } from '../../src/runtime';
import type { PragmatikaRuntime } from '../../src/runtime';
import { MAIL_OWNER, buildOrderDeps, type OrderTestDeps } from '../agents/order-support';
import { messageEvent } from './chat-support';

/**
 * .83, дефект 5 ревью 2: «другие города не показывай» без города в реплике, а город уже назван
 * в первой просьбе. Отказ от других мест не должен теряться между чтением и критериями.
 * Через настоящий вход `projectOnIncoming`; модель - записанный ответ. Синтетика.
 */
const THREAD = 'order/83-c-city';
const ctx = createToolContext({
  threadId: THREAD,
  agentId: 'order-calc',
  operationId: 'op-c-city',
  initiator: { kind: 'user', userId: MAIL_OWNER },
  turnNumber: 1,
});
let deps: OrderTestDeps;
let next: Record<string, unknown> | null = null;
const reader: IncomingReader = { read: async () => next };

const answer = (patch: Record<string, unknown>): Record<string, unknown> => ({
  link: 'clarify',
  product: null,
  returnTo: null,
  maker: 'none',
  modes: {},
  city: null,
  excludedCities: [],
  budget: null,
  budgetBasis: null,
  quantity: null,
  ...patch,
});

async function say(text: string, reading: Record<string, unknown>): Promise<void> {
  next = reading;
  setIncomingReader(reader);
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

async function criteriaAfter(refusal: string): Promise<Record<string, unknown> | undefined> {
  await say(
    'нужны кружки белые в Казани',
    answer({ link: 'new', product: 'кружки' }),
  );
  const saved = await saveIntakeRequest.execute(
    { source: 'text', items: [{ name: 'кружки' }] } as never,
    deps,
    ctx,
  );
  await say(refusal, answer({ modes: { cityOnly: 'on' } }));
  const request = await deps.requests.get(saved.requestId);
  if (request === null) throw new Error('заявки нет');
  const updated = await withClarifiedCriteria(deps, request);
  return updated.items[0]?.criteria as Record<string, unknown> | undefined;
}

beforeEach(async () => {
  deps = await buildOrderDeps({ request: null });
  setPragmatikaRuntime({
    clock: deps.clock,
    state: deps.state,
    orderCalc: deps,
  } as unknown as PragmatikaRuntime);
});
afterEach(() => {
  setIncomingReader(undefined);
  clearPragmatikaRuntime();
});

describe('cityOnly без города в реплике, город назван в первой просьбе', () => {
  for (const phrase of [
    'другие города не показывай',
    'из других регионов не предлагай',
    'остальные области не интересуют',
    'чужих городов нам не надо',
  ]) {
    test(`«${phrase}»: город остаётся и стоит cityOnly`, async () => {
      const criteria = await criteriaAfter(phrase);
      expect(criteria?.['city']).toBe('Казань');
      expect(criteria?.['cityOnly']).toBe(true);
    });
  }
});
