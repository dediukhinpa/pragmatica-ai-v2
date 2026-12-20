import { describe, expect, test } from 'bun:test';
import { WebSearchLimiter } from '@business-ai/core';
import { MemoryWebSearch } from '@business-ai/adapters';
import type { WebSearchHit } from '@business-ai/core';

import { searchWeb } from '../../src/agents/order-calc/search-sources';
import { loadSourceResult } from '../../src/agents/order-calc/state';
import {
  MemoryWebHitClassifier,
  MemoryWebQueryPlanner,
} from '../../src/kit/adapters/memory/web-candidate-model';
import type { PurchaseRequest } from '../../src/kit/domain/models';
import { CTX } from '../agents/support';
import { ORDER_REQUEST, REQUEST_ID, buildOrderDeps } from '../agents/order-support';

/**
 * R7 (.82), повтор поиска в интернете: все сайты первой выдачи отвергнуты - один повтор другими
 * словами; находки проверяются так же; снова ничего - `webAllRejected`. Весь путь инструмента
 * `searchWeb`. Данные выдуманные.
 */

const hitsOf = (prefix: string, count: number): WebSearchHit[] =>
  Array.from({ length: count }, (_, i) => ({
    title: `Сайт ${prefix} ${i}`,
    url: `https://${prefix}-${i}.test/`,
    snippet: `Предложения ${prefix} ${i}`,
  }));

/** Поиск по сценарию: запрос записывается, выдача зависит от номера обращения (с 1). */
class ScriptedWebSearch extends MemoryWebSearch {
  constructor(
    private readonly queries: string[],
    private readonly answer: (call: number) => WebSearchHit[],
  ) {
    super([]);
  }

  override async search(query: string): Promise<WebSearchHit[]> {
    this.queries.push(query);
    return this.answer(this.queries.length);
  }
}

const requestOf = (name: string): PurchaseRequest => ({
  ...ORDER_REQUEST,
  items: [{ ...(ORDER_REQUEST.items[0] as PurchaseRequest['items'][number]), name }],
});

interface Setup {
  /** Выдачи по порядку обращений в поиск; дальше - пусто. */
  rounds: WebSearchHit[][];
  /** Первые запросы модели и запросы повтора (null - нет ответа). */
  first?: string[];
  retry?: string[] | null;
  /** Сайты с этими префиксами принимает классификатор. */
  accept?: string[];
  item?: string;
  /** Что сделать при втором и далее вызове классификатора (например, отмена хода). */
  onClassify?: (call: number) => void;
  limiter?: WebSearchLimiter;
  signal?: AbortSignal;
}

async function run(setup: Setup) {
  const deps = await buildOrderDeps({ request: requestOf(setup.item ?? 'Брелок металлический') });
  const searches: string[] = [];
  deps.web = new ScriptedWebSearch(searches, (call) => setup.rounds[call - 1] ?? []);
  if (setup.limiter !== undefined) deps.webSearchLimiter = setup.limiter;
  const planner = new MemoryWebQueryPlanner((input) =>
    input.avoid === undefined ? (setup.first ?? ['брелоки металлические']) : (setup.retry ?? null),
  );
  deps.webQueryPlanner = planner;
  let classifyCalls = 0;
  deps.webClassifier = new MemoryWebHitClassifier((input) => {
    setup.onClassify?.(classifyCalls);
    classifyCalls += 1;
    return {
      results: input.hits.map((hit) => ({
        domain: hit.domain,
        relevant: (setup.accept ?? []).some((prefix) => hit.domain.startsWith(prefix)),
        type: 'производитель',
        company: hit.title,
      })),
    };
  });
  const context = setup.signal === undefined ? CTX : { ...CTX, signal: setup.signal };
  const output = await searchWeb.execute({ requestId: REQUEST_ID }, deps, context);
  const saved = await loadSourceResult(deps, REQUEST_ID, 'web');
  return { output, saved, searches, planner, classifyCalls };
}

describe('R7: повтор поиска, когда отвергнуты все сайты', () => {
  for (const [item, first, retry] of [
    ['Брелок металлический', ['брелоки металлические'], ['подвески для ключей на заказ']],
    ['Шильд алюминиевый', ['шильды алюминиевые'], ['таблички фирменные гравировка']],
    ['Лента для бейджей', ['ленты для бейджей'], ['ланьярды с логотипом']],
  ] as const) {
    test(`«${item}»: повтор другими словами, принятые сайты повтора в результате`, async () => {
      const { output, saved, searches, planner } = await run({
        item,
        first: [...first],
        retry: [...retry],
        rounds: [hitsOf('bad', 4), hitsOf('good', 2)],
        accept: ['good'],
      });
      expect(searches).toHaveLength(2);
      expect(searches[1]).toContain(retry[0]);
      // Модели повтора сообщили, что уже искали.
      expect(planner.seen[1]?.avoid).toEqual(searches.slice(0, 1));
      expect(output.status).toBe('ok');
      expect(output.found).toBe(2);
      expect(saved?.webAllRejected).toBeUndefined();
      expect(saved?.candidates.map((candidate) => candidate.reference)).toEqual([
        'https://good-0.test/',
        'https://good-1.test/',
      ]);
    });
  }

  test('повтор тоже всё отвергнут: источник web с webAllRejected, кандидатов нет', async () => {
    const { output, saved, searches } = await run({
      retry: ['подвески для ключей на заказ'],
      rounds: [hitsOf('bad', 3), hitsOf('worse', 3)],
      accept: [],
    });
    expect(searches).toHaveLength(2);
    expect(output.found).toBe(0);
    expect(saved?.status).toBe('ok');
    expect(saved?.webAllRejected).toBe(true);
    expect(saved?.candidates).toEqual([]);
  });

  test('повтор ничего не нашёл в выдаче: webAllRejected', async () => {
    const { saved } = await run({
      retry: ['подвески для ключей на заказ'],
      rounds: [hitsOf('bad', 3), []],
    });
    expect(saved?.webAllRejected).toBe(true);
  });

  test('модель не дала других слов: один поиск, честный webAllRejected', async () => {
    const { saved, searches } = await run({ retry: null, rounds: [hitsOf('bad', 3)] });
    expect(searches).toHaveLength(1);
    expect(saved?.webAllRejected).toBe(true);
  });

  test('часть сайтов принята: повтора нет', async () => {
    const { saved, searches, planner } = await run({
      rounds: [[...hitsOf('bad', 3), ...hitsOf('good', 1)]],
      accept: ['good'],
      retry: ['что-то другое'],
    });
    expect(searches).toHaveLength(1);
    expect(planner.seen).toHaveLength(1);
    expect(saved?.webAllRejected).toBeUndefined();
    expect(saved?.candidates).toHaveLength(1);
  });

  test('сбой классификатора - не «все отвергнуты»: повтора нет', async () => {
    const deps = await buildOrderDeps({ request: requestOf('Брелок металлический') });
    const searches: string[] = [];
    deps.web = new ScriptedWebSearch(searches, () => hitsOf('bad', 3));
    deps.webQueryPlanner = new MemoryWebQueryPlanner(() => ['брелоки металлические']);
    deps.webClassifier = new MemoryWebHitClassifier(() => 'не по схеме');
    await searchWeb.execute({ requestId: REQUEST_ID }, deps, CTX);
    const saved = await loadSourceResult(deps, REQUEST_ID, 'web');
    expect(searches).toHaveLength(1);
    expect(saved?.webAllRejected).toBeUndefined();
  });

  test('сбой проверки: webCheckFailed, без повтора и без webAllRejected', async () => {
    const deps = await buildOrderDeps({ request: requestOf('Брелок металлический') });
    const searches: string[] = [];
    deps.web = new ScriptedWebSearch(searches, () => hitsOf('bad', 3));
    deps.webQueryPlanner = new MemoryWebQueryPlanner(() => ['брелоки металлические']);
    deps.webClassifier = new MemoryWebHitClassifier(() => 'не по схеме');
    await searchWeb.execute({ requestId: REQUEST_ID }, deps, CTX);
    const saved = await loadSourceResult(deps, REQUEST_ID, 'web');
    expect(searches).toHaveLength(1);
    expect(saved?.webCheckFailed).toBe(true);
    expect(saved?.webAllRejected).toBeUndefined();
    expect(saved?.candidates).toEqual([]);
  });

  test('повтор закончился сбоем проверки: webCheckFailed, не webAllRejected', async () => {
    const deps = await buildOrderDeps({ request: requestOf('Брелок металлический') });
    const searches: string[] = [];
    deps.web = new ScriptedWebSearch(searches, (call) =>
      call === 1 ? hitsOf('bad', 3) : hitsOf('next', 2),
    );
    deps.webQueryPlanner = new MemoryWebQueryPlanner((input) =>
      input.avoid === undefined ? ['брелоки металлические'] : ['подвески для ключей на заказ'],
    );
    let call = 0;
    deps.webClassifier = new MemoryWebHitClassifier((input) => {
      call += 1;
      if (call > 1) return 'не по схеме';
      return {
        results: input.hits.map((hit) => ({
          domain: hit.domain,
          relevant: false,
          type: 'производитель',
        })),
      };
    });
    await searchWeb.execute({ requestId: REQUEST_ID }, deps, CTX);
    const saved = await loadSourceResult(deps, REQUEST_ID, 'web');
    expect(searches).toHaveLength(2);
    expect(saved?.webCheckFailed).toBe(true);
    expect(saved?.webAllRejected).toBeUndefined();
  });

  test('ход отменён после первой проверки: повтора нет', async () => {
    const controller = new AbortController();
    const { searches, planner } = await run({
      retry: ['подвески для ключей на заказ'],
      rounds: [hitsOf('bad', 3), hitsOf('good', 2)],
      accept: ['good'],
      signal: controller.signal,
      onClassify: () => controller.abort(),
    });
    expect(searches).toHaveLength(1);
    expect(planner.seen).toHaveLength(1);
  });

  test('лимит поисков хода исчерпан первым поиском: повтора нет', async () => {
    const limiter = new WebSearchLimiter({
      clock: { now: () => new Date('2026-01-01T00:00:00.000Z') },
      maxPerTurn: 1,
    });
    const { saved, searches } = await run({
      retry: ['подвески для ключей на заказ'],
      rounds: [hitsOf('bad', 3), hitsOf('good', 2)],
      accept: ['good'],
      limiter,
    });
    expect(searches).toHaveLength(1);
    expect(saved?.status).toBe('ok');
    expect(saved?.candidates).toEqual([]);
  });
});
