import { describe, expect, test } from 'bun:test';
import { MemoryModelGateway } from '@business-ai/adapters';
import type { ModelRequest } from '@business-ai/core';

import { searchWeb } from '../../src/agents/order-calc/search-sources';
import { MemoryWebQueryPlanner } from '../../src/kit/adapters/memory/web-candidate-model';
import { RECHECK_REASONING_TOKENS } from '../../src/candidate-verdict-recheck';
import { planWebQueries } from '../../src/agents/order-calc/web-enrichment';
import {
  ModelCandidateVerdictChecker,
} from '../../src/kit/adapters/litellm/candidate-verdict-model';
import {
  AGGREGATE_SYSTEM_PROMPT,
  CLASSIFY_SYSTEM_PROMPT,
  DIGEST_SYSTEM_PROMPT,
  ENRICH_SYSTEM_PROMPT,
  ModelWebQueryPlanner,
  SEARCH_SYNONYMS_FROM_OWNER,
} from '../../src/kit/adapters/litellm/web-candidate-model';
import {
  SYSTEM_PROMPT as VERDICT_SYSTEM_PROMPT,
} from '../../src/kit/adapters/litellm/candidate-verdict-model';
import type { PurchaseRequest } from '../../src/kit/domain/models';
import { PROJECT_EVENT_SEVERITY } from '../../src/event-severity';
import { ORDER_REQUEST, REQUEST_ID, buildOrderDeps } from '../agents/order-support';
import { buildDiscoveryWorld, employeeContext } from './supplier-discovery-support';
import { WEB_SEARCHES_PER_TURN_MAX } from '../../src/web-search-turn';

/**
 * .84 (F20): запросы для поиска в интернете составляет сильная модель из настройки повтора:
 * до 6 запросов, признаки заявки в записях. Нет записи или сбой - прежний путь, 3 запроса.
 * Данные выдуманные, модель - заглушка.
 */

const MAIN = 'main-alias';
const STRONG = 'strong-alias';
const RECHECK_NS = 'candidate-verdict:recheck-model';
const STRONG_QUERIES = [
  'блокнот 0,7 л чёрный оптом',
  'блокнот 700 мл чёрный с логотипом',
  'блокнот чёрный нанесение каталог',
  'блокнот корпоративные подарки опт',
  'блокнот чёрный тираж под заказ',
  'блокнот чёрный сувенирная продукция',
  'седьмой запрос лишний',
];
const OLD_QUERIES = ['блокнот оптом', 'блокнот с логотипом', 'блокнот на заказ', 'четвёртый'];
const STRONG_MAX = 6;
const OLD_MAX = 3;

const REQUEST: PurchaseRequest = {
  ...ORDER_REQUEST,
  items: [{ name: 'блокнот', unit: 'шт', requirements: 'объём 0,7 л, цвет чёрный' }],
};

interface Setup {
  planned: string[] | null;
  requests: ModelRequest[];
  events: string[];
}

async function run(options: {
  setting: boolean;
  strongFails?: boolean;
  request?: PurchaseRequest;
}): Promise<Setup> {
  const deps = await buildOrderDeps();
  if (options.setting) {
    await deps.state.put(RECHECK_NS, 'name', { model: STRONG } as never);
  }
  const events: string[] = [];
  const gateway = new MemoryModelGateway((request) => {
    if (request.model === STRONG && options.strongFails === true) throw new Error('down');
    const list = request.model === STRONG ? STRONG_QUERIES : OLD_QUERIES;
    return JSON.stringify({ queries: list });
  });
  const chooser = new ModelCandidateVerdictChecker(gateway, MAIN, {
    setting: { state: deps.state },
    recheck: true,
  });
  deps.webQueryPlanner = new ModelWebQueryPlanner(gateway, MAIN, {
    chooser,
    log: (event) => events.push(event),
  });
  const planned = await planWebQueries(deps, options.request ?? REQUEST, undefined);
  return { planned, requests: gateway.requests, events };
}

describe('F20: составитель запросов на сильной модели', () => {
  test('есть запись настройки: модель из неё, до 6 запросов с объёмом и цветом', async () => {
    const { planned, requests } = await run({ setting: true });
    expect(requests.map((request) => request.model)).toEqual([STRONG]);
    expect(planned).toHaveLength(STRONG_MAX);
    expect(planned?.some((query) => query.includes('0,7 л'))).toBe(true);
    expect(planned?.some((query) => query.includes('700 мл'))).toBe(true);
    expect(planned?.some((query) => query.includes('чёрн'))).toBe(true);
  });

  test('записи нет: основная модель и 3 запроса, события отката нет', async () => {
    const { planned, requests, events } = await run({ setting: false });
    expect(requests.map((request) => request.model)).toEqual([MAIN]);
    expect(planned).toHaveLength(OLD_MAX);
    expect(events).toEqual([]);
  });

  test('сильная модель упала: откат на основную, 3 запроса, событие и его важность', async () => {
    const { planned, requests, events } = await run({ setting: true, strongFails: true });
    expect(requests.map((request) => request.model)).toEqual([STRONG, MAIN]);
    expect(planned).toHaveLength(OLD_MAX);
    expect(events).toEqual(['web_query_planner_fallback']);
    expect(PROJECT_EVENT_SEVERITY['web_query_planner_fallback']).toBe('warning');
  });

  test('потолок вывода: ответ плюс запас на рассуждение, как у повтора', async () => {
    const { requests } = await run({ setting: true });
    expect(requests[0]?.maxTokens).toBeGreaterThanOrEqual(RECHECK_REASONING_TOKENS);
  });

  test('подсказка сильной модели без названий товаров и поставщиков и чисел из жалоб', async () => {
    const { requests } = await run({ setting: true });
    const system = requests[0]?.messages[0]?.content ?? '';
    expect(system).toContain('миллилитры');
    // F24: единственное исключение - строка синонимов владельца (SEARCH_SYNONYMS_FROM_OWNER).
    const withoutOwnerLine = system.replace(SEARCH_SYNONYMS_FROM_OWNER, '');
    expect(withoutOwnerLine).not.toMatch(/термокруж|кружк|gifts|арктика/iu);
    // Чисел из жалоб в подсказке нет.
    expect(system).not.toMatch(/0,7|700|708/u);
  });

  test('шесть плановых запросов уходят в поиск, всего не больше 15 на реплику', async () => {
    const world = await buildDiscoveryWorld({ hitsBySearch: [] });
    await world.deps.requests.save(REQUEST);
    world.deps.webQueryPlanner = new MemoryWebQueryPlanner(() => ({
      queries: STRONG_QUERIES.slice(0, STRONG_MAX),
      max: STRONG_MAX,
    }));
    await searchWeb.execute({ requestId: REQUEST_ID }, world.deps, employeeContext());
    const sent = world.searches.map((search) => String(search));
    expect(sent.filter((query) => query.includes('блокнот'))).toHaveLength(STRONG_MAX);
    expect(world.searches.length).toBeLessThanOrEqual(WEB_SEARCHES_PER_TURN_MAX);
  });

  test('признаки заявки из критериев попадают во вход, без них - входа нет', async () => {
    const withCriteria: PurchaseRequest = {
      ...REQUEST,
      items: [
        {
          name: 'термос',
          unit: 'шт',
          criteria: { colors: ['чёрный'], volumesMl: [700], city: 'Пермь', maxPrice: 900 },
        },
      ],
    };
    const bare: PurchaseRequest = { ...REQUEST, items: [{ name: 'термос', unit: 'шт' }] };
    const full = await run({ setting: true, request: withCriteria });
    const sent = full.requests[0]?.messages[1]?.content ?? '';
    expect(sent).toContain('700 мл');
    expect(sent).toContain('чёрный цвет');
    expect(sent).toContain('Пермь');
    expect(sent).toContain('900');
    const none = await run({ setting: true, request: bare });
    const sentBare = none.requests[0]?.messages[1]?.content ?? '';
    expect(sentBare).not.toMatch(/мл|цвет|traits/u);
    // Подсказка запрещает домысливать признаки, которых во входе нет.
    expect(none.requests[0]?.messages[0]?.content).toContain('ТОЛЬКО из входа');
  });

  test('подсказка требует синонимы класса изделия и признаки в каждом запросе', async () => {
    const { requests } = await run({ setting: true });
    const system = (requests[0]?.messages[0]?.content ?? '').replace(/\s+/gu, ' ');
    expect(system).toContain('не меньше двух запросов из шести');
    expect(system).toContain('синонимы класса изделия');
    expect(system).toContain('сохраняй в каждом запросе');
    // Признаки по-прежнему только из входа.
    expect(system).toContain('ТОЛЬКО из входа');
    // Список слов в подсказку не вшит.
    expect(system.replace(SEARCH_SYNONYMS_FROM_OWNER, '')).not.toMatch(/термос|термобутылк/iu);
  });

  test('H: при городе - он в каждом запросе, короткие запросы по виду продукции', async () => {
    const { requests } = await run({ setting: true });
    const system = (requests[0]?.messages[0]?.content ?? '').replace(/\s+/gu, ' ');
    expect(system).toContain('город обязателен в КАЖДОМ запросе');
    expect(system).toContain('не меньше двух запросов - короткие');
    expect(system).toContain('<вид продукции компании из описания компании> <предмет> <город>');
    expect(system).toContain('производство» или «<предмет> <город> оптом');
    expect(system).toContain('города нет - этого правила нет');
    // Вид продукции берётся из описания компании, а не вшит в подсказку.
    expect(system.replace(SEARCH_SYNONYMS_FROM_OWNER, '')).not.toMatch(/сувенирная продукция/iu);
  });

  test('F24: слова владельца есть в подсказке планировщика и нет в других подсказках', async () => {
    const { requests } = await run({ setting: true });
    expect(requests[0]?.messages[0]?.content).toContain(SEARCH_SYNONYMS_FROM_OWNER);
    // Основной (прежний) путь планировщика и прочие подсказки адаптера строки не содержат.
    for (const prompt of [
      CLASSIFY_SYSTEM_PROMPT,
      VERDICT_SYSTEM_PROMPT,
      AGGREGATE_SYSTEM_PROMPT,
      ENRICH_SYSTEM_PROMPT,
      DIGEST_SYSTEM_PROMPT,
    ]) {
      expect(prompt).not.toContain(SEARCH_SYNONYMS_FROM_OWNER);
    }
    const main = await run({ setting: false });
    expect(main.requests[0]?.messages[0]?.content).not.toContain(SEARCH_SYNONYMS_FROM_OWNER);
  });
});
