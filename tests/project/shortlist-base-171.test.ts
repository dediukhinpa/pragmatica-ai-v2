import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { z } from 'zod';
import { createToolContext, defineTool } from '@business-ai/core';
import type { AgentDeclaration, AnyToolDefinition, WebSearch } from '@business-ai/core';
import { MemoryWorkflowStateStore } from '@business-ai/adapters';
import { callTool, say, scriptedRuntime } from '@business-ai/testing';
import { buildShortlist } from '../../src/agents/order-calc/build-shortlist';
import { searchKnowledgeSuppliers, searchWeb } from '../../src/agents/order-calc/search-sources';
import {
  MemoryPriceRepository,
  MemorySupplierRepository,
} from '../../src/kit/adapters/memory/repositories.owned';
import { configureDirectToolCall } from '../../src/assembly/direct-tool-call';
import {
  activeChangedText,
  directShortlistBasePlan,
  updatedAtOf,
  type ShortlistBaseSource,
} from '../../src/assembly/direct-shortlist-base-plan';
import { configureToolSummaryGuard } from '../../src/assembly/tool-summary-guard';
import {
  asksForWeb,
  hasFromBaseMarker,
  hasShortlistMarker,
  lastBaseSearch,
  noteShortlistBaseIntent,
  pendingShortlistBase,
  productWordsOf,
  sameProductWords,
  saveBaseSearch,
  shortlistBaseRequestOf,
  withBaseSearchMemory,
} from '../../src/shortlist-base';
import { MAIL_OWNER, REQUEST_ID, buildOrderDeps } from '../agents/order-support';
import { MANAGER_THREAD, MODEL_ALIAS } from '../agents/support';
import { resetAssemblyGuards } from './guards-reset';

// Охраны сборки глобальны на весь процесс: после файла возвращаем исходное состояние.
afterAll(resetAssemblyGuards);

/**
 * patch-171: «вышли шорт-лист» после списка карточек из базы - код заводит новую заявку на
 * товар поиска (без тиража), делает её активной и сообщает об этом; «из базы» - шорт-лист
 * только из базы. Синтетика: вымышленные товары и поставщики.
 */

const THREAD = 'order/t-171-base';
const MINUTE_MS = 60_000;
const NOW = new Date('2026-12-10T09:30:00Z');
const EARLIER = new Date(NOW.getTime() - 10 * MINUTE_MS);
/** Поиск по базе - раньше реплики про шорт-лист (список уже показан). */
const SEARCHED = new Date(NOW.getTime() - 2 * MINUTE_MS);
const SHOWN = 'Шорт-лист: 1. ООО Пример Текстиль; 2. ООО Пример Дом. Кому готовить запросы?';
const MODEL_GOES_ON = 'Ищу поставщиков по новой заявке в базе и в интернете.';

let store = new MemoryWorkflowStateStore();
let calls: Array<{ tool: string; input: Record<string, unknown> }> = [];
let notices: string[] = [];
let activeAt: Date | null = EARLIER;
let activeItems: readonly string[] | null = ['Кружки керамические'];
let searchStatus: 'ok' | 'unavailable' = 'ok';

const anyInput = z.record(z.string(), z.unknown());

/** Инструмент-заглушка: запоминает вызов и отвечает заданным результатом. */
function fakeTool(
  name: string,
  result: (input: Record<string, unknown>) => Record<string, unknown>,
  ends = false,
): AnyToolDefinition {
  return defineTool<Record<string, unknown>, Record<string, unknown>, unknown>({
    name,
    description: name,
    sideEffect: true,
    ...(ends ? { endsTurn: true } : {}),
    inputSchema: anyInput,
    outputSchema: anyInput,
    idempotencyKey: (input) => `${name}:${JSON.stringify(input)}:${calls.length}`,
    async execute(input, _deps, context) {
      calls.push({ tool: name, input });
      if (ends) context.noteShown?.(SHOWN);
      return result(input);
    },
  }) as unknown as AnyToolDefinition;
}

const clock = { now: (): Date => SEARCHED };

/** Объявление без обёртки: обёртка памяти поиска ставится на хранилище теста. */
const declaration: AgentDeclaration = {
  id: 'order-calc',
  prompt: 'Тест 171 шорт-лист из базы',
  tools: [
    fakeTool('findSupplierCard', (input) => {
      if (input.category === 'сбой') throw new Error('база недоступна');
      return input.category === 'пусто' ? { count: 0, cards: [] } : { count: 2, cards: [] };
    }),
    fakeTool('saveIntakeRequest', (input) => {
      const items = input.items as Array<{ name: string }>;
      return {
        requestId: `req-${items[0]?.name ?? ''}`,
        title: String(input.title),
        duplicate: false,
      };
    }),
    fakeTool('searchKnowledgeSuppliers', () => ({
      source: 'knowledge',
      status: searchStatus,
      found: 2,
      references: [],
    })),
    fakeTool('buildShortlist', (input) => ({ requestId: input.requestId, version: 'v1' })),
    fakeTool('askManagerToChoose', () => ({ asked: true }), true),
  ],
  validators: [],
  model: MODEL_ALIAS,
};

const source: ShortlistBaseSource = {
  activeRequestAt: async () => activeAt,
  activeItemNames: async () => activeItems,
  notice: async (_threadId, text) => {
    notices.push(text);
  },
};

type Scripted = ReturnType<typeof scriptedRuntime>;

/** Ход сотрудника: признак реплики пишет хук, затем ход рантайма. */
async function turn(scripted: Scripted, text: string): Promise<string> {
  await noteShortlistBaseIntent(store, THREAD, text, NOW);
  return (await scripted.runtime.run(scripted.spec, THREAD, text)).output;
}

function configure(): void {
  configureDirectToolCall({
    enabled: true,
    planFor: (_spec, threadId) => directShortlistBasePlan(store, threadId, NOW, source),
  });
}

/** Рантайм теста: обёртка памяти поиска - на хранилище этого теста. */
function runtimeOf(steps: Parameters<typeof scriptedRuntime>[2]): Scripted {
  const wrapped = withBaseSearchMemory(declaration, store, clock);
  return scriptedRuntime(wrapped, {}, steps);
}

const toolsCalled = (): string[] => calls.map((call) => call.tool);

beforeEach(() => {
  store = new MemoryWorkflowStateStore();
  calls = [];
  notices = [];
  activeAt = EARLIER;
  activeItems = ['Кружки керамические'];
  searchStatus = 'ok';
  configureToolSummaryGuard({ enabled: false });
  configure();
});
afterAll(() => configureDirectToolCall({ enabled: false }));

describe('признаки реплики и память поиска', () => {
  test('шорт-лист в разных написаниях; «из базы», «по базе», «только база»', () => {
    for (const text of ['Вышли шорт лист', 'пришли шорт-лист', 'скинь шортлист', 'short list']) {
      expect(hasShortlistMarker(text)).toBe(true);
    }
    expect(hasShortlistMarker('вышли список поставщиков')).toBe(false);
    for (const text of ['шорт лист из базы', 'по базе', 'только базу', 'из нашей базы']) {
      expect(hasFromBaseMarker(text)).toBe(true);
    }
    for (const text of ['шорт лист из интернета', 'по базовой цене', 'базовые модели']) {
      expect(hasFromBaseMarker(text)).toBe(false);
    }
  });

  test('отрицание, вопрос, упоминание - признака строгой просьбы нет', async () => {
    for (const text of [
      'не надо шорт лист',
      'а шорт-лист из базы пришлёшь?',
      'шорт-лист пока не нужен',
      'зачем ты прислала шорт лист',
      'шорт лист вчерашний был хороший',
    ]) {
      await noteShortlistBaseIntent(store, THREAD, text, NOW);
      expect(await pendingShortlistBase(store, THREAD, NOW)).toBeNull();
    }
    await noteShortlistBaseIntent(store, THREAD, 'Пожалуйста, вышли шорт лист из базы', NOW);
    expect(await pendingShortlistBase(store, THREAD, NOW)).toEqual({ fromBase: true, at: NOW });
  });

  test('по умолчанию только база; интернет - только если просят явно', () => {
    for (const text of [
      'вышли по ним шорт-лист',
      'собери шорт-лист из этих',
      'пришли шорт-лист из нашей базы',
      'скинь шорт-лист без интернета',
    ]) {
      expect(shortlistBaseRequestOf(text)).toEqual({ fromBase: true });
    }
    for (const text of [
      'вышли шорт-лист из базы и из интернета',
      'собери шорт-лист по базе и в сети',
    ]) {
      expect(asksForWeb(text)).toBe(true);
      expect(shortlistBaseRequestOf(text)).toEqual({ fromBase: false });
    }
  });

  test('другой порядок слов и вежливость - просьба; другое действие или товар - нет', () => {
    for (const text of [
      'отлично, вышли шорт-лист',
      'шорт-лист по ним пришли',
      'из них собери шорт-лист',
      'прошу выслать шорт-лист по ним',
      'давай шорт-лист',
      'коллега, собирай шорт-лист по ним',
      'вышли шорт-лист тех, кто в базе',
    ]) {
      expect(shortlistBaseRequestOf(text)).not.toBeNull();
    }
    // Товар поиска в реплике - тоже про показанный список.
    expect(shortlistBaseRequestOf('собери шорт-лист по зонтам', 'зонты')).not.toBeNull();
    for (const text of [
      'перешлите шорт-лист на почту',
      'убери шорт-лист',
      'отправь шорт-лист директору',
      'вышли старый шорт-лист',
      'пришли шорт-лист по заявке на ручки',
      'собери шорт-лист по зонтам',
      'добавь в шорт-лист второго',
      'вышли поставщики из шорт-листа',
      'нужен шорт-лист',
      'кто в шорт-листе',
    ]) {
      expect(shortlistBaseRequestOf(text, 'ежедневники')).toBeNull();
    }
  });

  test('тот же товар - по основам слов, в любом порядке', () => {
    for (const [words, name] of [
      ['пледы', 'Плед'],
      ['пледы флисовые', 'Флисовые пледы'],
      ['ручки', 'Ручка шариковая'],
      ['мёд', 'Мед'],
      ['флешки', 'Флеш-карта USB'],
      ['значки', 'Значок закатной'],
    ] as const) {
      expect(sameProductWords(words, name)).toBe(true);
    }
    expect(sameProductWords('зонты', 'Кружки керамические')).toBe(false);
  });

  test('слова товара - только category; название, ИНН, почта, id, бренд - не товар', () => {
    expect(productWordsOf({ category: '  пледы   флисовые ' })).toBe('пледы флисовые');
    // query - название поставщика (сайт, телефон, город), а не товар.
    for (const query of ['ООО Пример', 'example.test', '+7 900 000-00-00', 'Энск']) {
      expect(productWordsOf({ query })).toBeUndefined();
    }
    expect(productWordsOf({ category: 'термокружки', query: 'Пример' })).toBeUndefined();
    expect(productWordsOf({ category: 'термокружки', brand: 'Пример' })).toBeUndefined();
    expect(productWordsOf({ category: 'example.test' })).toBeUndefined();
    expect(productWordsOf({ id: 'sup-1', category: 'пледы' })).toBeUndefined();
    expect(productWordsOf({ brand: 'Пример' })).toBeUndefined();
  });

  test('время активной заявки из записи; мусор - null', () => {
    expect(updatedAtOf({ requestId: 'r', updatedAt: NOW.toISOString() })).toEqual(NOW);
    expect(updatedAtOf({ requestId: 'r' })).toBeNull();
    expect(updatedAtOf({ updatedAt: 'вчера' })).toBeNull();
  });

  test('пустой поиск не запоминается; удачный - запоминается', async () => {
    const scripted = runtimeOf([
      callTool('c1', 'findSupplierCard', { category: 'пусто' }),
      say('В базе ничего не нашлось.'),
      callTool('c2', 'findSupplierCard', { category: 'пледы' }),
      say('Нашла двух поставщиков пледов.'),
    ]);
    await turn(scripted, 'кто у нас есть по пусто');
    expect(await lastBaseSearch(store, THREAD, NOW)).toBeNull();
    await turn(scripted, 'кто в базе по пледам');
    expect((await lastBaseSearch(store, THREAD, NOW))?.words).toBe('пледы');
  });

  test('новый поиск без товара, пустой или со сбоем сбрасывает прежние слова', async () => {
    const declared = withBaseSearchMemory(declaration, store, clock);
    const find = declared.tools.find((tool) => tool.name === 'findSupplierCard');
    const context = { threadId: THREAD } as Parameters<AnyToolDefinition['execute']>[2];
    for (const input of [
      { query: 'ООО Пример' },
      { brand: 'Пример' },
      { category: 'пусто' },
      { category: 'сбой' },
    ]) {
      await saveBaseSearch(store, THREAD, 'пледы', SEARCHED);
      await find?.execute(input, {}, context).catch(() => undefined);
      expect(await lastBaseSearch(store, THREAD, NOW)).toBeNull();
    }
  });
});

describe('ход отдаёт код', () => {
  test('«Вышли шорт лист из базы» после пледов: заявка, пометка, шорт-лист из базы', async () => {
    const scripted = runtimeOf([
      callTool('c1', 'findSupplierCard', { category: 'пледы' }),
      say('Нашла двух поставщиков пледов в базе.'),
      say('{"yes":true}'),
    ]);
    await turn(scripted, 'покажи поставщиков пледов из базы');
    const output = await turn(scripted, 'Вышли шорт лист из базы');
    expect(output).toBe(SHOWN);
    expect(toolsCalled()).toEqual([
      'findSupplierCard',
      'saveIntakeRequest',
      'searchKnowledgeSuppliers',
      'buildShortlist',
      'askManagerToChoose',
    ]);
    // Заявка без тиража: одна позиция с товаром поиска, количества нет.
    expect(calls[1]?.input).toEqual({
      source: 'text',
      items: [{ name: 'пледы', searchQueries: ['пледы'] }],
      title: 'пледы',
    });
    expect(calls[3]?.input).toEqual({ requestId: 'req-пледы', source: 'base' });
    expect(calls[4]?.input).toEqual({ requestId: 'req-пледы', version: 'v1' });
    expect(notices).toEqual([activeChangedText('пледы', false)]);
    expect(notices[0]).toContain('теперь она активная');
    expect(notices[0]).toContain('Прежняя заявка сохранена');
  });

  test('«по ним» без слова «база» - тоже только база', async () => {
    const scripted = runtimeOf([
      callTool('c1', 'findSupplierCard', { category: 'ежедневники' }),
      say('В базе три поставщика ежедневников.'),
      say('{"yes":true}'),
    ]);
    await turn(scripted, 'кто делает ежедневники?');
    expect(await turn(scripted, 'отлично, пришли по ним шорт-лист')).toBe(SHOWN);
    expect(calls[3]?.input).toEqual({ requestId: 'req-ежедневники', source: 'base' });
  });

  test('«и из интернета»: заявка и пометка, дальше модель', async () => {
    const scripted = runtimeOf([
      callTool('c1', 'findSupplierCard', { category: 'ежедневники' }),
      say('В базе три поставщика ежедневников.'),
      say('{"yes":true}'),
      say(MODEL_GOES_ON),
    ]);
    await turn(scripted, 'кто делает ежедневники?');
    const output = await turn(scripted, 'пожалуйста, пришли шорт-лист из базы и из интернета');
    expect(output).toBe(MODEL_GOES_ON);
    expect(toolsCalled()).toEqual(['findSupplierCard', 'saveIntakeRequest']);
    expect(notices).toEqual([activeChangedText('ежедневники', false)]);
    // Модель продолжает с результатом заведённой заявки (requestId новой заявки).
    expect(JSON.stringify(scripted.gateway.requests.at(-1)?.messages)).toContain(
      'req-ежедневники',
    );
  });

  test('модель не подтвердила (другой товар в реплике) - ход модели, заявки нет', async () => {
    const scripted = runtimeOf([
      callTool('c1', 'findSupplierCard', { category: 'термокружки' }),
      say('Нашла поставщиков термокружек.'),
      say('{"yes":false}'),
      say('Уточню, по какой заявке.'),
    ]);
    await turn(scripted, 'термокружки в базе есть?');
    expect(await turn(scripted, 'вышли шорт лист по ним')).toBe(
      'Уточню, по какой заявке.',
    );
    expect(toolsCalled()).toEqual(['findSupplierCard']);
    expect(notices).toEqual([]);
    // Признак снят: следующий ход без новой реплики не заводит заявку.
    expect(await pendingShortlistBase(store, THREAD, NOW)).toBeNull();
    // Показанный список закрыт: следующая просьба не возьмёт старый поиск.
    expect(await lastBaseSearch(store, THREAD, NOW)).toBeNull();
  });

  test('отрицание и вопрос - без подтверждения и без вызовов кода', async () => {
    const scripted = runtimeOf([
      callTool('c1', 'findSupplierCard', { category: 'пледы' }),
      say('Нашла поставщиков пледов.'),
      say('Хорошо, не присылаю.'),
      say('Да, могу собрать.'),
    ]);
    await turn(scripted, 'пледы в базе');
    const before = scripted.gateway.requests.length;
    expect(await turn(scripted, 'шорт лист не высылай')).toBe('Хорошо, не присылаю.');
    expect(await turn(scripted, 'вышлешь шорт лист из базы?')).toBe('Да, могу собрать.');
    // Только два обычных шага модели: подтверждения не спрашивали.
    expect(scripted.gateway.requests.length).toBe(before + 2);
    expect(toolsCalled()).toEqual(['findSupplierCard']);
  });

  test('заявка заведена после поиска или тот же товар - код не вмешивается', async () => {
    const scripted = runtimeOf([
      callTool('c1', 'findSupplierCard', { category: 'кружки керамические' }),
      say('Нашла поставщиков кружек.'),
      say('Собираю шорт-лист по заявке на кружки.'),
      say('Собираю шорт-лист по активной заявке.'),
    ]);
    await turn(scripted, 'кружки керамические в базе');
    // Тот же товар, что у активной заявки: шорт-лист по ней, новой заявки нет.
    expect(await turn(scripted, 'вышли шорт лист')).toBe('Собираю шорт-лист по заявке на кружки.');
    // Активная заявка сменилась позже поиска: шорт-лист относится к ней.
    activeItems = ['Пледы'];
    activeAt = new Date(NOW.getTime() + MINUTE_MS);
    expect(await turn(scripted, 'вышли шорт лист')).toBe('Собираю шорт-лист по активной заявке.');
    expect(toolsCalled()).toEqual(['findSupplierCard']);
  });

  test('поиск по базе недоступен - после заявки и пометки объясняет модель', async () => {
    searchStatus = 'unavailable';
    const scripted = runtimeOf([
      callTool('c1', 'findSupplierCard', { category: 'зонты' }),
      say('Нашла поставщиков зонтов.'),
      say('{"yes":true}'),
      say('База сейчас недоступна, попробую позже.'),
    ]);
    await turn(scripted, 'зонты в базе');
    expect(await turn(scripted, 'скинь шорт-лист по базе')).toBe(
      'База сейчас недоступна, попробую позже.',
    );
    expect(toolsCalled()).toEqual([
      'findSupplierCard',
      'saveIntakeRequest',
      'searchKnowledgeSuppliers',
    ]);
    expect(notices).toEqual([activeChangedText('зонты', false)]);
  });
});

describe('прежний товар не берётся', () => {
  test('другая реплика после показа закрывает список; просьба шорт-листа - нет', async () => {
    await saveBaseSearch(store, THREAD, 'пледы', SEARCHED);
    await noteShortlistBaseIntent(store, THREAD, 'а по вчерашнему заказу что с доставкой', EARLIER);
    expect(await lastBaseSearch(store, THREAD, NOW)).toBeNull();
    await noteShortlistBaseIntent(store, THREAD, 'вышли шорт-лист', NOW);
    expect(await directShortlistBasePlan(store, THREAD, NOW, source)).toBeUndefined();
    // Короткое согласие и благодарность список не закрывают; вопрос и отказ - закрывают.
    for (const text of ['Спасибо!', 'ок', 'да, хорошо', 'понял, спасибо']) {
      await saveBaseSearch(store, THREAD, 'пледы', SEARCHED);
      await noteShortlistBaseIntent(store, THREAD, text, EARLIER);
      expect((await lastBaseSearch(store, THREAD, NOW))?.words).toBe('пледы');
    }
    for (const text of ['ок?', 'нет', 'спасибо, а сертификаты есть', '']) {
      await saveBaseSearch(store, THREAD, 'пледы', SEARCHED);
      await noteShortlistBaseIntent(store, THREAD, text, EARLIER);
      expect(await lastBaseSearch(store, THREAD, NOW)).toBeNull();
    }
    // Сама просьба шорт-листа список не закрывает.
    await saveBaseSearch(store, THREAD, 'пледы', SEARCHED);
    await noteShortlistBaseIntent(store, THREAD, 'вышли шорт-лист', NOW);
    expect(await directShortlistBasePlan(store, THREAD, NOW, source)).toBeDefined();
  });

  test('исключение позиций, числа и адресат - ход модели', () => {
    for (const text of [
      'вышли шорт-лист без этих двух',
      'собери шорт-лист без них',
      'сделай шорт-лист из этих трех',
      'отправь шорт-лист поставщикам',
      'вышли шорт-лист им',
      'скинь шорт-лист этим компаниям',
    ]) {
      expect(shortlistBaseRequestOf(text)).toBeNull();
    }
    for (const text of [
      'вышли шорт-лист без интернета',
      'собери шорт-лист по всем этим поставщикам',
    ]) {
      expect(shortlistBaseRequestOf(text)).toEqual({ fromBase: true });
    }
  });

  test('реплика до поиска (поиск в этом же ходе) - код не вмешивается', async () => {
    await noteShortlistBaseIntent(store, THREAD, 'вышли шорт-лист', EARLIER);
    await saveBaseSearch(store, THREAD, 'пледы', SEARCHED);
    expect(await directShortlistBasePlan(store, THREAD, NOW, source)).toBeUndefined();
  });

  test('после поиска по названию поставщика прошлый товар не берётся', async () => {
    const scripted = runtimeOf([
      callTool('c1', 'findSupplierCard', { category: 'пледы' }),
      say('Нашла поставщиков пледов.'),
      callTool('c2', 'findSupplierCard', { query: 'ООО Пример' }),
      say('Карточка ООО Пример.'),
      say('Уточню, по какому товару шорт-лист.'),
    ]);
    await turn(scripted, 'пледы в базе');
    await turn(scripted, 'найди ООО Пример');
    expect(await turn(scripted, 'вышли шорт-лист')).toBe('Уточню, по какому товару шорт-лист.');
    expect(toolsCalled()).toEqual(['findSupplierCard', 'findSupplierCard']);
  });

  test('активная заявка на тот же товар другими словами - новой заявки нет', async () => {
    activeItems = ['Плед флисовый 130x170'];
    await saveBaseSearch(store, THREAD, 'пледы', SEARCHED);
    await noteShortlistBaseIntent(store, THREAD, 'вышли шорт-лист', NOW);
    expect(await directShortlistBasePlan(store, THREAD, NOW, source)).toBeUndefined();
    activeItems = ['Кружки керамические'];
    expect(await directShortlistBasePlan(store, THREAD, NOW, source)).toBeDefined();
  });
});

describe('buildShortlist source=base (L1)', () => {
  test('только база: веб-кандидаты не идут в шорт-лист', async () => {
    const web: WebSearch = {
      search: async (_query, limit) =>
        [{ title: 'Веб Поставщик', url: 'https://web-171.test', snippet: 'товар оптом' }].slice(
          0,
          limit,
        ),
    };
    const base = await buildOrderDeps();
    const deps = {
      ...base,
      suppliers: new MemorySupplierRepository(),
      prices: new MemoryPriceRepository(),
      web,
    };
    const request = await deps.requests.get(REQUEST_ID);
    const product = request?.items[0]?.name ?? 'товар';
    await deps.suppliers.saveCard({
      id: 'base-171',
      name: 'Базовый поставщик 171',
      status: 'active',
      contacts: [],
      supplies: { categories: [], brands: [], regions: [] },
      terms: {},
      notes: [],
    });
    await deps.prices.saveImport(
      'base-171',
      [
        {
          supplierId: 'base-171',
          productName: product,
          price: 100,
          currency: 'RUB',
          date: '2026-01-01T00:00:00.000Z',
        },
      ],
      'seed-171',
    );
    const context = createToolContext({
      threadId: MANAGER_THREAD,
      agentId: 'order-calc',
      operationId: 'op-171',
      initiator: { kind: 'user', userId: MAIL_OWNER },
      turnNumber: 1,
    });
    await searchKnowledgeSuppliers.execute({ requestId: REQUEST_ID }, deps, context);
    await searchWeb.execute({ requestId: REQUEST_ID }, deps, context);
    const built = await buildShortlist.execute(
      { requestId: REQUEST_ID, source: 'base' },
      deps,
      context,
    );
    expect(built.source).toBe('base');
    expect(built.sourceUnavailable).toBeUndefined();
    expect(built.baseSuppliersShown).toBeGreaterThan(0);
    expect(built.unavailableSources.some((item) => item.source === 'web')).toBe(false);
  });
});
