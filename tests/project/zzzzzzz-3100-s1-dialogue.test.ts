import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createToolContext } from '@business-ai/core';
import type { ChatEvent } from '@business-ai/core';
import type { ChatIncomingServices } from '@business-ai/core/compose';
import { ORDER_CALC_AGENT_ID } from '../../src/agents/order-calc';
import { withClarifiedCriteria } from '../../src/agents/order-calc/request-criteria-update';
import { saveIntakeRequest } from '../../src/agents/order-calc/save-intake-request';
import { projectOnIncoming, projectStateBlock } from '../../src/chat-hooks';
import { clearPragmatikaRuntime, setPragmatikaRuntime } from '../../src/runtime';
import type { PragmatikaRuntime } from '../../src/runtime';
import { loadBoard } from '../../src/task-switch-state';
import { buildOrderDeps, type OrderTestDeps } from '../agents/order-support';
import { messageEvent } from './chat-support';

/**
 * .82 R5, R6 (поток 1): разговор S1 целиком через настоящий вход `projectOnIncoming`.
 * Слова сотрудника тест не записывает; модель имитируется только вызовом saveIntakeRequest с
 * названием предмета. Синтетика.
 */
const THREAD = 'order/8';
const ctx = createToolContext({ threadId: THREAD, agentId: 'test-agent', operationId: 'op-3100' });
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

/** Заявка с критериями после уточнений сотрудника. */
async function clarified(requestId: string) {
  return withClarifiedCriteria(deps, (await deps.requests.get(requestId))!);
}

async function blockText(): Promise<string> {
  const blocks = await projectStateBlock(THREAD, ORDER_CALC_AGENT_ID);
  return [blocks ?? []].flat().map((block) => block.text).join('\n');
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

const STEP_1 = 'найди мне кто в екатеринбурге делает подвесы и обвесы';
const STEP_2 = 'Ты мне предлагаешь поставщиков из других регионов, а мне нужно в екатеринбурге';
const STEP_3 = 'Ищи через интернет';
const STEP_4 = 'Найти производителей подвесов, обвесов с акцентом именно в Екатеринбурге,';

async function board() {
  return (await loadBoard(deps.state, THREAD, deps.clock.now())).board;
}

async function announce() {
  return (await loadBoard(deps.state, THREAD, deps.clock.now())).announce;
}

describe('S1: четыре реплики подряд через вход чата', () => {
  test('шаг 2: уточнение города меняет заявку, задача не откладывается', async () => {
    await say(STEP_1);
    const requestId = await save([{ name: 'подвесы' }, { name: 'обвесы' }]);
    await say(STEP_2);
    expect((await board()).parked).toEqual([]);
    const request = await clarified(requestId);
    expect(request.items[0]?.criteria?.city).toBe('Екатеринбург');
    expect(request.items[0]?.criteria?.cityOnly).toBe(true);
    expect(await blockText()).toContain(requestId);
  });

  test('шаг 3: «Ищи через интернет» - поиск по текущей заявке только в интернете', async () => {
    await say(STEP_1);
    const requestId = await save([{ name: 'подвесы' }, { name: 'обвесы' }]);
    await say(STEP_2);
    await say(STEP_3);
    const state = await board();
    expect(state.parked).toEqual([]);
    expect(state.current?.subject.label).not.toContain('ищи');
    const request = await clarified(requestId);
    expect(request.items[0]?.criteria?.webOnly).toBe(true);
    expect(request.items[0]?.criteria?.city).toBe('Екатеринбург');
    const text = await blockText();
    expect(text).toContain(`requestId: ${requestId}`);
    expect(text).toContain("source: 'web'");
    // Строки «Новая задача» нет: объявление смены пустое.
    expect(await announce()).toBeNull();
  });

  test('шаг 4: просьба про изготовителей с городом не откладывает заявку', async () => {
    await say(STEP_1);
    await save([{ name: 'подвесы' }, { name: 'обвесы' }]);
    await say(STEP_2);
    await say(STEP_3);
    await say(STEP_4);
    expect((await board()).parked).toEqual([]);
    expect(await announce()).toBeNull();
  });
});

describe('перефразировки: команда «только интернет» (R6)', () => {
  const PHRASES = [
    'поищи в интернете',
    'только интернет',
    'давай через сеть',
    'смотри в гугле',
    'Ищите в интернете, пожалуйста',
  ];
  for (const phrase of PHRASES) {
    test(phrase, async () => {
      await say('нужны кружки керамические');
      const requestId = await save([{ name: 'кружка керамическая' }]);
      await say(phrase);
      expect((await board()).parked).toEqual([]);
      expect((await clarified(requestId)).items[0]?.criteria?.webOnly).toBe(true);
      expect(await blockText()).toContain("source: 'web'");
    });
  }

  test('«и из интернета тоже» и «без интернета» режим не включают', async () => {
    await say('нужны кружки керамические');
    const requestId = await save([{ name: 'кружка керамическая' }]);
    await say('и из интернета тоже');
    await say('ищи без интернета');
    expect((await clarified(requestId)).items[0]?.criteria?.webOnly).toBeUndefined();
  });

  test('«поищи в базе» снимает режим «только интернет»', async () => {
    await say('нужны кружки керамические');
    const requestId = await save([{ name: 'кружка керамическая' }]);
    await say('ищи через интернет');
    expect((await clarified(requestId)).items[0]?.criteria?.webOnly).toBe(true);
    await say('поищи в нашей базе');
    expect((await clarified(requestId)).items[0]?.criteria?.webOnly).toBeUndefined();
  });

  test('новая заявка режим не наследует', async () => {
    await say('нужны кружки керамические');
    await save([{ name: 'кружка керамическая' }]);
    await say('ищи через интернет');
    await say('теперь нужны ежедневники синие до 500 руб');
    const next = await save([{ name: 'ежедневник' }]);
    expect((await clarified(next)).items[0]?.criteria?.webOnly).toBeUndefined();
  });
});

describe('перефразировки: отказ от других регионов (R5)', () => {
  const PHRASES = [
    'другие регионы не нужны',
    'нет, нужны только поставщики из Екатеринбурга',
    'мне нужен именно Екатеринбург, остальные города не предлагай',
    'не надо из других городов, только в Екатеринбурге',
  ];
  for (const phrase of PHRASES) {
    test(phrase, async () => {
      await say(STEP_1);
      const requestId = await save([{ name: 'подвесы' }, { name: 'обвесы' }]);
      await say(phrase);
      expect((await board()).parked).toEqual([]);
      const criteria = (await clarified(requestId)).items[0]?.criteria;
      expect(criteria?.cityOnly).toBe(true);
      expect(criteria?.city).toBe('Екатеринбург');
    });
  }

  test('«покажи другие города» снимает отказ', async () => {
    await say(STEP_1);
    const requestId = await save([{ name: 'подвесы' }, { name: 'обвесы' }]);
    await say('другие регионы не нужны');
    expect((await clarified(requestId)).items[0]?.criteria?.cityOnly).toBe(true);
    await say('покажи другие города');
    // F15: решение владельца 21.12 - город при любом упоминании: снятие пишет false.
    expect((await clarified(requestId)).items[0]?.criteria?.cityOnly).toBe(false);
  });

  test('просто названный город в первом запросе отказ не включает', async () => {
    await say(STEP_1);
    const requestId = await save([{ name: 'подвесы' }, { name: 'обвесы' }]);
    const criteria = (await clarified(requestId)).items[0]?.criteria;
    expect(criteria?.city).toBe('Екатеринбург');
    expect(criteria?.cityOnly).toBeUndefined();
  });

  test('уточнение бюджета и цвета не откладывает заявку и даёт пересборку', async () => {
    await say('нужен ежедневник синий не дороже 550 руб');
    const requestId = await save([{ name: 'ежедневник' }]);
    await say('нет, до 800');
    expect((await board()).parked).toEqual([]);
    expect((await clarified(requestId)).items[0]?.criteria?.maxPrice).toBe(800);
    expect(await blockText()).toContain(`requestId: ${requestId}`);
  });
});

describe('слова поиска не съедают товары сувенирки (точные формы, не маски)', () => {
  test('нашивки, городки, сетки, местные товары остаются предметом', async () => {
    const { subjectOf } = await import('../../src/task-switch');
    for (const text of [
      'нужны нашивки',
      'городки деревянные',
      'нужны сетки для мячей',
      'нужны региональные сувениры',
      'нужны местные сувениры',
      'нужны любопытные игрушки',
      'нужны яндексовые кружки',
      'нужны сайдбокс органайзеры',
    ]) {
      expect(subjectOf(text)).not.toBeNull();
    }
    expect(subjectOf('городки деревянные')?.label).toContain('городки');
    expect(subjectOf('нужны нашивки')?.label).toContain('нашивки');
  });
});

describe('отрицание и вопрос не включают «только интернет»', () => {
  const NOT_SET = [
    'не ищи в интернете',
    'не надо из интернета',
    'интернета не надо',
    'ищи без интернета',
    'зачем ты ищешь в интернете?',
    'ты ищешь в интернете?',
    'нужны кружки с логотипом яндекса',
    'найди кружки с логотипом яндекса',
    'нужны интернет-магазины кружек',
  ];
  for (const phrase of NOT_SET) {
    test(phrase, async () => {
      const { searchModeOf } = await import('../../src/search-mode');
      expect(searchModeOf(phrase, false).webOnly).not.toBe('set');
    });
  }

  test('«не ищи в интернете» снимает режим, «не в базе, а в интернете» включает', async () => {
    const { searchModeOf } = await import('../../src/search-mode');
    expect(searchModeOf('не ищи в интернете', false).webOnly).toBe('release');
    expect(searchModeOf('ищи не в базе, а в интернете', false).webOnly).toBe('set');
    expect(searchModeOf('можешь поискать в интернете?', false).webOnly).toBe('set');
    expect(searchModeOf('ищи в гугле', false).webOnly).toBe('set');
  });
});

describe('отрицание относится к источнику своей части фразы', () => {
  const SET = [
    'не нашёл в базе - ищи в интернете',
    'мне не база нужна, а интернет',
    'а в интернете посмотришь?',
    'в базе нет - тогда ищи в интернете',
    'ищи не в базе, а в интернете',
  ];
  const RELEASE = [
    'не ищи в интернете, а в базе',
    'не нужен интернет, ищи в базе',
    'поищи в базе и в интернете',
  ];
  for (const phrase of SET) {
    test(`включает: ${phrase}`, async () => {
      const { searchModeOf } = await import('../../src/search-mode');
      expect(searchModeOf(phrase, false).webOnly).toBe('set');
    });
  }
  for (const phrase of RELEASE) {
    test(`снимает: ${phrase}`, async () => {
      const { searchModeOf } = await import('../../src/search-mode');
      expect(searchModeOf(phrase, false).webOnly).toBe('release');
    });
  }
});
