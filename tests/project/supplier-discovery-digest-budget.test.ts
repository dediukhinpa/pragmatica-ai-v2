import { describe, expect, test } from 'bun:test';
import type { ToolContext, WebPage } from '@business-ai/core';

import {
  DIGEST_V2_CALL_BUDGET_MS,
  DIGEST_V2_CONCURRENCY,
  findSuppliersForBase,
} from '../../src/supplier-discovery';
import {
  buildDiscoveryWorld,
  companyPage,
  employeeContext,
  hit,
  sentTexts,
  sitePages,
} from './supplier-discovery-support';
import { VirtualTime } from './virtual-time';

/*
 * Потолок времени и параллель сводок схемы v2 в пополнении базы (patch-145). Время виртуальное:
 * чтения сайта схемой и модель сводки - подделки с задержкой. Без схемы (`current`) - как
 * раньше: по три и без потолка. Данные синтетические (домены `.test`).
 */

const QUERY = 'ёлочные игрушки';
const NO_DIGEST = 'Сводки нет';
const TIME_OUT = 'supplier_digest_time_out';
const SECOND = 1_000;

interface Options {
  /** Время чтения сайта схемой по кандидатам, мс; нет - схема выключена (`current`). */
  readMs?: readonly number[];
  /** Кандидаты, чьё чтение не слышит отмену (зависшее соединение). */
  deaf?: readonly number[];
  digestMs: number;
  /** Кандидаты, чья модель сводки не слышит отмену. */
  deafDigest?: readonly number[];
  /** Время каждого платного поиска, мс. */
  searchMs?: number;
  /** Кандидатов в выдаче каждого поиска (по умолчанию все в первом). */
  searches?: readonly number[];
  /** Отмена хода на этой миллисекунде. */
  cancelAtMs?: number;
  /** Сколько кандидатов без схемы (для `current`). */
  candidates?: number;
}

interface Outcome {
  ms: number;
  /** Строки списка сводок по номерам: есть ли сводка. */
  digests: boolean[];
  events: Array<Record<string, unknown>>;
  schemeCalls: number;
  aborted: number;
  error?: unknown;
}

const hostOf = (index: number): string => `budget-${index + 1}.test`;
const indexOf = (url: string): number => Number(new URL(url).hostname.match(/\d+/u)?.[0]) - 1;

async function run(options: Options): Promise<Outcome> {
  const total = options.readMs?.length ?? options.candidates ?? 0;
  const searches = options.searches ?? [total];
  let next = 0;
  const hitsBySearch = searches.map((size) =>
    Array.from({ length: size }, () => {
      const index = next;
      next += 1;
      return hit(hostOf(index), `Бюджет-${index + 1}`, QUERY, '/catalog/');
    }),
  );
  const pages = Object.fromEntries(
    Array.from({ length: total }, (_, index) => [
      hostOf(index),
      companyPage({ legal: `ООО «Бюджет-${index + 1}»` }),
    ]),
  );
  const world = await buildDiscoveryWorld({ hitsBySearch, pages: sitePages(pages) });
  const { deps } = world;
  const time = new VirtualTime(deps.clock);
  const outcome: Outcome = { ms: 0, digests: [], events: [], schemeCalls: 0, aborted: 0 };
  deps.log = (event, fields) => {
    if (event === TIME_OUT) outcome.events.push({ ...fields });
  };
  deps.supplierDigester = {
    async digest(input, { signal }) {
      const index = Number(input.name.match(/\d+/u)?.[0]) - 1;
      const deaf = options.deafDigest?.includes(index) === true;
      await time.sleep(options.digestMs, deaf ? undefined : signal);
      return { items: [] };
    },
  };
  const search = deps.web.search.bind(deps.web);
  deps.web.search = async (...args) => {
    await time.sleep(options.searchMs ?? 0);
    return search(...args);
  };
  const readMs = options.readMs;
  if (readMs !== undefined) {
    deps.supplierDigestScheme = {
      async readPages(_host, context, input): Promise<WebPage[]> {
        outcome.schemeCalls += 1;
        const index = indexOf(input.hitUrl);
        const deaf = options.deaf?.includes(index) === true;
        try {
          await time.sleep(readMs[index] ?? 0, deaf ? undefined : context.signal);
        } catch (error) {
          outcome.aborted += 1;
          throw error;
        }
        return [{ url: input.hitUrl, text: `Ёлочные игрушки от 100 руб., сайт ${index + 1}.` }];
      },
    };
  }
  const controller = new AbortController();
  const context: ToolContext = { ...employeeContext(), signal: controller.signal };
  try {
    await time.run(async () => {
      if (options.cancelAtMs !== undefined) {
        void time.sleep(options.cancelAtMs).then(() => controller.abort(new Error('cancel')));
      }
      await findSuppliersForBase.execute({ query: QUERY }, deps, context);
    });
  } catch (error) {
    outcome.error = error;
  }
  outcome.ms = time.now;
  const list = sentTexts(deps).filter((text) => text.startsWith('Сводки по кандидатам'));
  outcome.digests = list
    .flatMap((text) => text.split('\n\n').slice(1))
    .map((item) => !item.includes(NO_DIGEST));
  return outcome;
}

describe('сводки схемы v2: потолок времени вызова и параллель', () => {
  test('десять кандидатов идут разом: вызов длится как один кандидат, все со сводкой', async () => {
    expect(DIGEST_V2_CONCURRENCY).toBe(10);
    const result = await run({ readMs: Array(10).fill(20 * SECOND), digestMs: 10 * SECOND });
    expect(result.digests).toEqual(Array(10).fill(true));
    expect(result.events).toEqual([]);
    // По три кандидата было бы четыре круга по 30 с - за потолком.
    expect(result.ms).toBe(30 * SECOND);
  });

  test('не успевший к потолку кандидат - без сводки, событие с числами, вызов не ждёт', async () => {
    expect(DIGEST_V2_CALL_BUDGET_MS).toBe(60 * SECOND);
    const result = await run({
      // Граница: 54,999 + 5 с = 59,999 с - успел; 55,001 + 5 с - нет.
      readMs: [10 * SECOND, 54_999, 20 * SECOND, 55_001, 200 * SECOND],
      deaf: [4],
      digestMs: 5 * SECOND,
    });
    expect(result.digests).toEqual([true, true, true, false, false]);
    expect(result.events).toEqual([{ candidates: 5, late: 2, budgetMs: 60 * SECOND }]);
    // Зависшее чтение (200 с, отмену не слышит) вызов не держит.
    expect(result.ms).toBe(60 * SECOND);
  });

  test('потолок общий на вызов: второй поиск получает только остаток', async () => {
    const result = await run({
      readMs: Array(4).fill(40 * SECOND),
      digestMs: 0,
      searches: [2, 2],
    });
    expect(result.digests).toEqual([true, true, false, false]);
    expect(result.events).toEqual([{ candidates: 2, late: 2, budgetMs: 60 * SECOND }]);
    expect(result.aborted).toBe(2);
    expect(result.ms).toBe(60 * SECOND);
  });

  test('потолок исчерпан к следующему поиску: схема не вызывается вовсе', async () => {
    const result = await run({
      readMs: [70 * SECOND, 70 * SECOND],
      digestMs: 0,
      searches: [1, 1],
    });
    expect(result.schemeCalls).toBe(1);
    expect(result.digests).toEqual([false, false]);
    expect(result.events).toEqual([
      { candidates: 1, late: 1, budgetMs: 60 * SECOND },
      { candidates: 1, late: 1, budgetMs: 60 * SECOND },
    ]);
  });

  test('сводка, досчитанная после потолка, в список не попадает', async () => {
    // Поиск 5 с: сводки с 5 с, потолок - 65 с; модель не слышит отмену и отвечает на 66 с,
    // а список показывается после второго поиска, на 70 с.
    const result = await run({
      readMs: [50 * SECOND, 50 * SECOND],
      deafDigest: [0],
      digestMs: 11 * SECOND,
      searches: [1, 1],
      searchMs: 5 * SECOND,
    });
    expect(result.ms).toBe(70 * SECOND);
    expect(result.digests).toEqual([false, false]);
    expect(result.events).toHaveLength(2);
  });

  test('отмена хода во время сводок пробрасывается, как раньше', async () => {
    const result = await run({
      readMs: [20 * SECOND, 20 * SECOND],
      digestMs: SECOND,
      cancelAtMs: 5 * SECOND,
    });
    expect(result.error).toBeDefined();
    expect(result.events).toEqual([]);
  });

  test('без схемы (current) - без потолка и по три, как раньше', async () => {
    const result = await run({ candidates: 4, digestMs: 70 * SECOND });
    expect(result.digests).toEqual([true, true, true, true]);
    expect(result.events).toEqual([]);
    // Четыре сводки по 70 с по три одновременно - два круга.
    expect(result.ms).toBe(140 * SECOND);
  });
});
