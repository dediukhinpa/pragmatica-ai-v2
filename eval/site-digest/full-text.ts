import { WEB_PAGE_TEXT_MAX_CHARS } from '@business-ai/adapters';

/*
 * Полный очищенный текст страницы - той же очисткой, что у `DirectWebPageReader` платформы
 * (`@business-ai/adapters` 1.3.3, direct-web-page-reader/html-text.ts), но без предела
 * 12 000 знаков: по нему пишется эталон, а цитата за пределом показывает, что текущая схема
 * её не видит. Нужные функции платформа не экспортирует, поэтому здесь их копия. Расхождение
 * с платформой ловится сверкой: обрезка полного текста по пределу обязана совпасть с текстом
 * читателя (`truncatedLikePlatform`), это проверяют тесты и запись набора по каждой странице.
 */

/** Предел текста страницы у читателя платформы, знаков. */
export const PLATFORM_PAGE_TEXT_MAX_CHARS = WEB_PAGE_TEXT_MAX_CHARS;

const ELLIPSIS = '…';
const MAX_CODE_POINT = 0x10ffff;
const HEX = 16;
const DECIMAL = 10;
/** Без обрезки: полный текст. */
const UNLIMITED = Number.MAX_SAFE_INTEGER;
const CONTROL_CHARS = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;
const WHITESPACE_RUN = /\s+/gu;
const COMMENT_OPEN = '<!--';
const COMMENT_CLOSE = '-->';
const SKIPPED_OPEN = /<(script|style|noscript|svg|template)\b/giu;
const SKIPPED_TAIL = /<(?:script|style|noscript|svg|template)\b[\s\S]*$/iu;
const BLOCK_TAGS =
  /<\/?(?:p|div|br|li|ul|ol|tr|td|th|table|h[1-6]|section|article|header|footer)\b[^>]*>/giu;
const ANY_TAG = /<[^>]*>/gu;
const MAX_TAG_ATTRS_CHARS = 2000;
const MAX_ATTR_VALUE_CHARS = 512;
const ATTR_VALUE_CHARS = `[^"'>]{0,${MAX_ATTR_VALUE_CHARS}}`;
const MENU_CLASS_ATTR =
  `(?=[^>]{0,${MAX_TAG_ATTRS_CHARS}}\\b(?:class|id)\\s*=\\s*["']${ATTR_VALUE_CHARS}` +
  `(?:menu|nav|breadcrumb)${ATTR_VALUE_CHARS}["'])`;
const MENU_OPEN = new RegExp(`<(ul|ol|div)\\b${MENU_CLASS_ATTR}[^>]*>|<(nav)\\b[^>]*>`, 'giu');
const DIV_MENU_CLASS = /(?:main|top|header|mobile|nav|side)[-_]?(?:menu|nav)|navbar|breadcrumb/iu;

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

/** Очистка текста платформы: управляющие символы, пробелы, обрезка с многоточием. */
export function cleanText(text: string, max: number): string {
  const plain = text.replace(CONTROL_CHARS, ' ').replace(WHITESPACE_RUN, ' ').trim();
  const symbols = Array.from(plain);
  if (symbols.length <= max) return plain;
  return `${symbols.slice(0, max - ELLIPSIS.length).join('').trimEnd()}${ELLIPSIS}`;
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

function stripSkippedBlocks(html: string): string {
  const closeByName = new Map<string, RegExp | null>();
  let out = '';
  let cursor = 0;
  SKIPPED_OPEN.lastIndex = 0;
  for (let open = SKIPPED_OPEN.exec(html); open !== null; open = SKIPPED_OPEN.exec(html)) {
    const name = (open[1] ?? '').toLowerCase();
    if (!closeByName.has(name)) closeByName.set(name, new RegExp(`<\\/${name}\\s*>`, 'giu'));
    const closer = closeByName.get(name);
    if (closer === null || closer === undefined) continue;
    closer.lastIndex = open.index + open[0].length;
    const close = closer.exec(html);
    if (close === null) {
      closeByName.set(name, null);
      continue;
    }
    out += `${html.slice(cursor, open.index)} `;
    cursor = close.index + close[0].length;
    SKIPPED_OPEN.lastIndex = cursor;
  }
  return out + html.slice(cursor);
}

function stripSkipped(html: string): string {
  return stripSkippedBlocks(stripComments(html)).replace(SKIPPED_TAIL, ' ');
}

function replaceTags(text: string, pattern: RegExp, replacement: string): string {
  const headEnd = text.lastIndexOf('>') + 1;
  return text.slice(0, headEnd).replace(pattern, replacement) + text.slice(headEnd);
}

function pairTags(html: string, name: string): Map<number, number> {
  const tag = new RegExp(`<(/?)${name}\\b[^>]*>`, 'giu');
  const pairs = new Map<number, number>();
  const stack: number[] = [];
  for (const m of html.matchAll(tag)) {
    const index = m.index ?? 0;
    if (m[1] !== '/') {
      stack.push(index);
      continue;
    }
    const opened = stack.pop();
    if (opened !== undefined) pairs.set(opened, index + m[0].length);
  }
  return pairs;
}

function stripMenus(html: string): string {
  const pairs = new Map<string, Map<number, number>>();
  const headEnd = html.lastIndexOf('>') + 1;
  const head = html.slice(0, headEnd);
  let out = '';
  let cursor = 0;
  for (const open of head.matchAll(MENU_OPEN)) {
    const start = open.index ?? 0;
    if (start < cursor) continue;
    const name = (open[1] ?? open[2] ?? '').toLowerCase();
    if (name === 'div' && !DIV_MENU_CLASS.test(open[0])) continue;
    let byOpen = pairs.get(name);
    if (byOpen === undefined) {
      byOpen = pairTags(head, name);
      pairs.set(name, byOpen);
    }
    const end = byOpen.get(start) ?? -1;
    if (end < 0) continue;
    out += `${html.slice(cursor, start)} `;
    cursor = end;
  }
  return out + html.slice(cursor);
}

function plainText(html: string): string {
  const spaced = replaceTags(replaceTags(html, BLOCK_TAGS, ' '), ANY_TAG, ' ');
  return cleanText(decodeEntities(spaced), UNLIMITED);
}

/**
 * Полный видимый текст страницы без предела. `html` - уже раскодированная разметка (её отдаёт
 * `readUrl` платформы), `plain` - страница пришла как text/plain.
 */
export function fullPageText(html: string, plain: boolean): string {
  return plain ? cleanText(html, UNLIMITED) : plainText(stripMenus(stripSkipped(html)));
}

/** Полный текст, обрезанный так же, как его обрезает читатель платформы. */
export function truncatedLikePlatform(full: string): string {
  return cleanText(full, PLATFORM_PAGE_TEXT_MAX_CHARS);
}

/** Длина текста в символах (а не в UTF-16), как считает платформа. */
export function symbolCount(text: string): number {
  return Array.from(text).length;
}
