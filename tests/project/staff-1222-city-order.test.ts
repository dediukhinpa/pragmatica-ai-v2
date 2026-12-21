import { beforeEach, describe, expect, test } from 'bun:test';
import { createToolContext } from '@business-ai/core';
import type { ChatEvent } from '@business-ai/core';
import type { ChatIncomingServices } from '@business-ai/core/compose';
import { ORDER_CALC_AGENT_ID } from '../../src/agents/order-calc';
import { saveIntakeRequest } from '../../src/agents/order-calc/save-intake-request';
import { searchWeb } from '../../src/agents/order-calc/search-sources';
import { shortlistHeaderLines } from '../../src/agents/order-calc/shortlist-message';
import { projectOnIncoming } from '../../src/chat-hooks';
import type { ShortlistEntry, ShortlistProposal } from '../../src/kit/domain/shortlist';
import { placeArranged, shortlistPlaceOf } from '../../src/shortlist-place';
import { buildOrderDeps, type OrderTestDeps } from '../agents/order-support';
import { messageEvent } from './chat-support';

/**
 * .82, поток A, п.3: город сортирует среди подходящих поставщиков, а не поверх товара; когда
 * подтверждённых в городе нет, шапка списка (код) говорит об этом прямо. Синтетика.
 */
function entry(id: string, extra: Partial<ShortlistEntry> = {}): ShortlistEntry {
  return {
    supplierId: id,
    name: `Поставщик ${id}`,
    sources: ['knowledge'],
    score: 1,
    references: [],
    ...extra,
  };
}

const required = shortlistPlaceOf(
  { items: [{ name: 'подвесы', criteria: { city: 'Екатеринбург' } }] },
  undefined,
  undefined,
  [],
).required;

describe('порядок: товар обязателен, город сортирует среди подходящих', () => {
  test('подходящий товар из другого города выше чужого товара из нужного города', () => {
    // .83: «подходящий» - вердикт модели; у чужого из города вердикта нет («не определено»).
    const exactElsewhere = entry('exact', {
      city: 'Пермь',
      verdict: { verdict: 'same', source: 'batch', traits: [] },
    });
    const wrongInCity = entry('wrong', { city: 'Екатеринбург' });
    const arranged = placeArranged([wrongInCity, exactElsewhere], 0, required);
    expect(arranged.map((item) => item.supplierId)).toEqual(['exact', 'wrong']);
  });

  test('среди равных по товару подтверждённый в городе первым, остальные с пометкой', () => {
    const arranged = placeArranged(
      [entry('far', { city: 'Пермь' }), entry('near', { city: 'Екатеринбург' })],
      0,
      required,
    );
    expect(arranged.map((item) => item.supplierId)).toEqual(['near', 'far']);
    expect(arranged[1]?.placeNote).toContain('Пермь');
  });

  const stockElsewhere = entry('stock', { city: 'Пермь', kinds: ['stock'] });
  const brandingInCity = entry('brand', { city: 'Екатеринбург', kinds: ['branding'] });
  const stockInCity = entry('both', { city: 'Екатеринбург', kinds: ['stock'] });

  test('вид решён словами сотрудника: и вид и город, затем вид, затем город', () => {
    const wish = { kind: 'stock', basis: 'rule' } as const;
    const arranged = placeArranged(
      [brandingInCity, stockElsewhere, stockInCity],
      0,
      required,
      wish,
    );
    expect(arranged.map((item) => item.supplierId)).toEqual(['both', 'stock', 'brand']);
  });

  test('вид по форме и по просьбе об изготовителе - тоже решён словами', () => {
    for (const basis of ['form', 'rule'] as const) {
      const contractElsewhere = entry('contract', { city: 'Пермь', kinds: ['contract'] });
      const arranged = placeArranged([brandingInCity, contractElsewhere], 0, required, {
        kind: 'contract',
        basis,
      });
      expect(arranged.map((item) => item.supplierId)).toEqual(['contract', 'brand']);
    }
  });

  test('вид по умолчанию или подсказке модели: город важнее вида', () => {
    for (const basis of ['default', 'model'] as const) {
      const arranged = placeArranged([stockElsewhere, brandingInCity], 0, required, {
        kind: 'stock',
        basis,
      });
      expect(arranged.map((item) => item.supplierId)).toEqual(['brand', 'stock']);
    }
  });

  test('пустой вид - «неизвестен», а не конфликт: не уходит ниже чужегородних', () => {
    const emptyInCity = entry('empty', { city: 'Екатеринбург', kinds: [] });
    for (const basis of ['rule', 'default'] as const) {
      const arranged = placeArranged([stockElsewhere, emptyInCity], 0, required, {
        kind: 'stock',
        basis,
      });
      expect(arranged.map((item) => item.supplierId)).toEqual(['empty', 'stock']);
    }
  });
});

function proposalOf(entries: ShortlistEntry[], placeWhere?: string): ShortlistProposal {
  return {
    requestId: 'r1',
    version: 'v1',
    createdAt: '2026-12-20T00:00:00.000Z',
    managerThreadId: 'm1',
    entries,
    truncated: 0,
    sources: [],
    ...(placeWhere === undefined ? {} : { placeWhere }),
  } as ShortlistProposal;
}

describe('шапка списка: нет подходящих в городе', () => {
  test('ни одного подтверждённого: шапка говорит об этом прямо', () => {
    const shown = placeArranged([entry('a', { city: 'Пермь' })], 0, required);
    const text = shortlistHeaderLines(proposalOf(shown, 'в Екатеринбурге')).join('\n');
    expect(text).toContain('В Екатеринбурге подходящих не нашли');
    expect(text).toContain('город каждого указан в строке');
  });

  test('есть подтверждённый: строки нет; места не требовали: строки нет', () => {
    const shown = placeArranged(
      [
        entry('a', { city: 'Пермь' }),
        entry('b', {
          city: 'Екатеринбург',
          verdict: { verdict: 'same', source: 'batch', traits: [] },
        }),
      ],
      0,
      required,
    );
    const withCity = shortlistHeaderLines(proposalOf(shown, 'в Екатеринбурге')).join('\n');
    expect(withCity).not.toContain('подходящих не нашли');
    const noPlace = shortlistHeaderLines(proposalOf([entry('a')])).join('\n');
    expect(noPlace).not.toContain('подходящих не нашли');
  });
});

describe('город через хук доходит до веб-запросов', () => {
  let deps: OrderTestDeps;
  beforeEach(async () => {
    deps = await buildOrderDeps({ request: null });
  });

  test('дословная фраза: город в каждом веб-запросе', async () => {
    const services: ChatIncomingServices = {
      state: deps.state,
      agentId: ORDER_CALC_AGENT_ID,
      log: () => undefined,
    };
    await projectOnIncoming(
      messageEvent('найди мне кто в екатеринбурге делает подвесы и обвесы', {
        threadId: 'order/8',
      }) as Extract<ChatEvent, { kind: 'message' }>,
      services,
    );
    const ids = { threadId: 'order/8', agentId: 'test-agent', operationId: 'o1' };
    const ctx = createToolContext(ids);
    const saved = await saveIntakeRequest.execute(
      { source: 'text', items: [{ name: 'подвесы и обвесы' }] } as never,
      deps,
      ctx,
    );
    const asked: string[] = [];
    const original = deps.web.search.bind(deps.web);
    deps.web.search = async (query, limit) => {
      asked.push(query);
      return original(query, limit);
    };
    await searchWeb.execute({ requestId: saved.requestId }, deps, ctx);
    expect(asked.length).toBeGreaterThan(0);
    expect(asked.every((query) => query.includes('Екатеринбург'))).toBe(true);
  });
});
