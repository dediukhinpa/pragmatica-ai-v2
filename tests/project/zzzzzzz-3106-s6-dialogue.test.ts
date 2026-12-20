import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createToolContext } from '@business-ai/core';
import type { ChatEvent } from '@business-ai/core';
import type { ChatIncomingServices } from '@business-ai/core/compose';
import { ORDER_CALC_AGENT_ID } from '../../src/agents/order-calc';
import { loadClarifications } from '../../src/agents/order-calc/request-clarifications';
import { saveIntakeRequest } from '../../src/agents/order-calc/save-intake-request';
import { supplyTextOf } from '../../src/agents/order-calc/shortlist-profiles';
import { projectOnIncoming, projectStateBlock } from '../../src/chat-hooks';
import { decideRequestSupplyKind } from '../../src/kit/domain/request-supply-kind';
import { clearPragmatikaRuntime, setPragmatikaRuntime } from '../../src/runtime';
import type { PragmatikaRuntime } from '../../src/runtime';
import { loadBoard } from '../../src/task-switch-state';
import { buildOrderDeps, type OrderTestDeps } from '../agents/order-support';
import { messageEvent } from './chat-support';

/**
 * .82 R29, R30, R19 (поток 1): разговор S6 через вход чата. Уточнение вида («кто делает по
 * индивидуальному дизайну, а не продаёт готовые») не откладывает заявку и меняет вид на
 * изготовление; «в базе» и «в 1С» - подбор по текущей заявке из базы. Синтетика.
 */
const THREAD = 'order/1274';
const ctx = createToolContext({ threadId: THREAD, agentId: 'test-agent', operationId: 'op-3106' });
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

async function blockText(): Promise<string> {
  const blocks = await projectStateBlock(THREAD, ORDER_CALC_AGENT_ID);
  return [blocks ?? []].flat().map((block) => block.text).join('\n');
}

const STEP_1 = 'Найди поставщика календарей с объемными шапками';
const STEP_2 = 'Найди на диске К информацию с ценами на календарь с постером из объемного пластика';
const STEP_3 = 'ищем, кто делает по индивидуальному дизайну, а не продает готовые';
const STEP_4 =
  'В нашей базе, в 1 с, например, нет производителей (типографий), которые делают календари ' +
  'с топом из обхъемного пластика?';
const STEP_5 = 'давай начнем с 1С';

beforeEach(async () => {
  deps = await buildOrderDeps({ request: null });
  setPragmatikaRuntime({
    clock: deps.clock,
    state: deps.state,
    orderCalc: deps,
  } as unknown as PragmatikaRuntime);
});
afterEach(() => clearPragmatikaRuntime());

async function startRequest(): Promise<string> {
  await say(STEP_1);
  const saved = await saveIntakeRequest.execute(
    { source: 'text', items: [{ name: 'календарь с объемной шапкой' }] } as never,
    deps,
    ctx,
  );
  return saved.requestId;
}

describe('S6: вид изготовителя и поиск в базе', () => {
  test('шаг 3: заявка не откладывается, вид меняется на изготовление', async () => {
    const requestId = await startRequest();
    await say(STEP_2);
    await say(STEP_3);
    const board = (await loadBoard(deps.state, THREAD, deps.clock.now())).board;
    expect(board.parked).toEqual([]);
    const clarifications = await loadClarifications(deps, requestId);
    expect(clarifications).toContain(STEP_3);
    const request = await deps.requests.get(requestId);
    const decision = decideRequestSupplyKind(supplyTextOf(request, null, clarifications));
    expect(decision.kind).toBe('contract');
    expect(decision.basis).toBe('rule');
  });

  test('шаги 4 и 5: «в базе», «в 1С» - подбор из базы, одна фраза про 1С', async () => {
    const requestId = await startRequest();
    await say(STEP_3);
    for (const step of [STEP_4, STEP_5]) {
      await say(step);
      expect((await loadBoard(deps.state, THREAD, deps.clock.now())).board.parked).toEqual([]);
      const text = await blockText();
      expect(text).toContain(`requestId: ${requestId}`);
      expect(text).toContain("source: 'base'");
      expect(text).toContain('«1С» у нас не подключена');
    }
  });

  test('просьба «найди в базе» без 1С: источник база, фразы про 1С нет', async () => {
    await startRequest();
    await say('найди в базе');
    const text = await blockText();
    expect(text).toContain("source: 'base'");
    expect(text).not.toContain('1С');
  });
});

describe('R19: подпись вида не противоречит словам сотрудника', () => {
  test('просил изготовителя: подпись называет просьбу', async () => {
    await say('кто делает подвесы для брелоков');
    const saved = await saveIntakeRequest.execute(
      { source: 'text', items: [{ name: 'подвес' }] } as never,
      deps,
      ctx,
    );
    const request = await deps.requests.get(saved.requestId);
    const decision = decideRequestSupplyKind(supplyTextOf(request, null, []));
    expect(decision.kind).toBe('contract');
    expect(decision.basis).toBe('rule');
    expect(decision.markers.join(' ')).toContain('просьба найти изготовителя');
  });

  test('подпись «по смыслу разговора» не говорит, что слов об изготовлении нет', async () => {
    const { supplyKindLine } = await import('../../src/kit/domain/request-supply-kind');
    const line = supplyKindLine({ kind: 'contract', basis: 'model', markers: [] });
    expect(line).not.toContain('нет слов об изготовлении');
  });
});
