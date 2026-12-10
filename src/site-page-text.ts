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
const SKIPPED_BLOCK = /<(script|style|noscript|svg|template|head)\b[^>]*>/giu;
/** Открывающий тег такого блока без пары: битая разметка не должна пускать скрипт в текст. */
const SKIPPED_OPEN = /<(script|style|noscript|svg|template)\b[^>]*>/giu;
/** Блоки с кодом: незакрытый хвост вырезается всегда (код в текст не идёт). */
const CODE_BLOCKS: ReadonlySet<string> = new Set(['script', 'style']);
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
/**
 * Блок с видимым текстом не длиннее - одна строка: карточка товара («название, Цена, 161 р., Под
 * заказ»), цифра с подписью («3 недели» + «срок производства»), строка сетки цен. Иначе строки
 * карточки рвутся, короткие из них («Цена», «Под заказ») уходят как шаблон, а цитата - целиком.
 */
export const ROW_MAX_CHARS = 160;
/** Сколько кусков разметки внутри такого блока просматривается: защита от разбора вширь. */
const ROW_MAX_PARTS = 400;
const VOID_BLOCK_TAG = /^<(?:br|hr)\b/iu;
const TAG_NAME = /^<\/?([a-zA-Z][a-zA-Z0-9:-]*)/u;
const NOT_VISIBLE = /[\s\uE000\uE001]/gu;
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
// «breadcrumb» - только целым классом (patch-150): флаг темы `compact-breadcrumbs-N` у обёртки
// страницы - не крошки.
const DIV_MENU_CLASS =
  /(?:main|top|header|mobile|nav|side)[-_]?(?:menu|nav)|navbar|(?<![\w-])breadcrumbs?(?![\w-])/iu;
/**
 * Список - меню, только если menu/nav/breadcrumb - целая часть класса (между `-`, `_`, пробелом),
 * patch-150: подстрокой ловились «canvas», «unavailable» - каталоги и прайсы часто в ul.
 * «price-menu», «catalog-nav-items» проходят сюда, их держит доля текста (ниже).
 */
const LIST_MENU_CLASS = /(?<![a-z0-9])(?:menu|nav|navbar|navigation|breadcrumbs?)(?![a-z0-9])/iu;
/**
 * Доля текста страницы вне ссылок, больше которой блок меню не считается (patch-150). Класс
 * ищется подстрокой, и обёртка всей страницы с флагами темы в классе (`compact-breadcrumbs-N`,
 * `wides_menu`, `page-header-wrapper`) выглядела как меню: вырезалось всё тело, на каждой
 * странице сайта оставались одни шапка и подвал, а их снимала вырезка повторов. Меню - подписи
 * ссылок: замер на сайте боевого случая 10.12 (главная и раздел каталога) - у меню и подменю
 * 0-4% текста страницы вне ссылок, у обёртки страницы 41% (главная) и 94% (каталог). Порог 25%
 * - с запасом в обе стороны. Такой блок остаётся, а меню внутри него вырезаются по отдельности.
 * Доля всего видимого текста не годится: мега-меню на главной - 79% её текста.
 */
export const MENU_PLAIN_TEXT_SHARE_MAX = 0.25;
/** Тег и ссылка целиком для оценки доли (грубо, без разбора кавычек). */
const ROUGH_TAG = /<[^>]*>/gu;
const ROUGH_ANCHOR = /<a\b[\s\S]*?<\/a\s*>/giu;
const ANY_SPACE = /\s+/gu;

/** Видимых знаков вне ссылок в разметке (грубо: без ссылок, тегов и пробелов). */
function plainTextChars(html: string): number {
  return html.replace(ROUGH_ANCHOR, ' ').replace(ROUGH_TAG, '').replace(ANY_SPACE, '').length;
}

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

/** Самозакрытый тег (`<svg ... />`): содержимого у него нет. */
const selfClosed = (tag: string): boolean => tag.endsWith('/>');

/**
 * Хвост после блоков без пары (patch-150). Самозакрытый тег - только тег (раньше от `<svg/>`
 * вырезался весь хвост страницы). Незакрытые script и style - хвост целиком: это код. Незакрытые
 * svg, noscript, template - хвост, только если в нём не больше `MENU_PLAIN_TEXT_SHARE_MAX`
 * текста страницы вне ссылок, иначе только тег: битая иконка не должна съедать каталог.
 */
function cutUnclosedTail(html: string): string {
  let total: number | undefined;
  let out = '';
  let cursor = 0;
  SKIPPED_OPEN.lastIndex = 0;
  for (let open = SKIPPED_OPEN.exec(html); open !== null; open = SKIPPED_OPEN.exec(html)) {
    const name = (open[1] ?? '').toLowerCase();
    const before = `${out}${html.slice(cursor, open.index)} `;
    if (!selfClosed(open[0]) && CODE_BLOCKS.has(name)) return before;
    if (!selfClosed(open[0])) {
      total ??= plainTextChars(html);
      const tail = plainTextChars(html.slice(open.index));
      if (tail <= MENU_PLAIN_TEXT_SHARE_MAX * total) return before;
    }
    out = before;
    cursor = open.index + open[0].length;
  }
  return out + html.slice(cursor);
}

/** Вырезать закрытые блоки без видимого текста; без закрытия - см. `cutUnclosedTail`. */
function stripSkipped(html: string): string {
  const closers = new Map<string, RegExp | null>();
  let out = '';
  let cursor = 0;
  SKIPPED_BLOCK.lastIndex = 0;
  for (let open = SKIPPED_BLOCK.exec(html); open !== null; open = SKIPPED_BLOCK.exec(html)) {
    const name = (open[1] ?? '').toLowerCase();
    // Самозакрытый `<svg/>` - только тег: иначе вырезалось бы всё до чужого `</svg>`.
    if (selfClosed(open[0])) {
      out += `${html.slice(cursor, open.index)} `;
      cursor = open.index + open[0].length;
      continue;
    }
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
  return cutUnclosedTail(out + html.slice(cursor));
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
  let pageChars: number | undefined;
  for (const open of html.matchAll(MENU_OPEN)) {
    const start = open.index ?? 0;
    if (start < cursor) continue;
    const name = (open[1] ?? open[2] ?? '').toLowerCase();
    if (name === 'div' && !DIV_MENU_CLASS.test(open[0])) continue;
    if ((name === 'ul' || name === 'ol') && !LIST_MENU_CLASS.test(open[0])) continue;
    let byOpen = pairs.get(name);
    if (byOpen === undefined) {
      byOpen = pairTags(html, name);
      pairs.set(name, byOpen);
    }
    const end = byOpen.get(start) ?? -1;
    if (end < 0) continue;
    // Блок с заметной частью текста страницы вне ссылок - обёртка, а не меню: разбор идёт
    // внутрь него, вложенные меню вырезаются сами.
    pageChars ??= plainTextChars(html);
    if (plainTextChars(html.slice(start, end)) > MENU_PLAIN_TEXT_SHARE_MAX * pageChars) continue;
    out += `${html.slice(cursor, start)}\n`;
    cursor = end;
  }
  return out + html.slice(cursor);
}

/** Открытый блочный тег при разборе: имя, место в выводе и видимых знаков до него. */
interface OpenBlock {
  name: string;
  start: number;
  chars: number;
}

/**
 * Теги в текст: блочный тег - граница строки, прочие - пробел. Короткий блок (не длиннее
 * `ROW_MAX_CHARS` видимых знаков) после закрытия собирается в одну строку.
 */
function tagsToLines(visible: string): string {
  const parts: string[] = [];
  const stack: OpenBlock[] = [];
  let chars = 0;
  let cursor = 0;
  for (const match of visible.matchAll(ANY_TAG)) {
    const tag = match[0];
    const between = visible.slice(cursor, match.index);
    parts.push(between);
    chars += between.replace(NOT_VISIBLE, '').length;
    cursor = (match.index ?? 0) + tag.length;
    if (!BLOCK_TAG_NAME.test(tag)) {
      parts.push(' ');
      continue;
    }
    parts.push('\n');
    if (VOID_BLOCK_TAG.test(tag) || tag.endsWith('/>')) continue;
    const name = (TAG_NAME.exec(tag)?.[1] ?? '').toLowerCase();
    if (!tag.startsWith('</')) {
      stack.push({ name, start: parts.length - 1, chars });
      continue;
    }
    // Незакрытые вложенные (li, p без пары) закрываются вместе с внешним блоком.
    let at = stack.length - 1;
    while (at >= 0 && stack[at]?.name !== name) at -= 1;
    const open = stack[at];
    if (open === undefined) continue;
    stack.length = at;
    const end = parts.length - 1;
    if (chars - open.chars > ROW_MAX_CHARS || end - open.start > ROW_MAX_PARTS) continue;
    for (let index = open.start + 1; index < end; index += 1) {
      if (parts[index] === '\n') parts[index] = ' ';
    }
  }
  parts.push(visible.slice(cursor));
  return parts.join('');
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
 * Видимый текст страницы строками: блочный тег - граница строки, прочие теги - пробел; короткий
 * блок (карточка, плашка, строка сетки цен) - одна строка.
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
  const text = tagsToLines(visible);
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
