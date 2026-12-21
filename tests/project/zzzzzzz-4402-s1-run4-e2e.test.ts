import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createToolContext } from '@business-ai/core';
import type { ChatEvent } from '@business-ai/core';
import type { ChatIncomingServices } from '@business-ai/core/compose';
import { ORDER_CALC_AGENT_ID } from '../../src/agents/order-calc';
import { buildShortlist } from '../../src/agents/order-calc/build-shortlist';
import { withClarifiedCriteria } from '../../src/agents/order-calc/request-criteria-update';
import { saveIntakeRequest } from '../../src/agents/order-calc/save-intake-request';
import { searchKnowledgeSuppliers } from '../../src/agents/order-calc/search-sources';
import {
  emptyShortlistLines,
  entryLines,
  shortlistHeaderLines,
} from '../../src/agents/order-calc/shortlist-message';
import { loadProposal } from '../../src/agents/order-calc/state';
import { projectOnIncoming } from '../../src/chat-hooks';
import { setIncomingReader, type IncomingReader } from '../../src/incoming-reading-model';
import { clearPragmatikaRuntime, setPragmatikaRuntime } from '../../src/runtime';
import type { PragmatikaRuntime } from '../../src/runtime';
import { MAIL_OWNER, buildOrderDeps, type OrderTestDeps } from '../agents/order-support';
import { messageEvent } from './chat-support';

/**
 * Жалоба order/8, шаг 2, насквозь: слова сотрудника идут через настоящий вход `projectOnIncoming`,
 * список собирает `buildShortlist`, проверяется ТЕКСТ списка (шапка и строки поставщиков), а не
 * поля заявки. Три варианта: чтение моделью есть, чтение упало, читателя нет. Прогон на модели
 * (обвязка .82) однажды показал список с девятью «другой город» именно потому, что хук работал
 * без состояния приложения: здесь оно ставится, как в сборке боя. Поставщики синтетические.
 */
const THREAD = 'order/82-run4';
const REFUSAL = 'Ты мне предлагаешь поставщиков из других регионов, а мне нужно в екатеринбурге';
const OTHER_CITY = 'другой город';
const ctx = createToolContext({
  threadId: THREAD,
  agentId: 'order-calc',
  operationId: 'op-e2e',
  initiator: { kind: 'user', userId: MAIL_OWNER },
  turnNumber: 1,
});

let deps: OrderTestDeps;
let script: Array<Record<string, unknown> | 'fail'> = [];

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

/** Читатель по сценарию: ответ по очереди, `fail` - сбой чтения. */
const scripted: IncomingReader = {
  read: async () => {
    const next = script.shift();
    if (next === 'fail') throw new Error('сбой чтения');
    return next ?? null;
  },
};


async function say(text: string, reading: Record<string, unknown>): Promise<void> {
  script = [reading];
  setIncomingReader(scripted);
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

async function seed(): Promise<void> {
  const cards = [
    ['ekb', 'Екатеринбург', 'contract'],
    ['ekbshop', 'Екатеринбург', 'stock'],
    ['perm', 'Пермь', 'contract'],
    ['msk', 'Москва', 'contract'],
  ] as const;
  for (const [id, city, kind] of cards) {
    await deps.suppliers.saveCard({
      id,
      name: `Поставщик ${id}`,
      status: 'active',
      contacts: [],
      supplies: { categories: ['подвесы'], brands: [], regions: [] },
      terms: {},
      notes: [],
      productionCity: city,
      supplierKinds: [kind],
    });
  }
}

/** Текст списка, как его видит сотрудник; источник - по заявке (без явного `source`). */
async function shownText(requestId: string): Promise<{ text: string; ids: string[] }> {
  await searchKnowledgeSuppliers.execute({ requestId }, deps, ctx);
  await buildShortlist.execute({ requestId }, deps, ctx);
  const proposal = await loadProposal(deps, requestId);
  if (proposal === null) throw new Error('шорт-лист не сохранён');
  const lines =
    proposal.entries.length === 0
      ? emptyShortlistLines(proposal)
      : [
          ...shortlistHeaderLines(proposal),
          ...proposal.entries.flatMap((entry, index) => entryLines(entry, index)),
        ];
  return { text: lines.join('\n'), ids: proposal.entries.map((entry) => entry.supplierId) };
}

async function criteriaOf(requestId: string) {
  const stored = (await deps.requests.get(requestId))!;
  return (await withClarifiedCriteria(deps, stored)).items[0]?.criteria;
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

describe('S1.1-S1.4 с ответами модели как в живом прогоне (run4)', () => {
  test('четыре реплики от входа чата до текста списка', async () => {
    await say(
      'найди мне кто в екатеринбурге делает подвесы и обвесы',
      answer({
        link: 'new',
        product: 'подвесы',
        maker: 'maker',
        city: 'екатеринбурге',
        modes: { cityOnly: 'on' },
      }),
    );
    const saved = await saveIntakeRequest.execute(
      { source: 'text', items: [{ name: 'подвесы' }] } as never,
      deps,
      ctx,
    );
    await seed();
    const id = saved.requestId;
    let shown = await shownText(id);
    // F15: решение владельца 21.12 - город при любом упоминании:
    // другого города в основном списке нет и до отказа.
    expect(shown.text).not.toContain(OTHER_CITY);
    expect((await criteriaOf(id))?.cityOnly).toBeUndefined();

    await say(REFUSAL, answer({ modes: { cityOnly: 'on' }, city: 'екатеринбурге' }));
    shown = await shownText(id);
    expect(shown.text).not.toContain(OTHER_CITY);
    expect((await criteriaOf(id))?.cityOnly).toBe(true);

    await say('Ищи через интернет', answer({ modes: { web: 'on' } }));
    expect((await criteriaOf(id))?.webOnly).toBe(true);

    await say(
      'Найти производителей подвесов, обвесов с акцентом именно в Екатеринбурге,',
      answer({
        product: 'подвесов',
        maker: 'maker',
        city: 'Екатеринбурге',
        modes: { cityOnly: 'on', madeToOrderOnly: 'on' },
      }),
    );
    const criteria = await criteriaOf(id);
    expect(criteria?.madeToOrderOnly).toBeUndefined();
    expect(criteria?.webOnly).toBeUndefined();
    expect(criteria?.cityOnly).toBe(true);
    shown = await shownText(id);
    // Список не пуст, база участвует (оба екатеринбургских), других городов нет.
    expect(shown.ids.sort()).toEqual(['ekb', 'ekbshop']);
    expect(shown.text).not.toContain(OTHER_CITY);
    expect(shown.text).not.toContain('готовые не показаны');
  });
});
