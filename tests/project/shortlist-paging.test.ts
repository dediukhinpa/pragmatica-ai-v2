import { beforeEach, describe, expect, test } from 'bun:test';
import type { ShortlistProposal } from '../../src/kit/domain/shortlist';
import { MemoryAuditRepository, MemoryPairNoteStore } from '@business-ai/adapters';
import { DomainError, createToolContext } from '@business-ai/core';
import type { ToolContext, WebSearch, WebSearchHit } from '@business-ai/core';
import {
  MemoryPriceRepository,
  MemoryPurchaseRequestRepository,
  MemorySupplierRepository,
} from '../../src/kit/adapters/memory/repositories.owned';
import {
  MemoryTelegramChannelSource,
  MemoryTelegramPostExtractor,
} from '../../src/kit/adapters/memory/telegram-channel-source';
import {
  MemoryWebCandidateEnricher,
  MemoryWebQueryPlanner,
} from '../../src/kit/adapters/memory/web-candidate-model';
import {
  askManagerToChoose,
  recordManagerChoice,
} from '../../src/agents/order-calc/ask-manager-to-choose';
import { buildShortlist } from '../../src/agents/order-calc/build-shortlist';
import { loadChoiceAsk } from '../../src/agents/order-calc/choice-confirmation';
import { recordSelection } from '../../src/agents/order-calc/record-selection';
import { searchKnowledgeSuppliers, searchWeb } from '../../src/agents/order-calc/search-sources';
import { READY_GOODS_NOTE } from '../../src/agents/order-calc/shortlist-message';
import {
  loadProposal,
  loadSourceResult,
  saveProposal,
} from '../../src/agents/order-calc/state';
import { TELEGRAM_SEARCH_MAX_POSTS_LIMIT } from '../../src/agents/order-calc/telegram-source';
import {
  isWebOnlyEntry,
  sourceRankOf,
} from '../../src/kit/domain/shortlist-compare';
import {
  normalizeSupplierName,
  type ShortlistEntry,
} from '../../src/kit/domain/shortlist';
import {
  SHORTLIST_PAGING_PROMPT,
  showMoreSuppliers,
} from '../../src/shortlist-paging';
import {
  SHORTLIST_PAGES_MAX,
  SHORTLIST_PAGE_SIZE,
  SHORTLIST_PAGE_TTL_MS,
  SHORTLIST_WEB_QUERIES_PER_STEP,
  SHORTLIST_WEB_QUERY_SUFFIXES,
  SHORTLIST_WEB_SEARCHES_MAX,
  SHORTLIST_WEB_STEPS_PER_CALL,
  loadPageState,
} from '../../src/shortlist-paging-state';
import { loadRejectedSuppliers } from '../../src/agents/order-calc/request-clarifications';
import { sendShortlistCards } from '../../src/agents/order-calc/shortlist-cards-file';
import { SEARCH_TIME_RESERVE_MS } from '../../src/agents/order-calc/turn-reserve';
import { XLSX_NOT_SENT_NOTE } from '../../src/agents/order-calc/shortlist-xlsx';
import {
  MAIL_OWNER,
  ORDER_REQUEST,
  REQUEST_ID,
  buildOrderDeps,
  type OrderTestDeps,
} from '../agents/order-support';
import { MANAGER_THREAD } from '../agents/support';
import { StubCandidateVerdictChecker } from './candidate-verdict-stub';

/** Дата прайса в синтетических данных. */
const PRICE_DATE = '2026-01-01T00:00:00.000Z';
/** Цена первого базового поставщика; каждый следующий дороже на единицу. */
const BASE_PRICE_START = 100;
/** Ширина номера в названиях синтетических поставщиков. */
const NUMBER_WIDTH = 2;
/** Хитов в одной выдаче заглушки поиска (предел платформы на один поиск). */
const HITS_PER_SEARCH = 10;
/** Номера карточек базы, которые не вошли в первую выдачу из четырнадцати. */
const BASE_LEFTOVER = 4;
const BASE_LARGE = 14;
/** Доля страницы, которую добирает интернет, когда из базы пришло четыре. */
const WEB_AFTER_BASE_LEFTOVER = SHORTLIST_PAGE_SIZE - BASE_LEFTOVER;
/** На сколько мс запрос к каналу не успевает к началу запаса времени хода. */
const CHANNEL_LATE_MS = 20;

/** Заглушка веб-поиска: ответ по тексту запроса, все обращения запоминаются. */
class ScriptedWebSearch implements WebSearch {
  readonly calls: string[] = [];
  failure: Error | null = null;

  constructor(private readonly answer: (query: string) => WebSearchHit[]) {}

  async search(query: string, limit: number): Promise<WebSearchHit[]> {
    this.calls.push(query);
    if (this.failure !== null) throw this.failure;
    return this.answer(query).slice(0, limit);
  }

  /** Обращения платного поиска без уточняющих `site:` (их делает обогащение показанных). */
  get searches(): string[] {
    return this.calls.filter((query) => !query.startsWith('site:'));
  }
}

const pad = (n: number): string => String(n).padStart(NUMBER_WIDTH, '0');

/** Хиты выдачи: `count` разных сайтов с названиями «Веб Поставщик <метка>-NN». */
function hitsOf(tag: string, count: number, from = 1): WebSearchHit[] {
  return Array.from({ length: count }, (_, index) => {
    const nn = pad(from + index);
    return {
      title: `Веб Поставщик ${tag}-${nn}`,
      url: `https://web-${tag}-${nn}.test`,
      snippet: 'Арматура оптом',
    };
  });
}

/**
 * Выдача по умолчанию: «Арматура» - первая выдача (метка i), с суффиксом запроса - свежий
 * поиск (метки o, p, s); обращения `site:` ничего не дают.
 */
function defaultAnswer(initialHits: number): (query: string) => WebSearchHit[] {
  return (query) => {
    if (query.startsWith('site:')) return [];
    if (query.endsWith('оптом')) return hitsOf('o', HITS_PER_SEARCH);
    if (query.endsWith('производитель')) return hitsOf('p', HITS_PER_SEARCH);
    if (query.endsWith('поставщик')) return hitsOf('s', HITS_PER_SEARCH);
    return hitsOf('i', initialHits);
  };
}

interface PagingDeps extends Omit<OrderTestDeps, 'web'> {
  web: ScriptedWebSearch;
}

/** Контекст хода сотрудника: у каждой реплики свой номер (лимиты веб-поиска - на ход). */
function turn(number: number): ToolContext {
  return createToolContext({
    threadId: MANAGER_THREAD,
    agentId: 'order-calc',
    operationId: `op-turn-${number}`,
    initiator: { kind: 'user', userId: MAIL_OWNER },
    turnNumber: number,
  });
}

/** Карточка базы с прайсом на «Арматуру»; `website` - сайт карточки. */
async function addBase(
  deps: PagingDeps,
  index: number,
  options: { website?: string; name?: string } = {},
): Promise<void> {
  const id = `base-${pad(index)}`;
  await deps.suppliers.saveCard({
    id,
    name: options.name ?? `Базовый поставщик ${pad(index)}`,
    status: 'active',
    contacts: [],
    supplies: { categories: [], brands: [], regions: [] },
    terms: {},
    notes: [],
    ...(options.website === undefined ? {} : { website: options.website }),
  });
  await deps.prices.saveImport(
    id,
    [
      {
        supplierId: id,
        productName: 'Арматура 12 мм',
        price: BASE_PRICE_START + index,
        currency: 'RUB',
        date: PRICE_DATE,
      },
    ],
    `seed-${id}`,
  );
}

interface Setup {
  /** Сколько карточек базы с прайсом на позицию заявки. */
  base: number;
  /** Сколько хитов в первой выдаче интернета. */
  web: number;
  answer?: ((query: string) => WebSearchHit[]) | undefined;
}

/** Окружение без лишних поставщиков: только заданные карточки и заглушка поиска. */
async function setup(options: Setup): Promise<PagingDeps> {
  const base = await buildOrderDeps();
  const web = new ScriptedWebSearch(options.answer ?? defaultAnswer(options.web));
  const paging: PagingDeps = {
    ...base,
    suppliers: new MemorySupplierRepository(),
    prices: new MemoryPriceRepository(),
    web,
  };
  for (let index = 1; index <= options.base; index += 1) await addBase(paging, index);
  return paging;
}

/** Первая выдача: поиски, шорт-лист и вопрос менеджеру. */
async function firstPage(deps: PagingDeps): Promise<{ version: string }> {
  const context = turn(1);
  await searchKnowledgeSuppliers.execute({ requestId: REQUEST_ID }, deps, context);
  await searchWeb.execute({ requestId: REQUEST_ID }, deps, context);
  const built = await buildShortlist.execute({ requestId: REQUEST_ID }, deps, context);
  const ask = { requestId: REQUEST_ID, version: built.version };
  await askManagerToChoose.execute(ask, deps, context);
  return { version: built.version };
}

async function more(deps: PagingDeps, number: number, count?: number) {
  return showMoreSuppliers.execute(
    { requestId: REQUEST_ID, ...(count === undefined ? {} : { count }) },
    deps,
    turn(number),
  );
}

async function entriesOf(deps: PagingDeps): Promise<ShortlistEntry[]> {
  const proposal = await loadProposal(deps, REQUEST_ID);
  if (proposal === null) throw new Error('шорт-лист не сохранён');
  return proposal.entries;
}

const idsOf = (entries: readonly ShortlistEntry[]): string[] =>
  entries.map((entry) => entry.supplierId);
const baseOf = (entries: readonly ShortlistEntry[]): ShortlistEntry[] =>
  entries.filter((entry) => !isWebOnlyEntry(entry));
const webOf = (entries: readonly ShortlistEntry[]): ShortlistEntry[] =>
  entries.filter((entry) => isWebOnlyEntry(entry));

/** Нет ни повторов идентификатора, ни повторов нормализованного названия. */
function expectNoRepeats(entries: readonly ShortlistEntry[]): void {
  expect(new Set(idsOf(entries)).size).toBe(entries.length);
  const names = entries.map((entry) => normalizeSupplierName(entry.name));
  expect(new Set(names).size).toBe(entries.length);
}

/** Новая страница: строки шорт-листа после уже показанных. */
async function newPage(deps: PagingDeps, before: number): Promise<ShortlistEntry[]> {
  return (await entriesOf(deps)).slice(before);
}

/** Текст сообщений, отправленных менеджеру после `skip` исходящих. */
function sentText(deps: PagingDeps, skip: number): string {
  return deps.chat.outbox
    .slice(skip)
    .map((record) => ('message' in record ? record.message.text : ''))
    .join('\n');
}

let deps: PagingDeps;

/** Запрос плана с опорными словами смысла: «Арматура» и «Арматура сувенирная продукция оптом». */
function isQuery(query: string, head: string, wholesale: boolean): boolean {
  const own = query === head || query.startsWith(`${head} `);
  const other = head === 'Арматура' && query.startsWith('Арматура сетка');
  return own && !other && query.endsWith('оптом') === wholesale;
}

describe('showMoreSuppliers: отказы сотрудника на следующей странице', () => {
  test('строка «Учёл: ... исключены» есть и в сообщении страницы «ещё»', async () => {
    deps = await setup({ base: 3, web: HITS_PER_SEARCH });
    await firstPage(deps);
    const saved = await loadProposal(deps, REQUEST_ID);
    if (saved === null) throw new Error('шорт-лист не сохранён');
    await saveProposal(deps, { ...saved, excludedNames: ['Поставщик А', 'Поставщик Б'] });
    const sentBefore = deps.chat.outbox.length;
    expect((await more(deps, 2)).status).toBe('shown');
    expect(sentText(deps, sentBefore)).toContain('Учёл: Поставщик А, Поставщик Б исключены.');
  });
});

describe('showMoreSuppliers: соотношение базы и интернета', () => {
  const ratios: Array<{ base: number; first: [number, number]; second: [number, number] }> = [
    { base: 0, first: [0, 10], second: [0, 10] },
    { base: 1, first: [1, 9], second: [0, 10] },
    { base: 7, first: [7, 3], second: [0, 10] },
    { base: 10, first: [10, 0], second: [0, 10] },
    { base: BASE_LARGE, first: [10, 0], second: [BASE_LEFTOVER, WEB_AFTER_BASE_LEFTOVER] },
  ];

  for (const { base, first, second } of ratios) {
    test(`база ${base}: первая выдача ${first.join('+')}, вторая ${second.join('+')}`, async () => {
      deps = await setup({ base, web: HITS_PER_SEARCH });
      await firstPage(deps);
      const page1 = await entriesOf(deps);
      expect([baseOf(page1).length, webOf(page1).length]).toEqual(first);

      const out = await more(deps, 2);
      expect(out.status).toBe('shown');
      expect([out.fromBase, out.fromWeb]).toEqual(second);
      expect(out.page).toBe(2);
      expect(out.shown).toBe(SHORTLIST_PAGE_SIZE);
      const page2 = await newPage(deps, page1.length);
      expect([baseOf(page2).length, webOf(page2).length]).toEqual(second);
      expectNoRepeats(await entriesOf(deps));
      // Страница не пересекается с первой выдачей.
      expect(idsOf(page2).filter((id) => idsOf(page1).includes(id))).toEqual([]);
      // «Почему в списке» и на странице «ещё» собирает код, у каждой строки (замечания 26.11).
      expect(page2.every((entry) => entry.reason !== undefined)).toBe(true);
    });
  }

  test('база кончается посреди выдачи: стр.2 = 4+6, стр.3 - интернет', async () => {
    deps = await setup({ base: BASE_LARGE, web: HITS_PER_SEARCH });
    await firstPage(deps);
    let rankedCalls = 0;
    const rankedSearch = deps.prices.searchRankedProducts.bind(deps.prices);
    deps.prices.searchRankedProducts = async (query, limit) => {
      rankedCalls += 1;
      return rankedSearch(query, limit);
    };

    const second = await more(deps, 2);
    expect([second.fromBase, second.fromWeb]).toEqual([BASE_LEFTOVER, WEB_AFTER_BASE_LEFTOVER]);
    // Повторный поиск по базе выполнен ровно один раз (по позиции заявки).
    expect(rankedCalls).toBe(1);
    expect((await loadPageState(deps.state, REQUEST_ID))?.baseExhausted).toBe(true);

    const rankedAfterSecond = rankedCalls;
    const third = await more(deps, 3);
    expect([third.fromBase, third.fromWeb]).toEqual([0, SHORTLIST_PAGE_SIZE]);
    // После страницы 2 поиск по базе не повторяется (карточки читаются лишь для дедупликации).
    expect(rankedCalls).toBe(rankedAfterSecond);
    const fourth = await more(deps, 4);
    expect(fourth.fromBase).toBe(0);
    expect(rankedCalls).toBe(rankedAfterSecond);
    expectNoRepeats(await entriesOf(deps));
  });

  test('«7+3»: вторая сразу из интернета, база не ищется', async () => {
    deps = await setup({ base: 7, web: HITS_PER_SEARCH });
    await firstPage(deps);
    let rankedCalls = 0;
    const rankedSearch = deps.prices.searchRankedProducts.bind(deps.prices);
    deps.prices.searchRankedProducts = async (query, limit) => {
      rankedCalls += 1;
      return rankedSearch(query, limit);
    };
    const out = await more(deps, 2);
    expect(rankedCalls).toBe(0);
    expect(out.fromBase).toBe(0);
    expect(out.fromWeb).toBe(SHORTLIST_PAGE_SIZE);
    const state = await loadPageState(deps.state, REQUEST_ID);
    expect(state?.baseExhausted).toBe(true);
    expect(state?.baseExtra).toBeUndefined();
  });

  test('count меньше десяти: показывается столько, сколько просили', async () => {
    deps = await setup({ base: BASE_LARGE, web: HITS_PER_SEARCH });
    await firstPage(deps);
    const out = await more(deps, 2, 3);
    expect(out.shown).toBe(3);
    // Три из четырёх оставшихся базы: база страницу заполнила, исчерпанной не считается.
    expect(out.fromBase).toBe(3);
    expect((await loadPageState(deps.state, REQUEST_ID))?.baseExhausted).toBe(false);
    const next = await more(deps, 3, 3);
    // Осталась одна из базы, две добирает интернет, и база исчерпана.
    expect([next.fromBase, next.fromWeb]).toEqual([1, 2]);
    expect((await loadPageState(deps.state, REQUEST_ID))?.baseExhausted).toBe(true);
  });
});

/** Подключить канал: `count` постов, в каждом свой поставщик с ценой на «Арматуру». */
function addChannel(target: PagingDeps, count: number): MemoryTelegramChannelSource {
  const posts = Array.from({ length: count }, (_, index) => ({
    channel: 'suppliers',
    messageId: index + 1,
    date: PRICE_DATE,
    text: `Канальный поставщик ${pad(index + 1)}. Арматура 12 мм`,
  }));
  const source = new MemoryTelegramChannelSource(posts);
  const extractor = new MemoryTelegramPostExtractor((post) => ({
    name: post.text.split('.')[0],
    prices: [{ item: 'Арматура', amount: 1, currency: 'RUB' }],
  }));
  target.telegramChannel = { source, extractor, maxPosts: count };
  return source;
}

describe('showMoreSuppliers: закрытый Telegram-канал (решение владельца 01.12.2026)', () => {
  const ranksOf = (entries: readonly ShortlistEntry[]): number[] => entries.map(sourceRankOf);
  /** Порядок источников не убывает: база, канал, интернет, без перемешивания. */
  const expectOrdered = (entries: readonly ShortlistEntry[]): void => {
    const ranks = ranksOf(entries);
    expect(ranks).toEqual([...ranks].sort((a, b) => a - b));
  };

  test('первая выдача: 6 база, 3 канал, 1 интернет, хотя канал дешевле базы', async () => {
    deps = await setup({ base: 6, web: HITS_PER_SEARCH });
    addChannel(deps, 3);
    await firstPage(deps);
    expect(ranksOf(await entriesOf(deps))).toEqual([0, 0, 0, 0, 0, 0, 1, 1, 1, 2]);
  });

  test('база заполнила список: канал ждёт «ещё» и идёт после остатка базы', async () => {
    deps = await setup({ base: BASE_LARGE, web: HITS_PER_SEARCH });
    const channel = addChannel(deps, 3);
    await firstPage(deps);
    const page1 = await entriesOf(deps);
    expect(ranksOf(page1).every((rank) => rank === 0)).toBe(true);
    const asked = channel.queries.length;

    const sentBefore = deps.chat.outbox.length;
    const out = await more(deps, 2);
    expect([out.fromBase, out.fromTelegram, out.fromWeb]).toEqual([BASE_LEFTOVER, 3, 3]);
    expect(sentText(deps, sentBefore)).toContain(
      'Из базы знаний: 4, из Telegram-канала: 3, из интернета: 3.',
    );
    // База и найденные посты страницу не заполнили: перед интернетом один запрос к каналу
    // (п.14, 01.12.2026). Новых постов в нём нет, поэтому страница прежняя.
    expect(channel.queries).toHaveLength(asked + 1);
    expectOrdered(await entriesOf(deps));
    expectNoRepeats(await entriesOf(deps));
  });

  test('канал добрал первую выдачу: база исчерпана, остаток канала раньше интернета', async () => {
    deps = await setup({ base: 2, web: HITS_PER_SEARCH });
    addChannel(deps, 11);
    await firstPage(deps);
    expect(ranksOf(await entriesOf(deps))).toEqual([0, 0, 1, 1, 1, 1, 1, 1, 1, 1]);

    const out = await more(deps, 2);
    // Строки канала не выдают себя за базу: повторного поиска по базе нет.
    expect((await loadPageState(deps.state, REQUEST_ID))?.baseExhausted).toBe(true);
    expect((await loadPageState(deps.state, REQUEST_ID))?.baseExtra).toBeUndefined();
    expect([out.fromBase, out.fromTelegram, out.fromWeb]).toEqual([0, 3, 7]);
    expectOrdered(await entriesOf(deps));
    expectNoRepeats(await entriesOf(deps));
  });

  /** Постов в канале больше, чем разобрано в первой выдаче: остаток найдёт «ещё». */
  async function withDeepChannel(base: number, maxPosts: number, posts: number) {
    deps = await setup({ base, web: HITS_PER_SEARCH });
    const channel = addChannel(deps, posts);
    if (deps.telegramChannel !== undefined) deps.telegramChannel.maxPosts = maxPosts;
    await firstPage(deps);
    return { channel, asked: channel.queries.length };
  }

  test('новое из канала идёт раньше уже найденного в интернете, без платных поисков', async () => {
    const { channel, asked } = await withDeepChannel(BASE_LARGE, 3, 9);
    const searched = deps.web.searches.length;
    const out = await more(deps, 2);
    // Три поста из первой выдачи и три новых: в доп. запросе тоже действует maxPosts.
    expect([out.fromBase, out.fromTelegram ?? 0, out.fromWeb]).toEqual([BASE_LEFTOVER, 6, 0]);
    expect(channel.queries).toHaveLength(asked + 1);
    expect(channel.limits.at(-1)).toBe(TELEGRAM_SEARCH_MAX_POSTS_LIMIT);
    expect(deps.web.searches).toHaveLength(searched);
    expectOrdered(await entriesOf(deps));
    expectNoRepeats(await entriesOf(deps));
    // Результат первой выдачи не затёрт.
    const stored = await loadSourceResult(deps, REQUEST_ID, 'telegram');
    expect(stored?.candidates).toHaveLength(3);
    // Второй раз за выдачу канал не спрашивают.
    expect((await more(deps, 3)).fromWeb).toBe(SHORTLIST_PAGE_SIZE);
    expect(channel.queries).toHaveLength(asked + 1);
  });

  test('запрос к каналу идёт раньше первого нового поиска в интернете', async () => {
    const { channel } = await withDeepChannel(BASE_LARGE, 1, 2);
    const order: string[] = [];
    const search = channel.search.bind(channel);
    channel.search = async (...args) => {
      order.push('канал');
      return search(...args);
    };
    const webSearch = deps.web.search.bind(deps.web);
    deps.web.search = async (query, limit) => {
      if (!query.startsWith('site:')) order.push('интернет');
      return webSearch(query, limit);
    };
    await more(deps, 2);
    await more(deps, 3);
    expect(order.slice(0, 2)).toEqual(['канал', 'интернет']);
    expect(order.filter((step) => step === 'канал')).toHaveLength(1);
  });

  test('база заполнила страницу: канал не спрашивают, пока он не понадобится', async () => {
    const { channel, asked } = await withDeepChannel(2 * SHORTLIST_PAGE_SIZE, 3, 6);
    deps.web.failure = new Error('интернет не нужен');
    expect((await more(deps, 2)).fromBase).toBe(SHORTLIST_PAGE_SIZE);
    expect(channel.queries).toHaveLength(asked);
    expect((await loadPageState(deps.state, REQUEST_ID))?.telegramExtra).toBeUndefined();
  });

  test('канал недоступен: страница прежняя, следующая его уже не ждёт', async () => {
    const { channel, asked } = await withDeepChannel(BASE_LARGE, 3, 9);
    channel.failWith(new DomainError('external_failure', 'сбой'));
    const out = await more(deps, 2);
    expect([out.fromBase, out.fromTelegram, out.fromWeb]).toEqual([BASE_LEFTOVER, 3, 3]);
    const extra = (await loadPageState(deps.state, REQUEST_ID))?.telegramExtra;
    expect(extra).toMatchObject({ status: 'unavailable', candidates: [] });
    channel.failWith(null);
    await more(deps, 3);
    expect(channel.queries).toHaveLength(asked + 1);
  });

  test('времени мало: запрос не начат и остаётся следующей странице', async () => {
    const { channel, asked } = await withDeepChannel(BASE_LARGE, 3, 9);
    const deadlineAtMs = deps.clock.now().getTime() + SEARCH_TIME_RESERVE_MS;
    const input = { requestId: REQUEST_ID, count: SHORTLIST_PAGE_SIZE };
    const short = { ...turn(2), deadlineAtMs };
    expect((await showMoreSuppliers.execute(input, deps, short)).fromTelegram).toBe(3);
    expect(channel.queries).toHaveLength(asked);
    expect((await more(deps, 3)).fromTelegram).toBe(3);
    expect(channel.queries).toHaveLength(asked + 1);
  });

  test('время вышло посреди запроса: канал не помечен недоступным, спросит следующая', async () => {
    const { channel, asked } = await withDeepChannel(BASE_LARGE, 3, 9);
    const logged: Array<{ event: string; fields: unknown }> = [];
    deps.log = (event, fields) => void logged.push({ event, fields });
    // До начала запаса - миг: запрос к каналу начат, но ответить к сроку не успевает.
    const deadlineAtMs = deps.clock.now().getTime() + SEARCH_TIME_RESERVE_MS + CHANNEL_LATE_MS;
    const search = channel.search.bind(channel);
    let attempts = 0;
    channel.search = async (_query, _limit, options = {}) => {
      attempts += 1;
      // Часы хода тоже ушли вперёд: на поиск в интернете в этом ходе времени уже нет.
      deps.clock.advance(2 * CHANNEL_LATE_MS);
      const { signal } = options;
      await new Promise((_resolve, reject) => {
        signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
      return [];
    };
    const input = { requestId: REQUEST_ID, count: SHORTLIST_PAGE_SIZE };
    const out = await showMoreSuppliers.execute(input, deps, { ...turn(2), deadlineAtMs });
    expect(attempts).toBe(1);
    expect(out.fromTelegram).toBe(3);
    expect((await loadPageState(deps.state, REQUEST_ID))?.telegramExtra).toBeUndefined();
    const channelEvents = logged.filter((item) => item.event === 'shortlist_paging_channel');
    expect(channelEvents.map((item) => item.fields)).toEqual([
      { ok: false, found: 0, deferred: true },
    ]);
    // Следующая страница, где времени хватает, спрашивает канал снова и находит новые посты.
    channel.search = search;
    expect((await more(deps, 3)).fromTelegram).toBe(3);
    expect(channel.queries).toHaveLength(asked + 1);
    expect((await loadPageState(deps.state, REQUEST_ID))?.telegramExtra?.status).toBe('ok');
  });

  test('канал выключили посреди выдачи: его находки больше не показываются', async () => {
    await withDeepChannel(BASE_LARGE, 3, 9);
    // Восьмому месту прежних постов не хватает: доп. запрос находит три, показан один.
    const first = await more(deps, 2, BASE_LEFTOVER + 4);
    expect([first.fromBase, first.fromTelegram]).toEqual([BASE_LEFTOVER, 4]);
    const extra = (await loadPageState(deps.state, REQUEST_ID))?.telegramExtra;
    expect(extra?.candidates).toHaveLength(3);
    delete deps.telegramChannel;
    const out = await more(deps, 3);
    expect('fromTelegram' in out).toBe(false);
    expect(out.fromWeb).toBe(SHORTLIST_PAGE_SIZE);
  });

  test('подсказка модели называет канал между базой и интернетом', () => {
    for (const text of [SHORTLIST_PAGING_PROMPT, showMoreSuppliers.description]) {
      const places = ['баз', 'Telegram-канал', 'интернет'].map((word) => text.indexOf(word));
      expect(places.every((place) => place >= 0)).toBe(true);
      expect(places).toEqual([...places].sort((a, b) => a - b));
    }
  });

  test('канал выключен: поля fromTelegram нет, строка сообщения прежняя', async () => {
    deps = await setup({ base: 7, web: HITS_PER_SEARCH });
    await firstPage(deps);
    const sentBefore = deps.chat.outbox.length;
    const out = await more(deps, 2);
    expect('fromTelegram' in out).toBe(false);
    expect(sentText(deps, sentBefore)).toContain('Из базы знаний: 0, из интернета: 10.');
    // Канал не спрашивали: запись «недоступен» помешала бы запросу, когда его включат.
    const state = await loadPageState(deps.state, REQUEST_ID);
    expect(state).not.toBeNull();
    expect(state?.telegramExtra).toBeUndefined();
  });
});

describe('showMoreSuppliers: дополнение с сайтов и время хода (01.12.2026, п.9)', () => {
  test('дополняется только новая страница, непроверенные названы сквозными номерами', async () => {
    deps = await setup({ base: BASE_LARGE, web: HITS_PER_SEARCH });
    await firstPage(deps);
    const page1 = await entriesOf(deps);
    const asked: string[][] = [];
    deps.webDetails = {
      industryDomains: [],
      add: async (_context, entries, wanted) => {
        asked.push(idsOf(entries));
        expect(wanted.products).toEqual(['Арматура']);
        return entries.map((entry, index) =>
          index === 1 ? { ...entry, unchecked: 'limit' as const } : entry,
        );
      },
    };
    const sentBefore = deps.chat.outbox.length;
    await more(deps, 2);
    const page2 = await newPage(deps, page1.length);
    expect(asked).toHaveLength(1);
    expect([...(asked[0] ?? [])].sort()).toEqual([...idsOf(page2)].sort());
    const number = page1.length + 1 + page2.findIndex((row) => row.unchecked === 'limit');
    expect(sentText(deps, sentBefore)).toContain(
      `Не успели проверить в интернете (отведённое время вышло): №${number}.`,
    );
    expect((await entriesOf(deps)).slice(0, page1.length)).toEqual(page1);
  });

  test('сбой дополнения страницу не отменяет', async () => {
    deps = await setup({ base: BASE_LARGE, web: HITS_PER_SEARCH });
    await firstPage(deps);
    deps.webDetails = {
      industryDomains: [],
      add: async () => {
        throw new Error('сбой');
      },
    };
    expect((await more(deps, 2)).shown).toBe(SHORTLIST_PAGE_SIZE);
  });

  test('времени мало: новых поисков нет, остаток базы показан, поиск не исчерпан', async () => {
    deps = await setup({ base: BASE_LARGE, web: HITS_PER_SEARCH });
    await firstPage(deps);
    const searched = deps.web.searches.length;
    const leftAt = async (leftMs: number, number: number) => {
      const deadlineAtMs = deps.clock.now().getTime() + SEARCH_TIME_RESERVE_MS + leftMs;
      const context = { ...turn(number), deadlineAtMs };
      return showMoreSuppliers.execute({ requestId: REQUEST_ID, count: 10 }, deps, context);
    };
    const out = await leftAt(0, 2);
    expect(out.fromBase).toBe(BASE_LEFTOVER);
    expect(deps.web.searches).toHaveLength(searched);
    expect((await loadPageState(deps.state, REQUEST_ID))?.webExhausted).toBe(false);
    // Времени снова хватает: следующая страница продолжает поиск.
    await leftAt(60_000, 3);
    expect(deps.web.searches.length).toBeGreaterThan(searched);
  });
});

describe('showMoreSuppliers: пометка цены из прайса (14.12)', () => {
  test('вопрос менеджеру по сохранённому списку с контрактным подбором', async () => {
    deps = await setup({ base: BASE_LARGE, web: HITS_PER_SEARCH });
    const context = turn(1);
    await searchKnowledgeSuppliers.execute({ requestId: REQUEST_ID }, deps, context);
    await searchWeb.execute({ requestId: REQUEST_ID }, deps, context);
    const { version } = await buildShortlist.execute({ requestId: REQUEST_ID }, deps, context);
    const proposal = await loadProposal(deps, REQUEST_ID);
    if (proposal === null) throw new Error('шорт-лист не сохранён');
    const supplyKind: ShortlistProposal['supplyKind'] = {
      kind: 'contract',
      basis: 'rule',
      markers: [],
    };
    await saveProposal(deps, { ...proposal, supplyKind });
    const sent = deps.chat.outbox.length;
    await askManagerToChoose.execute({ requestId: REQUEST_ID, version }, deps, context);
    expect(sentText(deps, sent)).toContain(READY_GOODS_NOTE);
  });

  test.each([
    ['contract', true],
    ['stock', false],
  ] as const)('следующая страница, вид подбора %s', async (kind, marked) => {
    deps = await setup({ base: BASE_LARGE, web: HITS_PER_SEARCH });
    await firstPage(deps);
    const proposal = await loadProposal(deps, REQUEST_ID);
    if (proposal === null) throw new Error('шорт-лист не сохранён');
    await saveProposal(deps, { ...proposal, supplyKind: { kind, basis: 'rule', markers: [] } });
    const sent = deps.chat.outbox.length;
    await more(deps, 2);
    expect(sentText(deps, sent).includes(READY_GOODS_NOTE)).toBe(marked);
  });
});

describe('showMoreSuppliers: повторы, кэш и пределы', () => {
  test('пять страниц подряд без повторов; шестая - предел страниц', async () => {
    deps = await setup({ base: BASE_LARGE, web: HITS_PER_SEARCH });
    await firstPage(deps);
    const statuses: string[] = [];
    for (let number = 2; number <= SHORTLIST_PAGES_MAX; number += 1) {
      const out = await more(deps, number);
      statuses.push(out.status);
      expect(out.page).toBe(number);
      expect(out.exhausted).toBe(number === SHORTLIST_PAGES_MAX);
    }
    expect(statuses).toEqual(['shown', 'shown', 'shown', 'shown']);
    const all = await entriesOf(deps);
    expect(all).toHaveLength(SHORTLIST_PAGES_MAX * SHORTLIST_PAGE_SIZE);
    expectNoRepeats(all);
    const searchesBefore = deps.web.searches.length;
    const stop = await more(deps, SHORTLIST_PAGES_MAX + 1);
    expect(stop.status).toBe('pages_limit');
    expect(stop.exhausted).toBe(true);
    expect(stop.shown).toBe(0);
    // На пределе страниц новых обращений наружу нет.
    expect(deps.web.searches).toHaveLength(searchesBefore);
    expect(await entriesOf(deps)).toHaveLength(all.length);
  });

  test('второе «ещё» берёт найденное из кэша без нового поиска', async () => {
    const planned = ['Арматура', 'Арматура сетка'];
    const answer = (query: string): WebSearchHit[] => {
      if (query.startsWith('site:')) return [];
      if (isQuery(query, 'Арматура', false)) return hitsOf('i', HITS_PER_SEARCH);
      if (isQuery(query, 'Арматура', true)) return hitsOf('a', HITS_PER_SEARCH);
      if (isQuery(query, 'Арматура сетка', true)) return hitsOf('b', HITS_PER_SEARCH);
      return [];
    };
    deps = await setup({ base: 0, web: 0, answer });
    deps.webQueryPlanner = new MemoryWebQueryPlanner(() => planned);
    await firstPage(deps);

    const second = await more(deps, 2);
    expect(second.fromWeb).toBe(SHORTLIST_PAGE_SIZE);
    const state2 = await loadPageState(deps.state, REQUEST_ID);
    // Один шаг дал два запроса и двадцать кандидатов: десять показаны, десять в кэше.
    expect(deps.web.searches.filter((query) => query.endsWith('оптом'))).toHaveLength(2);
    expect(state2?.webCache.candidates.length).toBeGreaterThan(0);

    const searchesBefore = deps.web.searches.length;
    const third = await more(deps, 3);
    expect(third.fromWeb).toBe(SHORTLIST_PAGE_SIZE);
    expect(deps.web.searches).toHaveLength(searchesBefore);
    expectNoRepeats(await entriesOf(deps));
  });

  test('поисков на состояние не больше предела, за вызов - не больше шагов', async () => {
    const planned = ['Арматура', 'Арматура сетка', 'Арматура балка'];
    const answer = (): WebSearchHit[] => [];
    deps = await setup({ base: 0, web: 0, answer });
    deps.webQueryPlanner = new MemoryWebQueryPlanner(() => planned);
    await firstPage(deps);
    const initial = deps.web.searches.length;
    const perStep = SHORTLIST_WEB_QUERIES_PER_STEP;

    const first = await more(deps, 2);
    expect(first.status).toBe('no_new');
    // За один вызов - не больше шагов, поиск ещё не исчерпан.
    expect(deps.web.searches.length - initial).toBe(SHORTLIST_WEB_STEPS_PER_CALL * perStep);
    expect(first.exhausted).toBe(false);

    const second = await more(deps, 3);
    expect(deps.web.searches.length - initial).toBe(SHORTLIST_WEB_SEARCHES_MAX);
    expect(second.exhausted).toBe(true);
    expect(second.message).toContain('Новых подходящих поставщиков нет');

    const total = deps.web.searches.length;
    const third = await more(deps, 4);
    expect(third.exhausted).toBe(true);
    expect(deps.web.searches).toHaveLength(total);
    // Шагов суффиксов столько, сколько формулировок: дальше свежий поиск не идёт.
    expect(SHORTLIST_WEB_QUERY_SUFFIXES.length * perStep).toBe(SHORTLIST_WEB_SEARCHES_MAX);
  });

  test('«новых нет»: честный ответ без показа и без повторов', async () => {
    deps = await setup({ base: 3, web: 0, answer: () => [] });
    await firstPage(deps);
    const before = await entriesOf(deps);
    const outbox = deps.chat.outbox.length;
    // Формулировок поиска больше, чем шагов за один вызов: полная проверка - за два «ещё».
    const partial = await more(deps, 2);
    expect(partial.exhausted).toBe(false);
    const out = await more(deps, 3);
    expect(out.status).toBe('no_new');
    expect(out.exhausted).toBe(true);
    expect(out.shown).toBe(0);
    expect(out.message).toContain('Новых подходящих поставщиков нет');
    // Страница не отправлялась, шорт-лист не менялся.
    expect(deps.chat.outbox).toHaveLength(outbox);
    expect(await entriesOf(deps)).toEqual(before);
  });

  test('ограничение поиска не считается исчерпанием и не теряет найденное', async () => {
    deps = await setup({ base: 0, web: 0 });
    await firstPage(deps);
    deps.web.failure = new DomainError('external_failure', 'лимит');
    const limited = await more(deps, 2);
    expect(limited.status).toBe('no_new');
    expect(limited.exhausted).toBe(false);
    expect(limited.webLimited).toBe(true);
    // Слов о лимите запросов в чате нет (владелец 08.12, patch-142).
    expect(limited.message).not.toMatch(/лимит|ограничен/iu);
    expect(sentText(deps, 0)).not.toMatch(/лимит|ограничен/iu);
    deps.web.failure = null;
    const next = await more(deps, 3);
    expect(next.status).toBe('shown');
    expect(next.fromWeb).toBe(SHORTLIST_PAGE_SIZE);
  });
});

describe('showMoreSuppliers: сброс состояния', () => {
  beforeEach(async () => {
    deps = await setup({ base: BASE_LARGE, web: HITS_PER_SEARCH });
    await firstPage(deps);
  });

  test('смена критериев заявки: выдача устарела, состояние забыто', async () => {
    await more(deps, 2);
    // Заглушка хранилища не перезаписывает заявку: подменяем хранилище целиком.
    const changed = new MemoryPurchaseRequestRepository();
    await changed.save({ ...ORDER_REQUEST, items: [{ name: 'Швеллер', quantity: 10, unit: 'м' }] });
    deps.requests = changed;
    const out = await more(deps, 3);
    expect(out.status).toBe('criteria_changed');
    expect(out.shown).toBe(0);
    expect(await loadPageState(deps.state, REQUEST_ID)).toBeNull();
  });

  test('шорт-лист пересобран: состояние начинается заново от текущего списка', async () => {
    await more(deps, 2);
    const stale = await loadPageState(deps.state, REQUEST_ID);
    const context = turn(10);
    await searchKnowledgeSuppliers.execute({ requestId: REQUEST_ID }, deps, context);
    const rebuilt = await buildShortlist.execute({ requestId: REQUEST_ID }, deps, context);
    expect(rebuilt.version).not.toBe(stale?.proposalVersion);
    const out = await more(deps, 11);
    expect(out.status).toBe('shown');
    // Страница 2 нового шорт-листа: прежние страницы не помнятся, номер - 2.
    expect(out.page).toBe(2);
    const state = await loadPageState(deps.state, REQUEST_ID);
    expect(state?.proposalVersion).toBe(out.version);
    expectNoRepeats(await entriesOf(deps));
  });

  test('срок вышел: «ещё» продолжается от расширенного списка', async () => {
    await more(deps, 2);
    deps.clock.advance(SHORTLIST_PAGE_TTL_MS + 1);
    const out = await more(deps, 3);
    expect(out.status).toBe('shown');
    expect(out.totalShown).toBe(SHORTLIST_PAGE_SIZE * 3);
    expectNoRepeats(await entriesOf(deps));
  });

  test('шорт-листа нет: подсказка собрать его', async () => {
    const empty = await setup({ base: 1, web: 0 });
    const out = await more(empty, 2);
    expect(out.status).toBe('no_shortlist');
    expect(out.message).toContain('buildShortlist');
  });
});

describe('showMoreSuppliers: дедупликация веб-кандидатов с базой', () => {
  test('совпавшие с карточкой базы не выдаются как интернет', async () => {
    const answer = (query: string): WebSearchHit[] => {
      if (query.startsWith('site:')) return [];
      if (query.endsWith('оптом')) {
        return [
          // Тот же сайт, что у карточки из пула базы.
          { title: 'Веб Поставщик o-01', url: 'https://base-site-01.test', snippet: 'х' },
          // Название совпало с карточкой вне пула (нет прайса на позицию).
          { title: 'Веб Поставщик o-02', url: 'https://web-o-02.test', snippet: 'х' },
          // Сайт совпал с карточкой вне пула, название другое.
          { title: 'Веб Поставщик o-03', url: 'https://web-o-03.test', snippet: 'х' },
          ...hitsOf('o', 7, 4),
        ];
      }
      if (query.endsWith('производитель')) return hitsOf('p', HITS_PER_SEARCH);
      return [];
    };
    deps = await setup({ base: 0, web: 0, answer });
    for (let index = 1; index <= SHORTLIST_PAGE_SIZE + 1; index += 1) {
      await addBase(deps, index, { website: `https://base-site-${pad(index)}.test` });
    }
    await deps.suppliers.saveCard({
      id: 'card-name',
      name: 'ООО «Веб Поставщик o-02»',
      status: 'active',
      contacts: [],
      supplies: { categories: [], brands: [], regions: [] },
      terms: {},
      notes: [],
    });
    await deps.suppliers.saveCard({
      id: 'card-site',
      name: 'Веб Поставщик o-03 Групп',
      status: 'active',
      contacts: [],
      supplies: { categories: [], brands: [], regions: [] },
      terms: {},
      notes: [],
      website: 'https://web-o-03.test',
    });
    await firstPage(deps);
    const before = (await entriesOf(deps)).length;
    const out = await more(deps, 2);
    expect(out.status).toBe('shown');
    const page = await newPage(deps, before);
    const names = page.map((entry) => entry.name);
    expect(names).not.toContain('Веб Поставщик o-01');
    expect(names).not.toContain('Веб Поставщик o-02');
    expect(names).not.toContain('Веб Поставщик o-03');
    // Остальные из той же выдачи доступны как «из интернета».
    expect(names).toContain('Веб Поставщик o-04');
    expectNoRepeats(await entriesOf(deps));
  });

  test('показанная карточка базы запоминается ключами сайта и ИНН', async () => {
    deps = await setup({ base: 0, web: 0 });
    // Синтетический ИНН юрлица с верной контрольной суммой.
    const inn = '7707083893';
    await addBase(deps, 1, { website: 'https://www.base-site-01.test/about' });
    const card = await deps.suppliers.getCard('base-01');
    if (card === null) throw new Error('нет карточки');
    await deps.suppliers.saveCard({ ...card, inn });
    await firstPage(deps);
    await more(deps, 2);
    const state = await loadPageState(deps.state, REQUEST_ID);
    expect(state?.shownKeys).toContain(`inn:${inn}`);
    expect(state?.shownKeys).toContain('dom:base-site-01.test');
  });
});

describe('showMoreSuppliers: показ, выбор и обогащение', () => {
  test('менеджеру уходит только новая страница, нумерация продолжается', async () => {
    deps = await setup({ base: BASE_LARGE, web: HITS_PER_SEARCH });
    await firstPage(deps);
    const sent = deps.chat.outbox.length;
    const before = await entriesOf(deps);
    await more(deps, 2);
    const text = sentText(deps, sent);
    expect(text).toMatch(/^\[B\]11\. Поставщик:/m);
    expect(text).toMatch(/^\[B\]20\. Поставщик:/m);
    expect(text).not.toMatch(/^10\. Поставщик:/m);
    for (const entry of before) expect(text).not.toContain(entry.name);
    expect(text).toContain('Из базы знаний: 4, из интернета: 6.');
  });

  test('выбор по сквозному номеру со второй страницы записывается и фиксируется', async () => {
    deps = await setup({ base: BASE_LARGE, web: HITS_PER_SEARCH });
    await firstPage(deps);
    const out = await more(deps, 2);
    const all = await entriesOf(deps);
    expect(all).toHaveLength(SHORTLIST_PAGE_SIZE * 2);
    const ask = await loadChoiceAsk(deps.state, MANAGER_THREAD);
    expect(ask?.version).toBe(out.version);
    expect(ask?.entries).toHaveLength(all.length);

    const context = turn(3);
    const picked = await recordManagerChoice.execute(
      { requestId: REQUEST_ID, decision: 'picked', picks: ['12'] },
      deps,
      context,
    );
    expect(picked.status).toBe('recorded');
    expect(picked.chosen).toEqual([all[11]?.name ?? '']);
    const selected = await recordSelection.execute({ requestId: REQUEST_ID }, deps, context);
    expect(selected.selected).toBe(1);
  });

  test('прежний выбор менеджера не переносится: просьба спросить заново', async () => {
    deps = await setup({ base: BASE_LARGE, web: HITS_PER_SEARCH });
    await firstPage(deps);
    const choice = await recordManagerChoice.execute(
      { requestId: REQUEST_ID, decision: 'picked', picks: ['1'] },
      deps,
      turn(2),
    );
    expect(choice.status).toBe('recorded');
    const out = await more(deps, 3);
    expect(out.choiceNeedsRepeat).toBe(true);
  });

  test('обогащаются только показанные веб-кандидаты, не весь кэш', async () => {
    const planned = ['Арматура', 'Арматура сетка'];
    const answer = (query: string): WebSearchHit[] => {
      if (query.startsWith('site:')) return [];
      if (isQuery(query, 'Арматура', false)) return hitsOf('i', HITS_PER_SEARCH);
      if (isQuery(query, 'Арматура', true)) return hitsOf('a', HITS_PER_SEARCH);
      if (isQuery(query, 'Арматура сетка', true)) return hitsOf('b', HITS_PER_SEARCH);
      return [];
    };
    deps = await setup({ base: 0, web: 0, answer });
    deps.webQueryPlanner = new MemoryWebQueryPlanner(() => planned);
    await firstPage(deps);
    const enricher = new MemoryWebCandidateEnricher(() => ({ city: 'Тестоград' }));
    deps.webEnricher = enricher;
    await more(deps, 2);
    // Найдено двадцать, показано десять: страницы читаются и разбираются только у десяти.
    expect(enricher.seen.length).toBeGreaterThan(0);
    expect(enricher.seen.length).toBeLessThanOrEqual(SHORTLIST_PAGE_SIZE);
    const page = await newPage(deps, SHORTLIST_PAGE_SIZE);
    expect(page.every((entry) => entry.city === 'Тестоград')).toBe(true);
  });

  test('названные сотрудником поставщики не засчитываются как места базы', async () => {
    deps = await setup({ base: 9, web: HITS_PER_SEARCH });
    await deps.suppliers.saveCard({
      id: 'named-1',
      name: 'Названный Поставщик',
      status: 'active',
      contacts: [],
      supplies: { categories: [], brands: [], regions: [] },
      terms: {},
      notes: [],
    });
    const context = turn(1);
    await searchKnowledgeSuppliers.execute({ requestId: REQUEST_ID }, deps, context);
    await searchWeb.execute({ requestId: REQUEST_ID }, deps, context);
    await buildShortlist.execute(
      { requestId: REQUEST_ID, namedSuppliers: ['Названный Поставщик'] },
      deps,
      context,
    );
    const first = await entriesOf(deps);
    expect(first[0]?.namedByManager).toBe(true);
    // Девять из базы вне названного - страница не заполнена, база исчерпана.
    const out = await more(deps, 2);
    expect(out.fromBase).toBe(0);
    expect((await loadPageState(deps.state, REQUEST_ID))?.baseExhausted).toBe(true);
  });

  test('сбой отправки страницы возвращает состояние: повтор показывает её целиком', async () => {
    deps = await setup({ base: BASE_LARGE, web: HITS_PER_SEARCH });
    const { version } = await firstPage(deps);
    const reply = deps.chat.reply.bind(deps.chat);
    deps.chat.reply = async (threadId, message, key) => {
      if (key.startsWith('order-more:')) throw new Error('канал недоступен');
      return reply(threadId, message, key);
    };
    await expect(more(deps, 2)).rejects.toThrow('канал недоступен');
    expect((await loadProposal(deps, REQUEST_ID))?.version).toBe(version);
    deps.chat.reply = reply;
    const out = await more(deps, 3);
    expect(out.status).toBe('shown');
    expect(out.page).toBe(2);
    expect(out.totalShown).toBe(SHORTLIST_PAGE_SIZE * 2);
    expectNoRepeats(await entriesOf(deps));
  });
});

describe('showMoreSuppliers: файл Excel после страницы (п.9, 01.12.2026)', () => {
  /** Пять подходящих артикулов: больше, чем помещается в чат, поэтому страница сокращена. */
  const SKUS = ['A-1', 'A-2', 'A-3', 'A-4', 'A-5'];

  async function withArticles(skus: readonly string[] = SKUS): Promise<PagingDeps> {
    const world = await setup({ base: BASE_LARGE, web: 0 });
    for (let index = 1; index <= BASE_LARGE; index += 1) {
      const id = `base-${pad(index)}`;
      const card = await world.suppliers.getCard(id);
      if (card === null) throw new Error('нет карточки');
      await world.suppliers.saveCard({ ...card, supplierKinds: ['stock'] });
      await world.prices.saveImport(
        id,
        skus.map((sku) => ({
          supplierId: id,
          productName: `Арматура 12 мм ${sku}`,
          sku,
          price: BASE_PRICE_START + index,
          currency: 'RUB',
          date: PRICE_DATE,
        })),
        `seed-articles-${id}`,
      );
    }
    return world;
  }

  test('файл уходит один раз и содержит строки всех страниц', async () => {
    deps = await withArticles();
    await firstPage(deps);
    const before = deps.chat.outbox.filter((record) => 'file' in record).length;
    const out = await more(deps, 2);
    expect(out.status).toBe('shown');
    const files = deps.chat.outbox.filter((record) => 'file' in record);
    expect(files).toHaveLength(before + 1);
    const last = files.at(-1);
    if (last === undefined || !('file' in last)) throw new Error('файл не отправлен');
    const content = new TextDecoder().decode(last.file.content as Uint8Array);
    const all = await entriesOf(deps);
    expect(all.length).toBeGreaterThan(SHORTLIST_PAGE_SIZE);
    for (const entry of all) expect(content).toContain(entry.name);
    expect(sentText(deps, 0)).toContain('в файле Excel');
    expect(sentText(deps, 0)).not.toContain(XLSX_NOT_SENT_NOTE);
  });

  test('файл не ушёл: страница показана и сохранена, сотруднику сказано', async () => {
    deps = await withArticles();
    const { version } = await firstPage(deps);
    const sent = deps.chat.outbox.length;
    deps.tableExporter = {
      export: () => Promise.reject(new Error('сервис недоступен')),
    } as unknown as PagingDeps['tableExporter'];
    const out = await more(deps, 2);
    expect(out.status).toBe('shown');
    expect((await loadProposal(deps, REQUEST_ID))?.version).not.toBe(version);
    expect(sentText(deps, sent)).toContain(XLSX_NOT_SENT_NOTE);
  });

  test('в историю хода страница идёт с маской, сотруднику - номер целиком', async () => {
    const longSku = '4600000000017';
    deps = await withArticles([longSku]);
    await firstPage(deps);
    const sent = deps.chat.outbox.length;
    const history: string[] = [];
    await showMoreSuppliers.execute({ requestId: REQUEST_ID }, deps, {
      ...turn(2),
      noteShown: (text) => history.push(text),
    });
    expect(sentText(deps, sent)).toContain(`арт. ${longSku}`);
    expect(history.join('\n')).toContain('арт. ***0017');
    expect(history.join('\n')).not.toContain(`арт. ${longSku}`);
  });

  test('файлы выключены: страница на файл не ссылается', async () => {
    deps = await withArticles();
    deps.shortlistXlsxEnabled = false;
    await firstPage(deps);
    const sent = deps.chat.outbox.length;
    expect((await more(deps, 2)).status).toBe('shown');
    const text = sentText(deps, sent);
    expect(text).toContain('Артикул 1:');
    expect(text).not.toContain('Excel');
  });
});

describe('showMoreSuppliers: карточки показанных страниц (ответ 2 владельца)', () => {
  const cardFiles = (world: PagingDeps): string[] =>
    world.chat.outbox.flatMap((record) =>
      'file' in record && record.file.name.startsWith('Карточки_')
        ? [new TextDecoder().decode(record.file.content as Uint8Array)]
        : [],
    );

  async function withCards(): Promise<PagingDeps> {
    const world = await setup({ base: BASE_LARGE, web: HITS_PER_SEARCH });
    world.supplierCards = {
      suppliers: world.suppliers,
      chat: world.chat,
      clock: world.clock,
      state: world.state,
      pairNotes: new MemoryPairNoteStore(),
      audit: new MemoryAuditRepository(),
    };
    return world;
  }

  test('после страницы в файле все показанные поставщики со всех страниц', async () => {
    deps = await withCards();
    await firstPage(deps);
    expect(cardFiles(deps)).toHaveLength(1);
    expect(cardFiles(deps)[0]).not.toContain('Базовый поставщик 14');
    await more(deps, 2);
    expect(cardFiles(deps)).toHaveLength(2);
    for (let index = 1; index <= BASE_LARGE; index += 1) {
      expect(cardFiles(deps)[1]).toContain(`Базовый поставщик ${pad(index)}`);
    }
    // patch-166: кандидаты из интернета тоже в файле - строкой списка с пометкой источника.
    const web = (cardFiles(deps)[1] ?? '').match(/Веб Поставщик i-\d+/gu) ?? [];
    expect(web.length).toBe(WEB_AFTER_BASE_LEFTOVER);
    expect(cardFiles(deps)[1]).toContain('нет в базе поставщиков; источник: веб');
    const sent = await sendShortlistCards.execute({ requestId: REQUEST_ID }, deps, turn(3));
    expect(sent.suppliers).toBe(BASE_LARGE + WEB_AFTER_BASE_LEFTOVER);
  });

  test('«1 и 2 не подходят, найди ещё»: отказ, файл без них, «Учёл»', async () => {
    deps = await withCards();
    await firstPage(deps);
    const first = await entriesOf(deps);
    const [one, two, three] = first;
    const sent = deps.chat.outbox.length;
    const out = await showMoreSuppliers.execute(
      { requestId: REQUEST_ID, rejectedNumbers: [1, 2] },
      deps,
      turn(2),
    );
    expect(out.status).toBe('shown');
    const rejected = await loadRejectedSuppliers(deps, REQUEST_ID);
    expect(rejected.map((item) => item.id)).toEqual([
      one?.supplierId ?? '',
      two?.supplierId ?? '',
    ]);
    expect(sentText(deps, sent)).toContain(`Учёл: ${one?.name}, ${two?.name} исключены.`);
    const file = cardFiles(deps).at(-1) ?? '';
    expect(file).not.toContain(one?.name ?? '?');
    expect(file).not.toContain(two?.name ?? '?');
    expect(file).toContain(three?.name ?? '?');
    // Следующая выдача исключённых не повторяет, номера продолжаются.
    const next = await newPage(deps, first.length);
    expect(idsOf(next)).not.toContain(one?.supplierId ?? '?');
  });

  test('в конце списка и страницы «ещё» - строка про файл, только если файл будет', async () => {
    deps = await withCards();
    await firstPage(deps);
    const promise = 'Файл с карточками поставщиков соберу и пришлю сюда в течение 2 минут';
    expect(sentText(deps, 0)).toContain(`${promise}, писать ничего не нужно.`);
    const sent = deps.chat.outbox.length;
    await more(deps, 2);
    expect(sentText(deps, sent)).toContain(promise);
    // Модуль карточек не подключён - файла не будет, и обещания тоже.
    const bare = await setup({ base: 3, web: 0 });
    await firstPage(bare);
    expect(sentText(bare, 0)).not.toContain('Файл с карточками');
  });

  test('страница не дошла: файл только по прежнему списку', async () => {
    deps = await withCards();
    await firstPage(deps);
    const reply = deps.chat.reply.bind(deps.chat);
    deps.chat.reply = async (threadId, message, key) => {
      if (key.startsWith('order-more:')) throw new Error('канал недоступен');
      return reply(threadId, message, key);
    };
    await expect(more(deps, 2)).rejects.toThrow('канал недоступен');
    expect(cardFiles(deps)).toHaveLength(1);
    const sent = await sendShortlistCards.execute({ requestId: REQUEST_ID }, deps, turn(3));
    expect(sent.suppliers).toBe(SHORTLIST_PAGE_SIZE);
  });
});

describe('showMoreSuppliers: описание инструмента и промпт', () => {
  test('ключ идемпотентности «на ход»: другая реплика - другая операция', async () => {
    deps = await setup({ base: 1, web: 0 });
    const input = { requestId: REQUEST_ID, count: SHORTLIST_PAGE_SIZE };
    const predecessor = showMoreSuppliers.idempotencyPredecessor;
    if (predecessor === undefined) throw new Error('нет предшественника');
    const first = await predecessor(input, deps, MANAGER_THREAD, 1);
    const same = await predecessor(input, deps, MANAGER_THREAD, 1);
    const next = await predecessor(input, deps, MANAGER_THREAD, 2);
    expect(same).toBe(first);
    expect(next).not.toBe(first);
    expect(showMoreSuppliers.sideEffect).toBe(true);
  });

  test('промпт называет инструмент, статусы и честный ответ без выдумок', () => {
    expect(SHORTLIST_PAGING_PROMPT).toContain('showMoreSuppliers');
    expect(SHORTLIST_PAGING_PROMPT).toContain('«ещё 10»');
    expect(SHORTLIST_PAGING_PROMPT).toContain('новых подходящих поставщиков нет');
    expect(SHORTLIST_PAGING_PROMPT).toContain('не придумывай');
  });
});

describe('showMoreSuppliers: источник страницы (patch-155, «найти ещё в интернете»)', () => {
  type Source = 'any' | 'base' | 'telegram' | 'web';
  async function moreFrom(target: PagingDeps, number: number, source: Source) {
    return showMoreSuppliers.execute({ requestId: REQUEST_ID, source }, target, turn(number));
  }

  test("source='web' при полной базе: только интернет, база не подставляется", async () => {
    deps = await setup({ base: BASE_LARGE, web: HITS_PER_SEARCH });
    await firstPage(deps);
    const page1 = await entriesOf(deps);
    expect(webOf(page1)).toHaveLength(0);
    const out = await moreFrom(deps, 2, 'web');
    expect(out.status).toBe('shown');
    expect(out.source).toBe('web');
    expect([out.fromBase, out.fromTelegram ?? 0, out.fromWeb]).toEqual([0, 0, SHORTLIST_PAGE_SIZE]);
    const page = await newPage(deps, page1.length);
    expect(page.every((entry) => isWebOnlyEntry(entry))).toBe(true);
    expectNoRepeats(await entriesOf(deps));
    // Страница без базы об исчерпании базы не судит: следующее «ещё» начнёт с её остатка.
    expect((await loadPageState(deps.state, REQUEST_ID))?.baseExhausted).toBe(false);
    const next = await more(deps, 3);
    expect(next.fromBase).toBe(BASE_LEFTOVER);
  });

  test("source='web' не повторяет показанных интернет-строк с прежних страниц", async () => {
    deps = await setup({ base: 6, web: HITS_PER_SEARCH });
    await firstPage(deps);
    const page1 = await entriesOf(deps);
    const shownWeb = webOf(page1).map((entry) => normalizeSupplierName(entry.name));
    expect(shownWeb.length).toBeGreaterThan(0);
    const out = await moreFrom(deps, 2, 'web');
    expect(out.fromBase).toBe(0);
    const page = await newPage(deps, page1.length);
    expect(page.some((entry) => shownWeb.includes(normalizeSupplierName(entry.name)))).toBe(false);
    expectNoRepeats(await entriesOf(deps));
  });

  test("source='telegram': только канал, без базы и без поиска в интернете", async () => {
    deps = await setup({ base: BASE_LARGE, web: HITS_PER_SEARCH });
    addChannel(deps, 3);
    await firstPage(deps);
    const searched = deps.web.searches.length;
    const sentBefore = deps.chat.outbox.length;
    const out = await moreFrom(deps, 2, 'telegram');
    expect(out.status).toBe('shown');
    expect([out.fromBase, out.fromTelegram, out.fromWeb]).toEqual([0, 3, 0]);
    expect(deps.web.searches).toHaveLength(searched);
    expect(sentText(deps, sentBefore)).toContain('Это все новые подходящие поставщики в Telegram');
  });

  test("source='any' - как раньше: остаток базы, затем интернет", async () => {
    deps = await setup({ base: BASE_LARGE, web: HITS_PER_SEARCH });
    await firstPage(deps);
    const out = await moreFrom(deps, 2, 'any');
    expect([out.fromBase, out.fromWeb]).toEqual([BASE_LEFTOVER, WEB_AFTER_BASE_LEFTOVER]);
    expect('source' in out).toBe(false);
  });

  test('канал не подключён: честный ответ кодом, страницы из базы нет', async () => {
    deps = await setup({ base: BASE_LARGE, web: HITS_PER_SEARCH });
    await firstPage(deps);
    const before = await entriesOf(deps);
    const outbox = deps.chat.outbox.length;
    const out = await moreFrom(deps, 2, 'telegram');
    expect(out.status).toBe('source_unavailable');
    expect(out.shown).toBe(0);
    expect(out.message).toContain('не подключён');
    expect(deps.chat.outbox).toHaveLength(outbox);
    expect(await entriesOf(deps)).toEqual(before);
  });

  test('поиск в интернете не подключён: source_unavailable, а не «повторите позже»', async () => {
    deps = await setup({ base: BASE_LARGE, web: 0 });
    await firstPage(deps);
    deps.web.failure = new DomainError('not_configured', 'Веб-поиск: интеграция не настроена.');
    const out = await moreFrom(deps, 2, 'web');
    expect(out.status).toBe('source_unavailable');
    expect(out.fromBase).toBe(0);
    expect(out.message).toContain('Поиск в интернете сейчас не подключён');
  });

  test('в интернете пусто: честное «новых нет» про интернет, база не показана', async () => {
    deps = await setup({ base: BASE_LARGE, web: 0, answer: () => [] });
    await firstPage(deps);
    const before = await entriesOf(deps);
    await moreFrom(deps, 2, 'web');
    const out = await moreFrom(deps, 3, 'web');
    expect(out.status).toBe('no_new');
    expect(out.exhausted).toBe(true);
    expect(out.message).toContain('В интернете новых подходящих поставщиков нет');
    expect(await entriesOf(deps)).toEqual(before);
  });

  test('источник входит в ключ идемпотентности, прежний ключ без источника не изменился', () => {
    const key = showMoreSuppliers.idempotencyKey;
    if (key === undefined) throw new Error('нет ключа');
    const plain = key({ requestId: REQUEST_ID, count: SHORTLIST_PAGE_SIZE });
    expect(plain).toBe(`order-more:${REQUEST_ID}:${SHORTLIST_PAGE_SIZE}`);
    expect(key({ requestId: REQUEST_ID, count: SHORTLIST_PAGE_SIZE, source: 'web' })).not.toBe(
      plain,
    );
  });

  test('промпт и описание направляют «ещё в интернете» в source=web', () => {
    expect(SHORTLIST_PAGING_PROMPT).toContain("source='web'");
    expect(SHORTLIST_PAGING_PROMPT).toContain('source_unavailable');
    expect(showMoreSuppliers.description).toContain('«ещё в интернете»');
  });
});

describe('showMoreSuppliers: вердикты оценки (.83)', () => {
  test('чужой на следующей странице не показан, остальные на месте', async () => {
    deps = await setup({ base: BASE_LARGE, web: 0 });
    deps.candidateVerdict = new StubCandidateVerdictChecker((text) =>
      text.includes('чужой') ? 'foreign' : 'same');
    await deps.prices.saveImport(
      'base-13',
      [{
        supplierId: 'base-13',
        productName: 'Арматура 12 мм чужой',
        price: BASE_PRICE_START * BASE_LARGE,
        currency: 'RUB',
        date: PRICE_DATE,
      }],
      'seed-foreign',
    );
    await firstPage(deps);
    const page1 = await entriesOf(deps);
    await more(deps, 2);
    const all = await entriesOf(deps);
    expect(idsOf(page1)).not.toContain('base-13');
    expect(idsOf(all)).not.toContain('base-13');
    expect(baseOf(all).length).toBeGreaterThan(page1.length);
  });

  test('модель не определила: строки идут, на странице сказано об этом (E9)', async () => {
    deps = await setup({ base: BASE_LARGE, web: 0 });
    deps.candidateVerdict = new StubCandidateVerdictChecker(() => 'unknown');
    await firstPage(deps);
    const sentBefore = deps.chat.outbox.length;
    expect((await more(deps, 2)).status).toBe('shown');
    expect(sentText(deps, sentBefore)).toContain('модель не смогла определить');
  });
});
