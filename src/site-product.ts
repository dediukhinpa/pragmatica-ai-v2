import { registrableDomain, runAuditedWebUrlRead, WEB_FETCH_RATE_LIMITED } from '@business-ai/core';
import type { ToolContext, WebPage, WebPageReader, WebPageReadHost } from '@business-ai/core';
import { leadFindingsOf, pickLeadFindings, type LeadFinding } from './lead-time-extract';
import {
  leadLinesOf,
  leadLinkScore,
  LEAD_LINK_SCORE_MIN,
  robotsAllows,
  robotsRules,
  robotsText,
} from './lead-time-site';
import { orderTermsOf } from './order-terms-extract';
import { htmlAnchors, parseSitemap } from './site-page-text';
import { productHeadName } from './page-quotes';
import { queryStems, transliterate } from './supplier-site-map';

/**
 * Страница товара на сайте поставщика, найденная в момент запроса: у кого нет прайса, бот не
 * доходил до карточки товара (каталоги рисуются скриптом, а товары объявлены в отдельной карте
 * сайта из robots.txt). Порядок: карты сайта (robots.txt, sitemap.xml, индекс) и ссылки главной;
 * не нашлось - поиск по домену сайта. Страницы читаются обычным читателем с robots.txt.
 * Каталог не накапливается и не кэшируется. Правила общие, без сайтов и товаров.
 */

/** Сколько файлов карты сайта читается у одного сайта. */
export const PRODUCT_SITEMAPS_MAX = 6;
/** Время на карты: дальше очередные не читаются, чтобы осталось на поиск по домену, мс. */
export const SITEMAPS_BUDGET_MS = 7_000;
/** Адресов из одного файла карты не больше (предел формата); общего предела на сайт нет. */
const SITEMAP_URLS_PER_FILE_MAX = 50_000;
/** Сколько страниц-кандидатов читается с карты или главной и столько же - из поиска. */
export const PRODUCT_PAGES_MAX = 3;
/** Сколько разделов условий читается по карте сайта или поиску. */
export const TERMS_PAGES_MAX = 2;
/** Запрос поиска разделов условий. */
export const TERMS_SEARCH_QUERY = 'доставка и оплата производство сроки';
/** Название товара в строке показа не длиннее. */
const TITLE_MAX_CHARS = 90;
/** Значение поля «Материал» длиннее - уже абзац. */
const MATERIAL_MAX_CHARS = 60;
/** Разных цен на странице больше - это список товаров, а не карточка. */
const PRICES_ON_CARD_MAX = 6;

const SITEMAP_PRODUCT_NAME = /product|store|catalog|katalog|tovar|shop|item|offer/iu;
const IN_STOCK_PATH = /nalich|in[-_]?stock/iu;
const IN_STOCK_TEXT = /(?<!\p{L})в\s+наличии(?!\p{L})/iu;
const OUT_OF_STOCK_TEXT = /(?<!\p{L})(?:нет\s+в\s+наличии|распродан|под\s+заказ)/iu;
const PRICE_META = new RegExp(
  '(?:itemprop=["\'](?:price|lowPrice|highPrice)["\']|property=["\']product:price:amount["\'])' +
    '\\s+content=["\']([\\d\\s.,]{1,15})["\']' +
    // Атрибуты микроразметки бывают и в обратном порядке.
    '|content=["\']([\\d\\s.,]{1,15})["\']\\s+itemprop=["\'](?:price|lowPrice|highPrice)["\']' +
    '|"(?:price|lowPrice|highPrice)"\\s*:\\s*"?(\\d[\\d .]{0,11})',
  'giu',
);
const OTHER_CURRENCY = new RegExp(
  '(?:priceCurrency|product:price:currency)["\'\\s:=]+(?:content=["\'])?(?!RUB|RUR)[A-Z]{3}',
  'u',
);
const BUY_BUTTON = /(?<!\p{L})(?:в\s+корзину|купить|заказать)(?!\p{L})/iu;
const MATERIAL_LINE = /^материалы?\s*(?:изделия|изготовления)?\s*(?::\s*(.*))?$/iu;

/** Материалы: основа слова и название для показа. */
const MATERIALS: ReadonlyArray<readonly [RegExp, string]> = [
  [/(?<!\p{L})фарфор/iu, 'фарфор'],
  [/(?<!\p{L})фаянс/iu, 'фаянс'],
  [/(?<!\p{L})керам/iu, 'керамика'],
  [/(?<!\p{L})стекл/iu, 'стекло'],
  [/(?<!\p{L})хрустал/iu, 'хрусталь'],
  [/(?<!\p{L})(?:дерев|древес)/iu, 'дерево'],
  [/(?<!\p{L})бамбук/iu, 'бамбук'],
  [/(?<!\p{L})(?:металл|стальн|сталь(?!\p{L}))/iu, 'металл'],
  [/(?<!\p{L})латун/iu, 'латунь'],
  [/(?<!\p{L})алюмини/iu, 'алюминий'],
  [/(?<!\p{L})(?:пластик|пластмасс|полимер)/iu, 'пластик'],
  [/(?<!\p{L})(?:эпоксид|смол[аыуо])/iu, 'эпоксидная смола'],
  [/(?<!\p{L})бетон/iu, 'бетон'],
  [/(?<!\p{L})гипс/iu, 'гипс'],
  [/(?<!\p{L})(?:камен|камн[яеи])/iu, 'камень'],
  [/(?<!\p{L})мрамор/iu, 'мрамор'],
  [/(?<!\p{L})кож(?:а(?!\p{L})|ан|и(?!\p{L}))/iu, 'кожа'],
  [/(?<!\p{L})хлоп(?:ок|к)/iu, 'хлопок'],
  [/(?<!\p{L})(?:бумаг|бумажн|картон)/iu, 'бумага и картон'],
  [/(?<!\p{L})силикон/iu, 'силикон'],
];

export function materialsOf(text: string): string[] {
  return MATERIALS.filter(([pattern]) => pattern.test(text)).map(([, name]) => name);
}

/** Основа главного слова названия: «вазы», «ваза», «вазу» - «ваз». */
function headStem(name: string): string | undefined {
  const head = (productHeadName(name) ?? name).toLowerCase().replace(/ё/gu, 'е');
  const word = /\p{L}{3,}/u.exec(head)?.[0];
  return word?.slice(0, Math.max(3, Math.min(6, word.length - 1)));
}

/** Основы для адреса: та же основа кириллицей и латиницей. */
function addressStems(stem: string): string[] {
  return [...new Set([stem, transliterate(stem, false), transliterate(stem, true)])];
}

function decoded(url: string): string {
  try {
    return decodeURIComponent(new URL(url).pathname).toLowerCase();
  } catch {
    return '';
  }
}

/** Слово адреса или подписи начинается с одной из основ. */
function startsAny(text: string, stems: readonly string[]): boolean {
  const words = text.toLowerCase().replace(/ё/gu, 'е').match(/\p{L}+/gu) ?? [];
  return words.some((word) => stems.some((stem) => word.startsWith(stem)));
}

/** Что ищем и чем читаем. */
export interface ProductSearchInput {
  host: WebPageReadHost;
  /** Читатель карт сайта (xml текстом); нет - только главная и поиск. */
  sitemapReader?: WebPageReader | undefined;
  /** Поиск по домену (платный, в пределах лимитов вызывающего); нет - без поиска. */
  search?: ((query: string, domain: string) => Promise<readonly string[]>) | undefined;
  context: ToolContext;
  siteHost: string;
  /** Часы для предела времени на карты (в тестах - подмена). */
  now?: (() => number) | undefined;
}

/**
 * Очередь чтения карт. Товарные ли в карте адреса, видно только из неё самой, поэтому имя файла
 * лишь подсказывает порядок: сначала похожие на товарные, и по одному файлу из каждой серии
 * (`items-1`, `items-2`, …), чтобы большой индекс одной серии не занял все чтения.
 */
function readingOrder(urls: readonly string[]): string[] {
  const seen = new Map<string, number>();
  return [...new Set(urls)]
    .map((url, order) => {
      const series = url.replace(/\d+/gu, '0');
      const turn = seen.get(series) ?? 0;
      seen.set(series, turn + 1);
      return { url, order, turn, hint: SITEMAP_PRODUCT_NAME.test(decoded(url)) ? 0 : 1 };
    })
    .sort((a, b) => a.turn - b.turn || a.hint - b.hint || a.order - b.order)
    .map((item) => item.url);
}

/** Открытый на этот вызов сайт: правила robots.txt и адреса карт. */
export class ProductSite {
  private readonly rules: ReturnType<typeof robotsRules>[] = [];
  private urls: Promise<string[]> | undefined;
  private homeLinks: Promise<Array<{ url: string; text: string }>> | undefined;
  private declared: string[] = [];
  private opened: Promise<void> | undefined;
  readonly domain: string;
  private readonly base: string;
  /** Сколько чтений и поисков потрачено (для журнала и замера). */
  reads = 0;
  searches = 0;
  limited = false;

  constructor(private readonly input: ProductSearchInput) {
    this.base = `https://${input.siteHost}/`;
    this.domain = registrableDomain(this.base);
  }

  private async read(url: string, reader?: WebPageReader): Promise<WebPage | undefined> {
    const { host, context } = this.input;
    if (this.limited || context.signal?.aborted === true) return undefined;
    this.reads += 1;
    const used = reader === undefined ? host : { ...host, webPageReader: reader };
    const outcome = await runAuditedWebUrlRead(used, context, url, { charge: false });
    if (outcome.failureCode === WEB_FETCH_RATE_LIMITED) this.limited = true;
    const page = outcome.status === 'ok' ? outcome.pages[0] : undefined;
    // Уход на чужой домен: это уже не сайт поставщика.
    return page !== undefined && registrableDomain(page.url) === this.domain ? page : undefined;
  }

  private open(): Promise<void> {
    this.opened ??= (async () => {
      const robots = await this.read(new URL('/robots.txt', this.base).href);
      if (robots === undefined) return;
      const text = robotsText(robots);
      this.rules.push(robotsRules(text));
      this.declared = [...text.matchAll(/^\s*sitemap\s*:\s*(\S+)/gimu)].map(
        (match) => match[1] ?? '',
      );
    })();
    return this.opened;
  }

  private allowed(url: string): boolean {
    try {
      const parsed = new URL(url);
      if (!/^https?:$/u.test(parsed.protocol)) return false;
      if (registrableDomain(url) !== this.domain) return false;
      return robotsAllows(this.rules[0] ?? [], `${parsed.pathname}${parsed.search}`);
    } catch {
      return false;
    }
  }

  /** Адреса всех карт: объявленные в robots.txt, `/sitemap.xml` и вложенные из индекса. */
  private sitemapUrls(): Promise<string[]> {
    this.urls ??= (async () => {
      const reader = this.input.sitemapReader;
      if (reader === undefined) return [];
      await this.open();
      const queue = readingOrder([...this.declared, new URL('/sitemap.xml', this.base).href]);
      const now = this.input.now ?? Date.now;
      const deadline = now() + SITEMAPS_BUDGET_MS;
      const seen = new Set<string>();
      const found = new Set<string>();
      let files = 0;
      while (queue.length > 0 && files < PRODUCT_SITEMAPS_MAX && now() < deadline) {
        const url = queue.shift() ?? '';
        if (seen.has(url) || !this.allowed(url)) continue;
        seen.add(url);
        files += 1;
        const page = await this.read(url, reader);
        if (page === undefined) continue;
        const map = parseSitemap(page.html ?? page.text, SITEMAP_URLS_PER_FILE_MAX);
        if (map.isIndex) queue.unshift(...readingOrder(map.urls));
        else for (const item of map.urls) found.add(item);
      }
      return [...found];
    })();
    return this.urls;
  }

  private links(): Promise<Array<{ url: string; text: string }>> {
    this.homeLinks ??= (async () => {
      await this.open();
      if (!this.allowed(this.base)) return [];
      const home = await this.read(this.base);
      return htmlAnchors(home?.html ?? '').flatMap((anchor) => {
        try {
          return [{ url: new URL(anchor.href, this.base).href, text: anchor.text }];
        } catch {
          return [];
        }
      });
    })();
    return this.homeLinks;
  }

  private async searched(query: string): Promise<string[]> {
    if (this.input.search === undefined || this.input.context.signal?.aborted === true) return [];
    await this.open();
    this.searches += 1;
    return [...(await this.input.search(query, this.domain))];
  }

  /** Прочитать разрешённые кандидаты по порядку. */
  private async pages(urls: readonly string[], max: number): Promise<WebPage[]> {
    const chosen = [...new Set(urls)].filter((url) => this.allowed(url)).slice(0, max);
    const found: WebPage[] = [];
    for (const url of chosen) {
      const page = await this.read(url);
      if (page !== undefined) found.push(page);
    }
    return found;
  }

  /**
   * Карточка товара под позицию: сначала по адресам карт и подписям ссылок, затем поиск по
   * домену. Из прочитанных берётся первая с материалом запроса, иначе первая подходящая.
   */
  async product(name: string, requirements: string): Promise<SiteProduct | undefined> {
    const stem = headStem(name);
    if (stem === undefined) return undefined;
    const stems = addressStems(stem);
    const wanted = materialsOf(`${name} ${requirements}`);
    const others = queryStems(`${name} ${requirements}`).filter(
      (item) => !stems.some((own) => item.startsWith(own)),
    );
    const score = (url: string, text: string): number => {
      const last = decoded(url).split('/').filter(Boolean).pop() ?? '';
      if (!startsAny(`${last} ${text}`, stems)) return 0;
      const more = others.filter((item) => startsAny(`${decoded(url)} ${text}`, [item])).length;
      return 1 + 2 * more + (IN_STOCK_PATH.test(decoded(url)) ? 1 : 0);
    };
    const ranked = (items: ReadonlyArray<{ url: string; text: string }>): string[] =>
      items
        .map((item, order) => ({ url: item.url, order, score: score(item.url, item.text) }))
        .filter((item) => item.score > 0 && new URL(item.url).pathname !== '/')
        .sort((a, b) => b.score - a.score || a.order - b.order)
        .map((item) => item.url);
    const pick = async (urls: readonly string[]): Promise<SiteProduct | undefined> => {
      let first: SiteProduct | undefined;
      const open = [...new Set(urls)].filter((candidate) => this.allowed(candidate));
      for (const url of open.slice(0, PRODUCT_PAGES_MAX)) {
        const page = await this.read(url);
        const product = page === undefined ? undefined : productOfPage(page, stems, wanted);
        if (product === undefined) continue;
        if (product.otherMaterial === undefined) return product;
        first ??= product;
      }
      return first;
    };
    const mapped = (await this.sitemapUrls()).map((url) => ({ url, text: '' }));
    let own = ranked(mapped);
    if (own.length === 0) own = ranked(await this.links());
    const found = await pick(own);
    if (found !== undefined) return found;
    return pick(await this.searched(name));
  }

  /** Разделы «доставка и оплата», «производство» по карте сайта, иначе поиском по домену. */
  async termsPages(): Promise<WebPage[]> {
    const scored = (await this.sitemapUrls())
      .flatMap((url) => {
        try {
          const value = leadLinkScore('', new URL(url));
          return value >= LEAD_LINK_SCORE_MIN ? [{ url, value }] : [];
        } catch {
          return [];
        }
      })
      .sort((a, b) => b.value - a.value)
      .map((item) => item.url);
    if (scored.length > 0) return this.pages(scored, TERMS_PAGES_MAX);
    return this.pages(await this.searched(TERMS_SEARCH_QUERY), TERMS_PAGES_MAX);
  }
}

/** Что сказано на карточке товара. */
export interface SiteProduct {
  url: string;
  title: string;
  price?: number | undefined;
  /** Старшая цена вариантов, если отличается. */
  priceMax?: number | undefined;
  material?: string | undefined;
  /** Материалы запроса, когда на странице назван только другой. */
  otherMaterial?: string | undefined;
  stock: 'section' | 'stated' | 'order' | 'unknown';
  lead?: LeadFinding | undefined;
}

function pricesOf(html: string): number[] {
  if (OTHER_CURRENCY.test(html)) return [];
  const found = new Set<number>();
  for (const match of html.matchAll(PRICE_META)) {
    const raw = match[1] ?? match[2] ?? match[3] ?? '';
    const value = Number(raw.replace(/\s/gu, '').replace(',', '.'));
    if (Number.isFinite(value) && value > 0) found.add(value);
  }
  return [...found].sort((a, b) => a - b);
}

function titleOf(page: Pick<WebPage, 'html' | 'title'>): string {
  const html = page.html ?? '';
  const meta = /<meta[^>]{0,200}property=["']og:title["'][^>]{0,200}content="([^"]{1,200})"/iu.exec(
    html,
  )?.[1];
  const heading = /<h1\b[^>]*>\s*([^<]{1,200})</iu.exec(html)?.[1];
  const title = meta ?? heading ?? page.title ?? '';
  return title.replace(/&quot;/giu, '"').replace(/\s+/gu, ' ').trim();
}

function materialLine(lines: readonly string[]): string | undefined {
  for (const [index, line] of lines.entries()) {
    const match = MATERIAL_LINE.exec(line.trim());
    if (match === null) continue;
    const value = (match[1] ?? '').trim() || (lines[index + 1] ?? '').trim();
    if (value !== '' && value.length <= MATERIAL_MAX_CHARS) return value;
  }
  return undefined;
}

/**
 * Карточка товара из страницы: название с главным словом позиции и цена или кнопка заказа.
 * Список товаров (много разных цен) карточкой не служит.
 */
export function productOfPage(
  page: Pick<WebPage, 'url' | 'text' | 'title' | 'html'>,
  stems: readonly string[],
  wanted: readonly string[],
): SiteProduct | undefined {
  const title = titleOf(page);
  if (!startsAny(title, stems)) return undefined;
  const lines = leadLinesOf(page);
  const text = lines.join('\n');
  const prices = pricesOf(page.html ?? '');
  if (prices.length > PRICES_ON_CARD_MAX) return undefined;
  if (prices.length === 0 && !BUY_BUTTON.test(text)) return undefined;
  const material = materialLine(lines);
  const named = materialsOf(material ?? title);
  const other =
    wanted.length > 0 && named.length > 0 && !named.some((item) => wanted.includes(item));
  const [low] = prices;
  const high = prices[prices.length - 1];
  const stock = IN_STOCK_PATH.test(decoded(page.url))
    ? 'section'
    : OUT_OF_STOCK_TEXT.test(text)
      ? 'order'
      : IN_STOCK_TEXT.test(text)
        ? 'stated'
        : 'unknown';
  const [lead] = pickLeadFindings(leadFindingsOf(lines), 1);
  return {
    url: page.url,
    title: title.length > TITLE_MAX_CHARS ? `${title.slice(0, TITLE_MAX_CHARS - 1)}…` : title,
    ...(low === undefined ? {} : { price: low }),
    ...(high === undefined || high === low ? {} : { priceMax: high }),
    ...(material === undefined ? {} : { material }),
    ...(other ? { otherMaterial: wanted.join(', ') } : {}),
    stock,
    ...(lead === undefined ? {} : { lead }),
  };
}

const STOCK_NOTES: Readonly<Record<SiteProduct['stock'], string>> = {
  section: 'в разделе «В наличии», количество не указано',
  stated: 'на странице «в наличии», количество не указано',
  order: 'под заказ или нет в наличии',
  unknown: '',
};

const money = (value: number): string => `${String(value).replace('.', ',')} ₽`;

/** Строка о товаре для шорт-листа: название, материал, цена, наличие. */
export function productSummary(product: SiteProduct): string {
  const price =
    product.price === undefined
      ? 'цена не указана'
      : product.priceMax === undefined
        ? money(product.price)
        : `${money(product.price)} - ${money(product.priceMax)}`;
  const named = product.material ?? materialsOf(product.title).join(', ');
  const material =
    product.otherMaterial === undefined
      ? product.material === undefined
        ? ''
        : `материал: ${product.material}`
      : `другой материал: ${named} (в запросе ${product.otherMaterial})`;
  return [product.title, material, price, STOCK_NOTES[product.stock]]
    .filter((part) => part !== '')
    .join('; ');
}

/** Есть ли на страницах условия доставки или оплаты и срок. */
export function termsFound(pages: readonly Pick<WebPage, 'url' | 'text' | 'title' | 'html'>[]): {
  terms: Array<{ kind: 'delivery' | 'payment' | 'minOrder'; quote: string; url: string }>;
  lead?: { finding: LeadFinding; url: string } | undefined;
} {
  const terms = new Map<'delivery' | 'payment' | 'minOrder', { quote: string; url: string }>();
  let lead: { finding: LeadFinding; url: string } | undefined;
  for (const page of pages) {
    const lines = leadLinesOf(page);
    const found = orderTermsOf(lines);
    for (const kind of ['delivery', 'payment', 'minOrder'] as const) {
      const quote = found[kind];
      if (quote !== undefined && !terms.has(kind)) terms.set(kind, { quote, url: page.url });
    }
    const [finding] = pickLeadFindings(leadFindingsOf(lines), 1);
    if (finding !== undefined) lead ??= { finding, url: page.url };
  }
  return {
    terms: [...terms].map(([kind, value]) => ({ kind, ...value })),
    ...(lead === undefined ? {} : { lead }),
  };
}
