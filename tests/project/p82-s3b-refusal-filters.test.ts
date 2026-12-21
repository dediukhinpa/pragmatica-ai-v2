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
  shortlistHeaderLines,
} from '../../src/agents/order-calc/shortlist-message';
import { loadProposal, saveSourceResult } from '../../src/agents/order-calc/state';
import { projectOnIncoming } from '../../src/chat-hooks';
import type { SupplierKind } from '../../src/kit/domain/supplier-card-full';
import { clearPragmatikaRuntime, setPragmatikaRuntime } from '../../src/runtime';
import type { PragmatikaRuntime } from '../../src/runtime';
import { showMoreSuppliers } from '../../src/shortlist-paging';
import { MAIL_OWNER, buildOrderDeps, type OrderTestDeps } from '../agents/order-support';
import { messageEvent } from './chat-support';

/**
 * .82, поток 3б (R16, R29): фильтры по отказам сотрудника. Слова сотрудника идут через настоящий
 * вход `projectOnIncoming`, тест их сам не записывает; поставщики синтетические.
 */
const THREAD = 'order/8';
const ctx = createToolContext({
  threadId: THREAD,
  agentId: 'order-calc',
  operationId: 'op-34',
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

interface Seed {
  id: string;
  city?: string;
  kinds?: SupplierKind[];
}

async function seed(category: string, cards: Seed[]): Promise<void> {
  for (const card of cards) {
    await deps.suppliers.saveCard({
      id: card.id,
      name: `Поставщик ${card.id}`,
      status: 'active',
      contacts: [],
      supplies: { categories: [category], brands: [], regions: [] },
      terms: {},
      notes: [],
      ...(card.city === undefined ? {} : { productionCity: card.city }),
      ...(card.kinds === undefined ? {} : { supplierKinds: card.kinds }),
    });
  }
}

async function open(first: string, itemName: string): Promise<string> {
  await say(first);
  const saved = await saveIntakeRequest.execute(
    { source: 'text', items: [{ name: itemName }] } as never,
    deps,
    ctx,
  );
  return saved.requestId;
}

async function build(requestId: string, limit?: number) {
  await searchKnowledgeSuppliers.execute({ requestId }, deps, ctx);
  const built = await buildShortlist.execute(
    { requestId, source: 'base', ...(limit === undefined ? {} : { limit }) },
    deps,
    ctx,
  );
  const proposal = await loadProposal(deps, requestId);
  if (proposal === null) throw new Error('шорт-лист не сохранён');
  return { built, proposal, ids: proposal.entries.map((entry) => entry.supplierId).sort() };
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

const CITY_REFUSALS = [
  'Ты мне предлагаешь поставщиков из других регионов, а мне нужно в екатеринбурге',
  'другие регионы не нужны, только Екатеринбург',
  'мне нужны только екатеринбургские, из других городов не надо',
];

describe('R16: отказ от других регионов (S1, шаг 2)', () => {
  for (const phrase of CITY_REFUSALS) {
    test(`«${phrase}»: в списке только подтверждённые в городе, остальные в «ещё N»`, async () => {
      const requestId = await open('найди мне кто в екатеринбурге делает подвесы', 'подвесы');
      await seed('подвесы', [
        { id: 'ekb', city: 'Екатеринбург' },
        { id: 'perm', city: 'Пермь' },
        { id: 'perm2', city: 'Пермь' },
        { id: 'none' },
      ]);
      await say(phrase);
      const { built, proposal, ids } = await build(requestId);
      expect(ids).toEqual(['ekb']);
      expect(built.hiddenOther).toBe(2);
      expect(built.hiddenUnknown).toBe(1);
      expect(proposal.hiddenOther).toBe(2);
      const header = shortlistHeaderLines(proposal).join('\n');
      expect(header).toContain('В других городах есть ещё 2');
      expect(header).toContain('покажи другие города');
    });
  }

  test('в городе никого: первая строка честная, других городов в списке нет', async () => {
    const requestId = await open('найди мне кто в екатеринбурге делает подвесы', 'подвесы');
    await seed('подвесы', [{ id: 'perm', city: 'Пермь' }, { id: 'none' }]);
    await say(CITY_REFUSALS[0] as string);
    const { built, proposal } = await build(requestId);
    expect(proposal.entries).toEqual([]);
    expect(built.empty).toBe(true);
    const lines = emptyShortlistLines(proposal);
    expect(lines[0]).toBe('В Екатеринбурге подходящих не нашли.');
    expect(lines.join('\n')).toContain('покажи другие города');
  });

  test('«покажи другие города» снимает отказ: все поставщики снова в списке', async () => {
    const requestId = await open('найди мне кто в екатеринбурге делает подвесы', 'подвесы');
    await seed('подвесы', [{ id: 'ekb', city: 'Екатеринбург' }, { id: 'perm', city: 'Пермь' }]);
    await say(CITY_REFUSALS[0] as string);
    expect((await build(requestId)).ids).toEqual(['ekb']);
    await say('покажи другие города');
    const request = await withClarifiedCriteria(deps, (await deps.requests.get(requestId))!);
    // F15: решение владельца 21.12 - город при любом упоминании:
    // снятие пишет false, а не стирает признак.
    expect(request.items[0]?.criteria?.cityOnly).toBe(false);
    const after = await build(requestId);
    expect(after.ids).toEqual(['ekb', 'perm']);
    expect(after.built.hiddenOther).toBeUndefined();
  });

  test('без «только» город тоже режет основной список (F15)', async () => {
    const requestId = await open('найди мне кто в екатеринбурге делает подвесы', 'подвесы');
    await seed('подвесы', [{ id: 'ekb', city: 'Екатеринбург' }, { id: 'perm', city: 'Пермь' }]);
    const { built, ids } = await build(requestId);
    // F15: решение владельца 21.12 - город при любом упоминании: другой город уходит в «ещё N».
    expect(ids).toEqual(['ekb']);
    expect(built.hiddenOther).toBe(1);
  });

  test('«ещё 10» не возвращает скрытых', async () => {
    const requestId = await open('найди мне кто в екатеринбурге делает подвесы', 'подвесы');
    await seed('подвесы', [
      { id: 'ekb1', city: 'Екатеринбург' },
      { id: 'ekb2', city: 'Екатеринбург' },
      { id: 'ekb3', city: 'Екатеринбург' },
      { id: 'perm', city: 'Пермь' },
      { id: 'none' },
    ]);
    await say(CITY_REFUSALS[0] as string);
    const first = await build(requestId, 1);
    expect(first.ids).toHaveLength(1);
    const more = await showMoreSuppliers.execute(
      { requestId, count: 10, source: 'base' },
      deps,
      createToolContext({
        threadId: THREAD,
        agentId: 'order-calc',
        operationId: 'op-34-more',
        initiator: { kind: 'user', userId: MAIL_OWNER },
        turnNumber: 2,
      }),
    );
    expect(JSON.stringify(more)).not.toContain('perm');
    const shown = (await loadProposal(deps, requestId))?.entries.map((e) => e.supplierId) ?? [];
    expect([...shown].sort()).toEqual(['ekb1', 'ekb2', 'ekb3']);
  });
});

const MADE_REFUSALS = [
  'ищем, кто делает по индивидуальному дизайну, а не продает готовые',
  'готовые не предлагай, нужны только под заказ',
  'без готовых товаров со склада, только на заказ',
];

describe('R29: отказ от готового (S6, шаг 3)', () => {
  for (const phrase of MADE_REFUSALS) {
    test(`«${phrase}»: складские убраны до отсечения, строка о них есть`, async () => {
      const requestId = await open('Найди поставщика календарей с объемными шапками', 'календари');
      await seed('календари', [
        { id: 'maker', kinds: ['contract'] },
        { id: 'branding', kinds: ['branding'] },
        { id: 'shop', kinds: ['stock'] },
        { id: 'shop2', kinds: ['stock'] },
        { id: 'unknown' },
      ]);
      await say(phrase);
      const { built, proposal, ids } = await build(requestId);
      expect(ids).toEqual(['branding', 'maker', 'unknown']);
      expect(built.hiddenReady).toBe(2);
      const header = shortlistHeaderLines(proposal).join('\n');
      expect(header).toContain('Готовые складские товары (2) не показаны');
      expect(header).toContain('покажи и готовые');
    });
  }

  test('одни складские: честный пустой ответ', async () => {
    const requestId = await open('Найди поставщика календарей с объемными шапками', 'календари');
    await seed('календари', [{ id: 'shop', kinds: ['stock'] }]);
    await say(MADE_REFUSALS[0] as string);
    const { proposal } = await build(requestId);
    expect(proposal.entries).toEqual([]);
    expect(emptyShortlistLines(proposal)[0]).toContain('Изготовителей под заказ');
  });

  test('«покажи и готовые» снимает отказ', async () => {
    const requestId = await open('Найди поставщика календарей с объемными шапками', 'календари');
    await seed('календари', [
      { id: 'maker', kinds: ['contract'] },
      { id: 'shop', kinds: ['stock'] },
    ]);
    await say(MADE_REFUSALS[0] as string);
    expect((await build(requestId)).ids).toEqual(['maker']);
    await say('покажи и готовые');
    const after = await build(requestId);
    expect(after.ids).toEqual(['maker', 'shop']);
    expect(after.built.hiddenReady).toBeUndefined();
  });

  test('оба отказа: складской из другого города считается один раз', async () => {
    const requestId = await open('найди мне кто в екатеринбурге делает календари', 'календари');
    await seed('календари', [
      { id: 'ekb-maker', city: 'Екатеринбург', kinds: ['contract'] },
      { id: 'perm-shop', city: 'Пермь', kinds: ['stock'] },
      { id: 'ekb-shop', city: 'Екатеринбург', kinds: ['stock'] },
    ]);
    await say(CITY_REFUSALS[0] as string);
    await say(MADE_REFUSALS[0] as string);
    const { built, ids } = await build(requestId);
    expect(ids).toEqual(['ekb-maker']);
    expect(built.hiddenOther).toBe(1);
    expect(built.hiddenReady).toBe(1);
  });
});

describe('webAllRejected: «В интернете подходящих не нашли»', () => {
  test('признак из результата веба доходит до списка из базы и до шапки', async () => {
    const requestId = await open('найди мне кто делает подвесы', 'подвесы');
    await seed('подвесы', [{ id: 'base1' }]);
    await searchKnowledgeSuppliers.execute({ requestId }, deps, ctx);
    await saveSourceResult(deps, requestId, {
      source: 'web',
      status: 'ok',
      webAllRejected: true,
      candidates: [],
    });
    const built = await buildShortlist.execute({ requestId }, deps, ctx);
    expect(built.webAllRejected).toBe(true);
    const proposal = await loadProposal(deps, requestId);
    expect(proposal?.entries.map((entry) => entry.supplierId)).toEqual(['base1']);
    expect(shortlistHeaderLines(proposal!).join('\n')).toContain('В интернете подходящих не нашли');
  });

  test('пустой список при «только интернет»: честная строка вместо общей', async () => {
    const requestId = await open('найди мне кто делает подвесы', 'подвесы');
    await say('Ищи через интернет');
    await saveSourceResult(deps, requestId, {
      source: 'web',
      status: 'ok',
      webAllRejected: true,
      candidates: [],
    });
    const built = await buildShortlist.execute({ requestId }, deps, ctx);
    expect(built.empty).toBe(true);
    expect(built.webAllRejected).toBe(true);
    const proposal = await loadProposal(deps, requestId);
    expect(emptyShortlistLines(proposal!)).toEqual(['В интернете подходящих не нашли.']);
  });

  test('без признака строки нет', async () => {
    const requestId = await open('найди мне кто делает подвесы', 'подвесы');
    await seed('подвесы', [{ id: 'base1' }]);
    const { proposal } = await build(requestId);
    expect(shortlistHeaderLines(proposal).join('\n')).not.toContain('В интернете подходящих');
  });
});
