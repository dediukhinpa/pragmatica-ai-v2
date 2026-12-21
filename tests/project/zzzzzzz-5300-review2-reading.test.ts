import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createToolContext } from '@business-ai/core';
import type { ChatEvent } from '@business-ai/core';
import type { ChatIncomingServices } from '@business-ai/core/compose';
import { ORDER_CALC_AGENT_ID } from '../../src/agents/order-calc';
import { withClarifiedCriteria } from '../../src/agents/order-calc/request-criteria-update';
import { saveIntakeRequest } from '../../src/agents/order-calc/save-intake-request';
import { projectOnIncoming } from '../../src/chat-hooks';
import { setIncomingReader } from '../../src/incoming-reading-model';
import { clearPragmatikaRuntime, setPragmatikaRuntime } from '../../src/runtime';
import type { PragmatikaRuntime } from '../../src/runtime';
import { loadBoard } from '../../src/task-switch-state';
import { buildOrderDeps, type OrderTestDeps } from '../agents/order-support';
import { TEST_USER_ID, messageEvent } from './chat-support';
import { resetAssemblyGuards } from './guards-reset';

// Охраны сборки глобальны на весь процесс: после файла возвращаем исходное состояние.
afterAll(resetAssemblyGuards);

/**
 * Ревью 2: R16 (город уже в заявке), R29 (отказ от перепродавцов) и D19 (запасной путь не
 * откладывает заявку на фразах о способе поиска). Каждая фраза - с городом в заявке и без.
 */
const THREAD = 'order/s1d';
// Заявка сохраняется от имени автора реплик: у него «своя» заявка, как у живого сотрудника.
const ctx = createToolContext({
  threadId: THREAD,
  agentId: 'a',
  operationId: 'op-s1d',
  initiator: { kind: 'user', userId: TEST_USER_ID },
  turnNumber: 1,
});
const KEEP = { web: 'keep', base: 'keep', cityOnly: 'keep', madeToOrderOnly: 'keep' };
let deps: OrderTestDeps;

/** Ответ модели: связь «уточнение», режимы поверх «не менять». */
function ideal(modes: Record<string, string>, extra: Record<string, unknown> = {}): unknown {
  return {
    link: 'clarify',
    product: null,
    returnTo: null,
    maker: 'none',
    modes: { ...KEEP, ...modes },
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

interface Outcome {
  parked: number;
  criteria: Record<string, unknown>;
}

/** Реплика после заявки на кружки (с городом или без); `mode`: без модели, модель, сбой модели. */
async function run(
  mode: 'none' | 'model' | 'fails',
  withCity: boolean,
  phrase: string,
  modelAnswer: unknown,
): Promise<Outcome> {
  setIncomingReader(undefined);
  const first = withCity
    ? 'нужны кружки керамические белые, тираж 100, в Екатеринбурге'
    : 'нужны кружки керамические белые, тираж 100';
  await say(first);
  const saved = await saveIntakeRequest.execute(
    { source: 'text', items: [{ name: 'кружка керамическая' }] } as never,
    deps,
    ctx,
  );
  setIncomingReader(
    mode === 'none'
      ? undefined
      : { read: async () => (mode === 'fails' ? null : modelAnswer) },
  );
  await say(phrase);
  const { board } = await loadBoard(deps.state, THREAD, deps.clock.now());
  const request = (await deps.requests.get(saved.requestId))!;
  const criteria = (await withClarifiedCriteria(deps, request)).items[0]?.criteria ?? {};
  return { parked: board.parked.length, criteria: criteria as Record<string, unknown> };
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

const CITY_PHRASES = ['другие города не показывай', 'из других регионов не предлагай'];
const MAKER_PHRASES = [
  'нужен именно изготовитель, перепродавцы не интересуют',
  'нужен именно изготовитель, перекупщики не нужны',
  'посредники не нужны, ищем изготовителя',
];
const PARKING_PHRASES = [
  'в базе не ищи, посмотри по сайтам',
  'нам не со склада, нужно сделать по нашему эскизу',
  'готовые не предлагай, ищем того, кто произведёт под нас',
];

describe('R16: город из заявки засчитывается', () => {
  for (const phrase of CITY_PHRASES) {
    test(`с городом в заявке: ${phrase}`, async () => {
      const out = await run('model', true, phrase, ideal({ cityOnly: 'on' }));
      expect(out.criteria['cityOnly']).toBe(true);
      expect(out.criteria['city']).toBe('Екатеринбург');
      expect(out.parked).toBe(0);
    });
    test(`без города в заявке поле отбрасывается: ${phrase}`, async () => {
      const out = await run('model', false, phrase, ideal({ cityOnly: 'on' }));
      expect(out.criteria['cityOnly']).toBeUndefined();
      expect(out.parked).toBe(0);
    });
  }
});

describe('R29: отказ от перепродавцов', () => {
  for (const phrase of MAKER_PHRASES) {
    for (const withCity of [true, false]) {
      test(`${withCity ? 'с городом' : 'без города'}: ${phrase}`, async () => {
        const out = await run('model', withCity, phrase, ideal({ madeToOrderOnly: 'on' }));
        expect(out.criteria['madeToOrderOnly']).toBe(true);
        expect(out.parked).toBe(0);
      });
    }
  }
  test('«не только перекупщики» - не отказ от перепродавцов', async () => {
    const out = await run('model', true, 'не только перекупщики, изготовители тоже', ideal({
      madeToOrderOnly: 'on',
    }));
    expect(out.criteria['madeToOrderOnly']).toBeUndefined();
  });
});

describe('D19: запасной путь не откладывает заявку', () => {
  for (const phrase of [...PARKING_PHRASES, ...CITY_PHRASES, ...MAKER_PHRASES]) {
    for (const mode of ['none', 'fails'] as const) {
      for (const withCity of [true, false]) {
        test(`${mode}, ${withCity ? 'с городом' : 'без города'}: ${phrase}`, async () => {
          const out = await run(mode, withCity, phrase, null);
          expect(out.parked).toBe(0);
        });
      }
    }
  }
});
