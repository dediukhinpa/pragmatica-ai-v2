import { describe, expect, test } from 'bun:test';
import { WebSearchLimiter, isWebSearchLimited } from '@business-ai/core';

import {
  WEB_SEARCHES_PER_TURN_MAX,
  WEB_SEARCHES_RESERVED_FOR_MAIN,
  runTurnWebSearch,
} from '../../src/web-search-turn';
import { buildDiscoveryWorld, employeeContext, hit } from './supplier-discovery-support';

/** .84 Q4c: кэш поиска по (запрос, домен) в пределах хода и предел числа поисков на ход. */

const REPEATS = 3;

describe('Q4c: поиск на ход', () => {
  test('повтор того же запроса в ходе не уходит в поиск второй раз', async () => {
    const world = await buildDiscoveryWorld({
      hitsBySearch: [[hit('a.test', 'Сайт a', 'Блокноты')]],
    });
    const context = employeeContext('op-cache-1');
    const first = await runTurnWebSearch(world.deps, context, 'Блокноты Москва', { limit: 5 });
    for (let i = 0; i < REPEATS; i += 1) {
      const again = await runTurnWebSearch(world.deps, context, '  блокноты   москва ', {
        limit: 5,
      });
      expect(again.hits).toEqual(first.hits);
    }
    expect(world.searches).toHaveLength(1);
  });

  test('тот же запрос на другом домене и в другом ходе - отдельный поиск', async () => {
    const world = await buildDiscoveryWorld({ hitsBySearch: [] });
    await runTurnWebSearch(world.deps, employeeContext('op-cache-2'), 'ручки', { limit: 5 });
    await runTurnWebSearch(world.deps, { ...employeeContext(), turnNumber: 7 }, 'ручки', {
      limit: 5,
    });
    await runTurnWebSearch(world.deps, employeeContext('op-cache-2'), 'site:x.test ручки', {
      limit: 5,
      siteDomain: 'x.test',
    });
    expect(world.searches).toHaveLength(3);
  });

  test('после предела хода поиск отказывает как исчерпанный лимит', async () => {
    const world = await buildDiscoveryWorld({ hitsBySearch: [] });
    world.deps.webSearchLimiter = new WebSearchLimiter({
      clock: world.deps.clock,
      maxPerTurn: 100,
      userMaxPerWindow: 1000,
    });
    const context = employeeContext('op-cache-3');
    for (let i = 0; i < WEB_SEARCHES_PER_TURN_MAX; i += 1) {
      await runTurnWebSearch(world.deps, context, `запрос ${i}`, { limit: 5 });
    }
    let failure: unknown;
    try {
      await runTurnWebSearch(world.deps, context, 'ещё один', { limit: 5 });
    } catch (error) {
      failure = error;
    }
    expect(isWebSearchLimited(failure)).toBe(true);
    expect(world.searches).toHaveLength(WEB_SEARCHES_PER_TURN_MAX);
  });
});

describe('Q4c: второстепенные запросы отсекаются первыми', () => {
  test('основным остаётся запас, второстепенные упираются в меньший порог', async () => {
    const world = await buildDiscoveryWorld({ hitsBySearch: [] });
    world.deps.webSearchLimiter = new WebSearchLimiter({
      clock: world.deps.clock,
      maxPerTurn: 100,
      userMaxPerWindow: 1000,
    });
    const context = employeeContext('op-cache-4');
    const optionalRoom = WEB_SEARCHES_PER_TURN_MAX - WEB_SEARCHES_RESERVED_FOR_MAIN;
    for (let i = 0; i < optionalRoom; i += 1) {
      await runTurnWebSearch(world.deps, context, `реквизиты ${i}`, { limit: 5, optional: true });
    }
    let failure: unknown;
    try {
      await runTurnWebSearch(world.deps, context, 'реквизиты ещё', { limit: 5, optional: true });
    } catch (error) {
      failure = error;
    }
    expect(isWebSearchLimited(failure)).toBe(true);
    // Основной запрос проходит: запас за ним.
    await runTurnWebSearch(world.deps, context, 'основной запрос', { limit: 5 });
    expect(world.searches).toHaveLength(optionalRoom + 1);
  });
});

describe('Q4c: копии зависимостей делят счёт хода', () => {
  test('поиск через копию deps тратит тот же предел хода', async () => {
    const world = await buildDiscoveryWorld({ hitsBySearch: [] });
    world.deps.webSearchLimiter = new WebSearchLimiter({
      clock: world.deps.clock,
      maxPerTurn: 100,
      userMaxPerWindow: 1000,
    });
    const context = employeeContext('op-cache-5');
    const copy = { ...world.deps };
    for (let i = 0; i < WEB_SEARCHES_PER_TURN_MAX; i += 1) {
      await runTurnWebSearch(i % 2 === 0 ? world.deps : copy, context, `запрос ${i}`, {
        limit: 5,
      });
    }
    let failure: unknown;
    try {
      await runTurnWebSearch(copy, context, 'лишний', { limit: 5 });
    } catch (error) {
      failure = error;
    }
    expect(isWebSearchLimited(failure)).toBe(true);
  });
});
