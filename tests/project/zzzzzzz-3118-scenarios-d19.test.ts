import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createToolContext, readState } from '@business-ai/core';
import type { ChatEvent } from '@business-ai/core';
import type { ChatIncomingServices } from '@business-ai/core/compose';
import { z } from 'zod';
import { ORDER_CALC_AGENT_ID } from '../../src/agents/order-calc';
import { activeRequestId } from '../../src/agents/order-calc/active-request';
import {
  loadClarificationReadings,
  loadClarifications,
} from '../../src/agents/order-calc/request-clarifications';
import { withClarifiedCriteria } from '../../src/agents/order-calc/request-criteria-update';
import { saveIntakeRequest } from '../../src/agents/order-calc/save-intake-request';
import { supplyTextOf } from '../../src/agents/order-calc/shortlist-profiles';
import { projectOnIncoming } from '../../src/chat-hooks';
import { setIncomingReader, type IncomingReader } from '../../src/incoming-reading-model';
import { decideRequestSupplyKind } from '../../src/kit/domain/request-supply-kind';
import { clearPragmatikaRuntime, setPragmatikaRuntime } from '../../src/runtime';
import type { PragmatikaRuntime } from '../../src/runtime';
import { SEARCH_MODE_NAMESPACE } from '../../src/search-mode-intent';
import { authorTextKey } from '../../src/request-intake-grounding';
import { loadBoard } from '../../src/task-switch-state';
import { buildOrderDeps, type OrderTestDeps } from '../agents/order-support';
import { messageEvent } from './chat-support';

/**
 * D19, проверка сценариев S1, S3, S6, S9 через вход чата с заглушкой чтения, которая отвечает
 * правильно: после каждой реплики проверяются заявка, вид, город, режим и запуск подбора
 * (запись ожидающего подбора и число уточнений: подбор запускается один раз на реплику).
 */
const THREAD = 'order/d19';
let deps: OrderTestDeps;
let script: Array<Record<string, unknown>> = [];

const stub: IncomingReader = { read: async () => script.shift() ?? null };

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

async function say(text: string, reply: Record<string, unknown>, userId = 'u1'): Promise<void> {
  script = [reply];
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

async function save(names: string[], userId = 'u1') {
  const ctx = createToolContext({
    threadId: THREAD,
    agentId: 'test-agent',
    operationId: `op-${names.join('')}-${userId}`,
    initiator: { kind: 'user', userId },
  });
  const saved = await saveIntakeRequest.execute(
    { source: 'text', items: names.map((name) => ({ name })) } as never,
    deps,
    ctx,
  );
  return saved.requestId;
}

async function pendingKind(): Promise<string | undefined> {
  const pending = await readState(
    deps.state,
    SEARCH_MODE_NAMESPACE,
    THREAD,
    z.object({ kind: z.string() }).passthrough(),
  ).catch(() => null);
  return pending?.kind;
}

/** Состояние заявки после реплики: критерии, вид запроса, уточнения. */
async function stateOf(requestId: string) {
  const stored = (await deps.requests.get(requestId))!;
  const request = await withClarifiedCriteria(deps, stored);
  const clarifications = await loadClarifications(deps, requestId);
  const readingOf = await loadClarificationReadings(deps, requestId);
  const makerRead = clarifications.some((text) => readingOf(text)?.makerFor !== undefined);
  const kind = decideRequestSupplyKind(supplyTextOf(request, null, clarifications, makerRead));
  const { board } = await loadBoard(deps.state, THREAD, deps.clock.now());
  return {
    criteria: request.items[0]?.criteria,
    kind: kind.kind,
    clarifications,
    current: board.current?.subject.label,
    parked: board.parked.length,
  };
}

beforeEach(async () => {
  deps = await buildOrderDeps({ request: null });
  setPragmatikaRuntime({
    clock: deps.clock,
    state: deps.state,
    orderCalc: deps,
  } as unknown as PragmatikaRuntime);
  setIncomingReader(stub);
  script = [];
});
afterEach(() => {
  setIncomingReader(undefined);
  clearPragmatikaRuntime();
});

describe('S1: подвесы и обвесы в Екатеринбурге', () => {
  test('четыре реплики: контрактная, Екатеринбург, режимы, один подбор на реплику', async () => {
    await say(
      'найди мне кто в екатеринбурге делает подвесы и обвесы',
      answer({
        link: 'new',
        product: 'подвесы и обвесы',
        maker: 'maker',
        city: 'екатеринбурге',
      }),
    );
    const id = await save(['подвесы и обвесы']);
    let state = await stateOf(id);
    expect(state.kind).toBe('contract');
    expect(state.criteria?.city).toBe('Екатеринбург');
    expect(state.parked).toBe(0);

    await say(
      'Ты мне предлагаешь поставщиков из других регионов, а мне нужно в екатеринбурге',
      answer({ modes: { cityOnly: 'on' }, city: 'екатеринбурге' }),
    );
    state = await stateOf(id);
    expect(state.criteria?.cityOnly).toBe(true);
    expect(state.criteria?.city).toBe('Екатеринбург');
    expect(state.clarifications).toHaveLength(1);
    expect(await pendingKind()).toBe('refine');

    await say('Ищи через интернет', answer({ modes: { web: 'on' } }));
    state = await stateOf(id);
    expect(state.criteria?.webOnly).toBe(true);
    expect(state.criteria?.cityOnly).toBe(true);
    expect(state.clarifications).toHaveLength(2);
    expect(await pendingKind()).toBe('web');

    await say(
      'Найти производителей подвесов, обвесов с акцентом именно в Екатеринбурге,',
      answer({ maker: 'maker', modes: { cityOnly: 'on' }, city: 'Екатеринбурге' }),
    );
    state = await stateOf(id);
    expect(state.kind).toBe('contract');
    expect(state.criteria?.city).toBe('Екатеринбург');
    expect(state.criteria?.webOnly).toBe(true);
    expect(state.clarifications).toHaveLength(3);
    expect(state.parked).toBe(0);
    expect(state.current).toContain('подвес');
  });
});

describe('S3: ежедневник и бюджет', () => {
  test('«нет, до 800» меняет бюджет той же заявки', async () => {
    await say(
      'нужен ежедневник с обложкой синего цвета по цене не дороже 550руб\\шт',
      answer({ link: 'new', product: 'ежедневник', budget: 550, budgetBasis: 'per_item' }),
    );
    const id = await save(['ежедневник']);
    let state = await stateOf(id);
    expect(state.criteria?.maxPrice).toBe(550);
    await say('нет, до 800', answer({ budget: 800, budgetBasis: 'per_item' }));
    state = await stateOf(id);
    expect(state.criteria?.maxPrice).toBe(800);
    expect(state.parked).toBe(0);
    expect(state.clarifications).toHaveLength(1);
    expect(await pendingKind()).toBe('refine');
  });
});

describe('S6: календари', () => {
  test('пять шагов: заявка не откладывается, вид - изготовление, база и 1С', async () => {
    await say(
      'Найди поставщика календарей с объемными шапками',
      answer({ link: 'new', product: 'календарей с объемными шапками' }),
    );
    const id = await save(['календари с объемными шапками']);
    await say(
      'Найди на диске К информацию с ценами на календарь с постером из объемного пластика',
      answer({ link: 'action' }),
    );
    let state = await stateOf(id);
    expect(state.parked).toBe(0);
    expect(state.clarifications).toHaveLength(0);
    await say(
      'ищем, кто делает по индивидуальному дизайну, а не продает готовые',
      answer({ maker: 'maker', modes: { madeToOrderOnly: 'on' } }),
    );
    state = await stateOf(id);
    expect(state.kind).toBe('contract');
    expect(state.criteria?.madeToOrderOnly).toBe(true);
    expect(state.parked).toBe(0);
    expect(state.clarifications).toHaveLength(1);
    await say(
      'В нашей базе, в 1 с, например, нет производителей (типографий), которые делают календари?',
      answer({ maker: 'maker', modes: { base: 'on' } }),
    );
    expect(await pendingKind()).toBe('base');
    state = await stateOf(id);
    expect(state.clarifications).toHaveLength(2);
    await say('давай начнем с 1С', answer({ modes: { base: 'on' } }));
    expect(await pendingKind()).toBe('base');
    state = await stateOf(id);
    expect(state.parked).toBe(0);
    expect(state.clarifications).toHaveLength(3);
  });
});

describe('S9: двое в одном чате', () => {
  test('заявки авторов не смешиваются, слова и режимы у каждого свои', async () => {
    await say(
      'Нужна презентация от компании CFPRESS',
      answer({ link: 'new', product: 'презентация' }),
      'anna',
    );
    const annaId = await save(['презентация CFPRESS'], 'anna');
    await say(
      'нужна презентация поставщика кофе, только Казань',
      answer({
        link: 'new',
        product: 'презентация поставщика кофе',
        modes: { cityOnly: 'on' },
        city: 'Казань',
      }),
      'boris',
    );
    const borisId = await save(['презентация поставщика кофе'], 'boris');
    expect(borisId).not.toBe(annaId);
    expect(await activeRequestId(deps, authorTextKey(THREAD, 'anna'))).toBe(annaId);
    expect(await activeRequestId(deps, authorTextKey(THREAD, 'boris'))).toBe(borisId);
    const anna = await stateOf(annaId);
    const boris = await stateOf(borisId);
    // Слова и город Бориса не попали в заявку Анны.
    expect(anna.criteria?.city).toBeUndefined();
    expect(anna.criteria?.cityOnly).toBeUndefined();
    expect(boris.criteria?.city).toBe('Казань');
    // Уточнение Анны идёт в её заявку, а не в заявку Бориса.
    await say('ищи через интернет', answer({ modes: { web: 'on' } }), 'anna');
    expect((await stateOf(annaId)).criteria?.webOnly).toBe(true);
    expect((await stateOf(borisId)).criteria?.webOnly).toBeUndefined();
    expect((await loadClarifications(deps, borisId)).length).toBe(0);
  });
});
