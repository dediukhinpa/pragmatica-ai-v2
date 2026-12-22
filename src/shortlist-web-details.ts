import {
  WEB_FETCH_RATE_LIMITED,
  WebSearchLimiter,
  isDomainError,
  isWebSearchLimited,
  mapPool,
  registrableDomain,
  runAuditedWebPageRead,
  runAuditedWebUrlRead,
} from '@business-ai/core';
import { runTurnWebSearch } from './web-search-turn';
import type { ToolContext, WebPage, WebPageReader } from '@business-ai/core';
import {
  EXTERNAL_SUPPLIER_PREFIX,
  industryDomainsOf,
  type IndustrySitesSettings,
  type OrderCalcDeps,
  type ShortlistWebDetails,
} from './agents/order-calc/deps';
import { siteUrlVariants } from './agents/order-calc/site-check';
import { otherWwwHost } from './card-site-proof';
import { loadMainWarehouseIds } from './main-warehouses';
import { withinTurnReserve } from './agents/order-calc/turn-reserve';
import { codeOf } from './agents/order-calc/web-enrichment';
import { siteHostOf } from './agents/order-calc/web-page-facts';
import { articleLinkOnSite, articleSiteDomain } from './kit/domain/article-link';
import type { MarketPriceSample, SiteStock } from './kit/domain/market-price';
import { withoutMinOrderPrices } from './min-order-price';
import { SHORTLIST_MAX_SIZE, type ShortlistEntry, webPricesOf } from './kit/domain/shortlist';
import {
  technologiesOf,
  type OfferingRequest,
  type ShortlistOffering,
} from './kit/domain/shortlist-profile';
import {
  WEB_DETAILS_PER_KIND,
  WEB_DETAIL_MAX_CHARS,
  WEB_DETAIL_URL_MAX_CHARS,
  type SiteBlock,
  type UncheckedReason,
  type WebDetail,
  type WebDetailKind,
} from './kit/domain/shortlist-web-details';
import { isMarketplaceSite } from './kit/domain/marketplace-sites';
import { materialsOf, otherMaterial, sharesProductWord } from './kit/domain/product-related';
import { isPortalHost } from './kit/domain/supplier-registry';
import { homeVerdict } from './kit/domain/site-stub-page';
import type { SupplierDigestScheme } from './kit/ports/supplier-digest-scheme';
import {
  cardSummary,
  findQuotes,
  productHeadName,
  quotableLines,
  type QuoteAspect,
  type QuoteOptions,
  type QuoteSubject,
} from './page-quotes';
import { ProductSite, productSummary, termsFound } from './site-product';
import { leadFindingsOf, pickLeadFindings } from './lead-time-extract';
import {
  leadLinesOf,
  readLeadTimeSite,
  type LeadOnPage,
  type LeadSiteResult,
  type LeadSiteStatus,
} from './lead-time-site';
import {
  BLOCKED_SITE_CACHE_TTL_MS,
  SITE_CACHE_HOSTS_MAX,
  SITE_CACHE_TTL_MS,
  cancelAwareHost,
  siteBlockOfPages,
} from './supplier-digest-v2';
import {
  mentionsCompany,
  namePattern,
  readIndustryPages,
  type IndustryBudget,
} from './supplier-industry-sites';

/**
 * Недостающие сведения показанных поставщиков (список 01.12.2026, п.9 и п.4): сначала сайт
 * самого поставщика, затем другие и отраслевые сайты с той же привязкой текста к поставщику,
 * что у сводки (`supplier-industry-sites.ts`).
 *
 * - Ищется только то, чего в строке нет. Найденное - дословная цитата (`page-quotes.ts`) с
 *   адресом и датой. В карточку она не пишется.
 * - Вызовов модели нет. Чтения и поиски идут через общие обёртки, поэтому лимиты хода и
 *   сотрудника и аудит действуют. Сверх них у кода только защита от цикла на ход.
 * - Время вышло или проверка прервана - найденное остаётся, а строка помечена непроверенной.
 * - Ссылка на карточку артикула (patch-145 п.7) ищется только на страницах сайта из карточки и
 *   только у артикулов без ссылки из прайса: прайс - первый источник, проверка его не заменяет.
 */

/** Полных показов шорт-листа, которые проверяются за один ход. */
const DETAILS_LISTS_PER_TURN = 3;
/**
 * Защита от цикла на весь ход, а не бюджет (владелец 08.12, patch-142: «убрать лимит»): за показ
 * проверяются все строки, а пересборки в одном ходе дальше трёх полных показов не идут.
 * Настройкой не меняется. Прежние 5 за показ (`SHORTLIST_WEB_DETAILS_SUPPLIERS`) и 10 за ход
 * оставляли строки непроверенными с пометкой о лимите.
 */
export const DETAILS_SUPPLIERS_PER_TURN = DETAILS_LISTS_PER_TURN * SHORTLIST_MAX_SIZE;
/**
 * Сколько поставщиков проверяется одновременно. Прежние 3 при пяти строках давали два круга
 * чтений; 5 при десяти строках - те же два круга, поэтому полный показ укладывается в то же время.
 */
const DETAILS_CONCURRENCY = 5;
/** Исходы чтения сайта, после которых карточка товара не ищется. */
const SITE_CLOSED: ReadonlySet<LeadSiteStatus> = new Set([
  'unread',
  'parked',
  'broken',
  'robots',
]);
/** Время на карточку товара и разделы условий одного поставщика, мс. */
export const PRODUCT_SITE_BUDGET_MS = 15_000;
/** Позиций заявки, под которые ищется карточка: берётся первая найденная. */
const PRODUCT_POSITIONS_MAX = 2;
/** Поисков по домену на поставщика: карточка товара и разделы условий. */
export const SITE_SEARCHES_PER_SUPPLIER = 2;
/** Сколько адресов берётся из одного поиска по домену. */
const SITE_SEARCH_HITS = 5;
/**
 * Страниц других сайтов на сотрудника за окно лимитера (10 минут) при проверке строк, x10 от
 * платформенных 60 (решение владельца 14.12).
 */
export const DETAILS_PAGE_READS_PER_WINDOW = 600;
/** Сколько последних ходов помнят счётчики. */
const TURNS_REMEMBERED = 500;
/**
 * Свой предел чтений сайта одного поставщика схемой v2, мс (patch-147). У сводки пополнения базы
 * чтения кандидата идут до 25 с (45 с потолка без 20 с запаса модели сводки). Из предела строки
 * сначала читается срок (до `LEAD_SITE_READ_BUDGET_MS`, 20 с): при прежних 30 с схеме после
 * медленного срока оставалось 10 с, и сайт выходил непрочитанным. 45 с = 20 с срока и те же
 * 25 с схемы, что у сводки. Десять строк по пять одновременно - два круга, до полутора минут
 * на показ: меньше хода (600 с) за вычетом запаса `SHORTLIST_TIME_RESERVE_MS` (120 с).
 */
export const SHORTLIST_SITE_READ_BUDGET_MS = 45_000;
/** Причина конца чтений сайта поставщика по пределу. */
const SITE_READS_DONE = 'shortlist_site_reads_done';
/**
 * Предел чтения срока с сайта поставщика (177), мс: главная, robots.txt, до четырёх разделов и
 * карточка - при 10 с на страницу у читателя и обычных 1-2 с на страницу укладывается с запасом.
 * Идёт до чтения схемой: срок - первое, что сотрудник смотрит в строке.
 */
export const LEAD_SITE_READ_BUDGET_MS = 20_000;

/**
 * Итоги чтения срока по сайтам (177): та же строка в следующем показе хода и повторный показ
 * не читают сайт заново. Прочитанное живёт как кэш схемы (6 ч), «не удалось прочитать» - 30 мин.
 */
export class LeadSiteCache {
  private readonly entries = new Map<string, { result: LeadSiteResult; at: number }>();

  get(key: string, now: number): LeadSiteResult | undefined {
    const entry = this.entries.get(key);
    if (entry === undefined) return undefined;
    const ttl = entry.result.status === 'read' ? SITE_CACHE_TTL_MS : BLOCKED_SITE_CACHE_TTL_MS;
    if (now - entry.at >= ttl) {
      this.entries.delete(key);
      return undefined;
    }
    return entry.result;
  }

  put(key: string, result: LeadSiteResult, now: number): void {
    // Не проверено (предел, конец хода) - не запоминается: в следующий раз читаем.
    if (result.status === 'limited') return;
    this.entries.delete(key);
    this.entries.set(key, { result, at: now });
    const [oldest] = this.entries.keys();
    if (this.entries.size > SITE_CACHE_HOSTS_MAX && oldest !== undefined) {
      this.entries.delete(oldest);
    }
  }
}

/**
 * Чем кончился поиск сведения на сайте самого поставщика: `searched` - сайт прочитан и сведение
 * искали; остальное - почему не искали. «Не нашла» можно писать только про `searched`.
 */
export type SearchOutcome =
  | 'searched'
  | 'no_subject'
  | 'no_site'
  | 'not_read'
  | 'robots'
  | 'shell'
  | 'parked'
  | 'limit';

/** Что искали у поставщика: срок и описания артикулов. */
export interface SearchOutcomes {
  leadTime: SearchOutcome;
  article: SearchOutcome;
}

/** Отчёт о поиске по строке; нет отчёта - до строки не дошли. */
export type SearchReport = (supplierId: string, outcomes: SearchOutcomes) => void;

/** Дополнение строк с отчётом о том, что искали (порт `ShortlistWebDetails` шире не стал). */
export interface ReportingWebDetails extends ShortlistWebDetails {
  add(
    context: ToolContext,
    entries: readonly ShortlistEntry[],
    wanted: OfferingRequest,
    report?: SearchReport,
  ): Promise<ShortlistEntry[]>;
}

/** Один исход на оба сведения: сайт не читали или читать нечего. */
function sameOutcome(needs: readonly Need[], failed: SearchOutcome): SearchOutcomes {
  const of = (kind: WebDetailKind): SearchOutcome =>
    needs.some((need) => need.kind === kind) ? failed : 'no_subject';
  return { leadTime: of('leadTime'), article: of('article') };
}

/**
 * Настройки дополнения шорт-листа. Пределов за показ нет (patch-142): проверяются все строки,
 * платных поисков у каждого поставщика - не больше `searchesPerSupplier` отраслевых сайтов.
 */
export interface ShortlistDetailsSettings {
  /** Другие и отраслевые сайты; нет - читается только сайт поставщика, без платных поисков. */
  industry?: IndustrySitesSettings | undefined;
  /**
   * Сайт поставщика читается схемой сводки v2 (`SUPPLIER_DIGEST_SHORTLIST`, patch-147): карта
   * сайта, выбор страниц моделью (и агентное чтение, если включено), заглушки защиты от
   * роботов, свой предел времени поставщика. Нет - прежнее чтение платформы.
   */
  siteScheme?: SupplierDigestScheme | undefined;
  /** Читатель карт сайта: по ним ищется карточка товара; нет - по ссылкам главной и поиску. */
  sitemapReader?: WebPageReader | undefined;
}

/** Чего не хватает в строке. */
interface Need {
  kind: WebDetailKind;
  aspects: readonly QuoteAspect[];
  subjects: readonly QuoteSubject[];
  /** Номер артикула строки, чьё описание ищется (вид `article`, patch-163). */
  article?: number | undefined;
}

/** Самое длинное сообщение сбоя в журнале (знаки). */
const FAILURE_MESSAGE_MAX_CHARS = 160;
const FAILURE_URL = /(?:https?:\/\/|www\.)\S+/giu;
const FAILURE_EMAIL = /[\p{L}\p{N}._+-]{1,64}@[\p{L}\p{N}.-]{1,255}/gu;
/** Цифровые группы с разделителями: телефоны, номера, даты. */
const FAILURE_NUMBER_GROUP = /\+?\d[\d\s().-]{5,}\d/gu;
const FAILURE_DIGITS = /\d{4,}/gu;
/** Голый хост с путём: «shop.ru/catalog?x=1», «ENOTFOUND shop.ru». */
const FAILURE_HOST =
  /[\p{L}\p{N}_-]{1,63}(?:\.[\p{L}\p{N}_-]{1,63}){0,8}\.[a-zа-яё]{2,}(?:\/\S{0,200})?/giu;
/** Самый длинный вход очистки: длиннее не нужно, а регулярки на длинном тексте медленные. */
const FAILURE_INPUT_MAX_CHARS = 1000;
/** IPv4 и IPv6 целиком. */
const FAILURE_IP = /\b\d{1,3}(?:\.\d{1,3}){3}\b|(?:[0-9a-f]{0,4}:){2,7}[0-9a-f]{0,4}/giu;

/** Сообщение сбоя выпускается только у доменной ошибки; у остальных ошибок - без него. */
function messageAllowed(error: unknown): error is Error {
  return isDomainError(error) && typeof (error as Error).message === 'string';
}

/**
 * Сообщение без адресов, хостов (в том числе кириллических), IP, почты и цифровых групп, не
 * длиннее предела; вход сначала обрезается (линейное время на любом тексте).
 */
export function scrubFailureMessage(message: string): string {
  return message
    .slice(0, FAILURE_INPUT_MAX_CHARS)
    .replace(FAILURE_URL, '<url>')
    .replace(FAILURE_EMAIL, '<email>')
    .replace(FAILURE_IP, '<ip>')
    .replace(FAILURE_NUMBER_GROUP, '<n>')
    .replace(FAILURE_HOST, '<host>')
    .replace(FAILURE_DIGITS, '<n>')
    .replace(/\s+/gu, ' ')
    .trim()
    .slice(0, FAILURE_MESSAGE_MAX_CHARS);
}

/**
 * Поля события «детали из интернета не получены»: код ошибки (у доменной - её код, а не имя
 * класса), операция и имя класса. Сообщение - только у доменной ошибки и очищенное: в чужих
 * ошибках (сеть, разбор JSON, схема) бывает адрес, текст страницы или заявки.
 */
export function failureOf(operation: string, error: unknown): Record<string, string> {
  const message = messageAllowed(error) ? scrubFailureMessage(error.message) : '';
  return {
    code: codeOf(error),
    op: operation,
    errorName: error instanceof Error ? error.name : 'unexpected',
    ...(message === '' ? {} : { message }),
  };
}

/** Виды цитат о самом товаре: к ним применяется сверка материала с позицией заявки. */
const PRODUCT_QUOTE_KINDS: ReadonlySet<WebDetail['kind']> = new Set([
  'stock',
  'contract',
  'article',
  'product',
]);

/** Слова, которые только начинаются как материал: «деревня» - не дерево. */
const NOT_MATERIAL_WORDS = /^дерев(?:н|ен)/u;
/** Границы смысловых частей цитаты: запятая, точка с запятой, точка, двоеточие, скобка, тире. */
const QUOTE_CLAUSE = /[,;.:()–—]+/u;
/** Слов по обе стороны от слова товара, описывающих его («на пластиковые кружки»). */
const PRODUCT_WINDOW_WORDS = 3;

/** Слова, на которых описание товара обрывается: за ними идёт другая вещь или принадлежность. */
const WINDOW_STOPS: ReadonlySet<string> = new Set([
  'с', 'со', 'и', 'к', 'на', 'в', 'во', 'для', 'под',
]);
/** Основы упаковки, тары, принадлежностей и частей товара: их материал не материал товара. */
const PACKAGING_STEMS: readonly string[] = [
  'упаков', 'короб', 'тар', 'блистер', 'подложк', 'пакет', 'крышк', 'ручк', 'подставк',
  'футляр', 'чехл', 'пленк', 'плёнк', 'ложк', 'дозатор', 'ситечк', 'трубочк', 'соломин',
  'обод', 'накладк', 'основани', 'поднос', 'клип', 'наконечник', 'стержн', 'бокал',
];
/** Сколько слов подряд после товара описывают его («кружка из пластика», «кружка пластиковая»). */
const AFTER_WORDS = 3;
/** Сколько слов подряд перед товаром описывают его («керамических и пластиковых кружках»). */
const BEFORE_WORDS = 4;
/** Длина начала слова, по которой узнаётся то же уточнение позиции («логотипом»). */
const QUALIFIER_PREFIX = 6;

/** Окончания прилагательных: название товара - существительное, а не «керамические». */
const ADJECTIVE_ENDING = /(?:ый|ий|ой|ая|яя|ое|ее|ые|ие|ого|его|ых|их|ым|им|ую|юю)$/u;
/** Предлог или союз в названии позиции: после него идут уточнения, а не сам товар. */
const POSITION_TAIL = /\s(?:в|на|для|с|со|при|без|по|к|у|от|из)\s/u;

/**
 * Слова-существительные самого товара в позиции: до первого предлога, без названий материалов и
 * прилагательных («керамические кружки с логотипом» - «кружки»). Логотип и прочие уточнения
 * окон в цитате не создают. Ничего не нашлось - пусто (сверки материала нет).
 */
function productNounsOf(product: string): string[] {
  const lower = ` ${product.toLowerCase()} `;
  const cut = POSITION_TAIL.exec(lower);
  const head = (cut === null ? lower : lower.slice(0, cut.index)).trim();
  return head
    .split(/[^\p{L}\p{N}]+/u)
    .filter((word) => word !== '' && materialsOf(word).size === 0)
    .filter((word) => !ADJECTIVE_ENDING.test(word));
}

/** Слова позиции после предлога: уточнения («с логотипом»), которые в цитате не принадлежность. */
function positionQualifiers(product: string): string[] {
  const lower = ` ${product.toLowerCase()} `;
  const cut = POSITION_TAIL.exec(lower);
  const tail = cut === null ? '' : lower.slice(cut.index);
  return tail
    .split(/[^\p{L}\p{N}]+/u)
    .filter((word) => word.length >= QUALIFIER_PREFIX)
    .map((word) => word.slice(0, QUALIFIER_PREFIX));
}

const isPackagingWord = (word: string): boolean =>
  PACKAGING_STEMS.some((stem) => word.startsWith(stem));

/**
 * Слова цитаты, описывающие сам товар из заявки, только вплотную к его существительному:
 * прилагательные перед ним (в том числе через «и»: «керамических и пластиковых кружках»), сразу
 * после него («кружка пластиковая», «кружка из пластика») и после уточнения позиции («кружка с
 * логотипом пластиковая»). Описание обрывается на «с/со/и/к/на/в/для/под» и на словах упаковки и
 * принадлежностей («с пластиковой ложкой», «в пластиковой упаковке»): их материал не материал
 * товара. Само слово, совпавшее с существительным позиции, списком упаковки не отсекается.
 * Слова вроде «деревня» материалом не считаются. Товара в цитате нет - пустая строка.
 */
function productWindowOf(quote: string, product: string): string {
  const nouns = productNounsOf(product);
  const qualifiers = positionQualifiers(product);
  const picked: string[] = [];
  const own = (word: string): boolean => nouns.some((noun) => sharesProductWord(noun, word));
  for (const clause of quote.toLowerCase().split(QUOTE_CLAUSE)) {
    const words = clause.split(/\s+/u).filter((word) => word !== '');
    words.forEach((word, index) => {
      if (!own(word)) return;
      for (let back = index - 1; back >= Math.max(0, index - BEFORE_WORDS); back -= 1) {
        const item = words[back] ?? '';
        if (item === 'и') continue;
        if (WINDOW_STOPS.has(item) || isPackagingWord(item)) break;
        picked.push(item);
      }
      let next = index + 1;
      // Уточнение позиции («с логотипом») между товаром и материалом не обрывает описание.
      const prep = words[next] ?? '';
      const qualifier = (words[next + 1] ?? '').slice(0, QUALIFIER_PREFIX);
      if ((prep === 'с' || prep === 'со') && qualifiers.includes(qualifier)) next += 2;
      for (const item of words.slice(next, next + AFTER_WORDS)) {
        if (WINDOW_STOPS.has(item) || isPackagingWord(item)) break;
        picked.push(item);
      }
    });
  }
  return picked.filter((word) => !NOT_MATERIAL_WORDS.test(word)).join(' ');
}

/**
 * Цитаты о товаре без тех, где товар из заявки назван другим материалом («керамические
 * кружки», а цитата «Кружка пластиковая 300 мл» или «…нанесения логотипа на пластиковые
 * кружки»). Материал берётся у слова товара и трёх соседних слов, где бы оно ни стояло;
 * упаковка («коробка из дерева»), адрес, хвост после запятой и слова вроде «деревня» не в счёт.
 * Несколько материалов, позиция без материала и условия заказа остаются: при сомнении показываем.
 */
export function sameMaterialDetails(
  details: readonly WebDetail[],
  products: readonly string[],
): WebDetail[] {
  if (products.length === 0) return [...details];
  return details.filter((detail) => {
    if (!PRODUCT_QUOTE_KINDS.has(detail.kind)) return true;
    // Цитата без слова товара (упаковка, общая фраза) про другой товар: материал не сверяется.
    return !products.every((product) => {
      const window = productWindowOf(detail.quote, product);
      return window !== '' && otherMaterial(product, window);
    });
  });
}

/** Поставщик, которому не хватает сведений. */
interface Target {
  entry: ShortlistEntry;
  needs: readonly Need[];
  /** Ищутся ссылки на карточки артикулов на сайте из карточки (patch-145 п.7). */
  links: boolean;
  /** Проверяется остаток артикулов на сайте, в том числе названный прайсом. */
  stock: boolean;
  /** Нет ни цены, ни ссылки: на сайте поставщика ищется карточка товара под позицию. */
  product: boolean;
}

/**
 * Нужна ли строке карточка товара с сайта: у неё нет цены и ссылки на товар, и она не только
 * про нанесение (это услуга, а не товар).
 */
function productWanted(entry: ShortlistEntry, wanted: OfferingRequest): boolean {
  const kinds = entry.kinds ?? [];
  return (
    wanted.products.length > 0 &&
    !(kinds.length === 1 && kinds[0] === 'branding') &&
    (entry.prices ?? []).length === 0 &&
    webPricesOf(entry).length === 0 &&
    !(entry.articles ?? []).some((article) => article.link !== undefined) &&
    // Уже найденная карточка повторно не ищется (файл карточек дозаполняет тот же список).
    !(entry.webDetails ?? []).some((detail) => detail.kind === 'product')
  );
}

/**
 * Цены сайта, равные минимальной сумме из условия «мин. заказ» той же карточки, снимаются:
 * строка остаётся в списке без цены (пакет 224).
 */
export function withoutMinOrderWebPrices(entry: ShortlistEntry): ShortlistEntry {
  const terms = (entry.webDetails ?? [])
    .filter((detail) => detail.kind === 'minOrder')
    .map((detail) => detail.quote);
  if (terms.length === 0) return entry;
  const all = webPricesOf(entry);
  const kept = withoutMinOrderPrices(all, terms);
  if (kept.length === all.length) return entry;
  const { webPrice: _single, webPrices: _many, webPriceLead, ...rest } = entry;
  return kept.length === 0
    ? rest
    : { ...rest, webPrices: kept, ...(webPriceLead === undefined ? {} : { webPriceLead }) };
}

/**
 * Условия сайта строками показа: доставка, оплата, минимальный заказ. Когда в карточке есть свой
 * срок, срок сайта кладётся рядом (карточка не меняется).
 */
function termDetails(
  site: LeadSiteResult,
  entry: ShortlistEntry,
  checkedAt: string,
): WebDetail[] {
  const terms = (site.terms ?? [])
    .filter((term) => term.url.length <= WEB_DETAIL_URL_MAX_CHARS)
    .map(({ kind, quote, url }): WebDetail => ({ kind, quote, url, checkedAt }));
  if (entry.leadTime === undefined) return terms;
  return [...leadDetailsOf(site, [], checkedAt, false).slice(0, 1), ...terms];
}

/** Найденные ссылки: по номеру артикула в строке; нет номера - ссылка не найдена. */
type ArticleLinks = ReadonlyMap<number, string>;

/** Номер артикула короче - это слово или размер, а не номер товара: на странице не ищется. */
const SKU_MIN_CHARS = 3;
const HAS_DIGIT = /\p{N}/u;

/**
 * Номер артикула как отдельное слово (без учёта регистра): «KR-101» не находится внутри
 * «KR-1010». Номер без цифры («CLASSIC») - обычное слово текста, им страница не опознаётся.
 */
function skuPattern(sku: string | undefined): RegExp | undefined {
  const text = (sku ?? '').trim();
  if (Array.from(text).length < SKU_MIN_CHARS || !HAS_DIGIT.test(text)) return undefined;
  const escaped = text.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
  return new RegExp(`(?<![\\p{L}\\p{N}])${escaped}(?![\\p{L}\\p{N}])`, 'iu');
}

/** Путь и запрос адреса в читаемом виде: номер в адресе бывает в процентной записи. */
function decodedPath(url: URL): string {
  const raw = `${url.pathname}${url.search}`;
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

/**
 * Нужна ли строке ссылка с сайта: готовая продукция, у сайта из карточки годный домен и есть
 * артикул с номером и без ссылки. Ссылка из прайса - первый источник, её проверка не заменяет.
 */
function linksWanted(entry: ShortlistEntry): boolean {
  if (entry.kinds?.includes('stock') !== true) return false;
  if (articleSiteDomain(entry.website) === '') return false;
  return (entry.articles ?? []).some(
    (article) => article.link === undefined && skuPattern(article.sku) !== undefined,
  );
}

/**
 * Ссылки на карточки артикулов среди прочитанных страниц сайта поставщика (второй источник,
 * patch-145 п.7). Страница - карточка артикула, если она на домене сайта из карточки, это не
 * главная, а номер артикула стоит в её адресе либо в тексте, и в тексте нет номеров других
 * артикулов строки (страница с несколькими номерами - список каталога, а не карточка). Номер в
 * адресе важнее текста; из равных берётся первая прочитанная страница. Названию товара без номера
 * не верим: одинаковые названия у разных товаров обычны.
 */
export function articleLinksFrom(
  pages: readonly Pick<WebPage, 'url' | 'text'>[],
  articles: readonly MarketPriceSample[],
  website: string | undefined,
): Map<number, string> {
  const found = new Map<number, string>();
  for (const [index, card] of articleCardPages(pages, articles, website, false)) {
    if (articles[index]?.link === undefined) found.set(index, card.link);
  }
  return found;
}

/** Страница-карточка артикула: адрес на сайте из карточки и прочитанный текст. */
interface ArticleCard {
  link: string;
  text: string;
}

/** Код вида «VZ-2040»: буквы, необязательный дефис и цифры (номер артикула в тексте). */
const CODE = /(?<![\p{L}\p{N}])(\p{L}{1,5})-?(\d{2,}[\p{L}\p{N}-]*)(?![\p{L}\p{N}])/gu;

/**
 * В тексте есть другие номера той же серии («VZ-2040» рядом с «VZ-1025»): это список каталога,
 * а не карточка. Номер без буквенной серии так не проверить - тогда текст карточкой не служит.
 */
function listsOtherCodes(text: string, sku: string): boolean {
  const own = sku.trim().toLowerCase().replace('-', '');
  const series = /^\p{L}+/u.exec(own)?.[0];
  if (series === undefined) return true;
  return [...text.matchAll(CODE)].some(
    (match) =>
      (match[1] ?? '').toLowerCase() === series &&
      `${match[1] ?? ''}${match[2] ?? ''}`.toLowerCase() !== own,
  );
}

/**
 * Карточки артикулов среди прочитанных страниц (правило `articleLinksFrom`). Артикул со ссылкой
 * из прайса (patch-163) узнаёт свою карточку и по этой ссылке: номера на ней может не быть.
 * `strict` - для описания с карточки (patch-163): номер только в тексте годится, если в нём нет
 * других номеров той же серии; иначе описание соседа из списка каталога ушло бы этому артикулу.
 */
function articleCardPages(
  pages: readonly Pick<WebPage, 'url' | 'text'>[],
  articles: readonly MarketPriceSample[],
  website: string | undefined,
  strict: boolean,
): Map<number, ArticleCard> {
  const cards = pages.flatMap((page) => {
    const link = articleLinkOnSite(page.url, website);
    if (link === undefined) return [];
    const url = new URL(link);
    if (url.pathname === '/' && url.search === '') return [];
    return [{ link, path: decodedPath(url), text: page.text }];
  });
  const patterns = articles.map((article) => skuPattern(article.sku));
  const skuOf = (index: number): string => (articles[index]?.sku ?? '').trim().toLowerCase();
  const found = new Map<number, ArticleCard>();
  articles.forEach((article, index) => {
    const own = articleLinkOnSite(article.link ?? '', website);
    const byLink = own === undefined ? undefined : cards.find((card) => card.link === own);
    const pattern = patterns[index];
    if (pattern === undefined) {
      if (byLink !== undefined) found.set(index, byLink);
      return;
    }
    const others = patterns.filter(
      (other, at): other is RegExp => other !== undefined && skuOf(at) !== skuOf(index),
    );
    const inPath = cards.find((card) => pattern.test(card.path));
    const inText = cards.find(
      (card) =>
        pattern.test(card.text) &&
        !others.some((other) => other.test(card.text)) &&
        (!strict || !listsOtherCodes(card.text, article.sku ?? '')),
    );
    const card = byLink ?? inPath ?? inText;
    if (card !== undefined) found.set(index, card);
  });
  return found;
}

/**
 * Артикулы строки с найденными ссылками. Ссылку из прайса проверка не меняет: `articleLinksFrom`
 * ищет только для артикулов без неё.
 */
function withArticleLinks(entry: ShortlistEntry, links: ArticleLinks | undefined): ShortlistEntry {
  if (links === undefined || links.size === 0 || entry.articles === undefined) return entry;
  const articles = entry.articles.map((article, index) => {
    const link = links.get(index);
    return link === undefined ? article : { ...article, link };
  });
  return { ...entry, articles };
}

/** Остатки сайта по номеру артикула в строке; `null` - смотрели, остатка нет. */
type ArticleStock = ReadonlyMap<number, SiteStock | null>;

/** Слова об остатке, рядом с которыми стоит число. */
const STOCK_WORDS = String.raw`(?:остат(?:ок|ки)|наличи[еи]|на складе|доступно)`;
/** Число рядом со словом об остатке, до или после него. */
const STOCK_NUMBER = new RegExp(
  String.raw`(?<!\p{L})${STOCK_WORDS}[^\d\n]{0,25}\d` +
    String.raw`|\d[\d  ]*(?:шт\.?|штук|ед\.?)?\s*(?:на складе|в наличии|доступно)`,
  'iu',
);
/** Отметка наличия без числа: только вся строка целиком, иначе это рассказ о магазине. */
const STOCK_STATUS = new RegExp(
  '^(?:товар )?(?:нет в наличии|нет на складе|есть в наличии|есть на складе|в наличии|' +
    'на складе|под заказ)[.!]?$',
  'iu',
);
/** Не остаток этого товара: ассортимент, адрес склада, сроки. */
const STOCK_NOISE = new RegExp(
  String.raw`наименован|товаров|позици|ассортимент|артикулов|моделей|видов|склад\p{L}* в |` +
    String.raw`ул\.|тел\.|дн(?:я|ей)|год`,
  'iu',
);

/** Дословная строка карточки об остатке: сначала с числом, иначе отметка наличия. */
export function siteStockLine(text: string): string | undefined {
  const lines = quotableLines(text).filter(
    (line) => line.length <= WEB_DETAIL_MAX_CHARS && !STOCK_NOISE.test(line),
  );
  return (
    lines.find((line) => STOCK_NUMBER.test(line)) ?? lines.find((line) => STOCK_STATUS.test(line))
  );
}

/**
 * Нужна ли проверка остатка: готовая продукция, годный сайт из карточки и артикул, чью карточку
 * можно опознать (номер или ссылка прайса): без них остаток сайта не к чему отнести. Остаток
 * прайса проверку не отменяет (решение владельца 14.12): показываются оба.
 */
function stockWanted(entry: ShortlistEntry): boolean {
  return (
    entry.kinds?.includes('stock') === true &&
    articleSiteDomain(entry.website) !== '' &&
    (entry.articles ?? []).some(
      (article) => article.link !== undefined || skuPattern(article.sku) !== undefined,
    )
  );
}

/**
 * Карточки артикулов по ссылкам прайса, которых нет среди прочитанного: не больше
 * `WEB_DETAILS_PER_KIND` и в остатке предела времени поставщика. Сбой - карточки нет.
 */
async function readLinkedCards(
  run: Run,
  entry: ShortlistEntry,
  pages: readonly Pick<WebPage, 'url' | 'text'>[],
  budgetMs: number,
  onLimited: () => void,
): Promise<Pick<WebPage, 'url' | 'text'>[]> {
  const { deps, context } = run;
  const read = new Set(pages.map((page) => articleLinkOnSite(page.url, entry.website)));
  const urls = (entry.articles ?? [])
    .flatMap((article) => {
      const link = articleLinkOnSite(article.link ?? '', entry.website);
      return link === undefined || read.has(link) ? [] : [link];
    })
    .slice(0, WEB_DETAILS_PER_KIND);
  if (urls.length === 0 || budgetMs <= 0) return [];
  const reads = new AbortController();
  const timeout = setTimeout(() => reads.abort(new Error(SITE_READS_DONE)), budgetMs);
  const found: Pick<WebPage, 'url' | 'text'>[] = [];
  try {
    const host = cancelAwareHost(deps, reads.signal);
    const limited = { ...host, webUrlReadLimiter: run.cardReads };
    for (const url of new Set(urls)) {
      if (reads.signal.aborted) break;
      const outcome = await runAuditedWebUrlRead(limited, context, url);
      if (outcome.failureCode === WEB_FETCH_RATE_LIMITED) onLimited();
      found.push(...outcome.pages);
    }
  } catch (error) {
    if (context.signal?.aborted === true) throw error;
    deps.log?.('shortlist_web_details_failed', failureOf('site_cards', error));
  } finally {
    clearTimeout(timeout);
  }
  return found;
}

/**
 * Остаток артикулов по их карточкам. «Не найдено» (`null`) пишется, если прочитана карточка без
 * остатка, либо сайт прочитан без отказа по пределу (`checked`) и непрочитанной карточки по
 * ссылке прайса нет. Артикул без номера и ссылки не отмечается: его карточку не опознать.
 */
export function siteStockOf(
  pages: readonly Pick<WebPage, 'url' | 'text'>[],
  entry: Pick<ShortlistEntry, 'articles' | 'website'>,
  checked: boolean,
  checkedAt: string,
): Map<number, SiteStock | null> {
  const articles = entry.articles ?? [];
  const cards = articleCardPages(pages, articles, entry.website, true);
  const stock = new Map<number, SiteStock | null>();
  articles.forEach((article, index) => {
    const card = cards.get(index);
    const quote = card === undefined ? undefined : siteStockLine(card.text);
    if (card !== undefined && quote !== undefined) {
      stock.set(index, { quote, url: card.link, checkedAt });
      return;
    }
    const linked = articleLinkOnSite(article.link ?? '', entry.website) !== undefined;
    const sought = !linked && skuPattern(article.sku) !== undefined;
    if (card !== undefined || (checked && sought)) stock.set(index, null);
  });
  return stock;
}

/** Артикулы строки с остатком сайта; остаток прайса не меняется. */
function withSiteStock(entry: ShortlistEntry, stock: ArticleStock | undefined): ShortlistEntry {
  if (stock === undefined || stock.size === 0 || entry.articles === undefined) return entry;
  const articles = entry.articles.map((article, index) => {
    const found = stock.get(index);
    return found === undefined ? article : { ...article, siteStock: found };
  });
  return { ...entry, articles };
}

/** Счётчик на ход. Списывается до работы: параллельные вызовы вместе предел не превысят. */
class TurnAllowance {
  private readonly used = new Map<string, number>();

  constructor(private readonly max: number) {}

  take(context: ToolContext, wanted: number): number {
    const used = this.used.get(this.keyOf(context)) ?? 0;
    const granted = Math.max(0, Math.min(wanted, this.max - used));
    this.put(context, used + granted);
    return granted;
  }

  giveBack(context: ToolContext, unused: number): void {
    this.put(context, Math.max(0, (this.used.get(this.keyOf(context)) ?? 0) - unused));
  }

  private keyOf(context: ToolContext): string {
    return JSON.stringify([context.threadId, context.turnNumber]);
  }

  private put(context: ToolContext, value: number): void {
    const key = this.keyOf(context);
    this.used.delete(key);
    this.used.set(key, value);
    const [oldest] = this.used.keys();
    if (this.used.size > TURNS_REMEMBERED && oldest !== undefined) this.used.delete(oldest);
  }
}

/** Каких сведений нет ни в одном предложении карточки этого вида. */
function missingOfferingAspects(
  offerings: readonly ShortlistOffering[],
  kind: ShortlistOffering['kind'],
): QuoteAspect[] {
  const own = offerings.filter((offering) => offering.kind === kind);
  const fields = [
    ['price', 'prices'],
    ['terms', 'terms'],
    ['description', 'description'],
  ] as const;
  return fields.flatMap(([aspect, field]) =>
    own.some((offering) => offering[field] !== undefined) ? [] : [aspect],
  );
}

/** Каких сведений об артикулах нет: без артикулов - никаких, иначе остаток и описание. */
function missingStockAspects(entry: ShortlistEntry): QuoteAspect[] {
  const articles = entry.articles ?? [];
  if (articles.length === 0) return ['price', 'quantity', 'description'];
  return [
    ...(articles.some((article) => article.stockQuantity === undefined)
      ? (['quantity'] as const)
      : []),
    ...(articles.some((article) => article.description !== undefined)
      ? []
      : (['description'] as const)),
  ];
}

/** Чего не хватает в строке по п.9. Вид не указан - ищется только срок: вид не угадывается. */
function needsOf(entry: ShortlistEntry, wanted: OfferingRequest): Need[] {
  const kinds = entry.kinds ?? [];
  const products = wanted.products.map((name): QuoteSubject => ({ kind: 'product', name }));
  const ids = technologiesOf(wanted.technology);
  const technology: QuoteSubject[] =
    ids.size > 0 && kinds.includes('branding') ? [{ kind: 'technology', ids }] : [];
  const needs: Need[] = [
    {
      kind: 'leadTime',
      aspects: entry.leadTime === undefined ? ['leadTime'] : [],
      // Нанесение - отдельная услуга: её срок о сроке товара не говорит, и наоборот.
      subjects: kinds.length === 1 && kinds[0] === 'branding' ? technology : products,
    },
    {
      kind: 'stock',
      aspects: kinds.includes('stock') ? missingStockAspects(entry) : [],
      subjects: products,
    },
    {
      kind: 'contract',
      aspects: kinds.includes('contract')
        ? missingOfferingAspects(entry.offerings ?? [], 'contract')
        : [],
      subjects: products,
    },
    {
      kind: 'branding',
      aspects: missingOfferingAspects(entry.offerings ?? [], 'branding'),
      subjects: technology,
    },
  ];
  return [
    ...needs.filter((need) => need.aspects.length > 0 && need.subjects.length > 0),
    ...articleNeeds(entry),
  ];
}

/**
 * Краткие описания артикулов, которых нет в прайсе (patch-160): по одной цитате на артикул, не
 * больше `WEB_DETAILS_PER_KIND` артикулов строки. Сначала карточка артикула на сайте (по номеру
 * или ссылке из прайса, patch-163), иначе предложение, где названо название товара из прайса.
 * Ищется только на сайте самого поставщика (см. `checkSupplier`).
 */
function articleNeeds(entry: ShortlistEntry): Need[] {
  if (entry.kinds?.includes('stock') !== true) return [];
  const wanted = (entry.articles ?? []).flatMap((article, index) => {
    if (article.description !== undefined) return [];
    const findable =
      article.offer !== undefined ||
      article.link !== undefined ||
      skuPattern(article.sku) !== undefined;
    return findable ? [{ article, index }] : [];
  });
  return wanted.slice(0, WEB_DETAILS_PER_KIND).map(({ article, index }) => ({
    kind: 'article',
    aspects: ['summary'],
    subjects: article.offer === undefined ? [] : [{ kind: 'product', name: article.offer }],
    article: index,
  }));
}

/**
 * Описания артикулов с их карточек (patch-163): первое предложение со свойствами товара. Без
 * требования названия в том же предложении - его на карточке ставит заголовок.
 */
function cardDetails(
  pages: readonly Pick<WebPage, 'url' | 'text'>[],
  entry: ShortlistEntry,
  needs: readonly Need[],
  checkedAt: string,
): { details: WebDetail[]; done: ReadonlySet<Need> } {
  const cards = articleCardPages(pages, entry.articles ?? [], entry.website, true);
  const details: WebDetail[] = [];
  const done = new Set<Need>();
  for (const need of needs) {
    const card = need.article === undefined ? undefined : cards.get(need.article);
    if (need.kind !== 'article' || card === undefined) continue;
    const taken = details.map((detail) => detail.quote);
    const quote = cardSummary(quotableLines(card.text), taken);
    if (quote === undefined) continue;
    details.push({ kind: 'article', quote, url: card.link, checkedAt });
    done.add(need);
  }
  return { details, done };
}

/** Хост сайта, который годится как сайт поставщика; иначе пусто. */
function supplierHost(deps: OrderCalcDeps, raw: string | undefined): string {
  const host = siteHostOf(siteUrlVariants(raw ?? '')[0] ?? '');
  if (host === '' || isMarketplaceSite(host) || isPortalHost(host)) return '';
  const domain = registrableDomain(host);
  return domain === '' || industryDomainsOf(deps).includes(domain) ? '' : host;
}

/**
 * Хост собственного сайта поставщика: из карточки, иначе адрес веб-кандидата. Сайт, найденный
 * обогащением, берётся только при совпадении ИНН: по одному названию это может быть чужой сайт.
 */
function ownHostOf(deps: OrderCalcDeps, entry: ShortlistEntry): string {
  const reference = entry.references.find((item) => /^https?:\/\//iu.test(item));
  if (entry.siteCheck?.status === 'broken') return supplierHost(deps, reference);
  const found = entry.webEnrichment;
  const raw = entry.website ?? reference ?? (found?.match === 'inn' ? found.site : undefined);
  return supplierHost(deps, raw);
}

/**
 * Предметы для сайта самого поставщика (patch-160): после полного названия позиции - её главное
 * слово. Полное название («Ежедневник датированный 2027 А5 с логотипом») целиком на сайте
 * производителя почти не встречается, и на бою находилось 0 цитат. На чужих сайтах главного
 * слова мало: там остаётся полное название.
 */
function withHeadNames(needs: readonly Need[]): Need[] {
  return needs.map((need) => {
    // Описание артикула - только о нём самом: по главному слову нашлось бы описание соседа.
    if (need.kind === 'article') return need;
    const names = new Set(
      need.subjects.flatMap((subject) =>
        subject.kind === 'product' ? [productHeadName(subject.name) ?? ''] : [],
      ),
    );
    names.delete('');
    const heads = [...names].map((name): QuoteSubject => ({ kind: 'product', name }));
    return heads.length === 0 ? need : { ...need, subjects: [...need.subjects, ...heads] };
  });
}

/** Цитаты о недостающем с одной страницы; найденное раньше не повторяется. */
function detailsFrom(
  page: Pick<WebPage, 'url' | 'text'>,
  needs: readonly Need[],
  known: readonly WebDetail[],
  checkedAt: string,
  options: Pick<QuoteOptions, 'joinLines' | 'company' | 'generalTerms'>,
): WebDetail[] {
  if (page.url.length > WEB_DETAIL_URL_MAX_CHARS) return [];
  const lines = quotableLines(page.text);
  return needs.flatMap(({ kind, subjects, aspects }) => {
    const own = known.filter((detail) => detail.kind === kind);
    const quotes = findQuotes(lines, subjects, aspects, {
      ...options,
      limit: WEB_DETAILS_PER_KIND - own.length,
    });
    return quotes
      .filter((quote) => !own.some((detail) => detail.quote === quote))
      .map((quote): WebDetail => ({ kind, quote, url: page.url, checkedAt }));
  });
}

/** ИНН карточек базы: по ним отраслевой сайт привязывается к поставщику. Сбой - ИНН нет. */
async function innsOf(
  deps: OrderCalcDeps,
  targets: readonly Target[],
): Promise<ReadonlyMap<string, string>> {
  const ids = targets
    .map(({ entry }) => entry.supplierId)
    .filter((id) => !id.startsWith(EXTERNAL_SUPPLIER_PREFIX));
  if (ids.length === 0) return new Map();
  try {
    const cards = await deps.suppliers.getCards(ids);
    return new Map(cards.flatMap((card) => (card.inn === undefined ? [] : [[card.id, card.inn]])));
  } catch (error) {
    deps.log?.('shortlist_web_details_failed', failureOf('inns', error));
    return new Map();
  }
}

/** Общее для проверки всех поставщиков одного показа. */
interface Run {
  deps: OrderCalcDeps;
  context: ToolContext;
  siteScheme: SupplierDigestScheme | undefined;
  wanted: OfferingRequest;
  industry: IndustrySitesSettings | undefined;
  budget: IndustryBudget;
  /** Свой счётчик страниц других сайтов: остальные чтения хода его не расходуют. */
  pageReads: WebSearchLimiter | undefined;
  inns: ReadonlyMap<string, string>;
  leadCache: LeadSiteCache;
  sitemapReader: WebPageReader | undefined;
  /** Платные поиски по домену за карточкой товара и разделами условий: не больше за ход. */
  siteSearches: { left: number };
  /** Свой счётчик чтений карточек артикулов ради остатка. */
  cardReads: WebSearchLimiter;
}

/** Что известно о сайте поставщика после чтения. */
interface OwnSite {
  /** Адрес, с которого начинается чтение схемой: страница выдачи на этом сайте или главная. */
  hitUrl: string;
  onLimited: () => void;
  /** Сайт отдал заглушку вместо страниц (patch-147). */
  onBlocked: (block: SiteBlock) => void;
  /** Сколько ещё можно читать сайт, мс: чтение срока (177) идёт из того же предела. */
  budgetMs: number;
}

/**
 * Страницы собственного сайта. Сбой чтения - страниц нет; отказ по лимиту отмечается. Заглушка
 * защиты от роботов на всех прочитанных страницах (patch-147) - страниц нет, строка отмечается:
 * цитат из заглушки не бывает, а сотрудник должен знать, что смотреть сайт надо самому.
 */
async function readOwnPages(run: Run, host: string, own: OwnSite): Promise<WebPage[]> {
  const { deps, context } = run;
  if (run.siteScheme !== undefined) return readOwnPagesBy(run.siteScheme, run, own);
  try {
    const outcome = await runAuditedWebPageRead(deps, context, host, {
      catalog: { words: run.wanted.products },
    });
    if (outcome.failureCode === WEB_FETCH_RATE_LIMITED) own.onLimited();
    const domain = registrableDomain(host);
    // Сайт переехал на чужой домен: чей он теперь, неизвестно.
    const pages = outcome.pages.filter((page) => registrableDomain(page.url) === domain);
    const block = siteBlockOfPages(pages);
    if (block === undefined) return pages;
    own.onBlocked(block);
    return [];
  } catch (error) {
    if (context.signal?.aborted === true) throw error;
    deps.log?.('shortlist_web_details_failed', failureOf('site_page', error));
    return [];
  }
}

/**
 * Страницы собственного сайта схемой v2 (patch-147): лучшие куски выбранных страниц, из них код
 * берёт цитаты, как из страниц платформы. Чтения кончаются через `SHORTLIST_SITE_READ_BUDGET_MS`
 * (что успело - остаётся), оборванное пределом чтение - не сбой сайта. Лимит чтений хода схема
 * не тратит (как у сводки, решение владельца 28.10). Заглушка - строка отмечается, страниц нет.
 */
async function readOwnPagesBy(
  scheme: SupplierDigestScheme,
  run: Run,
  own: OwnSite,
): Promise<WebPage[]> {
  const { deps, context } = run;
  const reads = new AbortController();
  const timeout = setTimeout(() => reads.abort(new Error(SITE_READS_DONE)), own.budgetMs);
  let block: SiteBlock | undefined;
  try {
    const pages = await scheme.readPages(cancelAwareHost(deps, reads.signal), context, {
      hitUrl: own.hitUrl,
      query: run.wanted.products.join(' '),
      readSignal: reads.signal,
      onBlocked: (found) => {
        block = found;
      },
    });
    if (block !== undefined) own.onBlocked(block);
    // Чужой сайт схема не читает (`sameSite`): страницы - сайта строки.
    return pages;
  } catch (error) {
    if (context.signal?.aborted === true) throw error;
    deps.log?.('shortlist_web_details_failed', failureOf('site_scheme', error));
    return [];
  } finally {
    clearTimeout(timeout);
  }
}

/** Адрес начала чтения схемой: ссылка строки на том же сайте (страница выдачи) или главная. */
function hitUrlOf(entry: ShortlistEntry, host: string): string {
  const domain = registrableDomain(host);
  const reference = entry.references.find(
    (item) => /^https?:\/\//iu.test(item) && registrableDomain(item) === domain,
  );
  return reference ?? `https://${host}/`;
}

/** Адреса карточек товара строки на сайте поставщика: выдача и ссылки артикулов. */
function cardUrlsOf(entry: ShortlistEntry, host: string): string[] {
  const domain = registrableDomain(host);
  const urls = [...entry.references, ...(entry.articles ?? []).map((item) => item.link ?? '')];
  return urls.filter((url) => /^https?:\/\//iu.test(url) && registrableDomain(url) === domain);
}

/**
 * Срок с сайта поставщика (177) в пределах `LEAD_SITE_READ_BUDGET_MS`. Конец предела - не сбой:
 * исход «не проверено». Отмена хода пробрасывается.
 */
async function readLead(run: Run, host: string, entry: ShortlistEntry): Promise<LeadSiteResult> {
  const { deps, context } = run;
  const cardUrls = cardUrlsOf(entry, host);
  const key = JSON.stringify([host, cardUrls]);
  const now = deps.clock.now().getTime();
  const cached = run.leadCache.get(key, now);
  if (cached !== undefined) return cached;
  const reads = new AbortController();
  const timeout = setTimeout(
    () => reads.abort(new Error(SITE_READS_DONE)),
    LEAD_SITE_READ_BUDGET_MS,
  );
  const signal =
    context.signal === undefined ? reads.signal : AbortSignal.any([context.signal, reads.signal]);
  try {
    const result = await readLeadTimeSite(
      cancelAwareHost(deps, reads.signal),
      { ...context, signal },
      { host, cardUrls, limit: WEB_DETAILS_PER_KIND },
    );
    run.leadCache.put(key, result, now);
    return result;
  } catch (error) {
    if (context.signal?.aborted === true) throw error;
    deps.log?.('shortlist_web_details_failed', failureOf('lead_site', error));
    return { status: 'limited', found: [], pages: 0 };
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Исход, после которого читается второй вид адреса: сайт не открылся вовсе (связь, сертификат,
 * домен). Ответ без нужного, заглушка защиты и сбой по времени - это ответ сайта, повтор не нужен.
 */
const WWW_RETRY_STATUSES: ReadonlySet<LeadSiteStatus> = new Set(['broken']);

/**
 * Читает сайт поставщика; не открылся (сертификат, соединение) - пробует тот же сайт с «www.»
 * или без. Возвращает хост, который открылся, чтобы дальнейшие чтения шли на него же.
 */
async function readLeadEitherHost(
  run: Run,
  host: string,
  entry: ShortlistEntry,
): Promise<{ host: string; site: LeadSiteResult }> {
  const first = await readLead(run, host, entry);
  if (!WWW_RETRY_STATUSES.has(first.status) || run.context.signal?.aborted === true) {
    return { host, site: first };
  }
  const other = otherWwwHost(host);
  const second = await readLead(run, other, entry);
  if (second.status === 'read') {
    run.deps.log?.('shortlist_site_host_swapped', { from: host, to: other });
    return { host: other, site: second };
  }
  return { host, site: first };
}

/** Цитата срока с видом, регионом и условием. */
function leadDetail({ finding, url }: LeadOnPage, checkedAt: string): WebDetail {
  const { stage, negotiable, region, condition } = finding;
  return {
    kind: 'leadTime',
    quote: finding.quote,
    url,
    checkedAt,
    lead: {
      stage,
      ...(negotiable ? { negotiable } : {}),
      ...(region === undefined ? {} : { region }),
      ...(condition === undefined ? {} : { condition }),
    },
  };
}

/**
 * Сроки сайта поставщика: прочитанные кодом разделы (177), иначе те же правила по страницам
 * схемы или платформы. Цитата больше не требует названия товара в той же фразе: срок на сайте
 * поставщика - его общий срок (на бою «изготовим от 3 дней» на главной давал «нет данных»).
 */
function leadDetailsOf(
  lead: LeadSiteResult | undefined,
  pages: readonly Pick<WebPage, 'url' | 'text' | 'title' | 'html'>[],
  checkedAt: string,
  serviceOnly: boolean,
): WebDetail[] {
  const fits = (item: LeadOnPage): boolean =>
    item.url.length <= WEB_DETAIL_URL_MAX_CHARS &&
    (!serviceOnly || item.finding.stage === 'production' || item.finding.stage === 'supply');
  const own = (lead?.found ?? []).filter(fits);
  if (own.length > 0) return own.map((item) => leadDetail(item, checkedAt));
  const found = pages
    .flatMap((page) =>
      leadFindingsOf(leadLinesOf(page)).map((finding) => ({ finding, url: page.url })),
    )
    .filter(fits);
  return pickLeadFindings(
    found.map((item) => item.finding),
    WEB_DETAILS_PER_KIND,
  ).flatMap((finding) =>
    found
      .filter((item) => item.finding === finding)
      .slice(0, 1)
      .map((item) => leadDetail(item, checkedAt)),
  );
}

/** Отмена хода: функция, а не прямое чтение, чтобы проверка после await не сужала тип. */
function isAborted(context: ToolContext): boolean {
  return context.signal?.aborted === true;
}

/** Адреса из поиска по домену; лимит исчерпан - поиски хода кончаются, сбой - пусто. */
async function searchOnSite(
  run: Run,
  context: ToolContext,
  query: string,
  domain: string,
  onLimited: () => void,
): Promise<string[]> {
  const { deps, siteSearches } = run;
  // Время хода вышло: новый платный поиск не начинаем (ответ сайта мог прийти после срока).
  if (isAborted(context)) return [];
  if (siteSearches.left <= 0) {
    onLimited();
    return [];
  }
  // Списывается до await: параллельные поставщики не превысят предел хода.
  siteSearches.left -= 1;
  try {
    // Платформа принимает только `site:<домен> <слова>`: префикс строит код, а не вызывающий.
    const scoped = query.startsWith(`site:${domain} `) ? query : `site:${domain} ${query}`;
    const { hits } = await runTurnWebSearch(deps, context, scoped, {
      limit: SITE_SEARCH_HITS,
      siteDomain: domain,
    });
    return hits.map((hit) => hit.url);
  } catch (error) {
    if (isAborted(context)) throw error;
    if (isWebSearchLimited(error)) {
      siteSearches.left = 0;
      onLimited();
    }
    deps.log?.('shortlist_web_details_failed', failureOf('site_search', error));
    return [];
  }
}

/** Что нашлось на сайте под позицию: цитаты карточки товара и разделов условий. */
interface SiteFinds {
  product: WebDetail[];
  terms: WebDetail[];
}

/**
 * Карточка товара и, если чтение разделов не дало доставки и оплаты, сами эти разделы - по
 * картам сайта, иначе поиском по домену. Всё в момент запроса, в пределах своего времени.
 */
async function findOnSite(
  run: Run,
  host: string,
  { entry, product: wantsProduct }: Target,
  lead: LeadSiteResult,
  checkedAt: string,
  onLimited: () => void,
): Promise<SiteFinds> {
  const { deps, context } = run;
  const finds: SiteFinds = { product: [], terms: [] };
  const wantsTerms = !(lead.terms ?? []).some((term) => term.kind !== 'minOrder');
  if (!wantsProduct && !wantsTerms) return finds;
  const reads = new AbortController();
  const timeout = setTimeout(
    () => reads.abort(new Error(SITE_READS_DONE)),
    PRODUCT_SITE_BUDGET_MS,
  );
  const signal =
    context.signal === undefined ? reads.signal : AbortSignal.any([context.signal, reads.signal]);
  const bounded: ToolContext = { ...context, signal };
  const site = new ProductSite({
    host: cancelAwareHost(deps, reads.signal),
    sitemapReader: run.sitemapReader,
    search: (query, domain) => searchOnSite(run, bounded, query, domain, onLimited),
    context: bounded,
    siteHost: host,
  });
  try {
    if (wantsProduct) {
      for (const name of run.wanted.products.slice(0, PRODUCT_POSITIONS_MAX)) {
        const found = await site.product(name, run.wanted.technology);
        if (found === undefined) continue;
        const { url, lead: term } = found;
        if (url.length > WEB_DETAIL_URL_MAX_CHARS) continue;
        const quote = productSummary(found).slice(0, WEB_DETAIL_MAX_CHARS);
        finds.product.push({ kind: 'product', quote, url, checkedAt });
        if (term !== undefined) {
          finds.product.push(leadDetail({ finding: term, url }, checkedAt));
        }
        break;
      }
    }
    if (wantsTerms) {
      const found = termsFound(await site.termsPages());
      const listed = termDetails(
        { status: 'read', found: [], pages: 0, terms: found.terms },
        entry,
        checkedAt,
      );
      finds.terms.push(...listed);
      if (found.lead !== undefined && lead.found.length === 0) {
        finds.terms.push(leadDetail(found.lead, checkedAt));
      }
    }
  } catch (error) {
    if (context.signal?.aborted === true) throw error;
    deps.log?.('shortlist_web_details_failed', failureOf('site_details', error));
  } finally {
    clearTimeout(timeout);
    if (site.limited) onLimited();
    // Только числа: без названий и адресов.
    deps.log?.('shortlist_site_product', {
      reads: site.reads,
      searches: site.searches,
      found: finds.product.length > 0,
    });
  }
  return finds;
}

/**
 * Проверить одного поставщика. Найденное сразу уходит в `save` и `saveLinks`: если время выйдет
 * на отраслевых сайтах, найденное на сайте поставщика не пропадёт. Возвращает, помешал ли лимит.
 */
async function checkSupplier(
  run: Run,
  target: Target,
  save: (details: readonly WebDetail[]) => void,
  saveLinks: (found: ArticleLinks) => void,
  saveStock: (found: ArticleStock) => void,
  saveBlock: (block: SiteBlock) => void,
  onParked: () => void,
  onSearched: (outcomes: SearchOutcomes) => void,
  onProduct: (outcome: 'unreadable' | 'missing') => void = () => undefined,
): Promise<boolean> {
  const { deps, context, industry } = run;
  const { entry, needs, links, stock } = target;
  const checkedAt = deps.clock.now().toISOString();
  const company = namePattern(entry.name);
  const found: WebDetail[] = [];
  let limited = false;
  const onLimited = (): void => {
    limited = true;
  };
  const collect = (
    pages: readonly Pick<WebPage, 'url' | 'text'>[],
    wantedNeeds: readonly Need[],
    joinLines: boolean,
  ): void => {
    // Сайт поставщика (строки подряд): главное слово позиции и общие условия заказа (patch-160).
    const own = joinLines ? withHeadNames(wantedNeeds) : wantedNeeds;
    for (const page of pages) {
      const options = { joinLines, company, generalTerms: joinLines };
      found.push(...detailsFrom(page, own, found, checkedAt, options));
    }
    save(found);
  };
  const wantsLead = needs.some((need) => need.kind === 'leadTime');
  const ownHost = ownHostOf(deps, entry);
  // Срок - своим чтением разделов сайта (177); домен истёк - сайта поставщика больше нет.
  const started = deps.clock.now().getTime();
  // Разделы условий читаются у каждой строки со своим сайтом (14.12): доставка, оплата и
  // минимальный заказ нужны и тогда, когда срок есть в карточке.
  // R13/D22: адрес с www и без него - один сайт; при ошибке сертификата или соединения читается
  // второй вид адреса (проверка сертификата остаётся включённой, меняется только имя хоста).
  const opened = ownHost !== '' ? await readLeadEitherHost(run, ownHost, entry) : undefined;
  const host = opened?.host ?? ownHost;
  const site = opened?.site;
  if (site !== undefined) {
    found.push(...termDetails(site, entry, checkedAt));
    save(found);
  }
  // Исход чтения (домен истёк, не прочитан) касается строки, только когда искали срок.
  const lead = wantsLead ? site : undefined;
  if (lead?.status === 'parked') {
    saveBlock('parked');
    onParked();
    onSearched(sameOutcome(needs, 'parked'));
    return limited;
  }
  if (lead?.status === 'limited') limited = true;
  // Защита от роботов, заглушка, запрет robots.txt и мёртвый домен дальше не обходятся.
  if (target.product && (site === undefined || SITE_CLOSED.has(site.status))) {
    // R14: «сайт не читается» - не то же самое, что «товара на сайте нет»; в журнале разные исходы.
    deps.log?.('shortlist_site_fact', {
      supplierId: entry.supplierId,
      outcome: 'site_unreadable',
      status: site?.status ?? 'none',
    });
    onProduct('unreadable');
  }
  if (site !== undefined && !SITE_CLOSED.has(site.status)) {
    const finds = await findOnSite(run, host, target, site, checkedAt, onLimited);
    if (target.product) {
      deps.log?.('shortlist_site_fact', {
        supplierId: entry.supplierId,
        outcome: finds.product.some((item) => item.kind === 'product')
          ? 'product_on_site'
          : 'product_not_on_site',
      });
      if (!finds.product.some((item) => item.kind === 'product')) onProduct('missing');
    }
    // Срок с карточки товара точнее общего срока сайта: он идёт первым.
    found.unshift(...finds.product);
    found.push(...finds.terms.filter((detail) => !found.some((own) => own.kind === detail.kind)));
    save(found);
  }
  // Заглушку узнала схема (защита от роботов, оболочка): её пометка точнее общей «не прочитан».
  let schemeBlocked: SiteBlock | undefined;
  const onBlocked = (block: SiteBlock): void => {
    schemeBlocked = block;
    saveBlock(block);
  };
  // Предел чтений сайта поставщика - общий на срок и схему: поставщик не ждёт дольше прежнего.
  const spent = deps.clock.now().getTime() - started;
  const budgetMs = Math.max(0, SHORTLIST_SITE_READ_BUDGET_MS - spent);
  const own: OwnSite = { hitUrl: hitUrlOf(entry, host), onLimited, onBlocked, budgetMs };
  // Строке, которой кроме условий искать нечего, страницы каталога не нужны.
  const wantsPages = needs.length > 0 || links || stock;
  const ownPages = host === '' || !wantsPages ? [] : await readOwnPages(run, host, own);
  // Только нанесение: сначала срок, где названа нужная технология (прежнее правило); нет - общий
  // срок изготовления сайта, но не отгрузка и доставка товара (нанесение - услуга, не товар).
  const leadNeed = needs.find((need) => need.kind === 'leadTime');
  const serviceOnly = leadNeed?.subjects.some((subject) => subject.kind === 'technology') === true;
  if (serviceOnly && leadNeed !== undefined) collect(ownPages, [leadNeed], true);
  if (!found.some((detail) => detail.kind === 'leadTime')) {
    found.push(...leadDetailsOf(lead, ownPages, checkedAt, serviceOnly));
  }
  // Сайт не отдал текст ни нам, ни схеме (или отдал только заглушки): срока не «нет», его не
  // удалось прочитать.
  const leadFound = found.some((detail) => detail.kind === 'leadTime');
  const ownStubs = ownPages.every((page) => homeVerdict(page.text, page.title ?? '') !== 'site');
  if (lead?.status === 'unread' && ownStubs && !leadFound && schemeBlocked === undefined) {
    saveBlock('unread');
  }
  // Что из названного сайт поставщика дал прочитать: заглушка и пустая оболочка - не чтение.
  const readPages = ownPages.some(
    (page) => homeVerdict(page.text, page.title ?? '') === 'site',
  );
  const blockedOutcome = schemeBlocked === 'unread' ? 'not_read' : schemeBlocked;
  const failed: SearchOutcome =
    blockedOutcome ?? (lead?.status === 'robots' ? 'robots' : limited ? 'limit' : 'not_read');
  if (host === '') onSearched(sameOutcome(needs, 'no_site'));
  else {
    const article = sameOutcome(needs, readPages ? 'searched' : failed).article;
    // Оборванное чтение разделов срока - срок не досмотрен, даже если часть страниц есть.
    const leadRead = lead?.status === 'read' || readPages;
    const leadOutcome = lead?.status === 'limited' ? 'limit' : leadRead ? 'searched' : failed;
    onSearched({ leadTime: sameOutcome(needs, leadOutcome).leadTime, article });
  }
  // Описание артикула - сначала с его карточки; найденное по карточке второй раз не ищется.
  const cards = cardDetails(ownPages, entry, needs, checkedAt);
  found.push(...cards.details);
  // Срок на сайте поставщика уже разобран выше; по названию товара он ищется только на чужих
  // сайтах (там общий срок страницы может быть чьим угодно).
  collect(
    ownPages,
    needs.filter((need) => need.kind !== 'leadTime' && !cards.done.has(need)),
    true,
  );
  // Ссылки на карточки артикулов - только с сайта поставщика: на других сайтах их быть не может.
  if (links) saveLinks(articleLinksFrom(ownPages, entry.articles ?? [], entry.website));
  if (stock && host !== '') {
    // Карточки по ссылкам прайса читаются в остатке того же предела времени поставщика.
    const left = SHORTLIST_SITE_READ_BUDGET_MS - (deps.clock.now().getTime() - started);
    const linked = await readLinkedCards(run, entry, ownPages, left, onLimited);
    const stockPages = [...ownPages, ...linked];
    saveStock(siteStockOf(stockPages, entry, readPages && !limited, checkedAt));
  }
  // Другие сайты - только за тем, чего на сайте поставщика нет. Описание артикула - только с
  // сайта поставщика: на чужом сайте тот же товар бывает с другим описанием (patch-160).
  const left = needs.filter(
    (need) => need.kind !== 'article' && !found.some((detail) => detail.kind === need.kind),
  );
  const inn = run.inns.get(entry.supplierId);
  const domain = host === '' ? '' : registrableDomain(host);
  if (industry === undefined || left.length === 0) return limited;
  if (inn === undefined && domain === '') return limited;
  const inBase = !entry.supplierId.startsWith(EXTERNAL_SUPPLIER_PREFIX);
  const pages = await readIndustryPages(
    run.pageReads === undefined ? deps : { ...deps, webUrlReadLimiter: run.pageReads },
    context,
    {
      name: entry.name,
      // Название кандидата из выдачи годится, только если оно есть на его же сайте.
      nameConfirmed: inBase || ownPages.some((page) => mentionsCompany(page.text, entry.name)),
      inn,
      domain,
      query: run.wanted.products[0] ?? '',
    },
    run.budget,
    { settings: industry, onLimited },
  );
  collect(pages, left, false);
  return limited;
}

/** Дополнение показанных строк шорт-листа; счётчики хода живут вместе с ним. */
export function createShortlistWebDetails(
  deps: OrderCalcDeps,
  settings: ShortlistDetailsSettings,
): ReportingWebDetails {
  const { industry, siteScheme } = settings;
  const searchesPerSupplier = industry?.searchesPerSupplier ?? 0;
  const suppliersInTurn = new TurnAllowance(DETAILS_SUPPLIERS_PER_TURN);
  // Поисков на ход - столько, сколько нужно потолку поставщиков: свой предел их не урезает.
  const searchesInTurn = new TurnAllowance(DETAILS_SUPPLIERS_PER_TURN * searchesPerSupplier);
  const leadCache = new LeadSiteCache();
  const siteSearchesInTurn = new TurnAllowance(
    DETAILS_SUPPLIERS_PER_TURN * SITE_SEARCHES_PER_SUPPLIER,
  );
  // Защита от цикла остаётся: за ход не больше, чем нужно потолку поставщиков. Общий счётчик
  // чтений по адресу не годится: 10 строк по 2 страницы плюс чтения пополнения базы того же
  // хода его исчерпывали, и последние строки выходили с «проверка прервана».
  const pageReads =
    industry === undefined
      ? undefined
      : new WebSearchLimiter({
          clock: deps.clock,
          maxPerTurn: DETAILS_SUPPLIERS_PER_TURN * industry.pagesPerSupplier,
          userMaxPerWindow: DETAILS_PAGE_READS_PER_WINDOW,
        });

  const cardReads = new WebSearchLimiter({
    clock: deps.clock,
    maxPerTurn: DETAILS_SUPPLIERS_PER_TURN * WEB_DETAILS_PER_KIND,
    userMaxPerWindow: DETAILS_PAGE_READS_PER_WINDOW,
  });

  const add: ReportingWebDetails['add'] = async (context, entries, wanted, report) => {
    if (deps.webPageReader === undefined) return [...entries];
    // R14 (E7): главные складские - настройка в состоянии, а не список в коде.
    const mainIds = await loadMainWarehouseIds(deps.state);
    const targets = entries.flatMap((entry): Target[] => {
      const needs = needsOf(entry, wanted);
      const links = linksWanted(entry);
      const stock = stockWanted(entry);
      const terms = ownHostOf(deps, entry) !== '';
      const product = terms && productWanted(entry, wanted);
      return needs.length === 0 && !links && !stock && !terms
        ? []
        : [{ entry, needs, links, stock, product }];
    });
    // Строки, которым искать нечего: отчёт о них тоже нужен.
    const aimed = new Set(targets.map(({ entry }) => entry.supplierId));
    for (const { supplierId } of entries) {
      if (!aimed.has(supplierId)) report?.(supplierId, sameOutcome([], 'no_subject'));
    }
    if (targets.length === 0) return [...entries];
    // Все строки показа; урезать может только защита от цикла на ход.
    const granted = suppliersInTurn.take(context, targets.length);
    const queue = targets.slice(0, granted);
    for (const { entry, needs } of targets.slice(granted)) {
      report?.(entry.supplierId, sameOutcome(needs, 'limit'));
    }
    const searches =
      industry === undefined || queue.length === 0
        ? 0
        : searchesInTurn.take(context, queue.length * searchesPerSupplier);
    const budget: IndustryBudget = { searchesLeft: searches };
    const found = new Map<string, readonly WebDetail[]>();
    const linksFound = new Map<string, ArticleLinks>();
    const stockFound = new Map<string, ArticleStock>();
    const blocked = new Map<string, SiteBlock>();
    // R14: исход поиска товара на сайте поставщика (только для главных складских).
    const productFacts = new Map<string, 'unreadable' | 'missing'>();
    // Домен сайта истёк или продаётся (177): строка только из интернета в список не идёт.
    const parked = new Set<string>();
    // Пока строка не проверена до конца, она помечена; проверенная пометку теряет.
    const unchecked = new Map<string, UncheckedReason>(
      targets.map(({ entry }, index) => [entry.supplierId, index < granted ? 'time' : 'limit']),
    );
    let spent = 0;
    try {
      const inns = industry === undefined ? new Map<string, string>() : await innsOf(deps, queue);
      await withinTurnReserve(deps.clock, context, (bounded) => {
        const run: Run = {
          deps,
          context: bounded,
          siteScheme,
          wanted,
          industry,
          budget,
          pageReads,
          inns,
          leadCache,
          cardReads,
          sitemapReader: settings.sitemapReader,
          siteSearches: {
            left: siteSearchesInTurn.take(context, queue.length * SITE_SEARCHES_PER_SUPPLIER),
          },
        };
        return mapPool(queue, DETAILS_CONCURRENCY, async (target) => {
          const id = target.entry.supplierId;
          const limited = await checkSupplier(
            run,
            target,
            (details) => {
              if (bounded.signal?.aborted !== true) found.set(id, [...details]);
            },
            (links) => {
              if (bounded.signal?.aborted !== true && links.size > 0) linksFound.set(id, links);
            },
            (stock) => {
              if (bounded.signal?.aborted !== true) stockFound.set(id, stock);
            },
            (block) => {
              if (bounded.signal?.aborted !== true) blocked.set(id, block);
            },
            () => {
              if (bounded.signal?.aborted !== true) parked.add(id);
            },
            (outcomes) => {
              if (bounded.signal?.aborted !== true) report?.(id, outcomes);
            },
            (outcome) => {
              if (bounded.signal?.aborted !== true) productFacts.set(id, outcome);
            },
          );
          if (bounded.signal?.aborted === true) return;
          if (limited) unchecked.set(id, 'limit');
          else unchecked.delete(id);
        });
      });
    } finally {
      spent = searches - budget.searchesLeft;
      searchesInTurn.giveBack(context, budget.searchesLeft);
      // Прерванная по времени проверка новых платных поисков уже не начнёт.
      budget.searchesLeft = 0;
    }
    // Только числа: без названий, адресов и текстов.
    deps.log?.('shortlist_web_details', {
      targets: targets.length,
      checked: queue.length,
      searches: spent,
      found: [...found.values()].reduce((sum, details) => sum + details.length, 0),
      links: [...linksFound.values()].reduce((sum, links) => sum + links.size, 0),
      unchecked: unchecked.size,
      blocked: blocked.size,
      parked: parked.size,
      stock: [...stockFound.values()]
        .flatMap((stock) => [...stock.values()])
        .filter((value) => value !== null).length,
    });
    const kept = entries.filter(
      (entry) =>
        !parked.has(entry.supplierId) || !entry.supplierId.startsWith(EXTERNAL_SUPPLIER_PREFIX),
    );
    return kept.map((entry) => {
      const details = sameMaterialDetails(found.get(entry.supplierId) ?? [], wanted.products);
      const reason = entry.unchecked ?? unchecked.get(entry.supplierId);
      const block = blocked.get(entry.supplierId);
      // R14: «сайт не читается» и «точного на сайте не нашли» - факт строки главного склада;
      // недосмотренная (по времени или лимиту) проверка фактом не становится.
      const fact =
        mainIds.has(entry.supplierId) && reason === undefined
          ? productFacts.get(entry.supplierId)
          : undefined;
      const siteBlock = block ?? (fact === 'unreadable' ? ('unread' as const) : undefined);
      return withoutMinOrderWebPrices({
        ...withSiteStock(
          withArticleLinks(entry, linksFound.get(entry.supplierId)),
          stockFound.get(entry.supplierId),
        ),
        ...(details.length === 0 ? {} : { webDetails: [...details] }),
        ...(reason === undefined ? {} : { unchecked: reason }),
        ...(siteBlock === undefined ? {} : { siteBlocked: siteBlock }),
        ...(fact === 'missing' ? { siteProductMissing: true as const } : {}),
      });
    });
  };
  return { industryDomains: industry?.domains ?? [], add };
}
