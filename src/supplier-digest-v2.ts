import { createHash } from 'node:crypto';

import {
  mapPool,
  runAuditedWebUrlRead,
  sanitizeWebPageText,
  type ToolContext,
  type WebPage,
  type WebPageReadHost,
  type WebPageReader,
} from '@business-ai/core';

import { codeOf, withTimeout } from './agents/order-calc/web-enrichment';
import {
  SUPPLIER_DIGEST_LABELS,
  SUPPLIER_DIGEST_SECTIONS,
  type SupplierDigestSection,
} from './kit/domain/supplier-digest';
import type {
  SupplierDigestPagesInput,
  SupplierDigestScheme,
  SupplierDigestSiteBlock,
} from './kit/ports/supplier-digest-scheme';
import {
  htmlAnchors,
  htmlToLines,
  parseSitemap,
  plainToLines,
  type PageLine,
} from './site-page-text';
import { DIGEST_SOURCES_MAX, DIGEST_SOURCE_MAX_CHARS } from './supplier-digest';
import {
  DIGEST_EMBED_BUDGET_MS,
  DIGEST_EMBED_DEADLINE,
  DIGEST_EMBED_DONE,
  DIGEST_EMBED_QUEUE,
  queuedEmbed,
  type DigestEmbedQueue,
  type DigestEmbedder,
} from './supplier-digest-embed';
import {
  isContentUrl,
  normalizeWords,
  queryStems,
  rankPagesByWords,
  sameSite,
  siteUrl,
  type SiteMapEntry,
} from './supplier-site-map';

/*
 * Схема v2 чтения сайта поставщика для сводки п.5 (patch-140, за флагом
 * `SUPPLIER_DIGEST_SCHEME=v2`). Цифры «до» (10 сайтов набора): во входе модели 44% разделов,
 * которые на сайте есть; цены и акции лежат на страницах каталога, которые не читались, а
 * обрезка 5000 знаков съедала меню. Схема владельца:
 * 1. карта сайта: ссылки главной, sitemap.xml и страница из выдачи (читается всегда);
 * 2. 4-6 страниц под разделы и запрос выбирает модель по адресам и подписям ссылок (без ПДн);
 *    сбой модели или её нет - выбор по словам адреса и подписи;
 * 3. строки, повторяющиеся на 2+ страницах сайта (меню, подвал, баннеры), вырезаются ДО
 *    обрезки;
 * 4. страницы режутся на куски, для каждого раздела берутся лучшие куски по словам раздела
 *    (эмбеддинги, если сервис есть, упорядочивают равные) в пределах бюджета знаков;
 * 5. разделы без кусков - ещё до трёх страниц по карте, один раз;
 * 6. карта и тексты страниц кэшируются по сайту в памяти процесса.
 * Тексты после схемы идут в ту же `digestSources`: ПДн чистятся там же, цитаты сверяются с тем же
 * текстом, что видит модель.
 */

/** Сколько страниц выбирается под разделы (кроме главной и страницы выдачи). */
export const DIGEST_PICK_MIN = 4;
export const DIGEST_PICK_MAX = 6;
/** Второй проход: сколько ещё страниц читается для разделов без кусков. */
export const DIGEST_SECOND_PASS_PAGES = 3;
/** Сколько страниц карты предлагается модели на выбор. */
export const DIGEST_OFFER_MAX = 120;
/**
 * Агентное чтение (`SUPPLIER_DIGEST_AGENTIC`, patch-147): шагов «модель смотрит ссылки
 * прочитанных страниц и выбирает следующие». Владелец: «чаще дёргать модель, чтобы она могла
 * решать»; два шага - меню -> раздел каталога -> карточка товара с ценой и тиражом.
 */
export const DIGEST_NEXT_STEPS_MAX = 2;
/** Страниц, которые модель выбирает за шаг агентного чтения: один круг чтений сайта (по 3). */
export const DIGEST_NEXT_PICK_MAX = 3;
/**
 * Ссылок прочитанных страниц, которые видит модель за шаг: сначала подходящие по словам
 * пустых разделов и запроса, затем остальные по порядку на странице. 60 ссылок с длинными
 * адресами каталога - ~3 тыс. токенов входа вместе с инструкцией (оценка эвристикой платформы).
 */
export const DIGEST_NEXT_OFFER_MAX = 60;
/** Подпись ссылки для модели не длиннее (длинные подписи - тексты карточек). */
const OFFER_TITLE_MAX_CHARS = 80;
/** Предел адресов карты из sitemap.xml и число вложенных карт индекса. */
export const SITEMAP_URLS_MAX = 3000;
export const SITEMAP_CHILDREN_MAX = 2;
/** Адрес карты сайта: обычное место. */
const SITEMAP_PATH = '/sitemap.xml';
/** Одновременных чтений страниц одного сайта. */
const READ_CONCURRENCY = 3;
/** Кусок страницы, знаков: абзац-два, на нём модель находит цитату. */
export const CHUNK_MAX_CHARS = 700;
/**
 * Гарантированная доля бюджета входа: делится поровну между разделами, у которых есть куски;
 * остаток бюджета - лучшим кускам по счёту. Без доли разделы с длинными кусками (сетка цен)
 * вытесняли остальные; без остатка по счёту вход заполнялся на половину бюджета.
 */
export const SECTION_SHARE = 0.5;
/** Бюджет текста страниц во входе модели, знаков (все источники вместе). */
export const DIGEST_V2_INPUT_MAX_CHARS = 12_000;
/** Сколько кусков уходит в сервис эмбеддингов за один ход сводки. */
export const EMBED_CHUNKS_MAX = 160;
/** Строка, повторённая на странице столько раз, - шаблон карточек («В корзину», «Подробнее»). */
const REPEAT_IN_PAGE_MIN = 3;
/** Строка на стольких страницах сайта - шаблон сайта (меню, подвал). */
export const REPEAT_ACROSS_PAGES_MIN = 2;
/**
 * Повторяющаяся строка не короче стольких слов (или с ценой) - не пункт меню, а текст подвала или
 * баннера (минимальный тираж, предоплата, акция): остаётся один раз, на первой странице.
 */
export const TEMPLATE_KEEP_WORDS_MIN = 5;
/** Запасные страницы вместо выбранных, которые не прочитались (битые ссылки). */
export const DIGEST_PICK_BACKUPS_MAX = 4;
/** Список ссылок: столько строк подряд и не длиннее стольких слов - меню, а не текст. */
const LIST_LINES_MIN = 4;
const LIST_LINE_WORDS_MAX = 3;
/** Вес слова запроса против слова раздела в оценке куска. */
const QUERY_WORD_WEIGHT = 2;
/** Бонус куска с ценой в рублях для раздела цен. */
const PRICE_BONUS = 2;
/**
 * Заглушка защиты от роботов (patch-147, бой 09.12): сайт на любой адрес отдаёт одну и ту же
 * страницу (~70 знаков текста, в заголовке IP и время), а вырезка шаблона по повторам молча
 * выбрасывала её со всех 11 страниц. Текст короче стольких знаков - кандидат в заглушку:
 * настоящая страница сайта с меню, подвалом и содержанием длиннее (главные набора - тысячи).
 */
export const STUB_TEXT_MAX_CHARS = 300;
/** После стольких заглушек сайт считается закрытым: остальные чтения на него не тратятся. */
export const STUB_PAGES_TO_BLOCK = 2;
/**
 * Заголовок заглушки: IP-адрес, время или дата вместо названия страницы. Проверяется только у
 * короткой страницы: в заголовке настоящей дата бывает («Акция до 31.12»), но текст длинный.
 */
const STUB_TITLE = new RegExp(
  [
    '(?<!\\d)\\d{1,3}(?:\\.\\d{1,3}){3}(?!\\d)',
    '(?<!\\d)\\d{1,2}:\\d{2}(?::\\d{2})?(?!\\d)',
    '\\d{4}-\\d{2}-\\d{2}',
    '(?<!\\d)\\d{1,2}\\.\\d{1,2}\\.\\d{2,4}(?!\\d)',
  ].join('|'),
  'u',
);
/** Заголовок страницы из разметки (читатель его отдаёт не всегда). */
const HTML_TITLE = /<title[^>]*>([^<]*)<\/title>/iu;
/** Знаков хэша хоста в журнале: как у хэшей названий и строк в замерах (`eval/model-answers`). */
export const DIGEST_HOST_HASH_CHARS = 12;
/** Срок кэша сайта: за полдня сайт поставщика заметно не меняется, а ход повторяется. */
export const SITE_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
/**
 * Срок кэша сайта, закрытого заглушкой (patch-147): защита могла сработать на частые чтения и
 * через полчаса отпустить; повторять чтения в каждом ходе тоже не нужно.
 */
export const BLOCKED_SITE_CACHE_TTL_MS = 30 * 60 * 1000;
/** Сайтов в кэше не больше: старые вытесняются. */
export const SITE_CACHE_HOSTS_MAX = 200;

/**
 * Признаки цены, скидки и условий заказа в короткой строке с числом («Скидка 10% на первый
 * заказ», «Цена:450», «Доставка от 5000»): такая строка из баннера или плашки не пункт меню.
 */
const VALUE_SIGNS =
  /руб|₽|(?<![\p{L}])р\.|цен[аыу]|стоимост|прайс|расход|скидк|акци|распрод|%|доставк|тираж|миним/iu;
/** Цена в рублях: число перед «руб», «₽», «р.». */
const PRICE_IN_TEXT = /\d[\d\s]{0,12}(?:[.,]\d{1,2})?\s?(?:руб|₽|р\.)/iu;
/**
 * Слова разделов в тексте куска (основы, нижний регистр). Признаки - то, что пишут сайты
 * сувенирки и производства о себе, ценах, акциях и условиях заказа.
 */
const SECTION_TEXT_WORDS: Readonly<Record<SupplierDigestSection, readonly string[]>> = {
  activity: [
    'компани',
    'занимаемся',
    'специализ',
    'предлагаем',
    'поставля',
    'изготавлива',
    'производим',
    'сувенир',
    'подарк',
    'продукци',
    'ассортимент',
    'работаем',
  ],
  production: [
    'производств',
    'нанесени',
    'печат',
    'гравиров',
    'вышивк',
    'тиснени',
    'сублимац',
    'деколь',
    'шелкограф',
    'тампопечат',
    'оборудовани',
    'технолог',
    'цех',
    'станк',
    'лазер',
    'брендир',
  ],
  prices: ['руб', '₽', 'цена', 'цены', 'стоимост', 'прайс'],
  discounts: ['скидк', 'акци', 'распродаж', 'спецпредлож', 'бонус', 'промокод', 'выгод', '%'],
  pros: [
    'гарант',
    'быстр',
    'собствен',
    'опыт',
    'качеств',
    'индивидуальн',
    'преимуществ',
    'надежн',
    'бесплатн',
    'в наличии',
    'склад',
  ],
  risks: [
    'минимальн',
    'предоплат',
    'оплат',
    'срок',
    'не менее',
    'тираж',
    'договор',
    'возврат',
    'ограничен',
    'обязательн',
    'рабочих дн',
  ],
};
/** Разделы, где слова запроса - признак (товар и нанесение называет сам запрос). */
const QUERY_SECTIONS: ReadonlySet<SupplierDigestSection> = new Set([
  'activity',
  'production',
  'prices',
]);
/** Порядок выбора страниц под разделы: цены и акции чаще всего на отдельных страницах. */
const PICK_ORDER: readonly SupplierDigestSection[] = [
  'prices',
  'discounts',
  'production',
  'activity',
  'risks',
  'pros',
];

/** Страница сайта после чтения: адрес, строки текста и ссылки (только у html). */
interface ReadSitePage {
  url: string;
  /** Байт ответа (разметка или текст в UTF-8): для журнала по стадиям (patch-150). */
  bytes?: number | undefined;
  lines: PageLine[];
  links: SiteMapEntry[];
  /** Короткий текст страницы (без цифр) - кандидат в заглушку; у обычной страницы нет. */
  stubKey?: string | undefined;
  /** Заголовок короткой страницы - IP или дата и время (`STUB_TITLE`). */
  stubTitle?: boolean | undefined;
}

/** Признаки заглушки у страницы: короткий текст (ключ без цифр) и заголовок. */
export function stubSigns(
  lines: readonly PageLine[],
  title: string | undefined,
): Pick<ReadSitePage, 'stubKey' | 'stubTitle'> {
  const text = lines.map((line) => line.text).join('\n');
  if (text.length >= STUB_TEXT_MAX_CHARS) return {};
  return {
    // Время и счётчики в теле заглушки меняются от запроса к запросу: цифры не различаются.
    stubKey: normalizeWords(text).replace(/\d+/gu, '#'),
    stubTitle: title !== undefined && STUB_TITLE.test(title),
  };
}

/**
 * Заглушки сайта: короткие страницы с заголовком-IP/временем и короткие страницы, чей текст
 * (без цифр) повторён на другом адресе сайта. Адрес - конечный (после перенаправления): один
 * адрес - одна страница, сколько бы ссылок на него ни вело.
 */
export function stubUrls(
  pages: Iterable<Pick<ReadSitePage, 'url' | 'stubKey' | 'stubTitle'> | null>,
): Set<string> {
  const byKey = new Map<string, Set<string>>();
  const short: Pick<ReadSitePage, 'url' | 'stubKey' | 'stubTitle'>[] = [];
  for (const page of pages) {
    if (page?.stubKey === undefined) continue;
    short.push(page);
    byKey.set(page.stubKey, (byKey.get(page.stubKey) ?? new Set()).add(page.url));
  }
  const stubs = new Set<string>();
  for (const page of short) {
    const same = byKey.get(page.stubKey ?? '')?.size ?? 0;
    if (page.stubTitle === true || same >= REPEAT_ACROSS_PAGES_MIN) stubs.add(page.url);
  }
  return stubs;
}

/**
 * Закрыт ли сайт заглушкой: `STUB_PAGES_TO_BLOCK` заглушек и больше. Чем: заголовок-IP/время -
 * защита от роботов (закрывает сайт, даже если до неё успела прочитаться настоящая страница:
 * дальше защита отдаёт только себя), иначе - одна оболочка на всех адресах (сайт на скриптах);
 * оболочка не закрывает сайт, если на нём прочитана хоть одна другая страница (длинная или со
 * своим текстом): две одинаковые короткие страницы маленького сайта - ещё не весь сайт.
 */
export function siteBlock(
  pages: Iterable<Pick<ReadSitePage, 'url' | 'stubKey' | 'stubTitle'> | null>,
): SupplierDigestSiteBlock | undefined {
  const all = [...pages];
  const stubs = stubUrls(all);
  if (stubs.size < STUB_PAGES_TO_BLOCK) return undefined;
  const titled = all.some((page) => page !== null && stubs.has(page.url) && page.stubTitle);
  if (titled) return 'robots';
  const real = all.some((page) => page !== null && !stubs.has(page.url));
  return real ? undefined : 'shell';
}

/** Событие чтения, оборванного концом чтений или потолком времени (patch-147): не сбой сайта. */
export const DIGEST_READ_CANCELLED = 'supplier_digest_read_cancelled';

/**
 * Хост чтений, у которого сбой чтения после `signal` (конец чтений, потолок) пишется событием
 * `DIGEST_READ_CANCELLED`, а не `web_fetch_error`: на бою 09.12 четыре кандидата с отменой по
 * потолку выглядели как упавшие сайты. Без журнала хост прежний.
 */
export function cancelAwareHost<T extends WebPageReadHost>(host: T, signal: AbortSignal): T {
  const log = host.webSearchLog;
  if (log === undefined) return host;
  return {
    ...host,
    webSearchLog: (event, fields) => {
      if (event === 'web_fetch_error' && signal.aborted) log(DIGEST_READ_CANCELLED, fields);
      else log(event, fields);
    },
  };
}

/**
 * Закрыт ли сайт заглушкой по уже прочитанным страницам читателя платформы (главная, контакты,
 * каталог): те же признаки, что у схемы v2. Для чтений мимо схемы (шорт-лист, patch-147).
 */
export function siteBlockOfPages(
  pages: readonly Pick<WebPage, 'url' | 'text' | 'title' | 'html'>[],
): SupplierDigestSiteBlock | undefined {
  return siteBlock(
    pages.map((page) => ({
      url: page.url,
      ...stubSigns(plainToLines(page.text), page.title ?? page.html?.match(HTML_TITLE)?.[1]),
    })),
  );
}

/** Запись кэша сайта. */
interface SiteCacheEntry {
  at: number;
  map?: SiteMapEntry[] | undefined;
  sitemapUrls?: number | undefined;
  pages: Map<string, ReadSitePage | null>;
}

/** Кэш карты и текстов страниц по сайту (в памяти процесса, срок - `SITE_CACHE_TTL_MS`). */
export class SiteDigestCache {
  private readonly entries = new Map<string, SiteCacheEntry>();

  constructor(
    private readonly now: () => number = () => Date.now(),
    private readonly ttlMs: number = SITE_CACHE_TTL_MS,
    private readonly maxHosts: number = SITE_CACHE_HOSTS_MAX,
  ) {}

  /** Запись сайта: свежая из кэша или новая пустая. */
  entry(host: string): SiteCacheEntry {
    const key = host.replace(/^www\./u, '');
    const now = this.now();
    const known = this.entries.get(key);
    const ttl =
      known !== undefined && siteBlock(known.pages.values()) !== undefined
        ? Math.min(this.ttlMs, BLOCKED_SITE_CACHE_TTL_MS)
        : this.ttlMs;
    if (known !== undefined && now - known.at < ttl) return known;
    this.entries.delete(key);
    while (this.entries.size >= this.maxHosts) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
    const fresh: SiteCacheEntry = { at: now, pages: new Map() };
    this.entries.set(key, fresh);
    return fresh;
  }

  /** Сайтов в кэше. */
  get size(): number {
    return this.entries.size;
  }
}

/** Ссылка, предложенная модели: номер, адрес и подпись. */
export interface DigestPageOffer {
  n: number;
  url: string;
  title: string;
}

/** Вход выбора страниц моделью: только адреса и подписи публичного сайта и запрос. */
export interface DigestPagePickInput {
  query: string;
  sections: readonly { id: SupplierDigestSection; label: string }[];
  min: number;
  max: number;
  links: readonly DigestPageOffer[];
}

/** Выбор страниц моделью: номера предложенных ссылок. */
export interface DigestPagePicker {
  pickPages(input: DigestPagePickInput, options: { signal: AbortSignal }): Promise<number[]>;
}

/**
 * Вход шага агентного чтения (patch-147): запрос, пустые разделы сводки и ссылки уже
 * прочитанных страниц того же сайта - номер, адрес и очищенная подпись. Текстов страниц нет.
 */
export interface DigestNextPickInput {
  query: string;
  missing: readonly { id: SupplierDigestSection; label: string }[];
  max: number;
  links: readonly DigestPageOffer[];
}

/** Выбор модели на шаге: номер ссылки и эхо её адреса (сверяется с номером кодом). */
export interface DigestNextPick {
  n: number;
  url: string;
}

/** Модель агентного чтения: какие ссылки читать дальше; пусто - читать нечего. */
export interface DigestNextPicker {
  pickNext(input: DigestNextPickInput, options: { signal: AbortSignal }): Promise<DigestNextPick[]>;
}

/**
 * Эхо адреса совпало с адресом предложенной ссылки: тот же сайт, путь (без конечной косой) и
 * запрос. Модель ошиблась номером (на бою 144 оценки уходили соседу) - ссылка не читается.
 */
export function echoUrlMatches(echo: string, url: string): boolean {
  // Пустое эхо разрешилось бы в сам адрес ссылки - это не эхо.
  if (echo.trim() === '') return false;
  let said: URL;
  let own: URL;
  try {
    own = new URL(url);
    said = new URL(echo.trim(), own);
  } catch {
    return false;
  }
  const path = (value: URL): string => `${value.pathname.replace(/\/+$/u, '')}${value.search}`;
  return sameSite(said.hostname, own.hostname) && path(said) === path(own);
}

/** Параметры схемы. */
export interface SiteDigestSchemeOptions {
  /** Читатель sitemap.xml (xml отдаётся текстом); нет - карта без sitemap.xml. */
  sitemapReader?: WebPageReader | undefined;
  /** Выбор страниц моделью; нет - по словам. */
  picker?: DigestPagePicker | undefined;
  /**
   * Агентное чтение (`SUPPLIER_DIGEST_AGENTIC`, patch-147): модель по ссылкам прочитанных
   * страниц выбирает следующие, пока есть пустые разделы и время чтений. Нет (по умолчанию) -
   * прежний второй проход по словам.
   */
  next?: DigestNextPicker | undefined;
  /** Сервис эмбеддингов проекта; нет - куски по словам. */
  embedder?: DigestEmbedder | undefined;
  /** Очередь вызовов эмбеддингов (patch-158); нет - общая очередь процесса. */
  embedQueue?: DigestEmbedQueue | undefined;
  /** Срок эмбеддингов одной сводки, мс (patch-158); нет - `DIGEST_EMBED_BUDGET_MS`. */
  embedBudgetMs?: number | undefined;
  cache?: SiteDigestCache | undefined;
  log?: ((event: string, fields: Record<string, string | number | boolean>) => void) | undefined;
}

/**
 * Чтения одного вызова схемы (patch-147): контекст для чтений и выбора (сигнал хода вместе с
 * концом чтений `readSignal`) и сигнал самого хода. Отмена хода пробрасывается; конец чтений -
 * нет: оборванная им страница просто не прочитана (и не кэшируется), выбор - по словам.
 */
interface ReadScope {
  context: ToolContext;
  outer: AbortSignal | undefined;
  stopped: () => boolean;
}

/** Область чтений вызова: без `readSignal` - ход как есть. */
function readScopeOf(context: ToolContext, readSignal: AbortSignal | undefined): ReadScope {
  if (readSignal === undefined) return { context, outer: context.signal, stopped: () => false };
  const signal =
    context.signal === undefined ? readSignal : AbortSignal.any([context.signal, readSignal]);
  return {
    context: { ...context, signal },
    outer: context.signal,
    stopped: () => readSignal.aborted,
  };
}

/** Знаков в строках страницы. */
function linesChars(lines: readonly PageLine[]): number {
  return lines.reduce((sum, line) => sum + line.text.length, 0);
}

/** Почему агентное чтение кончилось (событие `supplier_digest_next_done`). */
type NextDoneReason =
  | 'complete'
  | 'stopped'
  | 'blocked'
  | 'no_offers'
  | 'model_failed'
  | 'none_picked'
  | 'steps_max';

/** Числа события `supplier_digest_pages` (без адресов и текстов). */
interface PagesStats {
  /** Хэш хоста (`digestHostHash`): события одного сайта сводятся без адреса. */
  hostHash: string;
  map: number;
  sitemap: number;
  /** Кто выбрал страницы; `none` - до выбора не дошло (сайт закрыт заглушкой). */
  picker: 'model' | 'words' | 'none';
  picked: number;
  secondPass: number;
  pages: number;
  /** Строк страниц без заглушек до вырезки шаблона и после неё (patch-147). */
  lines: number;
  linesKept: number;
  chunks: number;
  /**
   * Объём по стадиям (patch-150; на бою 13 страниц дали 529 знаков, а где пропал текст, по
   * событию не было видно): байт ответов, знаков текста страниц, после вырезки шаблона и в
   * кусках. Только числа, без содержимого.
   */
  responseBytes: number;
  textChars: number;
  keptChars: number;
  chunkChars: number;
  embed: 'on' | 'off' | 'failed';
  /** Куски отобраны по словам, потому что эмбеддинги не успели к своему сроку (patch-158). */
  embedDeadline: boolean;
  /** Агентное чтение: шагов с ответом модели, прочитано страниц, ответов мимо эха, сбоев. */
  nextSteps: number;
  nextRead: number;
  nextEchoMismatch: number;
  nextFailed: number;
}

/** Что нужно шагам агентного чтения из вызова схемы. */
interface NextSteps {
  host: WebPageReadHost;
  scope: ReadScope;
  site: SiteCacheEntry;
  stems: readonly string[];
  roleOf: (page: ReadSitePage) => PageRole;
  stats: PagesStats;
}

/**
 * Ссылки прочитанных страниц для шага агентного чтения: того же сайта (`linksOf`), ещё не
 * читанные, страницы, а не файлы, с подписью, прошедшей очистку ПДн. Сначала подходящие по словам
 * пустых разделов и запроса (`rankPagesByWords`), затем остальные по порядку страниц.
 */
export function nextOffers(
  pages: readonly Pick<ReadSitePage, 'links'>[],
  tried: (url: string) => boolean,
  missing: readonly SupplierDigestSection[],
  stems: readonly string[],
): DigestPageOffer[] {
  const entries = new Map<string, SiteMapEntry>();
  for (const page of pages) {
    for (const link of page.links) {
      if (!entries.has(link.url) && !tried(link.url) && isContentUrl(link.url)) {
        entries.set(link.url, link);
      }
    }
  }
  const all = [...entries.values()];
  const ranked = rankPagesByWords(all, {
    count: DIGEST_NEXT_OFFER_MAX,
    sections: missing,
    stems,
    exclude: new Set(),
  });
  const ordered = [
    ...ranked.flatMap((url) => all.filter((entry) => entry.url === url)),
    ...all.filter((entry) => !ranked.includes(entry.url)),
  ];
  const offers: DigestPageOffer[] = [];
  for (const entry of ordered) {
    if (offers.length >= DIGEST_NEXT_OFFER_MAX) break;
    const title = offerTitle(entry.title);
    if (title === null || title.trim() === '') continue;
    offers.push({ n: offers.length + 1, url: entry.url, title });
  }
  return offers;
}

/** Числа до первого шага. */
const EMPTY_STATS: Omit<PagesStats, 'hostHash'> = {
  map: 0,
  sitemap: 0,
  picker: 'none',
  picked: 0,
  secondPass: 0,
  pages: 0,
  lines: 0,
  linesKept: 0,
  chunks: 0,
  responseBytes: 0,
  textChars: 0,
  keptChars: 0,
  chunkChars: 0,
  embed: 'off',
  embedDeadline: false,
  nextSteps: 0,
  nextRead: 0,
  nextEchoMismatch: 0,
  nextFailed: 0,
};

/** Роль страницы сайта в схеме. */
type PageRole = 'hit' | 'home' | 'other';

/**
 * Разделы, для которых кусок своей страницы ценнее равного по словам куска чужой: о себе
 * компания пишет на главной, цены и акции запроса - на странице выдачи.
 */
const ROLE_SECTIONS: Readonly<Record<PageRole, ReadonlySet<SupplierDigestSection>>> = {
  home: new Set(['activity', 'pros']),
  hit: new Set(['prices', 'discounts', 'production']),
  other: new Set(),
};
/**
 * Прибавка к оценке куска своей страницы раздела. Замер на 20 сайтах: при прибавке в одно
 * слово каталог с десятками «продукция» и «печать» вытеснял описание компании с главной
 * (printsalon - потеря против current), при пяти - потерь против current нет.
 */
const ROLE_BONUS = 5;
/** Вес близости по эмбеддингам: меньше одного слова раздела, порядок слов она не меняет. */
const SIMILARITY_WEIGHT = 0.5;

/** Кусок страницы. */
interface Chunk {
  page: number;
  /** Чья страница: выдачи, главная или другая (для разделов, которые обычно там). */
  role: PageRole;
  order: number;
  text: string;
  words: Map<SupplierDigestSection, number>;
  similarity?: Map<SupplierDigestSection, number> | undefined;
}

/** Строки, которые повторяются на 2+ страницах сайта или 3+ раз на одной странице. */
export function templateLines(pages: readonly (readonly PageLine[])[]): Set<string> {
  const across = new Map<string, number>();
  const template = new Set<string>();
  for (const lines of pages) {
    const inPage = new Map<string, number>();
    for (const line of lines) {
      const key = normalizeWords(line.text);
      inPage.set(key, (inPage.get(key) ?? 0) + 1);
    }
    for (const [key, count] of inPage) {
      across.set(key, (across.get(key) ?? 0) + 1);
      if (count >= REPEAT_IN_PAGE_MIN) template.add(key);
    }
  }
  for (const [key, count] of across) if (count >= REPEAT_ACROSS_PAGES_MIN) template.add(key);
  return template;
}

const wordCount = (line: string): number => line.split(' ').filter((word) => word !== '').length;

/** Короткая строка с числом и признаком цены, скидки или условий (в том числе ссылка). */
export function valueLine(text: string): boolean {
  return /\d/u.test(text) && VALUE_SIGNS.test(text);
}

/**
 * Повторяющаяся строка, которую стоит оставить один раз: длинный текст (не ссылки), цена или
 * строка с числом и признаком цены или скидки.
 */
function keepOnce(line: PageLine): boolean {
  return (
    PRICE_IN_TEXT.test(line.text) ||
    valueLine(line.text) ||
    (!line.link && wordCount(line.text) >= TEMPLATE_KEEP_WORDS_MIN)
  );
}

/** Строка списка: подписи ссылок или пара слов. */
function listLike(line: PageLine): boolean {
  return line.link || wordCount(line.text) <= LIST_LINE_WORDS_MAX;
}

/**
 * Строки страницы без шаблона сайта и без списков ссылок (меню, оставшееся без повторов: на
 * одной странице оно не отличимо по сайту). Короткая повторяющаяся строка (пункт меню)
 * выбрасывается везде; длинная или с ценой остаётся один раз - на первой странице, где
 * встретилась (`shown` общий для страниц сайта). Строка с ценой не выбрасывается и из списков:
 * в сетке товаров короткие строки - это и есть цены.
 */
export function contentLines(
  lines: readonly PageLine[],
  template: ReadonlySet<string>,
  shown: Set<string> = new Set(),
): string[] {
  const kept = lines.filter((line) => {
    const key = normalizeWords(line.text);
    if (!template.has(key)) return true;
    if (!keepOnce(line) || shown.has(key)) return false;
    shown.add(key);
    return true;
  });
  const out: string[] = [];
  let run: PageLine[] = [];
  // Из длинного списка остаются цены, строки с числом и признаком цены или скидки и строка перед
  // ценой (название товара в карточке).
  const priced = (line: PageLine | undefined): boolean =>
    line !== undefined && PRICE_IN_TEXT.test(line.text);
  const flush = (): void => {
    const keep =
      run.length < LIST_LINES_MIN
        ? run
        : run.filter(
            (line, index) => priced(line) || valueLine(line.text) || priced(run[index + 1]),
          );
    out.push(...keep.map((line) => line.text));
    run = [];
  };
  for (const line of kept) {
    if (listLike(line)) run.push(line);
    else {
      flush();
      out.push(line.text);
    }
  }
  flush();
  return out;
}

/** Порезать длинную строку по предложениям, а предложение - по словам, не длиннее предела. */
function splitLong(line: string, max: number): string[] {
  if (line.length <= max) return [line];
  const parts: string[] = [];
  let current = '';
  for (const word of line.split(/(?<=[.!?])\s+|\s+/u)) {
    const next = current === '' ? word : `${current} ${word}`;
    if (next.length > max && current !== '') {
      parts.push(current);
      current = word.slice(0, max);
    } else {
      current = next.slice(0, max);
    }
  }
  if (current !== '') parts.push(current);
  return parts;
}

/** Куски страницы: соседние строки до предела знаков. */
export function chunkLines(lines: readonly string[], max: number = CHUNK_MAX_CHARS): string[] {
  const chunks: string[] = [];
  let current: string[] = [];
  let size = 0;
  for (const line of lines.flatMap((item) => splitLong(item, max))) {
    if (size + line.length + 1 > max && current.length > 0) {
      chunks.push(current.join('\n'));
      current = [];
      size = 0;
    }
    current.push(line);
    size += line.length + 1;
  }
  if (current.length > 0) chunks.push(current.join('\n'));
  return chunks;
}

/** Оценка куска по словам разделов и запроса. */
export function chunkWords(
  text: string,
  stems: readonly string[],
): Map<SupplierDigestSection, number> {
  const haystack = normalizeWords(text);
  const queryHits = stems.filter((stem) => haystack.includes(stem)).length;
  const result = new Map<SupplierDigestSection, number>();
  for (const section of SUPPLIER_DIGEST_SECTIONS) {
    let score = SECTION_TEXT_WORDS[section].filter((word) => haystack.includes(word)).length;
    if (section === 'prices') {
      // Цитата цен обязана содержать число (`acceptQuotes`): кусок без цифр цен не даст.
      if (!/\d/u.test(text)) score = 0;
      else if (PRICE_IN_TEXT.test(text)) score += PRICE_BONUS;
    }
    if (score > 0 && QUERY_SECTIONS.has(section)) score += QUERY_WORD_WEIGHT * queryHits;
    if (score > 0) result.set(section, score);
  }
  return result;
}

function cosine(a: readonly number[], b: readonly number[]): number {
  let dot = 0;
  let left = 0;
  let right = 0;
  for (let index = 0; index < a.length; index += 1) {
    const x = a[index] ?? 0;
    const y = b[index] ?? 0;
    dot += x * y;
    left += x * x;
    right += y * y;
  }
  return left === 0 || right === 0 ? 0 : dot / Math.sqrt(left * right);
}

/**
 * Чем кусок хорош для раздела: число слов раздела (и прибавка своей страницы), а близость по
 * эмбеддингам (косинус, вклад меньше одного слова) различает куски с равным числом слов. Замер
 * patch-140: чистая близость давала 68% разделов во входе против 81% у слов - эмбеддинги
 * служат только уточнением.
 */
function chunkScore(chunk: Chunk, section: SupplierDigestSection): number {
  const words = chunk.words.get(section) ?? 0;
  if (words === 0) return 0;
  const bonus = ROLE_SECTIONS[chunk.role].has(section) ? ROLE_BONUS : 0;
  const similarity = Math.max(0, chunk.similarity?.get(section) ?? 0);
  return words + bonus + SIMILARITY_WEIGHT * similarity;
}

/**
 * Лучшие куски по разделам в пределах бюджета. Сначала гарантированная доля (`SECTION_SHARE`
 * бюджета поровну между разделами с кусками): по кругу лучший кусок каждого раздела, пока доля
 * раздела не исчерпана (первый кусок раздела - всегда, если влезает в бюджет). Затем остаток
 * бюджета - кускам по счёту (лучший счёт куска по любому разделу). Кусок без признаков раздела
 * (слов) в раздел не идёт даже при эмбеддингах: близость по смыслу без единого слова раздела
 * давала меню и шапку.
 */
export function selectChunks(chunks: readonly Chunk[], budget: number): Chunk[] {
  const ranked = new Map<SupplierDigestSection, Chunk[]>();
  for (const section of SUPPLIER_DIGEST_SECTIONS) {
    const own = chunks
      .filter((chunk) => chunkScore(chunk, section) > 0)
      .sort(
        (a, b) =>
          chunkScore(b, section) - chunkScore(a, section) ||
          a.page - b.page ||
          a.order - b.order,
      );
    if (own.length > 0) ranked.set(section, own);
  }
  const picked: Chunk[] = [];
  const taken = new Set<Chunk>();
  let used = 0;
  const fits = (chunk: Chunk): boolean => used + chunk.text.length + 1 <= budget;
  const take = (chunk: Chunk): void => {
    picked.push(chunk);
    taken.add(chunk);
    used += chunk.text.length + 1;
  };
  const quota = ranked.size === 0 ? 0 : Math.floor((budget * SECTION_SHARE) / ranked.size);
  const spent = new Map<SupplierDigestSection, number>();
  for (let progress = true; progress; ) {
    progress = false;
    for (const [section, own] of ranked) {
      const already = spent.get(section) ?? 0;
      const next = own.find(
        (chunk) =>
          !taken.has(chunk) &&
          fits(chunk) &&
          (already === 0 || already + chunk.text.length + 1 <= quota),
      );
      if (next === undefined || already >= quota) continue;
      take(next);
      spent.set(section, already + next.text.length + 1);
      progress = true;
    }
  }
  const best = (chunk: Chunk): number =>
    Math.max(...SUPPLIER_DIGEST_SECTIONS.map((section) => chunkScore(chunk, section)));
  const rest = [...new Set([...ranked.values()].flat())]
    .filter((chunk) => !taken.has(chunk))
    .sort((a, b) => best(b) - best(a) || a.page - b.page || a.order - b.order);
  for (const chunk of rest) if (fits(chunk)) take(chunk);
  return picked;
}

/** Разделы, для которых нет ни одного куска со словами раздела. */
export function missingSections(chunks: readonly Chunk[]): SupplierDigestSection[] {
  return SUPPLIER_DIGEST_SECTIONS.filter(
    (section) => !chunks.some((chunk) => (chunk.words.get(section) ?? 0) > 0),
  );
}

/** Якорь части страницы-источника: вторая и дальше часть длинной страницы. */
export const SOURCE_PART_ANCHOR = '#part-';

/**
 * Страницы для сводки из выбранных кусков. Предел знаков - на источник, а не на страницу:
 * куски страницы сверх предела источника идут вторым источником той же страницы (адрес с
 * якорем `#part-2`: `digestSources` пропускает повтор адреса). Части
 * заполняются кусками по ценности (порядок выбора), внутри части - порядок страницы. Сначала
 * первые части страниц (страница с самым ценным куском - первой), затем продолжения; всего не
 * больше предела источников.
 */
export function digestPagesOf(
  pages: readonly ReadSitePage[],
  picked: readonly Chunk[],
): WebPage[] {
  const order: number[] = [];
  for (const chunk of picked) if (!order.includes(chunk.page)) order.push(chunk.page);
  const first: WebPage[] = [];
  const more: WebPage[] = [];
  for (const index of order) {
    const page = pages[index];
    if (page === undefined) continue;
    const parts: Chunk[][] = [];
    const sizes: number[] = [];
    for (const chunk of picked.filter((item) => item.page === index)) {
      const size = chunk.text.length + 1;
      const at = sizes.findIndex((used) => used + size <= DIGEST_SOURCE_MAX_CHARS);
      if (at >= 0) {
        parts[at]?.push(chunk);
        sizes[at] = (sizes[at] ?? 0) + size;
      } else {
        parts.push([chunk]);
        sizes.push(size);
      }
    }
    parts.forEach((part, number) => {
      const text = [...part]
        .sort((a, b) => a.order - b.order)
        .map((chunk) => chunk.text)
        .join('\n');
      const url = number === 0 ? page.url : `${page.url}${SOURCE_PART_ANCHOR}${number + 1}`;
      (number === 0 ? first : more).push({ url, text });
    });
  }
  return [...first, ...more].slice(0, DIGEST_SOURCES_MAX);
}

/** Ссылки страницы как страницы карты того же сайта. */
function linksOf(html: string, base: URL): SiteMapEntry[] {
  const out: SiteMapEntry[] = [];
  const seen = new Set<string>();
  for (const anchor of htmlAnchors(html)) {
    const url = siteUrl(anchor.href, base);
    if (url === null || seen.has(url)) continue;
    seen.add(url);
    out.push({ url, title: anchor.text, from: 'home' });
  }
  return out;
}

/** Подпись ссылки для модели: только то, что прошло очистку ПДн. */
function offerTitle(title: string): string | null {
  try {
    const clean = sanitizeWebPageText(title.slice(0, OFFER_TITLE_MAX_CHARS)).text;
    return clean.includes('[') ? null : clean;
  } catch {
    return null;
  }
}

/**
 * Хэш хоста для журнала (patch-147): по нему события одного сайта сводятся вместе, а адреса и
 * названия в журнал не попадают. `www.` не различается, как в кэше сайта.
 */
export function digestHostHash(host: string): string {
  return createHash('sha256')
    .update(host.toLowerCase().replace(/^www\./u, ''))
    .digest('hex')
    .slice(0, DIGEST_HOST_HASH_CHARS);
}

/** Схема v2 (см. описание модуля). */
export class SiteDigestSchemeV2 implements SupplierDigestScheme {
  private readonly cache: SiteDigestCache;

  constructor(private readonly options: SiteDigestSchemeOptions = {}) {
    this.cache = options.cache ?? new SiteDigestCache();
  }

  /** Выбор страниц моделью (замер с моделью берёт его из собранного приложения). */
  get pagePicker(): DigestPagePicker | undefined {
    return this.options.picker;
  }

  /** Модель агентного чтения (замер с моделью берёт её из собранного приложения). */
  get pageNext(): DigestNextPicker | undefined {
    return this.options.next;
  }

  /** Эмбеддинги схемы (замер с моделью берёт их из собранного приложения). */
  get pageEmbedder(): DigestEmbedder | undefined {
    return this.options.embedder;
  }

  async readPages(
    host: WebPageReadHost,
    context: ToolContext,
    input: SupplierDigestPagesInput,
  ): Promise<WebPage[]> {
    let hit: URL;
    try {
      hit = new URL(input.hitUrl);
    } catch {
      return [];
    }
    if (hit.protocol !== 'https:' && hit.protocol !== 'http:') return [];
    hit.hash = '';
    const site = this.cache.entry(hit.hostname);
    const home = new URL('/', hit).href;
    const stems = queryStems(input.query);
    const scope = readScopeOf(context, input.readSignal);
    const stats: PagesStats = { ...EMPTY_STATS, hostHash: digestHostHash(hit.hostname) };
    input.onStage?.('map');
    // Выдача на главную - одно чтение, а не два.
    const [homePage, hitPage] =
      hit.href === home
        ? await this.readPage(host, scope, site, home).then((page) => [page, page] as const)
        : await Promise.all([
            this.readPage(host, scope, site, home),
            this.readPage(host, scope, site, hit.href),
          ]);
    // Главная и выдача - одна заглушка: карта, выбор и чтения не нужны (patch-147).
    if (siteBlock(site.pages.values()) !== undefined) {
      return this.finish(input, scope, site, stats, []);
    }
    const map = await this.siteMap(host, scope, site, homePage, hit);
    stats.map = map.length;
    stats.sitemap = site.sitemapUrls ?? 0;
    const read = new Set<string>([home, hit.href]);
    for (const page of [homePage, hitPage]) if (page !== null) read.add(page.url);
    input.onStage?.('pick');
    const pickedUrls = await this.pick(scope, input.query, map, stems, read);
    stats.picker = pickedUrls.by;
    input.onStage?.('read');
    const firstPass = await this.readAll(host, scope, site, pickedUrls.urls);
    // Битые ссылки (страница не прочиталась) заменяются следующими по словам, один раз.
    const failed = firstPass.filter((page) => page === null).length;
    if (failed > 0) {
      const backups = rankPagesByWords(map, {
        count: DIGEST_PICK_MAX + DIGEST_PICK_BACKUPS_MAX,
        sections: PICK_ORDER,
        stems,
        exclude: new Set([...read, ...pickedUrls.urls]),
      }).slice(0, Math.min(failed, DIGEST_PICK_BACKUPS_MAX));
      firstPass.push(...(await this.readAll(host, scope, site, backups)));
      pickedUrls.urls.push(...backups);
    }
    stats.picked = pickedUrls.urls.length;
    const pages = [hitPage, homePage, ...firstPass].filter(
      (page, index, all): page is ReadSitePage =>
        page !== null && all.findIndex((other) => other?.url === page.url) === index,
    );
    const roleOf = (page: ReadSitePage): PageRole =>
      page === hitPage ? 'hit' : page === homePage ? 'home' : 'other';
    let chunks = this.chunksOf(site, pages, stems, roleOf, stats);
    const blocked = (): boolean => siteBlock(site.pages.values()) !== undefined;
    // Агентное чтение (patch-147, за флагом): ответила модель - второй проход по словам не нужен.
    const next = this.options.next;
    let agentic = false;
    if (next !== undefined) {
      const steps = { host, scope, site, stems, roleOf, stats };
      ({ chunks, answered: agentic } = await this.readNext(next, steps, input, pages, chunks));
    }
    const missing = missingSections(chunks);
    if (!agentic && missing.length > 0 && !scope.stopped() && !blocked()) {
      input.onStage?.('second_pass');
      for (const url of pickedUrls.urls) read.add(url);
      for (const page of pages) read.add(page.url);
      const more = rankPagesByWords(map, {
        count: DIGEST_SECOND_PASS_PAGES,
        sections: missing,
        stems,
        exclude: read,
      });
      const extra = (await this.readAll(host, scope, site, more)).filter(
        (page): page is ReadSitePage =>
          page !== null && !pages.some((known) => known.url === page.url),
      );
      stats.secondPass = more.length;
      if (extra.length > 0) {
        pages.push(...extra);
        chunks = this.chunksOf(site, pages, stems, roleOf, stats);
      }
    }
    input.onStage?.('embed');
    stats.embed = await this.embed(chunks, input.query, scope, stats);
    const picked = selectChunks(chunks, DIGEST_V2_INPUT_MAX_CHARS);
    return this.finish(input, scope, site, stats, digestPagesOf(pages, picked));
  }

  /**
   * Агентное чтение: до `DIGEST_NEXT_STEPS_MAX` шагов, пока есть пустые разделы, время чтений
   * и ссылки. Модель видит запрос, пустые разделы и ссылки прочитанных страниц (адрес и
   * очищенная подпись), выбирает до `DIGEST_NEXT_PICK_MAX`; код сверяет эхо адреса с номером и
   * читает. `answered` - модель ответила хотя бы раз (иначе - второй проход по словам).
   */
  private async readNext(
    next: DigestNextPicker,
    steps: NextSteps,
    input: SupplierDigestPagesInput,
    pages: ReadSitePage[],
    first: Chunk[],
  ): Promise<{ chunks: Chunk[]; answered: boolean }> {
    const { host, scope, site, stems, roleOf, stats } = steps;
    let chunks = first;
    let answered = false;
    // Итог агентного чтения - событием (patch-150: на бою шаги шли, а в журнале их не было).
    let reason: NextDoneReason = 'steps_max';
    for (let step = 0; step < DIGEST_NEXT_STEPS_MAX; step += 1) {
      const missing = missingSections(chunks);
      if (missing.length === 0) {
        reason = 'complete';
        break;
      }
      if (scope.stopped()) {
        reason = 'stopped';
        break;
      }
      if (siteBlock(site.pages.values()) !== undefined) {
        reason = 'blocked';
        break;
      }
      // Уже взятые в этот вызов и несчитываемые (сбой в кэше) не предлагаются; страница из кэша
      // прошлого хода предлагается: её чтение бесплатно.
      const tried = (url: string): boolean =>
        site.pages.get(url) === null || pages.some((page) => page.url === url);
      const offers = nextOffers(pages, tried, missing, stems);
      if (offers.length === 0) {
        reason = 'no_offers';
        break;
      }
      input.onStage?.('next');
      const urls = await this.pickNext(next, scope, input.query, missing, offers, stats);
      if (urls === null) {
        reason = scope.stopped() ? 'stopped' : 'model_failed';
        break;
      }
      answered = true;
      stats.nextSteps += 1;
      const extra =
        urls.length === 0
          ? []
          : (await this.readAll(host, scope, site, urls)).filter(
              (page): page is ReadSitePage =>
                page !== null && !pages.some((known) => known.url === page.url),
            );
      stats.nextRead += extra.length;
      this.options.log?.('supplier_digest_next_step', {
        hostHash: stats.hostHash,
        step: step + 1,
        missing: missing.length,
        offered: offers.length,
        picked: urls.length,
        read: extra.length,
      });
      if (urls.length === 0) {
        reason = 'none_picked';
        break;
      }
      if (extra.length === 0) continue;
      pages.push(...extra);
      chunks = this.chunksOf(site, pages, stems, roleOf, stats);
    }
    this.options.log?.('supplier_digest_next_done', {
      hostHash: stats.hostHash,
      steps: stats.nextSteps,
      read: stats.nextRead,
      reason,
    });
    return { chunks, answered };
  }

  /** Шаг агентного чтения: адреса выбранных ссылок; сбой модели - null (журнал - код). */
  private async pickNext(
    next: DigestNextPicker,
    scope: ReadScope,
    query: string,
    missing: readonly SupplierDigestSection[],
    offers: readonly DigestPageOffer[],
    stats: PagesStats,
  ): Promise<string[] | null> {
    let answer: DigestNextPick[];
    try {
      answer = await withTimeout(
        (signal) =>
          next.pickNext(
            {
              query,
              missing: missing.map((id) => ({ id, label: SUPPLIER_DIGEST_LABELS[id] })),
              max: DIGEST_NEXT_PICK_MAX,
              links: offers,
            },
            { signal },
          ),
        scope.context.signal,
      );
    } catch (error) {
      if (scope.outer?.aborted === true) throw error;
      // Конец чтений оборвал шаг - не сбой модели.
      if (!scope.stopped()) {
        stats.nextFailed += 1;
        this.options.log?.('supplier_digest_next_failed', { code: codeOf(error) });
      }
      return null;
    }
    const urls: string[] = [];
    for (const item of answer) {
      // Только номер из списка и с эхом своего адреса: выдуманный или чужой адрес не читается.
      const offer = offers.find((candidate) => candidate.n === item.n);
      if (offer === undefined || !echoUrlMatches(item.url, offer.url)) {
        stats.nextEchoMismatch += 1;
        continue;
      }
      if (!urls.includes(offer.url)) urls.push(offer.url);
    }
    return urls.slice(0, DIGEST_NEXT_PICK_MAX);
  }

  /**
   * Итог чтения: событие с числами и хэшем хоста; сайт закрыт заглушкой - схема сообщает это
   * вызывающему (в сводке и шорт-листе - строка для сотрудника).
   */
  private finish(
    input: SupplierDigestPagesInput,
    scope: ReadScope,
    site: SiteCacheEntry,
    stats: PagesStats,
    result: WebPage[],
  ): WebPage[] {
    const block = siteBlock(site.pages.values());
    if (block !== undefined) input.onBlocked?.(block);
    // Реально прочитанные страницы сайта (без заглушек) - для «Просмотрено страниц» (patch-150).
    input.onPagesRead?.(stats.pages);
    this.options.log?.('supplier_digest_pages', {
      scheme: 'v2',
      ...stats,
      // Чтения оборваны концом чтений: куски - из того, что успело прочитаться (patch-147).
      readsStopped: scope.stopped(),
      stubs: stubUrls(site.pages.values()).size,
      blocked: block !== undefined,
      sources: result.length,
      chars: result.reduce((sum, page) => sum + page.text.length, 0),
    });
    return result;
  }

  /**
   * Куски страниц без шаблона сайта, с оценками по словам. Заглушки закрытого сайта в куски не
   * идут. В `stats` - страницы, строки до и после вырезки шаблона и куски (patch-147: на бою
   * 11 страниц дали 0 кусков, а по событию не было видно, где всё пропало).
   */
  private chunksOf(
    site: SiteCacheEntry,
    pages: readonly ReadSitePage[],
    stems: readonly string[],
    roleOf: (page: ReadSitePage) => PageRole,
    stats: PagesStats,
  ): Chunk[] {
    // Заглушки выбрасываются, только когда сайт закрыт: две одинаковые короткие страницы
    // открытого сайта (выдача и раздел каталога) - настоящий текст.
    const closed = siteBlock(site.pages.values()) !== undefined;
    const stubs = closed ? stubUrls(site.pages.values()) : new Set<string>();
    const own = pages.filter((page) => !stubs.has(page.url));
    const template = templateLines(own.map((page) => page.lines));
    const shown = new Set<string>();
    stats.pages = own.length;
    stats.lines = own.reduce((sum, page) => sum + page.lines.length, 0);
    stats.linesKept = 0;
    stats.responseBytes = own.reduce((sum, page) => sum + (page.bytes ?? 0), 0);
    stats.textChars = own.reduce((sum, page) => sum + linesChars(page.lines), 0);
    stats.keptChars = 0;
    const chunks = own.flatMap((page) => {
      const kept = contentLines(page.lines, template, shown);
      stats.linesKept += kept.length;
      stats.keptChars += kept.reduce((sum, line) => sum + line.length, 0);
      const index = pages.indexOf(page);
      return chunkLines(kept).map((text, order) => ({
        page: index,
        role: roleOf(page),
        order,
        text,
        words: chunkWords(text, stems),
      }));
    });
    stats.chunks = chunks.length;
    stats.chunkChars = chunks.reduce((sum, chunk) => sum + chunk.text.length, 0);
    return chunks;
  }

  /**
   * Близость кусков к разделам по эмбеддингам; сбой сервиса - остаются слова. С patch-158 все
   * вызовы одной сводки - в общей очереди процесса и в пределах своего срока (вместе с
   * ожиданием места): по сроку куски отбираются по словам (`embedDeadline` в событии страниц),
   * а оставшиеся вызовы отменяются - зависший сервис не съедает потолок кандидата.
   */
  private async embed(
    chunks: Chunk[],
    query: string,
    scope: ReadScope,
    stats: PagesStats,
  ): Promise<'on' | 'off' | 'failed'> {
    const embedder = this.options.embedder;
    if (embedder === undefined) return 'off';
    const scored = chunks.filter((chunk) => chunk.words.size > 0).slice(0, EMBED_CHUNKS_MAX);
    if (scored.length === 0) return 'on';
    const queue = this.options.embedQueue ?? DIGEST_EMBED_QUEUE;
    const stop = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      stop.abort(new Error(DIGEST_EMBED_DEADLINE));
    }, this.options.embedBudgetMs ?? DIGEST_EMBED_BUDGET_MS);
    // Отмена хода (и потолок кандидата) тоже обрывает эмбеддинги.
    const signal =
      scope.outer === undefined ? stop.signal : AbortSignal.any([scope.outer, stop.signal]);
    try {
      const vectors = await queuedEmbed(queue, signal, (callSignal) =>
        embedder.embedPassages(scored.map((chunk) => chunk.text), callSignal),
      );
      const sections = await Promise.all(
        SUPPLIER_DIGEST_SECTIONS.map(async (section) => ({
          section,
          vector: await queuedEmbed(queue, signal, (callSignal) =>
            embedder.embedQuery(`${SUPPLIER_DIGEST_LABELS[section]}: ${query}`, callSignal),
          ),
        })),
      );
      scored.forEach((chunk, index) => {
        const vector = vectors[index];
        if (vector === undefined) return;
        chunk.similarity = new Map(
          sections.map(({ section, vector: target }) => [section, cosine(vector, target)]),
        );
      });
      return 'on';
    } catch (error) {
      stats.embedDeadline = timedOut;
      this.options.log?.('supplier_digest_embed_failed', {
        code: timedOut ? DIGEST_EMBED_DEADLINE : codeOf(error),
        deadline: timedOut,
        hostHash: stats.hostHash,
      });
      return 'failed';
    } finally {
      clearTimeout(timer);
      // Сбой одного вызова - остальные этой сводки не нужны: место в очереди освобождается.
      stop.abort(new Error(DIGEST_EMBED_DONE));
    }
  }

  /** Страницы под разделы: модель по карте, при сбое или без неё - слова. */
  private async pick(
    scope: ReadScope,
    query: string,
    map: readonly SiteMapEntry[],
    stems: readonly string[],
    read: ReadonlySet<string>,
  ): Promise<{ urls: string[]; by: 'model' | 'words' }> {
    const byWords = rankPagesByWords(map, {
      count: DIGEST_PICK_MAX,
      sections: PICK_ORDER,
      stems,
      exclude: read,
    });
    const picker = this.options.picker;
    if (picker === undefined) return { urls: byWords, by: 'words' };
    const offers = this.offers(map, byWords, read);
    if (offers.length === 0 || scope.stopped()) return { urls: byWords, by: 'words' };
    let numbers: number[];
    try {
      numbers = await withTimeout(
        (signal) =>
          picker.pickPages(
            {
              query,
              sections: SUPPLIER_DIGEST_SECTIONS.map((id) => ({
                id,
                label: SUPPLIER_DIGEST_LABELS[id],
              })),
              min: DIGEST_PICK_MIN,
              max: DIGEST_PICK_MAX,
              links: offers,
            },
            { signal },
          ),
        scope.context.signal,
      );
    } catch (error) {
      if (scope.outer?.aborted === true) throw error;
      // Конец чтений оборвал выбор - это не сбой модели (patch-147).
      if (!scope.stopped()) {
        this.options.log?.('supplier_digest_pick_failed', { code: codeOf(error) });
      }
      return { urls: byWords, by: 'words' };
    }
    // Только номера из предложенного списка: выдуманный адрес не читается.
    const chosen = [...new Set(numbers)]
      .map((n) => offers.find((offer) => offer.n === n)?.url)
      .filter((url): url is string => url !== undefined)
      .slice(0, DIGEST_PICK_MAX);
    for (const url of byWords) {
      if (chosen.length >= DIGEST_PICK_MIN) break;
      if (!chosen.includes(url)) chosen.push(url);
    }
    return { urls: chosen, by: 'model' };
  }

  /**
   * Ссылки для модели: сначала выбранные словами и ссылки главной (у них есть подписи), затем
   * адреса sitemap.xml; не больше `DIGEST_OFFER_MAX`.
   */
  private offers(
    map: readonly SiteMapEntry[],
    byWords: readonly string[],
    read: ReadonlySet<string>,
  ): DigestPageOffer[] {
    const ordered = [
      ...byWords.flatMap((url) => map.filter((entry) => entry.url === url)),
      ...map.filter((entry) => entry.from === 'home'),
      ...map.filter((entry) => entry.from === 'sitemap'),
    ];
    const offers: DigestPageOffer[] = [];
    const seen = new Set<string>();
    for (const entry of ordered) {
      if (offers.length >= DIGEST_OFFER_MAX) break;
      if (seen.has(entry.url) || read.has(entry.url) || !isContentUrl(entry.url)) continue;
      seen.add(entry.url);
      const title = offerTitle(entry.title);
      if (title === null) continue;
      offers.push({ n: offers.length + 1, url: entry.url, title });
    }
    return offers;
  }

  /** Карта сайта: ссылки главной, sitemap.xml и страница выдачи (из кэша, если есть). */
  private async siteMap(
    host: WebPageReadHost,
    scope: ReadScope,
    site: SiteCacheEntry,
    homePage: ReadSitePage | null,
    hit: URL,
  ): Promise<SiteMapEntry[]> {
    // Карта, собранная после конца чтений без sitemap.xml, не кэшируется: в следующий раз - полная.
    if (site.map === undefined && !scope.stopped()) {
      const sitemap = await this.sitemapUrls(host, scope, hit);
      site.sitemapUrls = sitemap.length;
      const entries = [
        ...(homePage?.links ?? []),
        ...sitemap.map((url): SiteMapEntry => ({ url, title: '', from: 'sitemap' })),
      ];
      const byUrl = new Map<string, SiteMapEntry>();
      for (const entry of entries) if (!byUrl.has(entry.url)) byUrl.set(entry.url, entry);
      site.map = [...byUrl.values()];
    }
    const map = site.map ?? homePage?.links ?? [];
    return map.some((entry) => entry.url === hit.href)
      ? map
      : [{ url: hit.href, title: '', from: 'hit' }, ...map];
  }

  /** Адреса sitemap.xml (и до двух вложенных карт индекса) того же сайта. */
  private async sitemapUrls(
    host: WebPageReadHost,
    scope: ReadScope,
    hit: URL,
  ): Promise<string[]> {
    const reader = this.options.sitemapReader;
    if (reader === undefined) return [];
    const sitemapHost: WebPageReadHost = { ...host, webPageReader: reader };
    const readXml = async (url: string): Promise<string | null> => {
      try {
        const outcome = await runAuditedWebUrlRead(sitemapHost, scope.context, url, {
          charge: false,
        });
        const page = outcome.status === 'ok' ? outcome.pages[0] : undefined;
        return page === undefined ? null : (page.html ?? page.text);
      } catch (error) {
        if (scope.outer?.aborted === true) throw error;
        return null;
      }
    };
    const root = await readXml(new URL(SITEMAP_PATH, hit).href);
    if (root === null) return [];
    const parsed = parseSitemap(root, SITEMAP_URLS_MAX);
    const own = (urls: readonly string[]): string[] =>
      urls.flatMap((url) => {
        const clean = siteUrl(url, hit);
        return clean === null ? [] : [clean];
      });
    if (!parsed.isIndex) return own(parsed.urls);
    const urls: string[] = [];
    for (const child of own(parsed.urls).slice(0, SITEMAP_CHILDREN_MAX)) {
      const xml = await readXml(child);
      if (xml === null) continue;
      urls.push(...own(parseSitemap(xml, SITEMAP_URLS_MAX - urls.length).urls));
    }
    return urls;
  }

  private async readAll(
    host: WebPageReadHost,
    scope: ReadScope,
    site: SiteCacheEntry,
    urls: readonly string[],
  ): Promise<(ReadSitePage | null)[]> {
    return mapPool(urls, READ_CONCURRENCY, (url) => this.readPage(host, scope, site, url));
  }

  /**
   * Прочитать страницу (или взять из кэша); сбой - null, отмена хода пробрасывается. После
   * конца чтений - null без чтения; оборванная им страница не кэшируется (patch-147).
   */
  private async readPage(
    host: WebPageReadHost,
    scope: ReadScope,
    site: SiteCacheEntry,
    url: string,
  ): Promise<ReadSitePage | null> {
    if (site.pages.has(url)) return site.pages.get(url) ?? null;
    // Сайт отдаёт заглушку на любой адрес: чтения на него больше не тратятся (patch-147).
    if (scope.stopped() || siteBlock(site.pages.values()) !== undefined) return null;
    let result: ReadSitePage | null = null;
    try {
      // Лимит чтений не тратится, как у дочитывания страниц (решение владельца 28.10); аудит есть
      const outcome = await runAuditedWebUrlRead(host, scope.context, url, { charge: false });
      const page = outcome.status === 'ok' ? outcome.pages[0] : undefined;
      if (page !== undefined) {
        const base = new URL(page.url);
        const lines = page.html === undefined ? plainToLines(page.text) : htmlToLines(page.html);
        result = {
          url: page.url,
          bytes: Buffer.byteLength(page.html ?? page.text, 'utf8'),
          lines,
          links: page.html === undefined ? [] : linksOf(page.html, base),
          ...stubSigns(lines, page.title ?? page.html?.match(HTML_TITLE)?.[1]),
        };
        if (!sameSite(base.hostname, new URL(url).hostname)) result = null;
      }
    } catch (error) {
      if (scope.outer?.aborted === true) throw error;
      if (scope.stopped()) return null;
      this.options.log?.('supplier_digest_page_failed', { code: codeOf(error) });
    }
    site.pages.set(url, result);
    return result;
  }
}
