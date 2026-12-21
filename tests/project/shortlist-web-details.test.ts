import { WEB_SEARCHES_PER_TURN_MAX } from '../../src/web-search-turn';
import { describe, expect, test } from 'bun:test';
import { MemoryWebPageReader } from '@business-ai/adapters';
import { WebSearchLimiter, WebSearchRateLimitedError } from '@business-ai/core';
import type { ToolContext, WebPage, WebSearchHit } from '@business-ai/core';
import type { IndustrySitesSettings, ShortlistWebDetails } from '../../src/agents/order-calc/deps';
import { SHORTLIST_TIME_RESERVE_MS } from '../../src/agents/order-calc/turn-reserve';
import type { ShortlistEntry } from '../../src/kit/domain/shortlist';
import type { OfferingRequest } from '../../src/kit/domain/shortlist-profile';
import { webDetailsOfKind, type WebDetail } from '../../src/kit/domain/shortlist-web-details';
import {
  LEAD_UNREAD_TEXT,
  foundOnSites,
  leadTimeText,
  siteBlockedNotes,
} from '../../src/agents/order-calc/shortlist-message';
import {
  DETAILS_SUPPLIERS_PER_TURN,
  createShortlistWebDetails,
  type ShortlistDetailsSettings,
} from '../../src/shortlist-web-details';
import {
  INN_ALPHA,
  INN_BETA,
  buildDiscoveryWorld,
  employeeContext,
  hit,
  type DiscoveryWorld,
} from './supplier-discovery-support';

/**
 * Недостающие сведения шорт-листа с сайтов (список 01.12.2026, п.9 и п.4): порядок источников,
 * привязка к поставщику, пределы и нехватка времени. Данные выдуманные, в интернет тесты не
 * ходят.
 */

const PORTAL = 'otrasl.test';
const WANTED: OfferingRequest = { products: ['Кружка керамическая'], technology: '' };
const PRICE_LINE = 'Керамические кружки от 150 ₽ за штуку';
const LEAD_LINE = 'Керамические кружки отгружаем за 2 дня';
/** Заявка patch-163: вазы, поставщик готовой продукции. */
const VASE: OfferingRequest = { products: ['Вазы фарфоровые'], technology: '' };

/** Показ шорт-листа и список длиннее показа (строки, названные сотрудником, идут сверх). */
const LIST_SIZE = 10;
const LONG_LIST = 13;
/** Общие лимиты чтений и поисков, которые в тестах пределов дополнения не мешают. */
const WIDE_LIMIT = 500;

const INDUSTRY: IndustrySitesSettings = {
  domains: [],
  searchesPerSupplier: 1,
  searchesPerCall: 10,
  pagesPerSupplier: 2,
};

function entry(id: string, patch: Partial<ShortlistEntry> = {}): ShortlistEntry {
  return {
    supplierId: id,
    name: `ООО «Фабрика ${id}»`,
    sources: ['knowledge'],
    score: 1,
    references: [],
    leadTime: '5 дней',
    kinds: ['stock'],
    website: `${id}.test`,
    ...patch,
  };
}

interface World extends DiscoveryWorld {
  details: ShortlistWebDetails;
}

/** Мир: страницы сайтов поставщиков, страницы по адресу и выдача поисков по порядку. */
async function worldWith(
  options: {
    sites?: Record<string, string>;
    urls?: Record<string, string>;
    hits?: readonly (readonly WebSearchHit[])[];
  } & Partial<ShortlistDetailsSettings> = {},
): Promise<World> {
  const world = await buildDiscoveryWorld({ hitsBySearch: options.hits ?? [] });
  const sites: Record<string, WebPage[]> = {};
  for (const [host, text] of Object.entries(options.sites ?? {})) {
    sites[host] = [{ url: `https://${host}/`, text }];
  }
  const urls: Record<string, WebPage> = {};
  for (const [url, text] of Object.entries(options.urls ?? {})) urls[url] = { url, text };
  world.reader = new MemoryWebPageReader(sites, urls);
  world.deps.webPageReader = world.reader;
  const details = createShortlistWebDetails(world.deps, { industry: options.industry });
  world.deps.webDetails = details;
  return { ...world, details };
}

async function addOne(
  world: World,
  row: ShortlistEntry,
  wanted: OfferingRequest = WANTED,
): Promise<ShortlistEntry> {
  const [result] = await world.details.add(employeeContext(), [row], wanted);
  if (result === undefined) throw new Error('строка пропала');
  return result;
}

const quotesOf = (row: ShortlistEntry): string[] =>
  (row.webDetails ?? []).map((item: WebDetail) => `${item.kind}: ${item.quote}`);

describe('сайт поставщика', () => {
  test('недостающее берётся дословно, с адресом и датой; платных поисков нет', async () => {
    const world = await worldWith({ sites: { 'alpha.test': `${PRICE_LINE}\n${LEAD_LINE}` } });
    const row = await addOne(world, entry('alpha', { leadTime: undefined }));
    expect(row.webDetails).toEqual([
      {
        kind: 'leadTime',
        quote: LEAD_LINE,
        url: 'https://alpha.test/',
        checkedAt: world.deps.clock.now().toISOString(),
        // 177: вид срока разбирает код.
        lead: { stage: 'shipping' },
      },
      {
        kind: 'stock',
        quote: PRICE_LINE,
        url: 'https://alpha.test/',
        checkedAt: world.deps.clock.now().toISOString(),
      },
    ]);
    expect(row.unchecked).toBeUndefined();
    // Остальные поля строки прежние, карточка не меняется.
    const { webDetails: _details, ...rest } = row;
    expect(rest).toEqual(entry('alpha', { leadTime: undefined }));
    // Платный поиск остался только по домену самого поставщика (карточка товара, условия).
    expect(world.searches.every((query) => query.startsWith('site:alpha.test '))).toBe(true);
    expect(await world.deps.suppliers.getCards(['alpha'])).toEqual([]);
  });

  test('ищется только то, чего нет: полная строка сайт не читает', async () => {
    const world = await worldWith({ sites: { 'alpha.test': PRICE_LINE } });
    const article = {
      item: 'Кружка', amount: 100, currency: 'RUB', stockQuantity: 0, description: 'Белая',
    };
    const full = entry('alpha', { articles: [article] });
    expect(await addOne(world, full)).toEqual(full);
    expect(world.reader.calls).toEqual([]);
    // Цена артикула уже есть, нет только остатка: цена с сайта её не заменяет.
    const noStock = entry('alpha', { articles: [{ ...article, stockQuantity: undefined }] });
    expect(quotesOf(await addOne(world, noStock))).toEqual([]);
    expect(world.reader.calls).toHaveLength(1);
  });

  test('вид не указан: ищется только срок, вид не угадывается', async () => {
    const world = await worldWith({ sites: { 'alpha.test': `${PRICE_LINE}\n${LEAD_LINE}` } });
    for (const kinds of [[], undefined]) {
      const row = await addOne(world, entry('alpha', { leadTime: undefined, kinds }));
      expect(quotesOf(row)).toEqual([`leadTime: ${LEAD_LINE}`]);
    }
  });

  test('контрактная продукция и нанесение: недостающее в предложениях карточки', async () => {
    const text = [
      PRICE_LINE,
      'Керамические кружки: минимальный тираж 100 шт',
      'Вышивка от 50 ₽ за штуку',
      'Тампопечать от 10 ₽ за штуку',
    ].join('\n');
    const world = await worldWith({ sites: { 'alpha.test': text } });
    const row = entry('alpha', {
      kinds: ['contract', 'branding'],
      offerings: [
        { kind: 'contract', name: 'Кружки', prices: 'от 100 ₽', description: 'Глина' },
      ],
    });
    const found = await addOne(world, row, { ...WANTED, technology: 'вышивка' });
    expect(quotesOf(found)).toEqual([
      'contract: Керамические кружки: минимальный тираж 100 шт',
      'branding: Вышивка от 50 ₽ за штуку',
    ]);
    // Технология не названа: искать прайс не к чему.
    expect(quotesOf(await addOne(world, row))).toEqual([
      'contract: Керамические кружки: минимальный тираж 100 шт',
    ]);
  });

  test('patch-160: производитель - главное слово позиции, общие условия, прайс', async () => {
    const text = [
      'Производство ежедневников на заказ.',
      'Ежедневники А5 от 100 шт - цена от 450 руб.',
      'Доставка по всей России курьерской службой.',
      'Минимальный тираж 50 шт.',
      'Тампопечать от 15 ₽ за оттиск, вышивка от 50 ₽ за изделие.',
    ].join('\n');
    const world = await worldWith({ sites: { 'alpha.test': text } });
    const row = entry('alpha', { kinds: ['contract', 'branding'], offerings: [] });
    const wanted = {
      products: ['Ежедневник датированный 2027 А5 с логотипом'],
      technology: 'вышивка',
    };
    expect(quotesOf(await addOne(world, row, wanted))).toEqual([
      'contract: Ежедневники А5 от 100 шт - цена от 450 руб.',
      'contract: Минимальный тираж 50 шт.',
      'branding: вышивка от 50 ₽ за изделие.',
    ]);
  });

  test('patch-160: описание артикула без описания в прайсе - с его карточки на сайте', async () => {
    const card = 'Кружка Classic: объём 330 мл, белая керамика, можно мыть в машине.';
    const world = await worldWith({
      sites: { 'alpha.test': `Кружка Lux 450 мл из фарфора с позолотой по краю.\n${card}` },
      industry: INDUSTRY,
    });
    const article = { item: 'Кружка', offer: 'Кружка Classic', sku: 'KR-101', amount: 100,
      currency: 'RUB', stockQuantity: 5 };
    const row = await addOne(world, entry('alpha', { articles: [article] }));
    expect(quotesOf(row)).toEqual([`article: ${card}`]);
    // На сайте только другой товар того же вида: его описание артикулу не приписывается.
    const lux = await worldWith({
      sites: { 'alpha.test': 'Кружка Lux 450 мл из фарфора с позолотой по краю.' },
    });
    expect(quotesOf(await addOne(lux, entry('alpha', { articles: [article] })))).toEqual([]);
    // Описание есть в прайсе - описание артикула не ищется.
    const described = entry('alpha', { articles: [{ ...article, description: 'Белая' }] });
    expect(await addOne(world, described)).toEqual(described);
    // Описания артикула на сайте нет - на чужие сайты за ним не ходят (у второго артикула
    // описание есть, поэтому другого недостающего у строки нет).
    const empty = await worldWith({ sites: { 'alpha.test': 'О компании' }, industry: INDUSTRY });
    const other = { ...article, offer: 'Кружка Lux', sku: 'KR-202', description: 'Фарфор' };
    const pair = entry('alpha', { articles: [article, other] });
    expect(quotesOf(await addOne(empty, pair))).toEqual([]);
    expect(empty.searches).toEqual([]);
  });

  test('patch-163: описание артикула с его карточки, где название только в заголовке', async () => {
    const description =
      'Высота 25 см, диаметр горлышка 8 см. Белый фарфор, покрыт прозрачной глазурью.';
    const card = `Ваза «Мадлен» VZ-1025\nАртикул: VZ-1025\n1 500 руб.\n${description}`;
    const catalog =
      'Вазы: VZ-1025, VZ-2040.\nВаза «Роза» VZ-2040: объём 2 л, стекло ручной работы.';
    const world = await worldWith({
      sites: { 'alpha.test': 'О компании' },
      urls: { 'https://alpha.test/vazy': catalog, 'https://alpha.test/vaza-madlen': card },
    });
    // Страницы сайта приходят чтением главной: заглушка отдаёт их по одной.
    world.reader = new MemoryWebPageReader(
      {
        'alpha.test': [
          { url: 'https://alpha.test/', text: 'О компании' },
          { url: 'https://alpha.test/vazy', text: catalog },
          { url: 'https://alpha.test/vaza-madlen', text: card },
        ],
      },
      {},
    );
    world.deps.webPageReader = world.reader;
    const article = {
      item: 'Ваза', offer: 'Ваза фарфоровая «Мадлен» 25 см белая', sku: 'VZ-1025', amount: 1500,
      currency: 'RUB', stockQuantity: 3,
    };
    const row = await addOne(world, entry('alpha', { articles: [article] }), VASE);
    // Первая строка со свойствами целиком; названия в ней нет - оно в заголовке карточки.
    // Список каталога с тем же номером (и номером соседа) карточкой не считается.
    expect(row.webDetails?.filter((item) => item.kind === 'article')).toEqual([
      {
        kind: 'article',
        quote: description,
        url: 'https://alpha.test/vaza-madlen',
        checkedAt: world.deps.clock.now().toISOString(),
      },
    ]);
    // Список каталога с номерами нескольких артикулов той же серии карточкой не считается, даже
    // если в строке один артикул; название товара на странице не стоит - описания нет.
    const other = { ...article, offer: 'Ваза настольная', sku: 'VZ-2040' };
    const none = await addOne(world, entry('alpha', { articles: [other] }), VASE);
    expect(none.webDetails?.filter((item) => item.kind === 'article') ?? []).toEqual([]);
  });

  test('patch-163: ссылка из прайса узнаёт карточку без номера на ней', async () => {
    const world = await worldWith({});
    world.reader = new MemoryWebPageReader(
      {
        'alpha.test': [
          { url: 'https://alpha.test/', text: 'О компании' },
          {
            url: 'https://alpha.test/p/42',
            text: 'Ваза Мадлен\nБелый фарфор с золотой каймой, высота 25 см.',
          },
        ],
      },
      {},
    );
    world.deps.webPageReader = world.reader;
    const article = {
      item: 'Ваза', offer: 'Ваза Мадлен белая', amount: 1500, currency: 'RUB', stockQuantity: 3,
      link: 'https://alpha.test/p/42',
    };
    const row = await addOne(world, entry('alpha', { articles: [article] }), VASE);
    expect(quotesOf(row)).toContain('article: Белый фарфор с золотой каймой, высота 25 см.');
  });

  test('срок нанесения ищется по технологии, а не по товару', async () => {
    const text = `${LEAD_LINE}\nВышивка: срок 3 дня`;
    const world = await worldWith({ sites: { 'alpha.test': text } });
    const row = entry('alpha', { kinds: ['branding'], leadTime: undefined, offerings: [
      { kind: 'branding', name: 'Вышивка', prices: '50 ₽', terms: 'от 1 шт', description: 'Да' },
    ] });
    const found = await addOne(world, row, { ...WANTED, technology: 'вышивка' });
    expect(quotesOf(found)).toEqual(['leadTime: Вышивка: срок 3 дня']);
  });

  test('чужие сайты своими не считаются', async () => {
    const sites = {
      'alpha.test': PRICE_LINE,
      [PORTAL]: PRICE_LINE,
      // Маркетплейсы и реестры код узнаёт по имени в любой зоне.
      'ozon.test': PRICE_LINE,
      'checko.test': PRICE_LINE,
    };
    const world = await worldWith({ sites, industry: { ...INDUSTRY, domains: [PORTAL] } });
    const none: Partial<ShortlistEntry>[] = [
      { website: undefined },
      { website: 'не сайт' },
      { website: PORTAL },
      { website: 'ozon.test' },
      { website: 'checko.test' },
      // По одному названию сайт может быть чужим.
      { website: undefined, webEnrichment: { match: 'name', site: 'https://alpha.test' } },
      {
        siteCheck: {
          status: 'broken', url: 'https://alpha.test/', checkedAt: '2026-12-01', origin: 'card',
        },
      },
    ];
    for (const patch of none) {
      expect(quotesOf(await addOne(world, entry('alpha', patch)))).toEqual([]);
    }
    expect(world.reader.calls).toEqual([]);
    const byInn = { match: 'inn' as const, site: 'https://alpha.test' };
    const own = entry('alpha', { website: undefined, webEnrichment: byInn });
    expect(quotesOf(await addOne(world, own))).toEqual([`stock: ${PRICE_LINE}`]);
  });

  test('сайт переехал на чужой домен или не прочитался: данных нет, строка на месте', async () => {
    const world = await worldWith();
    world.reader = new MemoryWebPageReader({
      'alpha.test': [{ url: 'https://other.test/', text: PRICE_LINE }],
    });
    world.deps.webPageReader = world.reader;
    const moved = await addOne(world, entry('alpha'));
    expect([moved.webDetails, moved.unchecked]).toEqual([undefined, undefined]);
    world.reader.readSite = async () => {
      throw new Error('gateway');
    };
    const failed = await addOne(world, entry('alpha'));
    expect([failed.webDetails, failed.unchecked]).toEqual([undefined, undefined]);
    delete world.deps.webPageReader;
    expect(await addOne(world, entry('alpha'))).toEqual(entry('alpha'));
  });
});

describe('другие и отраслевые сайты', () => {
  const url = `https://${PORTAL}/alpha`;
  const about = `Фабрика alpha: керамические кружки от 120 ₽. Сайт alpha.test`;
  const hits = [[hit(PORTAL, 'Обзор', '', '/alpha')]];

  test('выключены: после сайта поставщика поисков нет', async () => {
    const world = await worldWith({ urls: { [url]: about }, hits });
    expect(quotesOf(await addOne(world, entry('alpha')))).toEqual([]);
    expect(world.searches).toEqual([]);
  });

  test('сначала сайт поставщика; другие сайты только за тем, чего на нём нет', async () => {
    const options = { urls: { [url]: about }, hits, industry: INDUSTRY };
    const own = await worldWith({ ...options, sites: { 'alpha.test': PRICE_LINE } });
    expect(quotesOf(await addOne(own, entry('alpha')))).toEqual([`stock: ${PRICE_LINE}`]);
    expect(own.searches).toEqual([]);

    const other = await worldWith({ ...options, sites: { 'alpha.test': 'О компании' } });
    const row = await addOne(other, entry('alpha'));
    expect(row.webDetails).toMatchObject([
      { kind: 'stock', quote: about, url },
    ]);
    expect(other.reader.calls.map((call) => call.host)).toEqual(['alpha.test']);
    expect(other.searches).toEqual(['Фабрика alpha Кружка керамическая']);
  });

  test('patch-160: на чужом сайте главного слова позиции мало', async () => {
    // Привязка к поставщику есть (сайт назван): отсекает именно неполное название позиции.
    const text = 'Фабрика alpha: ежедневники А5 от 450 руб.\nСайт alpha.test';
    const world = await worldWith({
      sites: { 'alpha.test': 'О компании' }, urls: { [url]: text }, hits, industry: INDUSTRY,
    });
    const row = entry('alpha', { kinds: ['contract'], offerings: [] });
    const wanted = { products: ['Ежедневник датированный 2027 А5'], technology: '' };
    expect(quotesOf(await addOne(world, row, wanted))).toEqual([]);
  });

  test('на других сайтах ищется только то, чего нет на сайте поставщика', async () => {
    const text =
      'Фабрика alpha: керамические кружки от 120 ₽.\n' +
      'Фабрика alpha: керамические кружки отгружаем за 4 дня.\nСайт alpha.test';
    const world = await worldWith({
      sites: { 'alpha.test': PRICE_LINE }, urls: { [url]: text }, hits, industry: INDUSTRY,
    });
    const row = await addOne(world, entry('alpha', { leadTime: undefined }));
    expect((row.webDetails ?? []).map((item) => [item.kind, item.url])).toEqual([
      ['stock', 'https://alpha.test/'],
      ['leadTime', url],
    ]);
  });

  test('предложения с другого сайта не склеиваются: они могли стоять далеко', async () => {
    const apart =
      'Фабрика alpha, керамические кружки.\n' +
      'Цена 120 ₽ за набор, Фабрика alpha.\nФабрика alpha: сайт alpha.test';
    const world = await worldWith({ urls: { [url]: apart }, hits, industry: INDUSTRY });
    expect(quotesOf(await addOne(world, entry('alpha')))).toEqual([]);
    // Текст действительно дошёл до поиска цитат: на своём сайте строки стоят подряд.
    const own = await worldWith({ sites: { 'alpha.test': apart } });
    expect(quotesOf(await addOne(own, entry('alpha')))).toHaveLength(1);
  });

  test('без привязки к поставщику текст не берётся; ИНН карточки привязкой служит', async () => {
    const text = `Фабрика alpha: керамические кружки от 120 ₽. ИНН ${INN_ALPHA}`;
    const run = async (inn: string | undefined): Promise<{ found: number; searches: number }> => {
      const world = await worldWith({ urls: { [url]: text }, hits, industry: INDUSTRY });
      const name = 'ООО «Фабрика alpha»';
      const card = { id: 'alpha', name, ...(inn === undefined ? {} : { inn }) };
      await world.deps.suppliers.upsert(card);
      const row = await addOne(world, entry('alpha', { website: undefined }));
      return { found: quotesOf(row).length, searches: world.searches.length };
    };
    expect(await run(INN_ALPHA)).toEqual({ found: 1, searches: 1 });
    expect(await run(INN_BETA)).toEqual({ found: 0, searches: 1 });
    // Нет ни сайта, ни ИНН: привязать текст не к чему, и поиск не тратится.
    expect(await run(undefined)).toEqual({ found: 0, searches: 0 });
  });

  test('название кандидата из выдачи годится, только если оно есть на его сайте', async () => {
    const candidate = entry('ext-1', {
      name: 'Фабрика alpha', sources: ['web'], website: undefined,
      references: ['https://alpha.test/'],
    });
    const run = async (ownText: string): Promise<World> => {
      const sites = { 'alpha.test': ownText };
      const options = { sites, urls: { [url]: about }, hits, industry: INDUSTRY };
      const world = await worldWith(options);
      await addOne(world, candidate);
      return world;
    };
    expect((await run('Кружки и посуда')).searches).toEqual([]);
    expect((await run('Фабрика alpha Плюс')).searches).toEqual([]);
    expect((await run('Фабрика alpha, посуда')).searches).toHaveLength(1);
  });
});

describe('пределы расхода', () => {
  const rows = (count: number): ShortlistEntry[] =>
    Array.from({ length: count }, (_, index) => entry(`s${index}`));
  const uncheckedOf = (list: readonly ShortlistEntry[]): string[] =>
    list.flatMap((row) => (row.unchecked === undefined ? [] : [`${row.supplierId}`]));

  /** Общие лимиты чтений и поисков с запасом: проверяются пределы самого дополнения. */
  const wideLimits = (world: World): void => {
    const clock = world.deps.clock;
    world.deps.webFetchLimiter = new WebSearchLimiter({
      clock, maxPerTurn: WIDE_LIMIT, userMaxPerWindow: WIDE_LIMIT,
    });
    world.deps.webSearchLimiter = new WebSearchLimiter({
      clock, maxPerTurn: WIDE_LIMIT, userMaxPerWindow: WIDE_LIMIT,
    });
  };

  test('за показ проверяются все строки, пометок нет (patch-142: «убрать лимит»)', async () => {
    const world = await worldWith();
    wideLimits(world);
    const count = LONG_LIST;
    const list = await world.details.add(employeeContext(), rows(count), WANTED);
    expect(world.reader.calls).toHaveLength(count);
    expect(list.map((row) => row.supplierId)).toEqual(rows(count).map((row) => row.supplierId));
    expect(uncheckedOf(list)).toEqual([]);
  });

  test('платные поиски - каждому поставщику, никто не остался без них', async () => {
    const world = await worldWith({ industry: INDUSTRY });
    wideLimits(world);
    const list = await world.details.add(employeeContext(), rows(LONG_LIST), WANTED);
    expect(world.searches).toHaveLength(LONG_LIST * INDUSTRY.searchesPerSupplier);
    expect(uncheckedOf(list)).toEqual([]);
  });

  test('защита от цикла на ход: пересборки дальше потолка не идут, новый ход заново', async () => {
    const world = await worldWith({ industry: INDUSTRY });
    wideLimits(world);
    const context = employeeContext();
    const builds = DETAILS_SUPPLIERS_PER_TURN / LIST_SIZE + 1;
    let last: ShortlistEntry[] = [];
    for (let build = 0; build < builds; build += 1) {
      last = await world.details.add(context, rows(LIST_SIZE), WANTED);
    }
    expect(world.reader.calls).toHaveLength(DETAILS_SUPPLIERS_PER_TURN);
    // Поисков за реплику не больше общего предела хода; повторы берутся из кэша (.84, Q4c).
    expect(world.searches.length).toBeGreaterThan(0);
    expect(world.searches.length).toBeLessThanOrEqual(WEB_SEARCHES_PER_TURN_MAX);
    // За потолком строки помечены прерванной проверкой, не теряются.
    expect(last.map((row) => row.unchecked)).toEqual(rows(LIST_SIZE).map(() => 'limit'));
    const next: ToolContext = { ...context, turnNumber: context.turnNumber + 1 };
    await world.details.add(next, rows(1), WANTED);
    expect(world.reader.calls).toHaveLength(DETAILS_SUPPLIERS_PER_TURN + 1);
  });

  test('неистраченные поиски возвращаются в предел хода', async () => {
    const world = await worldWith({
      industry: INDUSTRY,
      sites: { 's0.test': PRICE_LINE },
    });
    const context = employeeContext();
    await world.details.add(context, rows(1), WANTED);
    expect(world.searches).toEqual([]);
    const list = await world.details.add(context, rows(2), WANTED);
    expect(world.searches).toHaveLength(1);
    expect(uncheckedOf(list)).toEqual([]);
  });

  test('общие лимиты чтений и поисков действуют, и строка помечена', async () => {
    const reads = await worldWith();
    const clock = reads.deps.clock;
    reads.deps.webFetchLimiter = new WebSearchLimiter({ clock, maxPerTurn: 1 });
    const read = await reads.details.add(employeeContext(), rows(2), WANTED);
    expect(reads.reader.calls).toHaveLength(1);
    expect(uncheckedOf(read)).toHaveLength(1);

    const searches = await worldWith({ industry: INDUSTRY });
    searches.deps.web.search = async () => {
      throw new WebSearchRateLimitedError('лимит');
    };
    const searched = await searches.details.add(employeeContext(), rows(2), WANTED);
    expect(uncheckedOf(searched)).toEqual(['s0', 's1']);
  });
});

describe('нехватка времени', () => {
  const contextWith = (world: World, leftMs: number): ToolContext => ({
    ...employeeContext(),
    deadlineAtMs: world.deps.clock.now().getTime() + SHORTLIST_TIME_RESERVE_MS + leftMs,
  });

  test('запас уже начался: ничего не читается, строки помечены и не теряются', async () => {
    const world = await worldWith({ sites: { 'alpha.test': PRICE_LINE } });
    const list = await world.details.add(contextWith(world, 0), [entry('alpha')], WANTED);
    expect(world.reader.calls).toEqual([]);
    expect(list).toEqual([{ ...entry('alpha'), unchecked: 'time' }]);
  });

  test('время вышло посреди работы: найденное осталось, непроверенные помечены', async () => {
    const world = await worldWith({ sites: { 'alpha.test': PRICE_LINE } });
    const readSite = world.reader.readSite.bind(world.reader);
    world.reader.readSite = async (site, options) => {
      // Зависший сайт не слушает отмену: ждать его после срока всё равно нельзя.
      if (site === 'beta.test') return new Promise(() => undefined);
      return readSite(site, options);
    };
    const rows = [entry('alpha'), entry('beta')];
    const list = await world.details.add(contextWith(world, 200), rows, WANTED);
    expect(list.map(quotesOf)).toEqual([[`stock: ${PRICE_LINE}`], []]);
    expect(list.map((row) => row.unchecked)).toEqual([undefined, 'time']);
  });

  test('время вышло на отраслевых сайтах: цитата с сайта поставщика не пропала', async () => {
    const world = await worldWith({
      sites: { 'alpha.test': PRICE_LINE }, industry: INDUSTRY,
    });
    world.deps.web.search = () => new Promise(() => undefined);
    const row = entry('alpha', { leadTime: undefined });
    const [result] = await world.details.add(contextWith(world, 200), [row], WANTED);
    expect(result === undefined ? [] : quotesOf(result)).toEqual([`stock: ${PRICE_LINE}`]);
    expect(result?.unchecked).toBe('time');
  });

  test('сайт ответил после срока: новых платных поисков нет', async () => {
    const world = await worldWith({
      sites: { 'alpha.test': LEAD_LINE }, industry: INDUSTRY,
    });
    let searches = 0;
    world.deps.web.search = async () => {
      searches += 1;
      return [];
    };
    let answer = (): void => undefined;
    const late = new Promise<void>((resolve) => {
      answer = resolve;
    });
    const readSite = world.reader.readSite.bind(world.reader);
    world.reader.readSite = async (site, options) => {
      await late;
      return readSite(site, options);
    };
    const list = await world.details.add(contextWith(world, 30), [entry('alpha')], WANTED);
    expect(list[0]?.unchecked).toBe('time');
    // Поиски по домену до срока допустимы (R23: раньше их молча отклоняла платформа).
    const before = searches;
    answer();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(searches).toBe(before);
  });

  test('отмена самого хода пробрасывается, а не выдаётся за нехватку времени', async () => {
    const world = await worldWith();
    const controller = new AbortController();
    world.reader.readSite = async () => {
      controller.abort(new Error('turn'));
      throw new Error('aborted');
    };
    const context = { ...contextWith(world, 5_000), signal: controller.signal };
    const run = world.details.add(context, [entry('alpha')], WANTED);
    await expect(run).rejects.toThrow();
  });
});

describe('patch-160: показ описания артикула', () => {
  test('цитата идёт в «Найдено в интернете» с подписью, сайтом и датой', () => {
    const row = entry('alpha', {
      webDetails: [{
        kind: 'article',
        quote: 'Кружка Classic: объём 330 мл, белая керамика.',
        url: 'https://alpha.test/classic',
        checkedAt: '2026-12-10T07:00:00.000Z',
      }],
    });
    expect(foundOnSites(row)).toEqual([
      'описание артикула: «Кружка Classic: объём 330 мл, белая керамика.» ' +
        '(ИЗ ИНТЕРНЕТА: alpha.test, просмотрено 10.12.2026)',
    ]);
  });
});

/** Дата просмотра в показе: день по часам мира. */
function shownDate(world: World): string {
  const [year, month, day] = world.deps.clock.now().toISOString().slice(0, 10).split('-');
  return `${day}.${month}.${year}`;
}

describe('177: срок с сайта поставщика', () => {
  test('общий срок без названия товара берётся; вид и условие - отдельно', async () => {
    const text = 'Наш цех работает с 2010 года.\nИзготовим любой тираж от 3 дней после оплаты.';
    const world = await worldWith({ sites: { 'alpha.test': text } });
    const row = await addOne(world, entry('alpha', { leadTime: undefined }));
    const [detail] = webDetailsOfKind(row.webDetails, 'leadTime');
    expect(detail?.quote).toBe('Изготовим любой тираж от 3 дней после оплаты.');
    expect(detail?.lead).toEqual({ stage: 'production', condition: 'после оплаты' });
    expect(leadTimeText(row)).toBe(
      'изготовление (после оплаты): «Изготовим любой тираж от 3 дней после оплаты.» ' +
        `(ИЗ ИНТЕРНЕТА: alpha.test, просмотрено ${shownDate(world)})`,
    );
  });

  test('доставка по городу подписана доставкой, а не общим сроком', async () => {
    const world = await worldWith({ sites: { 'alpha.test': 'Доставка по Твери 1-2 рабочих дня' } });
    const row = await addOne(world, entry('alpha', { leadTime: undefined }));
    expect(leadTimeText(row)).toStartWith('доставка по Твери: «Доставка по Твери');
  });

  test('две короткие цитаты - обе; две длинные - только первая (место в чате)', () => {
    const lead = (quote: string, stage: 'production' | 'delivery') => ({
      kind: 'leadTime' as const,
      quote,
      url: 'https://alpha.test/dostavka',
      checkedAt: '2026-12-10T07:00:00.000Z',
      lead: { stage },
    });
    const short = entry('alpha', {
      leadTime: undefined,
      webDetails: [
        lead('Изготовление 2-3 дня.', 'production'),
        lead('Доставка 1 день.', 'delivery'),
      ],
    });
    expect(leadTimeText(short)).toContain('; доставка: «Доставка 1 день.»');
    const long = `Изготовление 2-3 дня, ${'подробно '.repeat(14)}`;
    const both = entry('alpha', {
      leadTime: undefined,
      webDetails: [
        lead(long, 'production'),
        lead(long.replace('Изготовление', 'Доставка'), 'delivery'),
      ],
    });
    expect(leadTimeText(both)).not.toContain('; доставка');
  });

  test('сайт отдал заглушку - «не удалось прочитать», а не «нет данных»', async () => {
    const world = await worldWith({ sites: { 'alpha.test': 'Подтвердите, что вы не робот' } });
    const row = await addOne(world, entry('alpha', { leadTime: undefined }));
    expect(row.siteBlocked).toBe('unread');
    expect(leadTimeText(row)).toBe(LEAD_UNREAD_TEXT);
    expect(siteBlockedNotes([row])).toEqual([
      'Сайт не удалось прочитать (отказ, ограничение запросов, таймаут или заглушка), ' +
        'посмотрите его сами: №1.',
    ]);
  });

  test('домен истёк: строка только из интернета убирается, строка базы помечается', async () => {
    const parked = 'Домен продаётся. Купить домен';
    const world = await worldWith({ sites: { 'alpha.test': parked, 'beta.test': parked } });
    const web = entry('ext-alpha', {
      leadTime: undefined,
      website: 'alpha.test',
      sources: ['web'],
    });
    const base = entry('beta', { leadTime: undefined });
    const list = await world.details.add(employeeContext(), [web, base], WANTED);
    expect(list.map((row) => row.supplierId)).toEqual(['beta']);
    expect(list[0]?.siteBlocked).toBe('parked');
    // Сайта поставщика нет: «не удалось прочитать» не пишется, срок пуст.
    expect(leadTimeText(list[0] ?? base)).toBe('');
  });
});
