/** Разбор XML и адресов xlsx, общий для правки строк и остальной работы с книгой. */

const LETTERS = 26;
const CODE_BEFORE_A = 64;

export const ROW = /<row\b([^>]*?)(?:\/>|>([\s\S]*?)<\/row>)/g;
export const CELL = /<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g;
export const SHEET_DATA = /<sheetData\s*\/>|<sheetData\b[^>]*>[\s\S]*?<\/sheetData>/;

/** Номер столбца по буквам: A - 1. */
export function columnNumber(letters: string): number {
  let number = 0;
  for (const letter of letters) number = number * LETTERS + letter.charCodeAt(0) - CODE_BEFORE_A;
  return number;
}

/** Убрать XML-экранирование. */
export function decodeXml(text: string): string {
  return text
    .replace(/&#x([0-9a-f]+);/gi, (_all, hex: string) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_all, code: string) => String.fromCodePoint(Number(code)))
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&apos;', "'")
    .replaceAll('&amp;', '&');
}

/** Значение атрибута тега. */
export function attribute(tag: string, name: string): string | undefined {
  const found = new RegExp(`(?:^|\\s)${name}="([^"]*)"`).exec(tag)?.[1];
  return found === undefined ? undefined : decodeXml(found);
}

/** Путь части по ссылке из `_rels` части `from`. */
export function resolveTarget(from: string, target: string): string {
  if (target.startsWith('/')) return target.slice(1);
  const path = from.split('/').slice(0, -1);
  for (const piece of target.split('/')) {
    if (piece === '..') path.pop();
    else if (piece !== '.') path.push(piece);
  }
  return path.join('/');
}

/** Путь файла связей части. */
export const relsOf = (part: string): string => part.replace(/([^/]+)$/, '_rels/$1.rels');
