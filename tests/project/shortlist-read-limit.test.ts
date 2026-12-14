import { afterAll, describe, expect, test } from 'bun:test';
import { MemoryWebPageReader } from '@business-ai/adapters';
import {
  WEB_URL_READ_MAX_PER_TURN,
  WebSearchLimiter,
  runAuditedWebUrlRead,
  type ToolContext,
  type WebPage,
  type WebSearchHit,
} from '@business-ai/core';
import { removeTempDirs } from '@business-ai/testing';
import type { IndustrySitesSettings } from '../../src/agents/order-calc/deps';
import type { ShortlistEntry } from '../../src/kit/domain/shortlist';
import { pragmatikaRuntime } from '../../src/runtime';
import { createShortlistWebDetails } from '../../src/shortlist-web-details';
import { buildPragmatika } from './support';
import { buildDiscoveryWorld, employeeContext, hit } from './supplier-discovery-support';

/**
 * Пределы чтения страниц (бой 14.12): «проверка прервана» у последних строк шорт-листа - страницы
 * других сайтов упирались в общий счётчик чтений по адресу (12 за ход). Данные выдуманные.
 */

afterAll(removeTempDirs);

const ROWS = 10;
const INDUSTRY: IndustrySitesSettings = {
  domains: [],
  searchesPerSupplier: 1,
  searchesPerCall: 10,
  pagesPerSupplier: 2,
};
/** Широкий предел поисков: проверяются чтения страниц. */
const WIDE_LIMIT = 500;

const rows = (count: number): ShortlistEntry[] =>
  Array.from({ length: count }, (_, index) => ({
    supplierId: `s${index}`,
    name: `ООО «Мануфактура s${index}»`,
    sources: ['knowledge'],
    score: 1,
    references: [],
    kinds: ['stock'],
    website: `s${index}.test`,
  }));

/** Две страницы разных сайтов на каждый поиск. */
const HITS: readonly WebSearchHit[] = [
  hit('katalog-a.test', 'Обзор', '', '/obzor'),
  hit('katalog-b.test', 'Обзор', '', '/obzor'),
];

describe('чтение страниц при проверке строк шорт-листа', () => {
  /** `spent` - сколько страниц по адресу тот же ход уже прочитал до проверки строк. */
  async function check(spent: number) {
    const world = await buildDiscoveryWorld({
      hitsBySearch: Array.from({ length: ROWS }, () => HITS),
    });
    const urls: Record<string, WebPage> = {};
    for (const { url } of HITS) urls[url] = { url, text: 'Обзор рынка' };
    const reader = new MemoryWebPageReader({}, urls);
    const events: string[] = [];
    const { clock } = world.deps;
    world.deps.webPageReader = reader;
    world.deps.log = (event) => void events.push(event);
    world.deps.webSearchLog = (event) => void events.push(event);
    world.deps.webSearchLimiter = new WebSearchLimiter({
      clock, maxPerTurn: WIDE_LIMIT, userMaxPerWindow: WIDE_LIMIT,
    });
    // Общий счётчик хода - как был на бою.
    world.deps.webUrlReadLimiter = new WebSearchLimiter({
      clock, maxPerTurn: WEB_URL_READ_MAX_PER_TURN, userMaxPerWindow: WIDE_LIMIT,
    });
    const details = createShortlistWebDetails(world.deps, { industry: INDUSTRY });
    const context: ToolContext = employeeContext();
    for (let read = 0; read < spent; read += 1) {
      await runAuditedWebUrlRead(world.deps, context, 'https://drugoe.test/stranica');
    }
    const before = reader.urlCalls.length;
    const list = await details.add(context, rows(ROWS), {
      products: ['Ваза фарфоровая'],
      technology: '',
    });
    const industryReads = reader.urlCalls
      .slice(before)
      .filter((url) => HITS.some((item) => item.url === url));
    return { list, events, industryReads };
  }

  test.each([0, WEB_URL_READ_MAX_PER_TURN])(
    '10 строк по 2 страницы проверяются все, уже прочитано за ход: %d',
    async (spent) => {
      const { list, events, industryReads } = await check(spent);
      expect(industryReads).toHaveLength(ROWS * INDUSTRY.pagesPerSupplier);
      expect(list.flatMap((row) => row.unchecked ?? [])).toEqual([]);
      expect(events).not.toContain('web_fetch_rate_limited');
    },
  );
});

describe('пределы чтения страниц в сборке (x10, решение владельца 14.12)', () => {
  type Name = 'webUrlReadLimiter' | 'webFetchLimiter' | 'webSearchLimiter';

  /** Сколько чтений даёт лимитер: за один ход и за окно (по ходу на чтение). */
  function capacity(name: Name, env: Record<string, string> = {}): [number, number] {
    const count = (turnOf: (index: number) => number): number => {
      buildPragmatika(env);
      const limiter = pragmatikaRuntime()?.orderCalc[name];
      if (limiter === undefined) throw new Error('лимитер не собран');
      for (let index = 0; ; index += 1) {
        try {
          limiter.acquire({
            threadId: 'thread-1',
            turnNumber: turnOf(index),
            initiator: { kind: 'user', userId: 'u-1' },
          });
        } catch {
          return index;
        }
      }
    };
    return [count(() => 1), count((index) => index)];
  }

  test('страницы по адресу: 120 за ход, 600 за окно', () => {
    expect(capacity('webUrlReadLimiter')).toEqual([120, 600]);
  });

  test('сайты: 600 за окно, без раздела чтения сайтов - 600 за ход', () => {
    expect(capacity('webFetchLimiter')).toEqual([600, 600]);
  });

  test('поиски: 600 за ход, 2000 за окно, выше потолка переменной платформы', () => {
    expect(capacity('webSearchLimiter')).toEqual([600, 2000]);
  });
});
