import { productQueryWithoutPackaging, significantProductTokens } from './product-search';
import { normalizeProductName } from './price-diff';

/**
 * Отсев строк прайса после проверки моделью (patch-163). Бой 10.12, «фарфоровые вазы»: в шорт-
 * лист «похожим товаром» попала «Фарфалле FANTASIA BELLA ITALIA, паста» (векторная ветка
 * поиска близка по буквам, модель оценила её `analog`), а рядом - «Ваза (пласт)». Код, а не
 * модель, проверяет две вещи:
 * 1. «Похожий» товар (`analog`) делит с позицией хотя бы одно слово-товар по основе: «фарфор»,
 *    «фарфоровый», «фарфоровые» - одна основа; «ваза», «вазы», «вазочка» - одна; «фарфалле» -
 *    другая. Точный товар (`exact`) модель уже сверила - его это правило не трогает.
 * 2. Материал: позиция называет материал («фарфоровые»), строка - другой («пласт») - строка
 *    другого товара и уходит при любой оценке. Материал тары («в стеклянной банке») не в счёт.
 * Ранжирование не меняется: строки только убираются.
 */

/** Окончания словоформ, от длинных к коротким: прилагательные и существительные. */
const INFLECTION_ENDINGS: readonly string[] = [
  'ыми', 'ими', 'ого', 'его', 'ому', 'ему', 'ами', 'ями',
  'ая', 'яя', 'ое', 'ее', 'ые', 'ие', 'ый', 'ий', 'ой', 'ых', 'их', 'ым', 'им', 'ую', 'юю',
  'ах', 'ях', 'ов', 'ев', 'ей', 'ом', 'ем', 'ам', 'ям',
  'а', 'я', 'о', 'е', 'ы', 'и', 'у', 'ю', 'ь',
];
/** Словообразовательные суффиксы основы: «фарфор-ов-ый», «ваз-очк-а». */
const STEM_SUFFIXES: readonly string[] = ['очк', 'ечк', 'ичк', 'ов', 'ев'];
/** Короче этого основа не укорачивается: «ваз» уже основа, «сыр» - тоже. */
const STEM_MIN_LENGTH = 3;
/** С такой длины основа может стоять внутри слова строки («термокружка» - «кружк»). */
const STEM_INSIDE_MIN_LENGTH = 5;

/** Основа слова: без окончания словоформы и одного словообразовательного суффикса. */
export function wordFormStem(word: string): string {
  let stem = normalizeProductName(word);
  const cut = (endings: readonly string[]): void => {
    const ending = endings.find(
      (item) => stem.endsWith(item) && Array.from(stem).length - item.length >= STEM_MIN_LENGTH,
    );
    if (ending !== undefined) stem = stem.slice(0, -ending.length);
  };
  cut(INFLECTION_ENDINGS);
  cut(STEM_SUFFIXES);
  return stem;
}

/** Слова текста (буквы и цифры) после нормализации названия. */
function wordsOf(text: string): string[] {
  return normalizeProductName(text)
    .split(/[^\p{L}\p{N}]+/u)
    .filter((word) => word !== '');
}

/** Одна основа у слова позиции и слова строки (или длинная основа внутри составного слова). */
function sameWordForm(wanted: string, word: string): boolean {
  if (wanted === word) return true;
  return wanted.length >= STEM_INSIDE_MIN_LENGTH && word.includes(wanted);
}

/** Строка делит с позицией хотя бы одно значимое слово-товар по основе. */
export function sharesProductWord(position: string, productName: string): boolean {
  const wanted = significantProductTokens(productQueryWithoutPackaging(position)).map(
    wordFormStem,
  );
  if (wanted.length === 0) return true;
  const own = wordsOf(productName).map(wordFormStem);
  return wanted.some((stem) => own.some((word) => sameWordForm(stem, word)));
}

/** Материал изделия и начала слов, которыми он назван (без «ё», нижний регистр). */
const MATERIAL_STEMS: Readonly<Record<string, readonly string[]>> = {
  porcelain: ['фарфор'],
  faience: ['фаянс'],
  ceramic: ['керамик', 'керамич'],
  glass: ['стекл', 'стекол'],
  crystal: ['хрустал'],
  plastic: ['пласт', 'полипропилен', 'полистирол', 'акрил'],
  metal: ['металл', 'нерж', 'алюмин', 'латун', 'бронз', 'чугун'],
  wood: ['дерев', 'древесн', 'бамбук'],
};

/** Материалы, названные в тексте (без материала тары: он отделяется вместе с тарой). */
export function materialsOf(text: string): Set<string> {
  const words = wordsOf(productQueryWithoutPackaging(text));
  const found = new Set<string>();
  for (const [material, stems] of Object.entries(MATERIAL_STEMS)) {
    if (words.some((word) => stems.some((stem) => word.startsWith(stem)))) found.add(material);
  }
  return found;
}

/** Строка названа другим материалом: позиция и строка называют материал, общих нет. */
export function otherMaterial(position: string, productName: string): boolean {
  const wanted = materialsOf(position);
  if (wanted.size === 0) return false;
  const own = materialsOf(productName);
  return own.size > 0 && ![...own].some((material) => wanted.has(material));
}

/** Оценка строки, достаточная для отсева: строка и оценка модели. */
export interface GradedName {
  grade: 'exact' | 'analog';
  row: { productName: string };
}

/** Строки позиции без чужого материала и без «похожих» без общего слова-товара. */
export function keepRelatedRows<T extends GradedName>(
  position: string,
  graded: readonly T[],
): T[] {
  return graded.filter(
    ({ grade, row }) =>
      !otherMaterial(position, row.productName) &&
      (grade !== 'analog' || sharesProductWord(position, row.productName)),
  );
}
