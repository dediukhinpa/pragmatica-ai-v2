import type { KnowledgeSearch } from './kit/ports/knowledge-search.owned';

/**
 * Раздел документа (слайд, лист) целиком. Индекс режет документ на фрагменты по размеру, и
 * один слайд лежит в двух-трёх соседних фрагментах с общим заголовком; поиск отдаёт лучший
 * фрагмент документа, а цена может быть в соседнем. Раздел собирается чтением соседних
 * фрагментов (`knowledge_chunks`), поиск и индекс не меняются.
 */

/** Порт знаний, который умеет отдать раздел найденного фрагмента. */
export interface SectionAwareKnowledge extends KnowledgeSearch {
  /** Текст раздела по документу и началу найденного фрагмента; нет раздела - undefined. */
  sectionOf?(documentId: string, snippet: string): Promise<string | undefined>;
}

/** Фрагмент документа: порядковый номер и текст. */
export interface DocumentChunk {
  index: number;
  content: string;
}

/** Сколько соседних фрагментов в каждую сторону проверяется на общий заголовок. */
export const SECTION_NEIGHBOR_WINDOW = 3;
/** Заголовок раздела: первая строка фрагмента вида «## Слайд 6: ...». */
const HEADING = /^#{1,6}\s+\S/u;
/** Метка пропущенной картинки: в отрывок не идёт. */
const IMAGE_MARK = /\[изображение пропущено\]/giu;

/** Первая непустая строка фрагмента. */
function firstLine(content: string): string {
  return content.split('\n').find((line) => line.trim() !== '')?.trim() ?? '';
}

/** Самое короткое совпадение конца и начала соседних фрагментов, которое считается перекрытием. */
const OVERLAP_MIN_CHARS = 20;

/** Склейка соседних фрагментов: перекрытие (конец первого = начало второго) берётся один раз. */
function joinOverlapping(head: string, tail: string): string {
  if (head === '') return tail;
  const longest = Math.min(head.length, tail.length);
  for (let size = longest; size >= OVERLAP_MIN_CHARS; size -= 1) {
    if (head.endsWith(tail.slice(0, size))) return head + tail.slice(size);
  }
  return `${head}\n${tail}`;
}

/**
 * Текст раздела найденного фрагмента: сам фрагмент и подряд идущие соседи с тем же заголовком
 * первой строки. Фрагмент без заголовка раздела не расширяется (вернёт undefined). Повторы
 * заголовка и строки следующего раздела (хвост фрагмента) в текст не входят.
 */
export function sectionText(
  chunks: readonly DocumentChunk[],
  hitIndex: number,
): string | undefined {
  const byIndex = new Map(chunks.map((chunk) => [chunk.index, chunk.content]));
  const hit = byIndex.get(hitIndex);
  if (hit === undefined) return undefined;
  const heading = firstLine(hit);
  if (!HEADING.test(heading)) return undefined;
  const same = (index: number): boolean => {
    const content = byIndex.get(index);
    return content !== undefined && firstLine(content) === heading;
  };
  let from = hitIndex;
  let to = hitIndex;
  while (from - 1 >= hitIndex - SECTION_NEIGHBOR_WINDOW && same(from - 1)) from -= 1;
  while (to + 1 <= hitIndex + SECTION_NEIGHBOR_WINDOW && same(to + 1)) to += 1;
  let body = '';
  for (let index = from; index <= to; index += 1) {
    const content = (byIndex.get(index) ?? '').trim();
    const rest = content.startsWith(heading) ? content.slice(heading.length).trim() : content;
    body = joinOverlapping(body, rest);
  }
  const lines: string[] = [heading];
  for (const raw of body.split('\n')) {
    const line = raw.trim();
    if (line === heading || line === '') continue;
    if (HEADING.test(line)) break;
    lines.push(line);
  }
  return lines.join('\n').replace(IMAGE_MARK, '').replace(/\n{2,}/gu, '\n');
}

/** Вопрос о цене: слова запроса, при которых строка цены должна попасть в отрывок. */
const PRICE_QUERY = /цен|стоим|прайс|сколько|руб|₽/iu;
/** Строки с ценой по убыванию точности: «цена», деньги, «стоимость»; число обязательно. */
const PRICE_LINES: readonly RegExp[] = [
  /цена.*\d/iu,
  /(?:₽|руб).*\d|\d.*(?:₽|руб)/iu,
  /стоимост.*\d/iu,
];
/** Разделитель таблицы markdown: «|---|---|». */
const TABLE_RULE = /^\|[\s|:-]*\|?$/u;
/** Самый длинный блок цен, который дописывается в конец обрезанного отрывка, знаков. */
export const PRICE_BLOCK_MAX_CHARS = 300;
/** Многоточие между началом раздела и блоком цен. */
const GAP = ' … ';

/** Вопрос о ценах ли. */
export function asksAboutPrice(query: string): boolean {
  return PRICE_QUERY.test(query);
}

/** Строки в одну: пробелы схлопнуты, пустые ячейки таблицы и разделители убраны. */
function flatten(lines: readonly string[]): string {
  return lines
    .filter((line) => !TABLE_RULE.test(line))
    .join(' ')
    .replace(/(?:\|\s*){2,}/gu, '| ')
    .replace(/\s+/gu, ' ')
    .trim();
}

/** Индексы блока с ценой: строка цены и соседние строки той же таблицы (шапка «Тираж»). */
function priceBlock(lines: readonly string[]): [number, number] | undefined {
  const at = PRICE_LINES.map((rule) => lines.findIndex((line) => rule.test(line))).find(
    (found) => found >= 0,
  );
  if (at === undefined) return undefined;
  let from = at;
  let to = at;
  if (lines[at]?.startsWith('|') === true) {
    while (from > 0 && lines[from - 1]?.startsWith('|') === true) from -= 1;
    while (to + 1 < lines.length && lines[to + 1]?.startsWith('|') === true) to += 1;
  }
  return [from, to];
}

/**
 * Отрывок раздела не длиннее `maxChars`. Влезло целиком - целиком. Не влезло и спрашивают
 * о цене - начало раздела, многоточие и блок с ценой (строка цены с шапкой таблицы), так что
 * цена не отрезается. Иначе - начало раздела.
 */
export function sectionExcerpt(section: string, maxChars: number, wantsPrice: boolean): string {
  const lines = section.split('\n').map((line) => line.trim());
  const whole = flatten(lines);
  if (whole.length <= maxChars) return whole;
  const block = wantsPrice ? priceBlock(lines) : undefined;
  if (block === undefined) return whole.slice(0, maxChars);
  const price = flatten(lines.slice(block[0], block[1] + 1)).slice(0, PRICE_BLOCK_MAX_CHARS);
  const rest = flatten([...lines.slice(0, block[0]), ...lines.slice(block[1] + 1)]);
  const room = Math.max(0, maxChars - price.length - GAP.length);
  return `${rest.slice(0, room).trimEnd()}${GAP}${price}`.slice(0, maxChars);
}

/** Целая часть цены: до 6 цифр, тысячи через пробел («1 743», «12 500»). */
const PRICE_WHOLE = '(?:\\d{1,3}(?:[ \u00a0]\\d{3})+|\\d{1,6})';
/**
 * Отдельно стоящая цена с копейками. Слева не цифра, не «+», «-», «(», «)» и не цифра через
 * пробел (хвост телефона «8 912 345 67 89,10»), кроме соседней цены ряда; справа не цифра
 * и не дефис.
 */
const PRICE_NUMBER = new RegExp(
  `(?<![\\d+\\-()])(?:(?<!\\d[ \u00a0])|(?<=,\\d{2}[ \u00a0]))${PRICE_WHOLE},\\d{2}(?![\\d-])`,
  'gu',
);
/** За ценой через пробел идёт другая цена с копейками - ряд цен таблицы. */
const NEXT_PRICE = new RegExp(`^[ \u00a0]+${PRICE_WHOLE},\\d{2}(?![\\d-])`, 'u');
/** За ценой через пробел идёт число без копеек: цена это или часть номера - неясно. */
const NEXT_DIGITS = /^[ \u00a0]+\d/u;
/** Метка отсутствующей цены: слово без цифр. */
const PRICE_WORD = 'цена';

/** Текст без цен и признак сомнения. */
export interface MaskedPrices {
  text: string;
  /** Цена с числом через пробел следом: отрывок скрывается при любой проверке. */
  doubtful: boolean;
}

/**
 * Текст для проверки на ПДн и токены: отдельно стоящие цены с копейками заменены словом.
 * Таблица цен («1743,00 | 1607,00 | 1471,00») иначе выглядит как телефон. Строго: число
 * внутри номера («89123456789,15», «8-912-345-67-89,10», «8 912 345 67 89,10») ценой не
 * считается и остаётся как есть; за ценой число без копеек («912 345,67 89») - сомнение,
 * отрывок скрывается.
 */
export function maskPrices(text: string): MaskedPrices {
  let doubtful = false;
  const masked = text.replace(PRICE_NUMBER, (match, offset: number) => {
    const rest = text.slice(offset + match.length);
    if (NEXT_DIGITS.test(rest) && !NEXT_PRICE.test(rest)) {
      doubtful = true;
      return match;
    }
    return PRICE_WORD;
  });
  return { text: masked, doubtful };
}
