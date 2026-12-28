/**
 * Служебные слова инструмента прайсов не уходят сотруднику (бой 28.12: в чате стояли choices и
 * match). Меняются только целые латинские слова: ссылки, имена файлов и названия из нескольких
 * латинских слов остаются как были.
 */

const WORDS: ReadonlyArray<[string, string]> = [
  ['need_choice', 'нужен выбор'],
  ['deleteRows', 'удаление строк'],
  ['addRows', 'добавление строк'],
  ['updatePriceSheet', 'правка прайса'],
  ['choices', 'варианты'],
  ['match', 'вариант'],
];

/** Слово - часть ссылки, имени файла или латинского названия: такое не трогается. */
const BEFORE = '(?<![\\p{L}\\p{N}_/\\\\.=?&#%-])(?<![A-Za-z] )';
const AFTER = '(?![\\p{L}\\p{N}_/\\\\=&#%-]|\\.[\\p{L}\\p{N}]| [A-Za-z])';

const PATTERNS: ReadonlyArray<[RegExp, string]> = [
  // «status=no_rows» целиком: значение статуса сотруднику тоже не нужно
  [new RegExp(`${BEFORE}status ?= ?[a-z_]+${AFTER}`, 'gu'), 'статус'],
  ...WORDS.map(([word, russian]): [RegExp, string] =>
    [new RegExp(`${BEFORE}${word}${AFTER}`, 'gu'), russian]),
];

/** Текст ответа агента прайсов без служебных латинских слов. */
export function scrubPriceWords(text: string): string {
  return PATTERNS.reduce((out, [pattern, russian]) => out.replace(pattern, russian), text);
}
