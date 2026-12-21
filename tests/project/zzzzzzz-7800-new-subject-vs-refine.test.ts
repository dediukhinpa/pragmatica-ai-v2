import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createToolContext } from '@business-ai/core';
import type { ChatEvent } from '@business-ai/core';
import type { ChatIncomingServices } from '@business-ai/core/compose';
import { ORDER_CALC_AGENT_ID } from '../../src/agents/order-calc';
import { saveIntakeRequest } from '../../src/agents/order-calc/save-intake-request';
import { projectOnIncoming } from '../../src/chat-hooks';
import { setIncomingReader } from '../../src/incoming-reading-model';
import { refineRebuildRequired } from '../../src/assembly/refine-rebuild';
import { freshPending, searchModeBlock } from '../../src/search-mode-intent';
import { loadBoard } from '../../src/task-switch-state';
import { clearPragmatikaRuntime, setPragmatikaRuntime } from '../../src/runtime';
import type { PragmatikaRuntime } from '../../src/runtime';
import { buildOrderDeps, type OrderTestDeps } from '../agents/order-support';
import { TEST_USER_ID, messageEvent } from './chat-support';
import { resetAssemblyGuards } from './guards-reset';

afterAll(resetAssemblyGuards);

/**
 * F19 (.84): второй запрос в том же чате - другой предмет (в том числе услуга) - новая заявка;
 * прежняя не пересобирается. Уточнение того же предмета - пересбор. Решает связь `link` в
 * записанном ответе модели разбора реплики; слова реплики решения не принимают. Синтетика.
 */
const THREAD = 'order/f19';
const ctx = createToolContext({
  threadId: THREAD,
  agentId: 'a',
  operationId: 'op-f19',
  initiator: { kind: 'user', userId: TEST_USER_ID },
  turnNumber: 1,
});
const KEEP = { web: 'keep', base: 'keep', cityOnly: 'keep', madeToOrderOnly: 'keep' };
let deps: OrderTestDeps;

/** Записанный ответ модели разбора. */
function answer(extra: Record<string, unknown>): unknown {
  return {
    link: 'clarify',
    product: null,
    returnTo: null,
    maker: 'none',
    modes: { ...KEEP },
    city: null,
    excludedCities: [],
    budget: null,
    budgetBasis: null,
    quantity: null,
    ...extra,
  };
}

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

/** Первая заявка: реплика сохранена, заявка записана инструментом. */
async function firstRequest(text: string, item: string): Promise<void> {
  setIncomingReader(undefined);
  await say(text);
  await saveIntakeRequest.execute({ source: 'text', items: [{ name: item }] } as never, deps, ctx);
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
  clearPragmatikaRuntime();
  setIncomingReader(undefined);
});

const THERMO = 'Найди металлические термокружки черного цвета емкостью 0,7л';
const THERMO_ITEM = 'металлические термокружки';

describe('новый предмет в том же чате - новая заявка, пересбора нет', () => {
  for (const [text, product] of [
    ['где сделать лазерную гравирвку на металле в Челябинске?', 'лазерную гравирвку на металле'],
    ['а кто сделает лазерную гравировку на металлических изделиях?', 'лазерную гравировку'],
    ['теперь нужна доставка металлических коробов по Уралу', 'доставка металлических коробов'],
    ['ещё нужно найти металлические подставки под цветы', 'металлические подставки под цветы'],
  ] as const) {
    test(text, async () => {
      await firstRequest(THERMO, THERMO_ITEM);
      setIncomingReader({
        read: async () => answer({ link: 'new', product, city: null }),
      });
      await say(text);
      const now = deps.clock.now();
      expect(await freshPending(deps.state, THREAD, now)).toBeNull();
      expect(await refineRebuildRequired(deps.state, deps, THREAD, now)).toBeUndefined();
      const { board } = await loadBoard(deps.state, THREAD, now);
      // Текущая задача - новый предмет (подпись без служебных слов), термокружек в ней нет.
      expect(board.current?.subject.label.includes('термокруж')).toBe(false);
      expect(board.current?.subject.label.includes(product.split(' ')[1] ?? '')).toBe(true);
    });
  }
});

describe('уточнение того же предмета - пересбор той же заявки', () => {
  for (const [text, extra] of [
    ['нет, до 800', { budget: 800, budgetBasis: 'per_item' }],
    ['лучше красные, тираж 300', { quantity: 300 }],
    ['а в Казани есть?', { city: 'Казани' }],
    ['а синие есть?', {}],
    ['ежедневники нужны в Екатеринбурге', { city: 'Екатеринбурге', product: 'ежедневники' }],
  ] as const) {
    test(text, async () => {
      await firstRequest('нужны ежедневники с логотипом', 'ежедневники');
      setIncomingReader({ read: async () => answer({ link: 'clarify', ...extra }) });
      await say(text);
      const now = deps.clock.now();
      const pending = await freshPending(deps.state, THREAD, now);
      expect(pending?.kind).toBe('refine');
      expect(await refineRebuildRequired(deps.state, deps, THREAD, now)).toBe(pending?.requestId);
    });
  }
});

describe('термокружки -> уточнение того же предмета', () => {
  for (const [text, extra] of [
    ['а чёрные, до 1500', { budget: 1500, budgetBasis: 'per_item' }],
    ['а в Екатеринбурге?', { city: 'Екатеринбурге' }],
  ] as const) {
    test(text, async () => {
      await firstRequest(THERMO, THERMO_ITEM);
      setIncomingReader({ read: async () => answer({ link: 'clarify', ...extra }) });
      await say(text);
      const now = deps.clock.now();
      const pending = await freshPending(deps.state, THREAD, now);
      expect(pending?.kind).toBe('refine');
      const { board } = await loadBoard(deps.state, THREAD, now);
      expect(board.parked).toHaveLength(0);
    });
  }
});

describe('связь неясна - вопрос, без пересбора', () => {
  test('unclear: блок хода просит спросить, пересбора и откладывания нет', async () => {
    await firstRequest(THERMO, THERMO_ITEM);
    setIncomingReader({ read: async () => answer({ link: 'unclear' }) });
    await say('а что по срокам?');
    const now = deps.clock.now();
    const pending = await freshPending(deps.state, THREAD, now);
    expect(pending?.kind).toBe('ask');
    expect(await refineRebuildRequired(deps.state, deps, THREAD, now)).toBeUndefined();
    const block = await searchModeBlock(deps.state, THREAD, now);
    expect(block?.text.includes('По прежней заявке или это новая?')).toBe(true);
    const { board } = await loadBoard(deps.state, THREAD, now);
    expect(board.parked).toHaveLength(0);
  });
});
