import type { SupplierDigestSection } from './kit/domain/supplier-digest';
import { SUPPLIER_DIGEST_SECTIONS } from './kit/domain/supplier-digest';

/*
 * Карта сайта поставщика и выбор страниц для сводки по словам (patch-140, схема v2, пп.1-2).
 * Карта - ссылки главной (адрес и подпись) и адреса sitemap.xml (без подписей). Слова ищутся в
 * подписи и в пути адреса; путь обычно латиницей («/catalog/posuda/krujki/»), поэтому слова
 * запроса сравниваются и в транслите. Это запасной путь, когда модель выбора страниц не
 * настроена или ответила негодно, и единственный путь второго прохода.
 */

/** Страница карты сайта. */
export interface SiteMapEntry {
  url: string;
  /** Подпись ссылки главной; у адреса из sitemap.xml - пусто. */
  title: string;
  /** Откуда адрес: главная, sitemap.xml или выдача. */
  from: 'home' | 'sitemap' | 'hit';
}

/** Длина основы слова: «кружки/кружка», «нанесение/нанесения» сравниваются по началу. */
export const STEM_CHARS = 5;
/** Слова запроса короче не считаются признаком (предлоги, «для», «шт»). */
const QUERY_WORD_MIN_CHARS = 4;
/** Слова запроса, которые не называют товар или услугу. */
const QUERY_STOP_WORDS: ReadonlySet<string> = new Set([
  'для',
  'штук',
  'базы',
  'база',
  'нужно',
  'нужны',
  'купить',
  'заказ',
  'заказать',
  'логотипом',
]);
/** Вес слова запроса против слова раздела при выборе страницы. */
const QUERY_HIT_WEIGHT = 2;
/**
 * Разделы, под которые годится страница со словами запроса и без слов раздела: раздел каталога
 * с товаром запроса - это и есть цены (общий «Каталог» без товара запроса - нет).
 */
const QUERY_PAGE_SECTIONS: ReadonlySet<SupplierDigestSection> = new Set(['prices']);

/**
 * Признаки раздела в адресе и подписи ссылки: основы слов по-русски и латиницей. Подбор - по
 * типовым сайтам сувенирки и производства (набор patch-140), а не по конкретным сайтам.
 */
const SECTION_LINK_WORDS: Readonly<Record<SupplierDigestSection, readonly string[]>> = {
  activity: ['о-ком', 'о ком', 'о нас', 'about', 'o-kom', 'kompan', 'компан', 'company', 'o-nas'],
  production: [
    'произв',
    'proizv',
    'product',
    'нанесе',
    'nanes',
    'печат',
    'pechat',
    'print',
    'технол',
    'tehnol',
    'texnol',
    'гравир',
    'gravir',
    'вышив',
    'vyshiv',
    'брендир',
    'brend',
    'application',
    'logo',
    'услуг',
    'uslug',
    'service',
  ],
  prices: ['цен', 'прайс', 'price', 'ceny', 'tseny', 'стоим', 'stoim'],
  discounts: ['акци', 'akci', 'aktsi', 'скидк', 'skidk', 'sale', 'распрод', 'спецпр', 'special'],
  pros: ['преимущ', 'preimu', 'почему', 'pochemu', 'why', 'гарант', 'garant', 'отзыв', 'otzyv'],
  risks: [
    'доставк',
    'dostav',
    'delivery',
    'оплат',
    'oplat',
    'payment',
    'услови',
    'uslovi',
    'terms',
    'как-зак',
    'kak-zak',
    'how-to',
    'faq',
    'вопрос',
    'vopros',
    'требован',
    'trebov',
  ],
};

/** Адреса, которые страницей сводки не бывают: файлы, корзина, вход, поиск. */
const NOT_A_PAGE = new RegExp(
  [
    '\\.(?:pdf|jpe?g|png|gif|webp|svg|zip|rar|docx?|xlsx?|pptx?|mp4|avi|xml|txt|js|css)(?:$|\\?)',
    '\\/(?:cart|basket|korzina|login|auth|register|personal|search|compare|wishlist|favorites?)' +
      '(?:\\/|$)',
    '[?&](?:sort|page|PAGEN_\\d+|filter)=',
  ].join('|'),
  'iu',
);

const TRANSLIT: Readonly<Record<string, string>> = {
  а: 'a',
  б: 'b',
  в: 'v',
  г: 'g',
  д: 'd',
  е: 'e',
  ё: 'e',
  ж: 'zh',
  з: 'z',
  и: 'i',
  й: 'y',
  к: 'k',
  л: 'l',
  м: 'm',
  н: 'n',
  о: 'o',
  п: 'p',
  р: 'r',
  с: 's',
  т: 't',
  у: 'u',
  ф: 'f',
  х: 'h',
  ц: 'c',
  ч: 'ch',
  ш: 'sh',
  щ: 'sch',
  ъ: '',
  ы: 'y',
  ь: '',
  э: 'e',
  ю: 'yu',
  я: 'ya',
};
/** Другой обычный транслит тех же букв («krujki» и «kruzhki», «tseny» и «ceny»). */
const TRANSLIT_ALT: Readonly<Record<string, string>> = {
  ж: 'j',
  х: 'kh',
  ц: 'ts',
  й: 'i',
  ю: 'iu',
  я: 'ia',
  щ: 'shch',
};

export function transliterate(word: string, alt: boolean): string {
  return Array.from(word)
    .map((char) => (alt ? (TRANSLIT_ALT[char] ?? TRANSLIT[char]) : TRANSLIT[char]) ?? char)
    .join('');
}

/** Нижний регистр, «ё» как «е». */
export function normalizeWords(text: string): string {
  return text.toLowerCase().replace(/ё/gu, 'е');
}

/** Основы слов запроса (кириллица и оба транслита). */
export function queryStems(query: string): string[] {
  const stems = new Set<string>();
  for (const word of normalizeWords(query).match(/[\p{L}]+/gu) ?? []) {
    if (word.length < QUERY_WORD_MIN_CHARS || QUERY_STOP_WORDS.has(word)) continue;
    const stem = word.slice(0, STEM_CHARS);
    stems.add(stem);
    if (/[а-я]/u.test(stem)) {
      stems.add(transliterate(stem, false));
      stems.add(transliterate(stem, true));
    }
  }
  return [...stems];
}

function decodePath(url: URL): string {
  try {
    return decodeURIComponent(url.pathname);
  } catch {
    return url.pathname;
  }
}

/** Текст, по которому ищутся слова: подпись и путь адреса. */
function haystackOf(entry: SiteMapEntry): string {
  let path = '';
  try {
    path = decodePath(new URL(entry.url));
  } catch {
    path = entry.url;
  }
  return normalizeWords(`${entry.title} ${path}`);
}

/** Оценка страницы для разделов по словам: раздел -> число попаданий. */
export function sectionHits(entry: SiteMapEntry): Map<SupplierDigestSection, number> {
  const haystack = haystackOf(entry);
  const hits = new Map<SupplierDigestSection, number>();
  for (const section of SUPPLIER_DIGEST_SECTIONS) {
    const count = SECTION_LINK_WORDS[section].filter((word) => haystack.includes(word)).length;
    if (count > 0) hits.set(section, count);
  }
  return hits;
}

/** Сколько основ запроса в подписи и пути. */
export function queryHits(entry: SiteMapEntry, stems: readonly string[]): number {
  const haystack = haystackOf(entry);
  return stems.filter((stem) => haystack.includes(stem)).length;
}

/** Может ли адрес быть страницей сводки (не файл, не корзина, не поиск). */
export function isContentUrl(url: string): boolean {
  return !NOT_A_PAGE.test(url);
}

/** Один сайт: `www.` не различаем, поддомены - тот же сайт (как у читателя платформы). */
export function sameSite(a: string, b: string): boolean {
  const left = a.replace(/^www\./u, '');
  const right = b.replace(/^www\./u, '');
  return left === right || left.endsWith(`.${right}`) || right.endsWith(`.${left}`);
}

/** Адрес без якоря; не http(s) или чужой сайт - null. */
export function siteUrl(raw: string, base: URL): string | null {
  let url: URL;
  try {
    url = new URL(raw, base);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  if (!sameSite(url.hostname, base.hostname)) return null;
  url.hash = '';
  return url.href;
}

/** Параметры выбора страниц по словам. */
export interface RankOptions {
  /** Сколько страниц выбрать. */
  count: number;
  /** Разделы, под которые ищутся страницы (по порядку важности). */
  sections: readonly SupplierDigestSection[];
  /** Основы слов запроса. */
  stems: readonly string[];
  /** Адреса, которые уже прочитаны или выбраны: их не берём. */
  exclude: ReadonlySet<string>;
}

/**
 * Выбор страниц по словам. Сначала по одной лучшей странице на каждый раздел (в разделе
 * выше та, где есть и слова запроса: «Кружки» в каталоге лучше общего «Каталога»), затем
 * добор лучшими по сумме. Порядок детерминирован: при равенстве - порядок карты.
 */
export function rankPagesByWords(entries: readonly SiteMapEntry[], options: RankOptions): string[] {
  const scored = entries
    .filter((entry) => !options.exclude.has(entry.url) && isContentUrl(entry.url))
    .map((entry, index) => {
      const sections = sectionHits(entry);
      const query = queryHits(entry, options.stems);
      const total = [...sections.values()].reduce((sum, value) => sum + value, 0);
      return { entry, index, sections, query, total: total + QUERY_HIT_WEIGHT * query };
    })
    .filter((item) => item.total > 0);
  const picked: string[] = [];
  const take = (url: string): void => {
    if (picked.length < options.count && !picked.includes(url)) picked.push(url);
  };
  for (const section of options.sections) {
    const fits = (item: (typeof scored)[number]): boolean =>
      item.sections.has(section) || (QUERY_PAGE_SECTIONS.has(section) && item.query > 0);
    const best = scored
      .filter((item) => fits(item) && !picked.includes(item.entry.url))
      .sort(
        (a, b) =>
          b.query - a.query ||
          (b.sections.get(section) ?? 0) - (a.sections.get(section) ?? 0) ||
          a.index - b.index,
      )[0];
    if (best !== undefined) take(best.entry.url);
  }
  for (const item of [...scored].sort((a, b) => b.total - a.total || a.index - b.index)) {
    take(item.entry.url);
  }
  return picked;
}
