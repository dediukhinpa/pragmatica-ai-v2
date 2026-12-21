import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createToolContext } from '@business-ai/core';
import type { ChatEvent } from '@business-ai/core';
import type { ChatIncomingServices } from '@business-ai/core/compose';
import { ORDER_CALC_AGENT_ID } from '../../src/agents/order-calc';
import { saveIntakeRequest } from '../../src/agents/order-calc/save-intake-request';
import { projectOnIncoming } from '../../src/chat-hooks';
import { setIncomingReader } from '../../src/incoming-reading-model';
import { refineRebuildRequired } from '../../src/assembly/refine-rebuild';
import { freshPending } from '../../src/search-mode-intent';
import { clearPragmatikaRuntime, setPragmatikaRuntime } from '../../src/runtime';
import type { PragmatikaRuntime } from '../../src/runtime';
import { buildOrderDeps, type OrderTestDeps } from '../agents/order-support';
import { TEST_USER_ID, messageEvent } from './chat-support';
import { resetAssemblyGuards } from './guards-reset';

// Охраны сборки глобальны на весь процесс: после файла возвращаем исходное состояние.
afterAll(resetAssemblyGuards);

/**
 * Ревью 2: R16 (город уже в заявке), R29 (отказ от перепродавцов) и D19 (запасной путь не
 * откладывает заявку на фразах о способе поиска). Каждая фраза - с городом в заявке и без.
 */
const THREAD = 'order/s14';
// Заявка сохраняется от имени автора реплик: у него «своя» заявка, как у живого сотрудника.
const ctx = createToolContext({
  threadId: THREAD,
  agentId: 'a',
  operationId: 'op-s14',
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

const S1 = 'найди мне кто в екатеринбурге делает подвесы и обвесы';
const S13 = 'Ищи через интернет';
const S14 = 'Найти производителей подвесов, обвесов с акцентом именно в Екатеринбурге,';

describe('S1.3 -> S1.4: сменённый режим - уточнение, пересбор обязателен', () => {
  for (const [name, modes, text] of [
    [
      'снят интернет и база, только город',
      { web: 'off', base: 'off', cityOnly: 'on' },
      S14,
    ],
    ['только снят «только интернет»', { web: 'off' }, 'ищи не только в интернете'],
  ] as const) {
    test(name, async () => {
      setIncomingReader(undefined);
      await say(S1);
      await saveIntakeRequest.execute(
        { source: 'text', items: [{ name: 'подвесы и обвесы' }] } as never,
        deps,
        ctx,
      );
      setIncomingReader({ read: async () => ideal({ web: 'on' }) });
      await say(S13);
      setIncomingReader({
        read: async () =>
          ideal(modes, { city: 'Екатеринбург', maker: 'maker', product: 'подвесы и обвесы' }),
      });
      await say(text);
      const pending = await freshPending(deps.state, THREAD, deps.clock.now());
      expect(pending?.kind).toBe('refine');
      expect(await refineRebuildRequired(deps.state, deps, THREAD, deps.clock.now())).toBe(
        pending?.requestId,
      );
    });
  }
});
