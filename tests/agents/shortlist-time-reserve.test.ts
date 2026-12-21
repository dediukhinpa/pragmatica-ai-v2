import { describe, expect, test } from 'bun:test';
import { FixedClock, MemoryWebPageReader, MemoryWebSearch } from '@business-ai/adapters';
import type { ToolContext, WebSearchHit } from '@business-ai/core';
import { MemoryWebCandidateEnricher } from '../../src/kit/adapters/memory/web-candidate-model';
import {
  WEB_TIME_RESERVE_NOTE,
  askManagerToChoose,
} from '../../src/agents/order-calc/ask-manager-to-choose';
import { buildShortlist } from '../../src/agents/order-calc/build-shortlist';
import { searchKnowledgeSuppliers, searchWeb } from '../../src/agents/order-calc/search-sources';
import {
  enrichShownSuppliers,
  type EnrichProgress,
} from '../../src/agents/order-calc/supplier-enrich';
import { loadProposal, loadSourceResult } from '../../src/agents/order-calc/state';
import {
  SEARCH_TIME_RESERVE_MS,
  SHORTLIST_TIME_RESERVE_MS,
  TIME_RESERVE_REASON,
  reserveLeftMs,
  reserveSignal,
  withinTurnReserve,
} from '../../src/agents/order-calc/turn-reserve';
import { CTX } from './support';
import { REQUEST_ID, buildOrderDeps, type OrderTestDeps } from './order-support';

/**
 * Запас времени хода (список 01.12.2026, п.9): не успели - уходит готовое с пометкой, и ничего
 * из собранного не теряется.
 */

const NOW = new Date('2026-12-01T09:00:00.000Z');
const clock = new FixedClock(NOW);
/** Ход, у которого до начала запаса осталось `leftMs`. */
const contextWith = (
  leftMs: number,
  reserveMs = SHORTLIST_TIME_RESERVE_MS,
  at: Date = NOW,
): ToolContext => ({ ...CTX, deadlineAtMs: at.getTime() + reserveMs + leftMs });

describe('withinTurnReserve', () => {
  test('срока нет или его хватает: действие выполняется целиком', async () => {
    const run = async (): Promise<string> => 'готово';
    const done = { done: true, value: 'готово' } as const;
    expect(await withinTurnReserve(clock, CTX, run)).toEqual(done);
    expect(await withinTurnReserve(clock, contextWith(10_000), run)).toEqual(done);
  });

  test('запас начался: действие не запускается; граница - ровно начало запаса', async () => {
    let calls = 0;
    const run = async (): Promise<void> => {
      calls += 1;
    };
    for (const left of [0, -1]) {
      expect(await withinTurnReserve(clock, contextWith(left), run)).toEqual({ done: false });
    }
    expect(calls).toBe(0);
    expect(reserveLeftMs(clock, contextWith(1), SHORTLIST_TIME_RESERVE_MS)).toBe(1);
  });

  test('живой срок важнее снимка: ожидание очередей продлевает ход', () => {
    const live = { ...contextWith(0), deadlineAt: () => NOW.getTime() + 500 };
    expect(reserveLeftMs(clock, live, 0)).toBe(500);
    expect(reserveLeftMs(clock, CTX, 0)).toBe(Number.POSITIVE_INFINITY);
  });

  test('зависшее действие не ждут, и оно получает сигнал', async () => {
    let signal: AbortSignal | undefined;
    const outcome = await withinTurnReserve(clock, contextWith(30), (bounded) => {
      signal = bounded.signal;
      return new Promise(() => undefined);
    });
    expect(outcome).toEqual({ done: false });
    expect(signal?.aborted).toBe(true);
  });

  test('сбой до срока и отмена хода пробрасываются: это не нехватка времени', async () => {
    const fail = withinTurnReserve(clock, contextWith(10_000), async () => {
      throw new Error('сбой');
    });
    await expect(fail).rejects.toThrow('сбой');
    const turn = new AbortController();
    const context = { ...contextWith(10_000), signal: turn.signal };
    const cancelled = withinTurnReserve(clock, context, async () => {
      turn.abort(new Error('отмена хода'));
      throw new Error('прервано');
    });
    await expect(cancelled).rejects.toThrow();
  });

  test('ход отменён, а действие зависло: отмена не выдаётся за нехватку времени', async () => {
    const turn = new AbortController();
    const context = { ...contextWith(30), signal: turn.signal };
    const hung = withinTurnReserve(clock, context, () => {
      turn.abort(new Error('отмена хода'));
      return new Promise(() => undefined);
    });
    await expect(hung).rejects.toThrow('отмена хода');
  });

  test('сигнал сравнения срабатывает в начале запаса и вместе с отменой хода', async () => {
    expect(reserveSignal(clock, CTX)).toBe(CTX.signal);
    const soon = reserveSignal(clock, contextWith(-5_000));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(soon?.aborted).toBe(true);
    const turn = new AbortController();
    const joined = reserveSignal(clock, { ...contextWith(60_000), signal: turn.signal });
    expect(joined?.aborted).toBe(false);
    turn.abort();
    expect(joined?.aborted).toBe(true);
  });
});

/** Заявка с двумя карточками базы без контактов: обогащение проверяет обе. */
async function withEnrichment(): Promise<OrderTestDeps> {
  const deps = await buildOrderDeps();
  deps.supplierEnrich = { concurrency: 1 };
  deps.webPageReader = new MemoryWebPageReader({}, {});
  return deps;
}

describe('сборка шорт-листа', () => {
  test('времени на обогащение нет: список сохранён, строки базы помечены', async () => {
    const deps = await withEnrichment();
    let searches = 0;
    deps.web.search = async () => {
      searches += 1;
      return [];
    };
    await searchKnowledgeSuppliers.execute({ requestId: REQUEST_ID }, deps, CTX);
    const context = contextWith(0, SHORTLIST_TIME_RESERVE_MS, deps.clock.now());
    await buildShortlist.execute({ requestId: REQUEST_ID, limit: 10 }, deps, context);
    const entries = (await loadProposal(deps, REQUEST_ID))?.entries ?? [];
    expect(entries.length).toBeGreaterThan(0);
    expect(entries.every((entry) => entry.unchecked === 'time')).toBe(true);
    expect(searches).toBe(0);
  });

  test('время вышло посреди обогащения: пометка только у непроверенных', async () => {
    const deps = await withEnrichment();
    const logged: Array<[string, unknown]> = [];
    deps.log = (event, fields) => logged.push([event, fields]);
    let searches = 0;
    deps.web.search = async () => {
      searches += 1;
      // Первая карточка проверяется до конца, на второй поиск зависает.
      return searches > 2 ? new Promise(() => undefined) : [];
    };
    await searchKnowledgeSuppliers.execute({ requestId: REQUEST_ID }, deps, CTX);
    const context = contextWith(300, SHORTLIST_TIME_RESERVE_MS, deps.clock.now());
    await buildShortlist.execute({ requestId: REQUEST_ID, limit: 10 }, deps, context);
    const entries = (await loadProposal(deps, REQUEST_ID))?.entries ?? [];
    const unchecked = entries.filter((entry) => entry.unchecked === 'time');
    expect(unchecked.length).toBeGreaterThan(0);
    expect(unchecked.length).toBeLessThan(entries.length);
    expect(logged).toContainEqual([
      'shortlist_time_reserve',
      { step: 'enrich', rows: unchecked.length },
    ]);
  });

  test('проверенные карточки не остаются в ожидающих, даже когда ничего не нашлось', async () => {
    const deps = await withEnrichment();
    deps.web.search = async () => [];
    await searchKnowledgeSuppliers.execute({ requestId: REQUEST_ID }, deps, CTX);
    await buildShortlist.execute({ requestId: REQUEST_ID, limit: 10 }, deps, CTX);
    const entries = (await loadProposal(deps, REQUEST_ID))?.entries ?? [];
    expect(entries.length).toBeGreaterThan(0);
    // Проверять было что: поиски по неполным карточкам действительно шли.
    let searches = 0;
    deps.web.search = async () => {
      searches += 1;
      return [];
    };
    const progress: EnrichProgress = { found: new Map() };
    // Новый ход: кэш поиска (.84, Q4c) живёт в пределах хода, повтор в том же ходе не ищет.
    await enrichShownSuppliers(deps, { ...CTX, turnNumber: CTX.turnNumber + 1 }, entries, progress);
    expect(searches).toBeGreaterThan(0);
    expect(progress.pending).toEqual(new Set());
  });

  test('обогащение выключено: пометки нет, даже если времени не осталось', async () => {
    const deps = await buildOrderDeps();
    await searchKnowledgeSuppliers.execute({ requestId: REQUEST_ID }, deps, CTX);
    const context = contextWith(0, SHORTLIST_TIME_RESERVE_MS, deps.clock.now());
    await buildShortlist.execute({ requestId: REQUEST_ID, limit: 10 }, deps, context);
    const entries = (await loadProposal(deps, REQUEST_ID))?.entries ?? [];
    expect(entries.some((entry) => entry.unchecked !== undefined)).toBe(false);
  });

  test('сбой дополнения с сайтов список не роняет, отмена хода пробрасывается', async () => {
    const deps = await buildOrderDeps();
    await searchKnowledgeSuppliers.execute({ requestId: REQUEST_ID }, deps, CTX);
    const logged: string[] = [];
    deps.log = (event) => logged.push(event);
    deps.webDetails = {
      industryDomains: [],
      add: async () => {
        throw new Error('сбой');
      },
    };
    await buildShortlist.execute({ requestId: REQUEST_ID, limit: 10 }, deps, CTX);
    expect((await loadProposal(deps, REQUEST_ID))?.entries.length).toBeGreaterThan(0);
    expect(logged).toContain('shortlist_web_details_failed');
    const context = { ...CTX, signal: AbortSignal.abort(new Error('отмена хода')) };
    const run = buildShortlist.execute({ requestId: REQUEST_ID, limit: 10 }, deps, context);
    await expect(run).rejects.toThrow('сбой');
  });
});

describe('поиск в интернете', () => {
  const HITS: WebSearchHit[] = ['alpha', 'beta'].map((name) => ({
    title: `Фабрика ${name}`,
    url: `https://${name}.test/`,
    snippet: 'Арматура',
  }));

  async function searched(leftMs: number): Promise<OrderTestDeps> {
    const deps = await buildOrderDeps();
    deps.web = new MemoryWebSearch(HITS);
    deps.webEnrichBudget = { maxCandidates: 10, maxQueries: 0, concurrency: 1 };
    const answer = { city: 'Казань', phone: '+7 843 555-01-01' };
    const enricher = new MemoryWebCandidateEnricher(() => answer);
    const extract = enricher.extract.bind(enricher);
    enricher.extract = async (input, options) =>
      input.url.includes('beta') ? new Promise(() => undefined) : extract(input, options);
    deps.webEnricher = enricher;
    const context = contextWith(leftMs, SEARCH_TIME_RESERVE_MS, deps.clock.now());
    await searchWeb.execute({ requestId: REQUEST_ID }, deps, context);
    return deps;
  }

  test('сайты не успели прочитать: кандидаты сохранены, у источника причина', async () => {
    const result = await loadSourceResult(await searched(0), REQUEST_ID, 'web');
    expect(result).toMatchObject({ status: 'ok', reason: TIME_RESERVE_REASON });
    expect(result?.candidates).toHaveLength(HITS.length);
    expect(result?.candidates.some((item) => item.city !== undefined)).toBe(false);
  });

  test('прочитанное до срока остаётся, и под списком об этом сказано', async () => {
    const deps = await searched(300);
    const result = await loadSourceResult(deps, REQUEST_ID, 'web');
    expect(result?.reason).toBe(TIME_RESERVE_REASON);
    expect(result?.candidates.map((item) => item.city)).toEqual(['Казань', undefined]);
    await buildShortlist.execute({ requestId: REQUEST_ID, limit: 10 }, deps, CTX);
    const version = (await loadProposal(deps, REQUEST_ID))?.version ?? '';
    await askManagerToChoose.execute({ requestId: REQUEST_ID, version }, deps, CTX);
    const texts = deps.chat.outbox.flatMap((item) => item.message?.text ?? []);
    expect(texts.filter((text) => text.includes(WEB_TIME_RESERVE_NOTE))).toHaveLength(1);
  });
});
