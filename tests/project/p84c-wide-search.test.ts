import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { YandexWebSearch } from '@business-ai/adapters';
import { WebSearchLimiter, runAuditedWebSearch } from '@business-ai/core';

import { runTurnWebSearch } from '../../src/web-search-turn';
import {
  WEB_SEARCH_CORE_LIMIT,
  WEB_SEARCH_GROUPS_DEFAULT,
  WideWebSearch,
  searchGroupsOf,
} from '../../src/wide-web-search';
import { buildDiscoveryWorld, employeeContext } from './supplier-discovery-support';

/** F25: широкая выдача плановых запросов поверх ядра, которое режет поиск до десяти. */

const FIXTURE_DIR = join(import.meta.dir, '..', 'fixtures', 'p84-yandex-s2-100');
const QUERY = 'термокружка металлическая чёрная 700 мл оптом';
const NARROW_LIMIT = 5;

/** Яндекс по записи ответа: тела запросов копятся, ответ один и тот же. */
function yandexOnRecording(): { web: YandexWebSearch; bodies: Array<Record<string, unknown>> } {
  const raw = readFileSync(join(FIXTURE_DIR, 'q1.json'), 'utf8');
  const bodies: Array<Record<string, unknown>> = [];
  const web = new YandexWebSearch({
    apiKey: 'test-key',
    folderId: 'test-folder',
    minIntervalMs: 0,
    fetch: async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return new Response(raw, { status: 200, headers: { 'content-type': 'application/json' } });
    },
  });
  return { web, bodies };
}

/** Лимитер, считающий списания: один широкий запрос - одно списание. */
class CountingLimiter extends WebSearchLimiter {
  acquired = 0;
  override acquire(...args: Parameters<WebSearchLimiter['acquire']>): void {
    this.acquired += 1;
    super.acquire(...args);
  }
}

async function worldWith(web: YandexWebSearch | WideWebSearch) {
  const world = await buildDiscoveryWorld({ hitsBySearch: [] });
  const limiter = new CountingLimiter({
    clock: world.deps.clock,
    maxPerTurn: 100,
    userMaxPerWindow: 1000,
  });
  // тестовый мир типизирован памятным поиском; подменяем на настоящий адаптер поиска
  Object.assign(world.deps, { web });
  world.deps.webSearchLimiter = limiter;
  return { deps: world.deps, limiter };
}

const groupsOf = (body: Record<string, unknown> | undefined): unknown =>
  (body?.['groupSpec'] as Record<string, unknown> | undefined)?.['groupsOnPage'];

describe('F25: широкий поиск', () => {
  test('плановый запрос: одно списание, хитов больше десяти, все очищены', async () => {
    const { web, bodies } = yandexOnRecording();
    const { deps, limiter } = await worldWith(new WideWebSearch(web, WEB_SEARCH_GROUPS_DEFAULT));
    const out = await runTurnWebSearch(deps, employeeContext('op-wide-1'), QUERY, {
      limit: WEB_SEARCH_CORE_LIMIT,
      wide: true,
    });
    expect(out.hits.length).toBeGreaterThan(WEB_SEARCH_CORE_LIMIT);
    expect(out.hits.length).toBeLessThanOrEqual(WEB_SEARCH_GROUPS_DEFAULT);
    expect(limiter.acquired).toBe(1);
    expect(bodies).toHaveLength(1);
    expect(groupsOf(bodies[0])).toBe(String(WEB_SEARCH_GROUPS_DEFAULT));
    for (const hit of out.hits) {
      expect(hit.url).toMatch(/^https?:\/\//u);
      expect(hit.title).not.toMatch(/[\r\n\t]/u);
      expect(hit.snippet).not.toMatch(/[\r\n\t]/u);
      expect(Object.keys(hit).sort()).toEqual(['snippet', 'title', 'url']);
    }
  });

  test('вторая попытка того же запроса в ходе берёт кэш, без нового списания', async () => {
    const { web, bodies } = yandexOnRecording();
    const { deps, limiter } = await worldWith(new WideWebSearch(web, WEB_SEARCH_GROUPS_DEFAULT));
    const context = employeeContext('op-wide-2');
    const first = await runTurnWebSearch(deps, context, QUERY, { limit: 10, wide: true });
    const again = await runTurnWebSearch(deps, context, QUERY, { limit: 10, wide: true });
    expect(again.hits).toEqual(first.hits);
    expect(limiter.acquired).toBe(1);
    expect(bodies).toHaveLength(1);
  });

  test('без пометки «широкий» путь прежний: десять групп, не больше десяти хитов', async () => {
    const { web, bodies } = yandexOnRecording();
    const { deps } = await worldWith(new WideWebSearch(web, WEB_SEARCH_GROUPS_DEFAULT));
    const out = await runTurnWebSearch(deps, employeeContext('op-wide-3'), QUERY, { limit: 10 });
    expect(out.hits.length).toBeLessThanOrEqual(WEB_SEARCH_CORE_LIMIT);
    expect(groupsOf(bodies[0])).toBe(String(WEB_SEARCH_CORE_LIMIT));
  });

  test('YANDEX_SEARCH_GROUPS=10: пометка ничего не меняет, тело запроса прежнее', async () => {
    const plain = yandexOnRecording();
    const wrapped = yandexOnRecording();
    const { deps } = await worldWith(new WideWebSearch(wrapped.web, WEB_SEARCH_CORE_LIMIT));
    const out = await runTurnWebSearch(deps, employeeContext('op-wide-4'), QUERY, {
      limit: 10,
      wide: true,
    });
    const { deps: oldDeps } = await worldWith(plain.web);
    const old = await runTurnWebSearch(oldDeps, employeeContext('op-wide-4'), QUERY, {
      limit: 10,
    });
    expect(out.hits).toEqual(old.hits);
    expect(JSON.stringify(wrapped.bodies)).toBe(JSON.stringify(plain.bodies));
  });

  test('обычный сервис без обёртки: пометка не действует', async () => {
    const { web, bodies } = yandexOnRecording();
    const { deps } = await worldWith(web);
    const out = await runTurnWebSearch(deps, employeeContext('op-wide-5'), QUERY, {
      limit: 10,
      wide: true,
    });
    expect(out.hits.length).toBeLessThanOrEqual(WEB_SEARCH_CORE_LIMIT);
    expect(groupsOf(bodies[0])).toBe(String(WEB_SEARCH_CORE_LIMIT));
  });

  test('обогащение по сайту (site:) остаётся узким даже с пометкой', async () => {
    const { web, bodies } = yandexOnRecording();
    const { deps } = await worldWith(new WideWebSearch(web, WEB_SEARCH_GROUPS_DEFAULT));
    const out = await runTurnWebSearch(deps, employeeContext('op-wide-6'), 'site:x.test ручки', {
      limit: NARROW_LIMIT,
      siteDomain: 'x.test',
      wide: true,
    });
    expect(out.hits.length).toBeLessThanOrEqual(NARROW_LIMIT);
    expect(groupsOf(bodies[0])).toBe(String(NARROW_LIMIT));
  });

  test('инструмент агента (прямой вызов ядра, не плановый) остаётся узким', async () => {
    const { web, bodies } = yandexOnRecording();
    const { deps } = await worldWith(new WideWebSearch(web, WEB_SEARCH_GROUPS_DEFAULT));
    const out = await runAuditedWebSearch(deps, employeeContext('op-wide-7'), QUERY, {
      limit: WEB_SEARCH_CORE_LIMIT,
    });
    expect(out.hits.length).toBeLessThanOrEqual(WEB_SEARCH_CORE_LIMIT);
    expect(groupsOf(bodies[0])).toBe(String(WEB_SEARCH_CORE_LIMIT));
  });

  test('число групп: пусто и мусор - сто, остальное в пределах API', () => {
    expect(searchGroupsOf(undefined)).toBe(WEB_SEARCH_GROUPS_DEFAULT);
    expect(searchGroupsOf(Number.NaN)).toBe(WEB_SEARCH_GROUPS_DEFAULT);
    expect(searchGroupsOf(10)).toBe(WEB_SEARCH_CORE_LIMIT);
    expect(searchGroupsOf(500)).toBe(WEB_SEARCH_GROUPS_DEFAULT);
    expect(searchGroupsOf(0)).toBe(1);
  });
});
