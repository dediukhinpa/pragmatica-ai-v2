import {
  mapPool,
  runAuditedWebUrlRead,
  sanitizeWebPageText,
  type Embedder,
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
/** Срок кэша сайта: за полдня сайт поставщика заметно не меняется, а ход повторяется. */
export const SITE_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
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
  lines: PageLine[];
  links: SiteMapEntry[];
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
    if (known !== undefined && now - known.at < this.ttlMs) return known;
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

/** Параметры схемы. */
export interface SiteDigestSchemeOptions {
  /** Читатель sitemap.xml (xml отдаётся текстом); нет - карта без sitemap.xml. */
  sitemapReader?: WebPageReader | undefined;
  /** Выбор страниц моделью; нет - по словам. */
  picker?: DigestPagePicker | undefined;
  /** Сервис эмбеддингов проекта; нет - куски по словам. */
  embedder?: Embedder | undefined;
  cache?: SiteDigestCache | undefined;
  log?: ((event: string, fields: Record<string, string | number | boolean>) => void) | undefined;
}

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

  /** Эмбеддинги схемы (замер с моделью берёт их из собранного приложения). */
  get pageEmbedder(): Embedder | undefined {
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
    // Выдача на главную - одно чтение, а не два.
    const [homePage, hitPage] =
      hit.href === home
        ? await this.readPage(host, context, site, home).then((page) => [page, page] as const)
        : await Promise.all([
            this.readPage(host, context, site, home),
            this.readPage(host, context, site, hit.href),
          ]);
    const map = await this.siteMap(host, context, site, homePage, hit);
    const read = new Set<string>([home, hit.href]);
    for (const page of [homePage, hitPage]) if (page !== null) read.add(page.url);
    const pickedUrls = await this.pick(context, input.query, map, stems, read);
    const firstPass = await this.readAll(host, context, site, pickedUrls.urls);
    // Битые ссылки (страница не прочиталась) заменяются следующими по словам, один раз.
    const failed = firstPass.filter((page) => page === null).length;
    if (failed > 0) {
      const backups = rankPagesByWords(map, {
        count: DIGEST_PICK_MAX + DIGEST_PICK_BACKUPS_MAX,
        sections: PICK_ORDER,
        stems,
        exclude: new Set([...read, ...pickedUrls.urls]),
      }).slice(0, Math.min(failed, DIGEST_PICK_BACKUPS_MAX));
      firstPass.push(...(await this.readAll(host, context, site, backups)));
      pickedUrls.urls.push(...backups);
    }
    const pages = [hitPage, homePage, ...firstPass].filter(
      (page, index, all): page is ReadSitePage =>
        page !== null && all.findIndex((other) => other?.url === page.url) === index,
    );
    const roleOf = (page: ReadSitePage): PageRole =>
      page === hitPage ? 'hit' : page === homePage ? 'home' : 'other';
    let chunks = this.chunksOf(pages, stems, roleOf);
    const missing = missingSections(chunks);
    let secondPass = 0;
    if (missing.length > 0) {
      for (const url of pickedUrls.urls) read.add(url);
      for (const page of pages) read.add(page.url);
      const more = rankPagesByWords(map, {
        count: DIGEST_SECOND_PASS_PAGES,
        sections: missing,
        stems,
        exclude: read,
      });
      const extra = (await this.readAll(host, context, site, more)).filter(
        (page): page is ReadSitePage =>
          page !== null && !pages.some((known) => known.url === page.url),
      );
      secondPass = more.length;
      if (extra.length > 0) {
        pages.push(...extra);
        chunks = this.chunksOf(pages, stems, roleOf);
      }
    }
    const embedded = await this.embed(chunks, input.query);
    const picked = selectChunks(chunks, DIGEST_V2_INPUT_MAX_CHARS);
    const result = digestPagesOf(pages, picked);
    this.options.log?.('supplier_digest_pages', {
      scheme: 'v2',
      map: map.length,
      sitemap: site.sitemapUrls ?? 0,
      picker: pickedUrls.by,
      picked: pickedUrls.urls.length,
      secondPass,
      pages: pages.length,
      chunks: chunks.length,
      embed: embedded,
      sources: result.length,
      chars: result.reduce((sum, page) => sum + page.text.length, 0),
    });
    return result;
  }

  /** Куски страниц без шаблона сайта, с оценками по словам. */
  private chunksOf(
    pages: readonly ReadSitePage[],
    stems: readonly string[],
    roleOf: (page: ReadSitePage) => PageRole,
  ): Chunk[] {
    const template = templateLines(pages.map((page) => page.lines));
    const shown = new Set<string>();
    return pages.flatMap((page, pageIndex) =>
      chunkLines(contentLines(page.lines, template, shown)).map((text, order) => ({
        page: pageIndex,
        role: roleOf(page),
        order,
        text,
        words: chunkWords(text, stems),
      })),
    );
  }

  /** Близость кусков к разделам по эмбеддингам; сбой сервиса - остаются слова. */
  private async embed(chunks: Chunk[], query: string): Promise<'on' | 'off' | 'failed'> {
    const embedder = this.options.embedder;
    if (embedder === undefined) return 'off';
    const scored = chunks.filter((chunk) => chunk.words.size > 0).slice(0, EMBED_CHUNKS_MAX);
    if (scored.length === 0) return 'on';
    try {
      const vectors = await embedder.embedPassages(scored.map((chunk) => chunk.text));
      const sections = await Promise.all(
        SUPPLIER_DIGEST_SECTIONS.map(async (section) => ({
          section,
          vector: await embedder.embedQuery(`${SUPPLIER_DIGEST_LABELS[section]}: ${query}`),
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
      this.options.log?.('supplier_digest_embed_failed', { code: codeOf(error) });
      return 'failed';
    }
  }

  /** Страницы под разделы: модель по карте, при сбое или без неё - слова. */
  private async pick(
    context: ToolContext,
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
    if (offers.length === 0) return { urls: byWords, by: 'words' };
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
        context.signal,
      );
    } catch (error) {
      if (context.signal?.aborted === true) throw error;
      this.options.log?.('supplier_digest_pick_failed', { code: codeOf(error) });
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
    context: ToolContext,
    site: SiteCacheEntry,
    homePage: ReadSitePage | null,
    hit: URL,
  ): Promise<SiteMapEntry[]> {
    if (site.map === undefined) {
      const sitemap = await this.sitemapUrls(host, context, hit);
      site.sitemapUrls = sitemap.length;
      const entries = [
        ...(homePage?.links ?? []),
        ...sitemap.map((url): SiteMapEntry => ({ url, title: '', from: 'sitemap' })),
      ];
      const byUrl = new Map<string, SiteMapEntry>();
      for (const entry of entries) if (!byUrl.has(entry.url)) byUrl.set(entry.url, entry);
      site.map = [...byUrl.values()];
    }
    const map = site.map;
    return map.some((entry) => entry.url === hit.href)
      ? map
      : [{ url: hit.href, title: '', from: 'hit' }, ...map];
  }

  /** Адреса sitemap.xml (и до двух вложенных карт индекса) того же сайта. */
  private async sitemapUrls(
    host: WebPageReadHost,
    context: ToolContext,
    hit: URL,
  ): Promise<string[]> {
    const reader = this.options.sitemapReader;
    if (reader === undefined) return [];
    const sitemapHost: WebPageReadHost = { ...host, webPageReader: reader };
    const readXml = async (url: string): Promise<string | null> => {
      try {
        const outcome = await runAuditedWebUrlRead(sitemapHost, context, url, { charge: false });
        const page = outcome.status === 'ok' ? outcome.pages[0] : undefined;
        return page === undefined ? null : (page.html ?? page.text);
      } catch (error) {
        if (context.signal?.aborted === true) throw error;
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
    context: ToolContext,
    site: SiteCacheEntry,
    urls: readonly string[],
  ): Promise<(ReadSitePage | null)[]> {
    return mapPool(urls, READ_CONCURRENCY, (url) => this.readPage(host, context, site, url));
  }

  /** Прочитать страницу (или взять из кэша); сбой - null, отмена хода пробрасывается. */
  private async readPage(
    host: WebPageReadHost,
    context: ToolContext,
    site: SiteCacheEntry,
    url: string,
  ): Promise<ReadSitePage | null> {
    if (site.pages.has(url)) return site.pages.get(url) ?? null;
    let result: ReadSitePage | null = null;
    try {
      // Лимит чтений не тратится, как у дочитывания страниц (решение владельца 28.10); аудит есть
      const outcome = await runAuditedWebUrlRead(host, context, url, { charge: false });
      const page = outcome.status === 'ok' ? outcome.pages[0] : undefined;
      if (page !== undefined) {
        const base = new URL(page.url);
        result =
          page.html === undefined
            ? { url: page.url, lines: plainToLines(page.text), links: [] }
            : { url: page.url, lines: htmlToLines(page.html), links: linksOf(page.html, base) };
        if (!sameSite(base.hostname, new URL(url).hostname)) result = null;
      }
    } catch (error) {
      if (context.signal?.aborted === true) throw error;
      this.options.log?.('supplier_digest_page_failed', { code: codeOf(error) });
    }
    site.pages.set(url, result);
    return result;
  }
}
