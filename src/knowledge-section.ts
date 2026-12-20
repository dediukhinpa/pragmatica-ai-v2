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
  const lines: string[] = [heading];
  let closed = false;
  for (let index = from; index <= to && !closed; index += 1) {
    for (const raw of (byIndex.get(index) ?? '').split('\n')) {
      const line = raw.trim();
      if (line === heading || line === '') continue;
      if (HEADING.test(line)) {
        closed = true;
        break;
      }
      lines.push(line);
    }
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

/** Цена с копейками («1743,00», «1 743,00»): ряд таких чисел похож на телефон. */
const PRICE_NUMBER = /\d{1,3}(?:[ \u00a0]\d{3})*,\d{2}(?!\d)|\d+,\d{2}(?!\d)/gu;

/**
 * Текст для проверки на ПДн и токены: цены с копейками заменены словом. Таблица цен
 * («1743,00 | 1607,00 | 1471,00») иначе выглядит как телефон, и отрывок с ценами скрывался;
 * номера телефонов и токены на запятую с двумя знаками не похожи и проверку проходят как раньше.
 */
export function withoutPriceNumbers(text: string): string {
  return text.replace(PRICE_NUMBER, 'цена');
}
