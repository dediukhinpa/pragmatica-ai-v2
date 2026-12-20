/**
 * Единица цены с сайта по тексту страницы: «от 17403 руб.» без «за шт» рядом - это минимальная
 * цена неизвестно за какой тираж, а не цена за штуку. Единицу в таком случае называла модель.
 */

/** Сколько знаков после суммы смотрим на пометку единицы (до следующего числа). */
const UNIT_WINDOW_CHARS = 24;
/** Сколько знаков перед суммой смотрим на слово «от». */
const FROM_WINDOW_CHARS = 8;
/** Пробел в тексте страницы: обычный, неразрывный, сущность. */
const SPACE = '(?:[\\s\\u00a0]|&nbsp;)*';
/** Единица рядом с суммой: «/шт», «за шт», «за штуку», «за единицу», «за 1 шт». */
const UNIT_MARK =
  /(?:\/|(?<!\p{L})за\s+(?:1\s+)?|(?<!\p{L})по\s+)\s*(?:шт|штук|ед|единиц|экз)/iu;
const FROM_WORD = /(?:^|[^\p{L}])от[\s\u00a0]*$/iu;

/** Выражение для суммы: цифры подряд или с пробелами между ними («17 403»). */
function amountPattern(amount: number): RegExp | undefined {
  if (!Number.isFinite(amount) || amount <= 0) return undefined;
  const digits = Math.round(amount).toString().split('');
  const body = digits.join(SPACE);
  return new RegExp(`(?<![\\d])${body}(?![\\d])(?![.,]\\d)`, 'gu');
}

/**
 * Страница называет эту сумму после «от», и ни в одном таком месте рядом нет «за шт»/«/шт»:
 * за какой тираж цена - не сказано. Сумма не найдена после «от» (точная цена, другая запись) -
 * `false`: единицу модели не трогаем.
 */
export function unitUnclearOnPage(amount: number, texts: readonly string[]): boolean {
  const pattern = amountPattern(amount);
  if (pattern === undefined) return false;
  let fromSeen = false;
  for (const text of texts) {
    for (const match of text.matchAll(pattern)) {
      const start = match.index ?? 0;
      const before = text.slice(Math.max(0, start - FROM_WINDOW_CHARS), start);
      if (!FROM_WORD.test(before)) continue;
      fromSeen = true;
      const end = start + match[0].length;
      const after = text.slice(end, end + UNIT_WINDOW_CHARS);
      const cut = after.search(/\d/u);
      const near = cut === -1 ? after : after.slice(0, cut);
      if (UNIT_MARK.test(near)) return false;
    }
  }
  return fromSeen;
}

/** Пометка цены, у которой единица не ясна. */
export const UNIT_UNCLEAR_NOTE = 'минимальная цена на сайте, за какой тираж, не указано';
