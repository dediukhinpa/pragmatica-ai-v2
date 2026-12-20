import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { MemoryModelGateway, WEB_PAGE_ROUTE } from '@business-ai/adapters';
import type { ModelRequest } from '@business-ai/core';

import type { OrderCalcDeps } from '../../src/agents/order-calc/deps';
import type { SiteExportDeps } from '../../src/agents/site-export';
import {
  installAnswerLimits,
  setThreadTemperature,
  withThreadTemperature,
} from '../../src/assembly/answer-limits';
import {
  DIRECT_ROUTE_STRIP_FAILED,
  DIRECT_ROUTE_THREADS,
  DirectRouteGateway,
  ECHO_MISMATCH_ISSUE,
  SITE_TEXT_EDIT_THREAD_ID,
  WEB_PII_MARKS,
  splitPayload,
} from '../../src/assembly/direct-route-threads';
import { attachModelAdapters, type ModelAdapterInput } from '../../src/assembly/model-adapters';
import { pragmatikaConfigSchema } from '../../src/config';
import { PROJECT_EVENT_SEVERITY } from '../../src/event-severity';
import {
  ModelShortlistComparer,
  SHORTLIST_COMPARE_THREAD_ID,
} from '../../src/kit/adapters/litellm/shortlist-model-comparer';
import { ModelSiteTextEditor } from '../../src/kit/adapters/litellm/site-text-model-editor';
import {
  ModelWebHitClassifier,
  ModelWebQueryPlanner,
  WEB_HIT_CLASSIFY_THREAD_ID,
  WEB_QUERY_PLAN_THREAD_ID,
} from '../../src/kit/adapters/litellm/web-candidate-model';
import { ModelAnswerError } from '../../src/kit/domain/model-answer';
import type { ShortlistCompareFacts } from '../../src/kit/domain/shortlist-compare';
import type {
  WebHitClassifyInput,
  WebQueryPlanInput,
} from '../../src/kit/ports/web-candidate-model';
import type { SiteTextEditRequest } from '../../src/kit/ports/site-text-editor';
import { sanitizeWebPageText } from '@business-ai/core';
import { PlatformModelGateway } from '../../src/model-clients';
import { setIncomingReader } from '../../src/incoming-reading-model';
import { resetAssemblyGuards } from './guards-reset';

// Охраны сборки глобальны на весь процесс: после файла возвращаем исходное состояние.
afterAll(resetAssemblyGuards);

// Сборка адаптеров ставит читателя реплик на весь процесс: следующим файлам он не нужен.
afterAll(() => setIncomingReader(undefined));

/**
 * patch-145: прямой путь с enforce для четырёх тредов (`MODEL_DIRECT_ROUTE_THREADS`). Шлюзы -
 * двойники (`MemoryModelGateway`), данные вымышленные: товары, сайты, люди и контакты.
 */

const REQUIRED_ENV = {
  PRICES_FILES_ROOT: '/files/prices',
  TEMPLATES_FILES_ROOT: '/files/templates',
  OWN_COMPANY_NAMES: 'Тестовая компания',
};
const ALL = DIRECT_ROUTE_THREADS.join(',');
const PHONE = '+7 912 345-67-89';
const EMAIL = 'zakaz@primer-test.ru';
const PERSON = 'Петров Пётр Петрович';
const PRODUCT = 'Кружка керамическая с логотипом';

/** Ответчик двойника по треду и номеру вызова. */
type Responder = (request: ModelRequest, call: number) => string;

/** Сборка с двойниками основного шлюза и шлюза страниц сайтов (все 4 адаптера включены). */
function attach(
  env: Record<string, string>,
  pageRoute: boolean,
  respond: Responder = defaultAnswer,
): {
  orderCalc: Partial<OrderCalcDeps>;
  siteExport: Partial<SiteExportDeps>;
  main: MemoryModelGateway;
  page: MemoryModelGateway;
  logged: Array<{ event: string; fields: Record<string, unknown> }>;
} {
  let mainCalls = 0;
  let pageCalls = 0;
  const main = new MemoryModelGateway((request) => respond(request, mainCalls++));
  const page = new MemoryModelGateway((request) => respond(request, pageCalls++));
  const logged: Array<{ event: string; fields: Record<string, unknown> }> = [];
  const orderCalc: Partial<OrderCalcDeps> = {};
  const siteExport: Partial<SiteExportDeps> = {};
  const input = {
    models: main,
    config: {
      project: pragmatikaConfigSchema.parse({
        ...REQUIRED_ENV,
        SITE_TEXT_EDITOR_ENABLED: 'true',
        SUPPLIER_RATING_MODEL_ENABLED: 'true',
        WEB_SEARCH_MODEL_ENABLED: 'true',
        WEB_HIT_CLASSIFY_ENABLED: 'true',
        PRICE_RELEVANCE_ENABLED: 'false',
        ...env,
      }),
      agents: { webPageModelRoute: pageRoute },
    },
    services: {
      log: (event: string, fields: Record<string, unknown> = {}) => logged.push({ event, fields }),
      // WEB_PAGE_PII_STRIP выключен: прямой маршрут тредов всё равно чистит (enforce).
      webPagePiiStrip: { mode: 'off', onReport: () => undefined },
      webPageModels: page,
    },
    ports: {},
    modelOf: (agentId: string) => `alias-${agentId}`,
    mailConnected: false,
    yandexReady: false,
    prices: {},
    orderCalc,
    siteExport,
  };
  attachModelAdapters(input as unknown as ModelAdapterInput);
  return { orderCalc, siteExport, main, page, logged };
}

/** Ответ по треду: годный для каждого адаптера. */
function defaultAnswer(request: ModelRequest): string {
  if (request.threadId === SHORTLIST_COMPARE_THREAD_ID) {
    const pick = { id: 'c1', s: 'primer-kruzhki.ru', reason: 'точный товар' };
    return JSON.stringify({ picks: [pick] });
  }
  if (request.threadId === WEB_QUERY_PLAN_THREAD_ID) {
    return JSON.stringify({ queries: ['кружки с логотипом оптом'] });
  }
  if (request.threadId === WEB_HIT_CLASSIFY_THREAD_ID) {
    const hit = hitAnswer('primer-kruzhki.ru', 'Кружки керамические оптом');
    return JSON.stringify({ results: [hit] });
  }
  return JSON.stringify({ items: [{ id: 't1', text: 'Кружка керамическая, 300 мл.' }] });
}

function hitAnswer(domain: string, n?: string): Record<string, unknown> {
  return {
    domain,
    ...(n === undefined ? {} : { n }),
    relevant: true,
    type: 'оптовик',
    company: 'Пример',
  };
}

const FACTS: ShortlistCompareFacts = {
  positions: [
    {
      id: 'p1',
      name: PRODUCT,
      quantity: 300,
      unit: 'шт',
      requirements: `белая, 300 мл; менеджер ${PERSON}, ${PHONE}, ${EMAIL}`,
    },
  ],
  positionsTotal: 1,
  limit: 2,
  candidates: [
    {
      id: 'c1',
      source: 'веб',
      pricedPositions: 1,
      exactPositions: 1,
      priceTier: 'web_exact',
      site: 'primer-kruzhki.ru',
      prices: [{ position: 'p1', amount: 120, currency: 'RUB', exact: true, grade: 'exact' }],
      rating: null,
      hasContacts: true,
      hasCity: false,
      hasLeadTime: false,
    },
    {
      id: 'c2',
      source: 'база',
      pricedPositions: 0,
      exactPositions: 0,
      priceTier: 'no_price',
      site: 'primer-posuda.ru',
      prices: [],
      rating: 4,
      hasContacts: false,
      hasCity: false,
      hasLeadTime: false,
    },
  ],
};
const PLAN: WebQueryPlanInput = {
  items: [{ name: PRODUCT, quantity: 300, unit: 'шт', requirements: `звонить ${PHONE}` }],
  fields: { 'Контакт': `${PERSON}, ${EMAIL}` },
};
const HITS: WebHitClassifyInput = {
  items: [{ name: PRODUCT, unit: 'шт' }],
  hits: [
    { domain: 'primer-kruzhki.ru', title: 'Кружки керамические оптом', snippet: `тел. ${PHONE}` },
    { domain: 'primer-posuda.ru', title: 'Посуда для кафе и ресторанов', snippet: 'каталог' },
  ],
};
const TEXTS: SiteTextEditRequest[] = [
  { id: 't1', text: `${PRODUCT}, 300 мл. Звоните ${PHONE}.`, maxChars: 200, compress: false },
];
const signal = (): { signal: AbortSignal } => ({ signal: new AbortController().signal });

/** Вызвать все четыре адаптера сборки. */
async function callAll(orderCalc: Partial<OrderCalcDeps>, siteExport: Partial<SiteExportDeps>) {
  await orderCalc.shortlistCompare?.comparer.compare(FACTS, signal());
  await orderCalc.webQueryPlanner?.plan(PLAN, signal());
  await orderCalc.webClassifier?.classify(HITS, signal());
  await siteExport.textEditor?.edit(TEXTS, { ...signal(), threadId: 'site-export/u1' });
}

/** Данные запроса, ушедшие модели (первое сообщение пользователя). */
function userText(request: ModelRequest | undefined): string {
  return String(request?.messages.find((message) => message.role === 'user')?.content);
}

function resetTemperatures(): void {
  for (const thread of DIRECT_ROUTE_THREADS) setThreadTemperature(thread, undefined);
}

describe('переменная MODEL_DIRECT_ROUTE_THREADS (patch-145)', () => {
  const parse = (value?: string) =>
    pragmatikaConfigSchema.safeParse({
      ...REQUIRED_ENV,
      ...(value === undefined ? {} : { MODEL_DIRECT_ROUTE_THREADS: value }),
    });

  test('по умолчанию и пусто - не задано; список через запятую с пробелами', () => {
    expect(parse().data?.MODEL_DIRECT_ROUTE_THREADS).toBeUndefined();
    expect(parse('').data?.MODEL_DIRECT_ROUTE_THREADS).toBeUndefined();
    expect(parse(' web-query-plan , site-text-edit ').data?.MODEL_DIRECT_ROUTE_THREADS).toEqual([
      'web-query-plan',
      'site-text-edit',
    ]);
    expect(parse(ALL).data?.MODEL_DIRECT_ROUTE_THREADS).toEqual([...DIRECT_ROUTE_THREADS]);
  });

  test('неизвестное имя - отказ с понятной ошибкой (app не стартует)', () => {
    for (const bad of ['price-relevance', 'web-query-plan,supplier-rating', 'Shortlist-Compare']) {
      const result = parse(bad);
      expect(result.success).toBe(false);
      expect(JSON.stringify(result.error?.issues)).toContain('допустимы только shortlist-compare');
    }
  });
});

describe('маршрут по списку (patch-145)', () => {
  afterEach(resetTemperatures);

  test('пустой список - все 4 треда основным шлюзом, запросы как у прежних адаптеров', async () => {
    const { orderCalc, siteExport, main, page, logged } = attach({}, true);
    await callAll(orderCalc, siteExport);
    expect(page.requests).toHaveLength(0);
    // Тот же набор адаптеров на голом шлюзе (как до patch-145): запросы совпадают байт в байт.
    const bare = new MemoryModelGateway((request) => defaultAnswer(request));
    await new ModelShortlistComparer(bare, 'alias-order-calc').compare(FACTS, signal());
    await new ModelWebQueryPlanner(bare, 'alias-order-calc').plan(PLAN, signal());
    await new ModelWebHitClassifier(bare, 'alias-order-calc').classify(HITS, signal());
    await new ModelSiteTextEditor(bare, 'alias-site-export').edit(TEXTS, {
      ...signal(),
      threadId: 'site-export/u1',
    });
    expect(JSON.stringify(main.requests)).toBe(JSON.stringify(bare.requests));
    for (const thread of DIRECT_ROUTE_THREADS) {
      expect(withThreadTemperature({ a: 1 }, { threadId: thread })).toEqual({ a: 1 });
    }
    expect(logged.filter(({ event }) => event.startsWith('model_direct_route'))).toEqual([]);
  });

  test('треды из списка - шлюз страниц, температура 0; остальные - основной шлюз', async () => {
    const env = { MODEL_DIRECT_ROUTE_THREADS: 'web-query-plan,site-text-edit' };
    const { orderCalc, siteExport, main, page, logged } = attach(env, true);
    await callAll(orderCalc, siteExport);
    expect(page.requests.map((request) => request.threadId)).toEqual([
      WEB_QUERY_PLAN_THREAD_ID,
      SITE_TEXT_EDIT_THREAD_ID,
    ]);
    expect(main.requests.map((request) => request.threadId)).toEqual([
      SHORTLIST_COMPARE_THREAD_ID,
      WEB_HIT_CLASSIFY_THREAD_ID,
    ]);
    expect(withThreadTemperature({}, { threadId: WEB_QUERY_PLAN_THREAD_ID })).toEqual({
      temperature: 0,
    });
    expect(withThreadTemperature({}, { threadId: SITE_TEXT_EDIT_THREAD_ID })).toEqual({
      temperature: 0,
    });
    expect(withThreadTemperature({}, { threadId: SHORTLIST_COMPARE_THREAD_ID })).toEqual({});
    const routes = logged.filter(({ event }) => event === 'model_direct_route');
    expect(routes.map(({ fields }) => [fields['thread'], fields['route']])).toEqual([
      [WEB_QUERY_PLAN_THREAD_ID, 'direct'],
      [SITE_TEXT_EDIT_THREAD_ID, 'direct'],
    ]);
  });

  test('все 4 треда: только шлюз страниц, одно сообщение пользователя, без tools', async () => {
    const { orderCalc, siteExport, main, page } = attach({ MODEL_DIRECT_ROUTE_THREADS: ALL }, true);
    await callAll(orderCalc, siteExport);
    expect(main.requests).toHaveLength(0);
    expect(page.requests.map((request) => request.threadId)).toEqual([...DIRECT_ROUTE_THREADS]);
    for (const request of page.requests) {
      expect(request.tools).toBeUndefined();
      expect(request.messages.map((message) => message.role)).toEqual(['system', 'user']);
    }
  });

  test('без маршрута страниц - основной шлюз и предупреждение, не отказ', async () => {
    const { orderCalc, siteExport, main, page, logged } = attach(
      { MODEL_DIRECT_ROUTE_THREADS: ALL },
      false,
    );
    await callAll(orderCalc, siteExport);
    expect(page.requests).toHaveLength(0);
    expect(main.requests).toHaveLength(4);
    // Основной шлюз - прежний путь: тред агента у правки текстов, температуры нет.
    expect(main.requests[3]?.threadId).toBe('site-export/u1');
    expect(withThreadTemperature({}, { threadId: WEB_QUERY_PLAN_THREAD_ID })).toEqual({});
    const warned = logged.filter(({ event }) => event === 'model_direct_route_unavailable');
    expect(warned.map(({ fields }) => fields['thread']).sort()).toEqual(
      [...DIRECT_ROUTE_THREADS].sort(),
    );
    expect(warned.every(({ fields }) => fields['route'] === 'main')).toBe(true);
  });

  test('события в таблице важности', () => {
    expect(PROJECT_EVENT_SEVERITY['model_direct_route_unavailable']).toBe('warning');
    expect(PROJECT_EVENT_SEVERITY['model_direct_route_echo_mismatch']).toBe('warning');
    expect(PROJECT_EVENT_SEVERITY['model_direct_route']).toBe('info');
  });
});

describe('очистка enforce (patch-145)', () => {
  afterEach(resetTemperatures);

  test('ФИО, телефон и почта замаскированы, товарные слова и ключи целы', async () => {
    const { orderCalc, siteExport, page } = attach({ MODEL_DIRECT_ROUTE_THREADS: ALL }, true);
    await callAll(orderCalc, siteExport);
    for (const request of page.requests) {
      const sent = userText(request);
      expect(sent).not.toContain('345-67-89');
      expect(sent).not.toContain(EMAIL);
      expect(sent).not.toContain('Петров');
      expect(sent).toContain(PRODUCT);
      expect(splitPayload(sent)).not.toBeNull();
    }
    const [compare, , hits] = page.requests;
    expect(userText(compare)).toContain('"id":"c1"');
    expect(userText(compare)).toContain('"site":"primer-kruzhki.ru"');
    expect(userText(compare)).toContain('"amount":120');
    expect(userText(hits)).toContain('"domain":"primer-posuda.ru"');
    expect(userText(page.requests[3])).toContain('"id":"t1"');
  });

  test('ключи сверки и перечисления не чистятся, остальные строки - да', async () => {
    const page = new MemoryModelGateway(() => '{"picks":[]}');
    const counts = { phone: 0, email: 0, fio: 0, address: 0 };
    const gateway = new DirectRouteGateway(page, {
      thread: SHORTLIST_COMPARE_THREAD_ID,
      strip: { mode: 'enforce', sanitize: (text) => ({ text: `~${text}`, counts }) },
    });
    await new ModelShortlistComparer(gateway, 'alias').compare(FACTS, signal());
    const sent = splitPayload(userText(page.requests[0]))?.data as ShortlistCompareFacts;
    const [first] = sent.candidates;
    expect(first).toMatchObject({ id: 'c1', site: 'primer-kruzhki.ru', priceTier: 'web_exact' });
    expect(first?.source).toBe('веб');
    expect(first?.prices[0]).toMatchObject({ position: 'p1', currency: 'RUB', grade: 'exact' });
    expect(sent.positions[0]).toMatchObject({ id: 'p1', name: `~${PRODUCT}`, unit: '~шт' });
  });

  test('сбой очистки - запрос не уходит (fail closed)', async () => {
    const page = new MemoryModelGateway(() => '{"queries":[]}');
    const gateway = new DirectRouteGateway(page, {
      thread: WEB_QUERY_PLAN_THREAD_ID,
      strip: {
        mode: 'enforce',
        sanitize: () => {
          throw new Error('detector');
        },
      },
    });
    const planner = new ModelWebQueryPlanner(gateway, 'alias');
    await expect(planner.plan(PLAN, signal())).rejects.toThrow(DIRECT_ROUTE_STRIP_FAILED);
    expect(page.requests).toHaveLength(0);
  });

  test('данные в <<<...>>> и голый JSON; текст сайта со своими <<< >>> разбирается', () => {
    expect(splitPayload('Заявка (JSON):\n<<<{"a":1}>>>')?.data).toEqual({ a: 1 });
    const own = [{ id: 't1', text: 'см. <<<тут>>>' }];
    expect(splitPayload(JSON.stringify(own))?.data).toEqual(own);
    expect(splitPayload('не JSON')).toBeNull();
  });

  test('пометки очистки - те, что ставит sanitizeWebPageText', () => {
    const marked = sanitizeWebPageText(`${PHONE} ${EMAIL}`).text;
    expect(WEB_PII_MARKS.filter((mark) => marked.includes(mark))).toHaveLength(2);
  });

  test('текст сайта с новой пометкой очистки заменяется исходным', async () => {
    const respond: Responder = () =>
      JSON.stringify({ items: [{ id: 't1', text: `${PRODUCT}, 300 мл. Звоните [телефон].` }] });
    const { siteExport, logged } = attach({ MODEL_DIRECT_ROUTE_THREADS: ALL }, true, respond);
    const result = await siteExport.textEditor?.edit(TEXTS, { ...signal(), threadId: 'x/1' });
    expect(result).toEqual([{ id: 't1', text: TEXTS[0]?.text ?? '' }]);
    const note = logged.find(({ event }) => event === 'model_direct_route');
    expect(note?.fields['marksReverted']).toBe(1);
  });
});

describe('эхо сравнения шорт-листа (patch-145)', () => {
  afterEach(resetTemperatures);
  const env = { MODEL_DIRECT_ROUTE_THREADS: SHORTLIST_COMPARE_THREAD_ID };
  const picks = (s1: string): string =>
    JSON.stringify({
      picks: [
        { id: 'c1', s: s1, reason: 'точный товар' },
        { id: 'c2', s: 'primer-posuda.ru', reason: 'без цены' },
      ],
    });

  test('правило эха - только на прямом маршруте; эхо совпало - один вызов', async () => {
    const { orderCalc, page, logged } = attach(env, true, () => picks('www.Primer-Kruzhki.ru'));
    const answer = (await orderCalc.shortlistCompare?.comparer.compare(FACTS, signal())) as
      | { text: string }
      | undefined;
    expect(page.requests).toHaveLength(1);
    expect(String(page.requests[0]?.messages[0]?.content)).toContain('сразу после id пиши s');
    expect(answer?.text).toContain('"c1"');
    expect(logged.map(({ event }) => event)).not.toContain('model_direct_route_echo_mismatch');
    const off = attach({}, true);
    await off.orderCalc.shortlistCompare?.comparer.compare(FACTS, signal());
    expect(String(off.main.requests[0]?.messages[0]?.content)).not.toContain('пиши s');
  });

  test('не совпало - переспрос; совпало во второй раз - ответ принят', async () => {
    // Второй ответ - другой порядок с верным эхом: принят именно он.
    const second = JSON.stringify({
      picks: [
        { id: 'c2', s: 'primer-posuda.ru', reason: 'без цены' },
        { id: 'c1', s: 'primer-kruzhki.ru', reason: 'точный товар' },
      ],
    });
    const respond: Responder = (_request, call) =>
      call === 0 ? picks('primer-posuda.ru') : second;
    const { orderCalc, page, logged } = attach(env, true, respond);
    const answer = (await orderCalc.shortlistCompare?.comparer.compare(FACTS, signal())) as
      | { text: string }
      | undefined;
    expect(page.requests).toHaveLength(2);
    expect(String(page.requests[1]?.messages.at(-1)?.content)).toContain('у кодов c1');
    const text = answer?.text ?? '';
    expect(text.indexOf('"c2"')).toBeGreaterThan(-1);
    expect(text.indexOf('"c2"')).toBeLessThan(text.indexOf('"c1"'));
    const warn = logged.find(({ event }) => event === 'model_direct_route_echo_mismatch');
    expect(warn?.fields).toEqual({ thread: SHORTLIST_COMPARE_THREAD_ID, mismatched: 1, left: 0 });
  });

  test('не совпало и после переспроса - негодный ответ (порядок по правилу)', async () => {
    const { orderCalc, page } = attach(env, true, () => picks('primer-posuda.ru'));
    const error = await orderCalc.shortlistCompare?.comparer
      .compare(FACTS, signal())
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ModelAnswerError);
    expect((error as ModelAnswerError).last.issue).toBe(ECHO_MISMATCH_ISSUE);
    expect(page.requests).toHaveLength(2);
  });

  test('ответ без s и кандидат без сайта - принимаются', async () => {
    const respond: Responder = () => JSON.stringify({ picks: ['c2', { id: 'c1', reason: 'r' }] });
    const { orderCalc, page } = attach(env, true, respond);
    await orderCalc.shortlistCompare?.comparer.compare(FACTS, signal());
    expect(page.requests).toHaveLength(1);
  });
});

describe('эхо классификации выдачи (patch-145)', () => {
  afterEach(resetTemperatures);
  const env = { MODEL_DIRECT_ROUTE_THREADS: WEB_HIT_CLASSIFY_THREAD_ID };
  const good = hitAnswer('primer-kruzhki.ru', 'Кружки керамические оптом');
  const wrong = hitAnswer('primer-posuda.ru', 'Кружки керамические оптом');
  const right = hitAnswer('primer-posuda.ru', 'Посуда для кафе');

  test('не совпало - малый переспрос только чужого домена; совпало - принят', async () => {
    const respond: Responder = (_request, call) =>
      JSON.stringify({ results: call === 0 ? [good, wrong] : [right] });
    const { orderCalc, page, logged } = attach(env, true, respond);
    const raw = (await orderCalc.webClassifier?.classify(HITS, signal())) as {
      results: Array<Record<string, unknown>>;
    };
    expect(page.requests).toHaveLength(2);
    const second = splitPayload(userText(page.requests[1]))?.data as WebHitClassifyInput;
    expect(second.hits.map((hit) => hit.domain)).toEqual(['primer-posuda.ru']);
    expect(raw.results.map((result) => result['n'])).toEqual([good['n'], right['n']]);
    const warn = logged.find(({ event }) => event === 'model_direct_route_echo_mismatch');
    expect(warn?.fields).toEqual({ thread: WEB_HIT_CLASSIFY_THREAD_ID, mismatched: 1, left: 0 });
  });

  test('не совпало и после переспроса - домен без вердикта (прежнее поведение)', async () => {
    const respond: Responder = (_request, call) =>
      JSON.stringify({ results: call === 0 ? [good, wrong] : [wrong] });
    const { orderCalc, page } = attach(env, true, respond);
    const raw = (await orderCalc.webClassifier?.classify(HITS, signal())) as {
      results: Array<Record<string, unknown>>;
    };
    expect(page.requests).toHaveLength(2);
    expect(raw.results.map((result) => result['domain'])).toEqual(['primer-kruzhki.ru']);
  });

  test('эхо совпало или его нет - один вызов, ответ как есть', async () => {
    const respond: Responder = () =>
      JSON.stringify({ results: [good, hitAnswer('primer-posuda.ru')] });
    const { orderCalc, page } = attach(env, true, respond);
    const raw = (await orderCalc.webClassifier?.classify(HITS, signal())) as {
      results: unknown[];
    };
    expect(page.requests).toHaveLength(1);
    expect(raw.results).toHaveLength(2);
    expect(String(page.requests[0]?.messages[0]?.content)).toContain('сразу после domain пиши n');
  });
});

describe('тело запроса на маршруте страниц (patch-145)', () => {
  afterEach(resetTemperatures);

  test('температура 0 и предел маршрута у плана запросов; без списка - тела прежние', async () => {
    installAnswerLimits();
    const bodies: Array<Record<string, unknown>> = [];
    const fetchFn = (async (_url: unknown, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return Response.json({
        model: 'm',
        content: [{ type: 'text', text: '{"queries":["q"]}' }],
        stop_reason: 'end_turn',
        usage: { input_tokens: 1, output_tokens: 1 },
      });
    }) as unknown as typeof fetch;
    const pageGateway = new PlatformModelGateway({
      baseUrl: 'http://gateway.test',
      apiKey: 'test-key',
      messagesPath: WEB_PAGE_ROUTE,
      fetchFn,
    });
    const direct = new DirectRouteGateway(pageGateway, {
      thread: WEB_QUERY_PLAN_THREAD_ID,
      strip: { mode: 'enforce' },
    });
    attach({}, true);
    await new ModelWebQueryPlanner(direct, 'alias').plan(PLAN, signal());
    attach({ MODEL_DIRECT_ROUTE_THREADS: WEB_QUERY_PLAN_THREAD_ID }, true);
    await new ModelWebQueryPlanner(direct, 'alias').plan(PLAN, signal());
    const [off, on] = bodies;
    expect(off?.['temperature']).toBeUndefined();
    expect(on).toMatchObject({ temperature: 0, max_tokens: 8192 });
    expect(on?.['messages']).toHaveLength(1);
  });
});
