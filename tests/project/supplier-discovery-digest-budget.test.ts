import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import {
  runAuditedWebUrlRead,
  type ToolContext,
  type WebPage,
  type WebPageReadOutcome,
} from '@business-ai/core';

import {
  DIGEST_V2_CALL_BUDGET_MS,
  DIGEST_V2_CANDIDATE_BUDGET_MS,
  DIGEST_V2_CONCURRENCY,
  DIGEST_V2_DIGEST_RESERVE_MS,
  findSuppliersForBase,
} from '../../src/supplier-discovery';
import { SiteDigestSchemeV2, digestHostHash } from '../../src/supplier-digest-v2';
import {
  DIGEST_EMBED_BUDGET_MS,
  DigestEmbedQueue,
  type DigestEmbedder,
} from '../../src/supplier-digest-embed';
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
 * Потолки времени и параллель сводок схемы v2 в пополнении базы (patch-145, patch-147). Время
 * виртуальное: чтение сайта схемой (через `runAuditedWebUrlRead` платформы) и модель сводки -
 * подделки с задержкой. С patch-147 у кандидата свой потолок, сводки второго поиска стартуют,
 * не дожидаясь первого, у вызова общий потолок от первой сводки (240 с, запас модели
 * 120 с, вызов 300 с; сценарии считаются от констант). Без схемы (`current`) - как раньше: по три
 * и без потолка. Данные синтетические (домены `.test`).
 */

const QUERY = 'ёлочные игрушки';
const NO_DIGEST = 'Сводки нет';
const TIME_OUT = 'supplier_digest_time_out';
const FETCH_ERROR = 'web_fetch_error';
const READ_CANCELLED = 'supplier_digest_read_cancelled';
const SECOND = 1_000;
/** Коротко: потолок кандидата, запас модели сводки и потолок вызова. */
const BUDGET = DIGEST_V2_CANDIDATE_BUDGET_MS;
const RESERVE = DIGEST_V2_DIGEST_RESERVE_MS;
const CALL = DIGEST_V2_CALL_BUDGET_MS;

interface Options {
  /** Время чтения страницы выдачи схемой по кандидатам, мс; нет - схема выключена (`current`). */
  readMs?: readonly number[];
  /** Кандидаты, чьё чтение не слышит отмену (зависшее соединение). */
  deaf?: readonly number[];
  /** Кандидаты, чьё чтение - сбой сайта (без задержки). */
  broken?: readonly number[];
  digestMs: number;
  /** Кандидаты, чья модель сводки не слышит отмену. */
  deafDigest?: readonly number[];
  /** Время каждого платного поиска, мс. */
  searchMs?: number;
  /** Этот по счёту поиск (с нуля) - сбой сервиса поиска. */
  failSearch?: number;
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
  /** События чтений страниц: сбой сайта или отмена потолком (имя и поля). */
  reads: Array<{ event: string; fields: Record<string, unknown> }>;
  /** Когда стартовала схема у каждого кандидата, мс. */
  starts: number[];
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
  const outcome: Outcome = {
    ms: 0,
    digests: [],
    events: [],
    reads: [],
    starts: [],
    schemeCalls: 0,
    aborted: 0,
  };
  deps.log = (event, fields) => {
    if (event === TIME_OUT) outcome.events.push({ ...fields });
    if (event === READ_CANCELLED) outcome.reads.push({ event, fields: { ...fields } });
  };
  deps.webSearchLog = (event, fields) => {
    if (event === FETCH_ERROR || event === READ_CANCELLED) {
      outcome.reads.push({ event, fields: { ...fields } });
    }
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
  let searched = 0;
  deps.web.search = async (...args) => {
    await time.sleep(options.searchMs ?? 0);
    searched += 1;
    if (searched - 1 === options.failSearch) throw new Error('search down');
    return search(...args);
  };
  const readMs = options.readMs;
  if (readMs !== undefined) {
    // Чтение адреса схемой: задержка до ответа сайта, отмена сигналом - как у настоящего.
    const readUrl = world.reader.readUrl.bind(world.reader);
    world.reader.readUrl = async (url: string, readOptions?: { signal?: AbortSignal }) => {
      const index = indexOf(url);
      if (options.broken?.includes(index) === true) throw new Error('connection reset');
      const deaf = options.deaf?.includes(index) === true;
      await time.sleep(readMs[index] ?? 0, deaf ? undefined : readOptions?.signal);
      return readUrl(url);
    };
    deps.supplierDigestScheme = {
      async readPages(host, context, input): Promise<WebPage[]> {
        outcome.schemeCalls += 1;
        outcome.starts[indexOf(input.hitUrl)] = time.now;
        input.onStage?.('read');
        try {
          await runAuditedWebUrlRead(host, context, input.hitUrl, { charge: false });
        } catch (error) {
          if (context.signal?.aborted === true) outcome.aborted += 1;
          throw error;
        }
        const index = indexOf(input.hitUrl);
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
  const list = sentTexts(deps).filter((text) => text.startsWith('Нашёл кандидатов'));
  outcome.digests = list
    // Карточки кандидатов (11.12): каждая начинается с жирного «**N. …».
    .flatMap((text) => text.split(/\n\n(?=\*\*)/u).slice(1))
    .map((item) => !item.includes(NO_DIGEST));
  return outcome;
}

const timeOut = (
  index: number,
  stage: string,
  limit: 'candidate' | 'call' = 'candidate',
  budgetMs = DIGEST_V2_CANDIDATE_BUDGET_MS,
): Record<string, unknown> => ({ stage, limit, budgetMs, hostHash: digestHostHash(hostOf(index)) });

describe('сводки схемы v2: свой потолок у кандидата, общий у вызова, параллель', () => {
  test('десять кандидатов идут разом: вызов длится как один кандидат, все со сводкой', async () => {
    expect(DIGEST_V2_CONCURRENCY).toBe(10);
    const result = await run({ readMs: Array(10).fill(20 * SECOND), digestMs: 10 * SECOND });
    expect(result.digests).toEqual(Array(10).fill(true));
    expect(result.events).toEqual([]);
    // По три кандидата было бы четыре круга по 30 с.
    expect(result.ms).toBe(30 * SECOND);
  });

  test('не успевший к своему потолку - без сводки, событие с этапом, вызов не ждёт', async () => {
    expect(DIGEST_V2_CANDIDATE_BUDGET_MS).toBe(240 * SECOND);
    const result = await run({
      // Граница: потолок - 5 с - 1 мс + 5 с модели - успел; + 1 мс - нет (не успела модель).
      readMs: [
        10 * SECOND,
        BUDGET - 5 * SECOND - 1,
        20 * SECOND,
        BUDGET - 5 * SECOND + 1,
        4 * BUDGET,
      ],
      deaf: [4],
      digestMs: 5 * SECOND,
    });
    expect(result.digests).toEqual([true, true, true, false, false]);
    expect(result.events).toEqual([timeOut(3, 'digest'), timeOut(4, 'read')]);
    // Зависшее чтение (вчетверо дольше потолка, отмену не слышит) вызов не держит.
    expect(result.ms).toBe(BUDGET);
  });

  test('второй поиск не ждёт сводок первого и не делит с ними потолок', async () => {
    // patch-145: общий потолок 60 с на вызов - второй поиск получал остаток и сводок не было.
    const result = await run({
      readMs: Array(4).fill(40 * SECOND),
      digestMs: 0,
      searches: [2, 2],
      searchMs: 5 * SECOND,
    });
    expect(result.digests).toEqual([true, true, true, true]);
    expect(result.events).toEqual([]);
    // Кандидаты второго поиска стартуют после второго поиска, а не после сводок первого.
    expect(result.starts).toEqual([5 * SECOND, 5 * SECOND, 10 * SECOND, 10 * SECOND]);
    expect(result.ms).toBe(50 * SECOND);
  });

  test('общий потолок вызова 300 с от первой сводки урезает поздний старт', async () => {
    expect(DIGEST_V2_CALL_BUDGET_MS).toBe(300 * SECOND);
    // Поиск 150 с: сводки первого - с 150 с (потолок вызова 450 с), второго - с 300 с: 150 с.
    const result = await run({
      readMs: [160 * SECOND, 160 * SECOND],
      digestMs: 0,
      searches: [1, 1],
      searchMs: 150 * SECOND,
    });
    expect(result.digests).toEqual([true, false]);
    expect(result.events).toEqual([timeOut(1, 'read', 'call', CALL - 150 * SECOND)]);
    expect(result.ms).toBe(150 * SECOND + CALL);
  });

  test('потолок вызова исчерпан к следующему поиску: схема не вызывается вовсе', async () => {
    const result = await run({
      readMs: [10 * SECOND, 10 * SECOND],
      digestMs: 0,
      searches: [1, 1],
      searchMs: CALL + 10 * SECOND,
    });
    expect(result.schemeCalls).toBe(1);
    expect(result.digests).toEqual([true, false]);
    expect(result.events).toEqual([timeOut(1, 'start', 'call', 0)]);
  });

  test('сводка, досчитанная после потолка, в список не попадает', async () => {
    // Первый: старт 5 с, потолок 5 с + потолок; модель не слышит отмену и отвечает через 2 с
    // после потолка - раньше списка: второй кандидат (старт 10 с) заканчивает ещё через 2 с.
    const result = await run({
      readMs: [BUDGET - 3 * SECOND, BUDGET - 6 * SECOND],
      deafDigest: [0],
      digestMs: 5 * SECOND,
      searches: [1, 1],
      searchMs: 5 * SECOND,
    });
    expect(result.ms).toBe(BUDGET + 9 * SECOND);
    expect(result.digests).toEqual([false, true]);
    expect(result.events).toEqual([timeOut(0, 'digest')]);
  });

  test('чтение, оборванное потолком, - не сбой сайта; настоящий сбой - как раньше', async () => {
    const result = await run({
      readMs: [BUDGET + 15 * SECOND, 0, 10 * SECOND],
      broken: [1],
      digestMs: 0,
    });
    expect(result.aborted).toBe(1);
    expect(result.reads).toEqual([
      { event: FETCH_ERROR, fields: { code: 'unexpected' } },
      { event: READ_CANCELLED, fields: { code: 'unexpected' } },
    ]);
    expect(result.events).toEqual([timeOut(0, 'read')]);
  });

  test('сбой второго поиска: вызов падает, идущие сводки первого останавливаются', async () => {
    const result = await run({
      readMs: [30 * SECOND, 30 * SECOND],
      digestMs: 0,
      searches: [1, 1],
      searchMs: 5 * SECOND,
      failSearch: 1,
    });
    expect(result.error).toBeDefined();
    // Сводка первого кандидата не досчитывается после ошибки вызова: её чтение оборвано.
    expect(result.aborted).toBe(1);
    expect(result.ms).toBe(10 * SECOND);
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

describe('сводки схемы v2: чтения кончаются раньше потолка, сводка - из прочитанного', () => {
  const HOST = 'medlennyi.test';
  const ok = (url: string, html: string): WebPageReadOutcome => ({
    status: 'ok',
    pages: [{ url, text: html.replace(/<[^>]+>/gu, ' '), html }],
    errorCodes: [],
    interrupted: false,
    usage: { reads: 1, sourceDomains: [HOST], estimatedCostUsd: 0 },
  });
  const html = (body: string): string =>
    `<html><head><title>Кружки</title></head><body>${body}</body></html>`;
  const HOME =
    '<a href="/ceny/">Цены</a><a href="/dostavka/">Доставка</a>' +
    '<p>Компания занимается кружками с логотипом, собственное нанесение.</p>';
  const HIT = '<p>Кружка керамическая 330 мл от 150 руб., тираж от 50 штук.</p>';

  async function slowSite(
    hangMs: number,
    embedder?: DigestEmbedder,
  ): Promise<{
    ms: number;
    digests: boolean[];
    events: string[];
    pages: Record<string, unknown> | undefined;
    sources: number;
  }> {
    const world = await buildDiscoveryWorld({
      hitsBySearch: [[hit(HOST, 'Медленный', QUERY, '/catalog/')]],
      pages: sitePages({ [HOST]: companyPage({ legal: 'ООО «Медленный»' }) }),
    });
    const { deps } = world;
    const time = new VirtualTime(deps.clock);
    const events: string[] = [];
    let pages: Record<string, unknown> | undefined;
    let sources = 0;
    deps.log = (event, fields) => {
      events.push(event);
      if (event === 'supplier_digest_pages') pages = { ...fields };
    };
    deps.webSearchLog = (event) => events.push(event);
    world.reader.readUrl = async (url: string, options?: { signal?: AbortSignal }) => {
      const path = new URL(url).pathname;
      // Страница цен висит (таймаута платформы нет): отмену слышит, как настоящее чтение.
      await time.sleep(path === '/ceny/' ? hangMs : SECOND, options?.signal);
      return ok(url, html(path === '/' ? HOME : path === '/catalog/' ? HIT : '<p>Доставка.</p>'));
    };
    deps.supplierDigestScheme = new SiteDigestSchemeV2({
      embedder,
      // Своя очередь: зависшие вызовы теста не делят место с другими тестами процесса.
      embedQueue: new DigestEmbedQueue(),
      log: (event, fields) => deps.log?.(event, fields),
    });
    deps.supplierDigester = {
      async digest(input, { signal }) {
        sources = input.sources.length;
        await time.sleep(10 * SECOND, signal);
        return { items: [] };
      },
    };
    await time.run(() => findSuppliersForBase.execute({ query: QUERY }, deps, employeeContext()));
    const list = sentTexts(deps).filter((text) => text.startsWith('Нашёл кандидатов'));
    const digests = list
      .flatMap((text) => text.split(/\n\n(?=\*\*)/u).slice(1))
      .map((item) => !item.includes(NO_DIGEST));
    return { ms: time.now, digests, events, pages, sources };
  }

  test('висящая страница обрывается за запас модели до потолка, сводка есть', async () => {
    expect(DIGEST_V2_DIGEST_RESERVE_MS).toBe(120 * SECOND);
    const result = await slowSite(2 * BUDGET);
    expect(result.digests).toEqual([true]);
    expect(result.events).not.toContain(TIME_OUT);
    // Чтения до потолка без запаса (180 - 60 = 120 с), модель - 10 с.
    expect(result.ms).toBe(BUDGET - RESERVE + 10 * SECOND);
    expect(result.pages).toMatchObject({ readsStopped: true });
    // Обрыв концом чтений - не сбой сайта и не сбой страницы.
    expect(result.events).toContain(READ_CANCELLED);
    expect(result.events).not.toContain(FETCH_ERROR);
    expect(result.events).not.toContain('supplier_digest_page_failed');
    expect(result.sources).toBeGreaterThan(0);
  });

  test('зависший сервис эмбеддингов: сводка по словам через свой срок, не по потолку', async () => {
    // patch-158: на бою /embed ждал до 56 с, и сводки кончались по потолку на этапе embed.
    const plain = await slowSite(2 * SECOND);
    let calls = 0;
    const never = <T>(): Promise<T> => {
      calls += 1;
      // Сигнал не слушает: место в очереди и сводку освобождает только срок.
      return new Promise<T>(() => undefined);
    };
    const hung = await slowSite(2 * SECOND, {
      embedQuery: () => never<number[]>(),
      embedPassages: () => never<number[][]>(),
    });
    expect(calls).toBe(1);
    expect(hung.digests).toEqual([true]);
    expect(hung.events).not.toContain(TIME_OUT);
    expect(hung.events).toContain('supplier_digest_embed_failed');
    expect(hung.pages).toMatchObject({ embed: 'failed', embedDeadline: true });
    expect(hung.sources).toBe(plain.sources);
    // Ровно срок эмбеддингов сверх сводки без них - далеко до потолка кандидата.
    expect(hung.ms).toBe(plain.ms + DIGEST_EMBED_BUDGET_MS);
    expect(hung.ms).toBeLessThan(BUDGET);
  });

  test('быстрый сайт конца чтений не замечает', async () => {
    const result = await slowSite(2 * SECOND);
    expect(result.digests).toEqual([true]);
    expect(result.pages).toMatchObject({ readsStopped: false });
    expect(result.events).not.toContain(READ_CANCELLED);
  });
});

/** Срок хода чата из файла развёртывания: значение `NAME=...` или умолчание `${NAME:-...}`. */
function turnTimeoutIn(path: string, pattern: RegExp): number {
  const found = readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8').match(pattern);
  return Number(found?.[1]);
}

describe('потолки сводок v2 (patch-158): значения и соотношения со сроком хода', () => {
  /** Умолчание платформы 1.3.3 (`DEFAULT_CHAT_TURN_TIMEOUT_MS`, chat-pump): 10 мин. */
  const PLATFORM_TURN_DEFAULT_MS = 600 * SECOND;
  /** Сколько хода остаётся поискам и ответу модели сверх потолка сводок вызова. */
  const TURN_MARGIN_MS = 120 * SECOND;

  test('значения: 240 с кандидат, 120 с запас модели, 300 с вызов', () => {
    expect([BUDGET, RESERVE, CALL]).toEqual([240 * SECOND, 120 * SECOND, 300 * SECOND]);
  });

  test('запас модели меньше потолка кандидата, кандидат не дольше вызова', () => {
    expect(RESERVE).toBeLessThan(BUDGET);
    // Чтениям остаётся не меньше запаса модели.
    expect(BUDGET - RESERVE).toBeGreaterThanOrEqual(RESERVE);
    expect(BUDGET).toBeLessThan(CALL);
  });

  test('потолок вызова с запасом меньше срока хода: умолчания, compose и .env.example', () => {
    const compose = turnTimeoutIn(
      'deploy/platform/compose.base.yml',
      /CHAT_TURN_TIMEOUT_MS: \$\{CHAT_TURN_TIMEOUT_MS:-(\d+)\}/u,
    );
    const example = turnTimeoutIn('deploy/.env.example', /^CHAT_TURN_TIMEOUT_MS=(\d+)$/mu);
    expect(compose).toBe(PLATFORM_TURN_DEFAULT_MS);
    expect(example).toBe(840 * SECOND);
    for (const turn of [PLATFORM_TURN_DEFAULT_MS, compose, example]) {
      expect(CALL + TURN_MARGIN_MS).toBeLessThan(turn);
    }
  });
});
