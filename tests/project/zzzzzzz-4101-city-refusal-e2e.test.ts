import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createToolContext } from '@business-ai/core';
import type { ChatEvent } from '@business-ai/core';
import type { ChatIncomingServices } from '@business-ai/core/compose';
import { ORDER_CALC_AGENT_ID } from '../../src/agents/order-calc';
import { buildShortlist } from '../../src/agents/order-calc/build-shortlist';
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
const THREAD = 'order/82-e2e';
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

type Variant = 'есть' | 'упало' | 'нет';
const VARIANTS: Variant[] = ['есть', 'упало', 'нет'];

async function say(
  variant: Variant,
  text: string,
  reading: Record<string, unknown>,
): Promise<void> {
  script = [variant === 'упало' ? 'fail' : reading];
  setIncomingReader(variant === 'нет' ? undefined : scripted);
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
    ['ekb', 'Екатеринбург'],
    ['perm', 'Пермь'],
    ['msk', 'Москва'],
    ['spb', 'Санкт-Петербург'],
    ['none', undefined],
  ] as const;
  for (const [id, city] of cards) {
    await deps.suppliers.saveCard({
      id,
      name: `Поставщик ${id}`,
      status: 'active',
      contacts: [],
      supplies: { categories: ['подвесы'], brands: [], regions: [] },
      terms: {},
      notes: [],
      ...(city === undefined ? {} : { productionCity: city }),
    });
  }
}

/** Весь текст, который увидит сотрудник: шапка списка, строки поставщиков или пустой ответ. */
async function shownText(requestId: string): Promise<string> {
  await searchKnowledgeSuppliers.execute({ requestId }, deps, ctx);
  await buildShortlist.execute({ requestId, source: 'base' }, deps, ctx);
  const proposal = await loadProposal(deps, requestId);
  if (proposal === null) throw new Error('шорт-лист не сохранён');
  const lines =
    proposal.entries.length === 0
      ? emptyShortlistLines(proposal)
      : [
          ...shortlistHeaderLines(proposal),
          ...proposal.entries.flatMap((entry, index) => entryLines(entry, index)),
        ];
  return lines.join('\n');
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

describe('S1, шаг 2: после отказа от других регионов в списке нет «другой город»', () => {
  for (const variant of VARIANTS) {
    test(`чтение: ${variant}`, async () => {
      await say(
        variant,
        'найди мне кто в екатеринбурге делает подвесы и обвесы',
        answer({ link: 'new', product: 'подвесы', maker: 'maker', city: 'екатеринбурге' }),
      );
      const saved = await saveIntakeRequest.execute(
        { source: 'text', items: [{ name: 'подвесы' }] } as never,
        deps,
        ctx,
      );
      await seed();
      // Контроль. F15: решение владельца 21.12 - город при любом упоминании:
      // и до отказа другого города в основном списке нет.
      const before = await shownText(saved.requestId);
      expect(before).not.toContain(OTHER_CITY);
      expect(before).toContain('В других городах есть ещё');

      await say(variant, REFUSAL, answer({ modes: { cityOnly: 'on' }, city: 'екатеринбурге' }));
      const text = await shownText(saved.requestId);
      expect(text).not.toContain(OTHER_CITY);
      expect(text).toContain('Екатеринбург');
      expect(text).toContain('В других городах есть ещё');
    });
  }
});
