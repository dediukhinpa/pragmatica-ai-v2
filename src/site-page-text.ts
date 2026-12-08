/*
 * Своя очистка страницы сайта поставщика для сводки п.5 (patch-140, схема v2). Платформенный
 * `htmlToText` отдаёт текст одной строкой до 12 000 знаков, а тег ищет шаблоном `<[^>]*>`: на
 * атрибутах со знаком `>` внутри кавычек (`data-itemTitle="<span>...</span>"`) в текст шли
 * куски разметки. Здесь тег разбирается с учётом кавычек, блочные теги дают перевод строки
 * (строки нужны, чтобы вырезать повторяющееся меню и подвал по сайту), а пробелы, сущности и
 * управляющие знаки чистятся так же, как у платформы: эталонные фрагменты набора, записанные по
 * её тексту, совпадают и с этим текстом.
 */

const COMMENT_OPEN = '<!--';
const COMMENT_CLOSE = '-->';
/** Блоки без видимого текста: вырезаются вместе с содержимым. */
const SKIPPED_BLOCK = /<(script|style|noscript|svg|template|head)\b/giu;
/** Незакрытый хвост такого блока: битая разметка не должна пускать скрипт в текст. */
const SKIPPED_TAIL = /<(?:script|style|noscript|svg|template)\b[\s\S]*$/iu;
/** Самый длинный тег, который разбираем (атрибуты с кавычками): защита от разбора вширь. */
const TAG_MAX_CHARS = 4000;
/**
 * Тег целиком: значения атрибутов в кавычках могут содержать `>` и `<`. Повторы ограничены,
 * разбор линейный.
 */
const ANY_TAG = new RegExp(
  `<\\/?[a-zA-Z][a-zA-Z0-9:-]*(?:"[^"]{0,${TAG_MAX_CHARS}}"|'[^']{0,${TAG_MAX_CHARS}}'|` +
    `[^"'<>]){0,${TAG_MAX_CHARS}}>`,
  'gu',
);
/**
 * Блочные теги: граница строки. Ячейки таблицы (td, th) - не граница: строка таблицы цен
 * («Деколь, начальные расходы 9800, тираж от 36, цена 200») должна остаться одной строкой.
 */
const BLOCK_TAG_NAME = new RegExp(
  '^<\\/?(?:p|div|br|li|ul|ol|tr|table|h[1-6]|section|article|header|footer|main|' +
    'aside|dl|dt|dd|form|label|button|option|select|blockquote|figcaption|figure|nav|hr|' +
    'tbody|thead)\\b',
  'iu',
);
/** Остатки разметки в тексте (битые теги, атрибуты): в текст для модели не идут. */
const MARKUP_LEFTOVER = new RegExp(
  `[a-zA-Z][\\w:-]{0,40}=(?:"[^"\\n]{0,${TAG_MAX_CHARS}}"|'[^'\\n]{0,${TAG_MAX_CHARS}}')` +
    '|<\\/?[a-zA-Z][^<>\\n]{0,200}>?|\\/?>',
  'gu',
);
const CONTROL_CHARS = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;
const SPACE_RUN = /[^\S\n]+/gu;
const MAX_CODE_POINT = 0x10ffff;
const HEX = 16;
const DECIMAL = 10;

/** Именованные сущности: тот же список, что у платформы. */
const NAMED_ENTITIES: Readonly<Record<string, string>> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  laquo: '«',
  raquo: '»',
  mdash: '—',
  ndash: '–',
  hellip: '…',
  copy: '©',
  reg: '®',
  bull: '•',
  middot: '·',
  deg: '°',
  plusmn: '±',
  sect: '§',
  euro: '€',
};

/** Меню по разметке: как у платформы (nav, списки и обёртки с menu/nav в классе). */
const MENU_ATTR_MAX_CHARS = 2000;
const MENU_VALUE_CHARS = '[^"\'>]{0,512}';
const MENU_OPEN = new RegExp(
  `<(ul|ol|div)\\b(?=[^>]{0,${MENU_ATTR_MAX_CHARS}}\\b(?:class|id)\\s*=\\s*["']` +
    `${MENU_VALUE_CHARS}(?:menu|nav|breadcrumb)${MENU_VALUE_CHARS}["'])[^>]*>|<(nav)\\b[^>]*>`,
  'giu',
);
const DIV_MENU_CLASS = /(?:main|top|header|mobile|nav|side)[-_]?(?:menu|nav)|navbar|breadcrumb/iu;

/** Начало и конец подписи ссылки в тексте (знаки частной области: в тексте страниц их нет). */
const LINK_OPEN_MARK = '\uE000';
const LINK_CLOSE_MARK = '\uE001';
const LINK_MARKS = /[\uE000\uE001]/gu;
const ANCHOR_OPEN_TAG = new RegExp(
  `<a\\b(?:"[^"]{0,${TAG_MAX_CHARS}}"|'[^']{0,${TAG_MAX_CHARS}}'|[^"'<>]){0,${TAG_MAX_CHARS}}>`,
  'giu',
);
const ANCHOR_CLOSE_TAG = /<\/a\s*>/giu;
const LETTER_OR_DIGIT = /[\p{L}\p{N}]/u;

/** Строка видимого текста и признак «только подписи ссылок» (меню, списки ссылок). */
export interface PageLine {
  text: string;
  link: boolean;
}

/** Ссылка страницы: адрес как в разметке и подпись. */
export interface PageAnchor {
  href: string;
  text: string;
}

const ANCHOR = new RegExp(
  `<a\\b((?:"[^"]{0,${TAG_MAX_CHARS}}"|'[^']{0,${TAG_MAX_CHARS}}'|[^"'<>]){0,${TAG_MAX_CHARS}})>` +
    '([\\s\\S]{0,2000}?)<\\/a\\s*>',
  'giu',
);
const HREF = /\shref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/iu;
/** Подпись ссылки длиннее - это карточка, а не навигация. */
const ANCHOR_TEXT_MAX_CHARS = 120;

function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/giu, (whole, body: string) => {
    if (body.startsWith('#')) {
      const hex = body[1] === 'x' || body[1] === 'X';
      const code = parseInt(body.slice(hex ? 2 : 1), hex ? HEX : DECIMAL);
      if (!Number.isFinite(code) || code <= 0 || code > MAX_CODE_POINT) return ' ';
      return String.fromCodePoint(code);
    }
    return NAMED_ENTITIES[body.toLowerCase()] ?? whole;
  });
}

function stripComments(html: string): string {
  let out = '';
  let cursor = 0;
  for (let open = html.indexOf(COMMENT_OPEN); open >= 0; ) {
    const close = html.indexOf(COMMENT_CLOSE, open + COMMENT_OPEN.length);
    if (close < 0) break;
    out += `${html.slice(cursor, open)} `;
    cursor = close + COMMENT_CLOSE.length;
    open = html.indexOf(COMMENT_OPEN, cursor);
  }
  return out + html.slice(cursor);
}

/** Вырезать закрытые блоки без видимого текста; без закрытия - хвост целиком. */
function stripSkipped(html: string): string {
  const closers = new Map<string, RegExp | null>();
  let out = '';
  let cursor = 0;
  SKIPPED_BLOCK.lastIndex = 0;
  for (let open = SKIPPED_BLOCK.exec(html); open !== null; open = SKIPPED_BLOCK.exec(html)) {
    const name = (open[1] ?? '').toLowerCase();
    if (!closers.has(name)) closers.set(name, new RegExp(`<\\/${name}\\s*>`, 'giu'));
    const closer = closers.get(name);
    if (closer === null || closer === undefined) continue;
    closer.lastIndex = open.index + open[0].length;
    const close = closer.exec(html);
    if (close === null) {
      closers.set(name, null);
      continue;
    }
    out += `${html.slice(cursor, open.index)} `;
    cursor = close.index + close[0].length;
    SKIPPED_BLOCK.lastIndex = cursor;
  }
  return (out + html.slice(cursor)).replace(SKIPPED_TAIL, ' ');
}

/** Пары тегов одного имени: позиция открывающего -> позиция после закрывающего. */
function pairTags(html: string, name: string): Map<number, number> {
  const tag = new RegExp(`<(/?)${name}\\b[^>]*>`, 'giu');
  const pairs = new Map<number, number>();
  const stack: number[] = [];
  for (const match of html.matchAll(tag)) {
    const index = match.index ?? 0;
    if (match[1] !== '/') {
      stack.push(index);
      continue;
    }
    const opened = stack.pop();
    if (opened !== undefined) pairs.set(opened, index + match[0].length);
  }
  return pairs;
}

/** Вырезать блоки меню по разметке (без пары закрывающего тега блок остаётся). */
function stripMenus(html: string): string {
  const pairs = new Map<string, Map<number, number>>();
  let out = '';
  let cursor = 0;
  for (const open of html.matchAll(MENU_OPEN)) {
    const start = open.index ?? 0;
    if (start < cursor) continue;
    const name = (open[1] ?? open[2] ?? '').toLowerCase();
    if (name === 'div' && !DIV_MENU_CLASS.test(open[0])) continue;
    let byOpen = pairs.get(name);
    if (byOpen === undefined) {
      byOpen = pairTags(html, name);
      pairs.set(name, byOpen);
    }
    const end = byOpen.get(start) ?? -1;
    if (end < 0) continue;
    out += `${html.slice(cursor, start)}\n`;
    cursor = end;
  }
  return out + html.slice(cursor);
}

/** Строка текста: без управляющих знаков, остатков разметки и лишних пробелов. */
export function cleanLine(line: string): string {
  return line
    .replace(CONTROL_CHARS, ' ')
    .replace(MARKUP_LEFTOVER, ' ')
    .replace(SPACE_RUN, ' ')
    .trim();
}

/**
 * Видимый текст страницы строками: блочный тег - граница строки, прочие теги - пробел.
 * Меню по разметке вырезается, как у платформы; остальное шаблонное (меню без разметки,
 * подвал, баннеры) вырезает сравнение страниц сайта (`supplier-digest-v2.ts`). У строки -
 * признак, что весь её текст - подписи ссылок: меню, собранное в одну строку, длинное, но
 * содержанием не является.
 */
export function htmlToLines(html: string): PageLine[] {
  // Переводы строк исходника - не границы текста (платформа их тоже схлопывает): границы
  // строк дают только блочные теги.
  const visible = stripMenus(stripSkipped(stripComments(html)))
    .replace(/\s+/gu, ' ')
    .replace(ANCHOR_OPEN_TAG, ` ${LINK_OPEN_MARK}`)
    .replace(ANCHOR_CLOSE_TAG, `${LINK_CLOSE_MARK} `);
  const text = visible.replace(ANY_TAG, (tag) => (BLOCK_TAG_NAME.test(tag) ? '\n' : ' '));
  const raw = decodeEntities(text)
    .replace(CONTROL_CHARS, (char) => (char === '\n' ? '\n' : ' '))
    .split('\n');
  const out: PageLine[] = [];
  // Ссылка может охватывать блоки: признак «внутри ссылки» переходит со строки на строку.
  let inside = false;
  for (const line of raw) {
    let outside = '';
    for (const char of line) {
      if (char === LINK_OPEN_MARK) inside = true;
      else if (char === LINK_CLOSE_MARK) inside = false;
      else if (!inside) outside += char;
    }
    const clean = cleanLine(line.replace(LINK_MARKS, ' '));
    if (clean !== '') out.push({ text: clean, link: !LETTER_OR_DIGIT.test(outside) });
  }
  return out;
}

/** Текст обычной страницы (text/plain): строки как есть, ссылок нет. */
export function plainToLines(text: string): PageLine[] {
  return text
    .split(/\r?\n/u)
    .map(cleanLine)
    .filter((line) => line !== '')
    .map((line) => ({ text: line, link: false }));
}

/** Ссылки страницы с подписями (подпись без тегов, короче предела). */
export function htmlAnchors(html: string): PageAnchor[] {
  const out: PageAnchor[] = [];
  for (const match of stripSkipped(stripComments(html)).matchAll(ANCHOR)) {
    const href = HREF.exec(` ${match[1] ?? ''}`);
    const value = (href?.[1] ?? href?.[2] ?? href?.[3] ?? '').trim();
    if (value === '') continue;
    const text = cleanLine(decodeEntities((match[2] ?? '').replace(ANY_TAG, ' ')));
    out.push({ href: decodeEntities(value), text: text.slice(0, ANCHOR_TEXT_MAX_CHARS) });
  }
  return out;
}

const SITEMAP_LOC = /<loc>\s*(?:<!\[CDATA\[)?\s*([^<\s\]]{1,2000})\s*(?:\]\]>)?\s*<\/loc>/giu;
const SITEMAP_INDEX = /<sitemapindex\b/iu;

/** Разбор sitemap.xml: адреса страниц и, если это индекс, адреса вложенных карт. */
export interface SitemapEntries {
  isIndex: boolean;
  urls: string[];
}

/** Адреса из sitemap.xml (свой разбор: читатель платформы xml не отдаёт текстом). */
export function parseSitemap(xml: string, max: number): SitemapEntries {
  const urls: string[] = [];
  for (const match of xml.matchAll(SITEMAP_LOC)) {
    if (urls.length >= max) break;
    const url = decodeEntities(match[1] ?? '');
    if (url !== '') urls.push(url);
  }
  return { isIndex: SITEMAP_INDEX.test(xml), urls };
}
