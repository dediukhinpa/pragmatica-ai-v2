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
 *    другого товара. Материал тары («в стеклянной банке») не в счёт. patch-169: материалы
 *    вложены - фарфор и фаянс это керамика: позиция «керамические» принимает фарфор и фаянс,
 *    обратное - нет. Точный товар (`exact`) по материалу не отсеивается: его модель уже сверила.
 * 3. patch-169: «носки» и «носок» (беглая гласная), «толстовка» и «худи» (одно изделие под
 *    разными названиями, `PRODUCT_SYNONYMS`) - один товар.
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

/** Беглая гласная перед последней согласной основы: «носок» -> «носк», «платок» -> «платк». */
const FLEETING_VOWEL = /([^аеёиоуыэюя])[оеё]([^аеёиоуыэюяйь])$/u;
/** Короче этого основа беглую гласную не теряет: «кот» остаётся «кот». */
const FLEETING_MIN_LENGTH = 4;

/** Основа без беглой гласной (для сравнения форм «носок» - «носки»). */
function withoutFleetingVowel(stem: string): string {
  if (Array.from(stem).length < FLEETING_MIN_LENGTH) return stem;
  return stem.replace(FLEETING_VOWEL, '$1$2');
}

/**
 * Одно изделие под разными названиями. Только настоящие синонимы - разные товары («кружка» и
 * «чашка») сюда не попадают.
 */
export const PRODUCT_SYNONYMS: readonly (readonly string[])[] = [
  ['толстовка', 'худи'],
  ['бейсболка', 'кепка'],
];

/** Группы синонимов основами (`wordFormStem`): так же сравниваются слова позиции и строки. */
const SYNONYM_STEMS: readonly (readonly string[])[] = PRODUCT_SYNONYMS.map((group) =>
  group.map((word) => wordFormStem(word)),
);

/** Основы-синонимы слова (вместе с самой основой). */
function synonymStems(stem: string): readonly string[] {
  return SYNONYM_STEMS.find((items) => items.includes(stem)) ?? [stem];
}

/** Одна основа у слова позиции и слова строки (или длинная основа внутри составного слова). */
function sameWordForm(wanted: string, word: string): boolean {
  if (wanted === word) return true;
  if (withoutFleetingVowel(wanted) === withoutFleetingVowel(word)) return true;
  if (synonymStems(wanted).some((stem) => stem === word)) return true;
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
  plastic: ['пластик', 'пластмасс', 'полипропилен', 'полистирол', 'акрил'],
  metal: ['металл', 'нерж', 'алюмин', 'латун', 'бронз', 'чугун'],
  wood: ['дерев', 'древесн', 'бамбук'],
  paper: ['бумаж', 'бумаг', 'картон', 'крафт'],
};

/**
 * Слова, которые начинаются как материал, но материалом не являются: цвет «металлик»,
 * покрытие «металлизированный» (patch-169).
 */
const NOT_MATERIAL_STEMS: readonly string[] = ['металлик', 'металлизир'];

/**
 * Сокращения материала целым словом: «пласт» в «Ваза (пласт)». Началом слова их не ищем:
 * «пластилин» и «пластырь» - не пластик.
 */
const MATERIAL_WORDS: Readonly<Record<string, readonly string[]>> = {
  plastic: ['пласт'],
};

/** Материал - вид более общего: фарфор и фаянс - керамика (patch-169). */
const MATERIAL_PARENT: Readonly<Record<string, string>> = {
  porcelain: 'ceramic',
  faience: 'ceramic',
};

/** Материалы, названные в тексте (без материала тары: он отделяется вместе с тарой). */
export function materialsOf(text: string): Set<string> {
  const words = wordsOf(productQueryWithoutPackaging(text));
  const found = new Set<string>();
  for (const [material, stems] of Object.entries(MATERIAL_STEMS)) {
    const whole = MATERIAL_WORDS[material] ?? [];
    const named = (word: string): boolean =>
      whole.includes(word) ||
      (stems.some((stem) => word.startsWith(stem)) &&
        !NOT_MATERIAL_STEMS.some((stem) => word.startsWith(stem)));
    if (words.some(named)) found.add(material);
  }
  return found;
}

/** Материал строки подходит позиции: тот же или его вид («керамика» принимает фарфор). */
function materialFits(own: string, wanted: ReadonlySet<string>): boolean {
  const parent = MATERIAL_PARENT[own];
  return wanted.has(own) || (parent !== undefined && wanted.has(parent));
}

/** Строка названа другим материалом: позиция и строка называют материал, подходящих нет. */
export function otherMaterial(position: string, productName: string): boolean {
  const wanted = materialsOf(position);
  if (wanted.size === 0) return false;
  const own = materialsOf(productName);
  return own.size > 0 && ![...own].some((material) => materialFits(material, wanted));
}

/** Оценка строки, достаточная для отсева: строка и оценка модели. */
export interface GradedName {
  grade: 'exact' | 'analog';
  row: { productName: string };
}

/**
 * Строки позиции: точные (`exact`) - все, их сверила модель; «похожие» - с общим
 * словом-товаром и без чужого материала.
 */
export function keepRelatedRows<T extends GradedName>(
  position: string,
  graded: readonly T[],
): T[] {
  return graded.filter(
    ({ grade, row }) =>
      grade !== 'analog' ||
      (!otherMaterial(position, row.productName) &&
        sharesProductWord(position, row.productName)),
  );
}

/**
 * Подтверждение вида изделия несколькими признаками (срочная жалоба order/60, «вязаные изделия»:
 * в шорт-лист попали «Безрукавки белые» и «Носочки Вязаные» - ёлочные шары). Одно общее слово
 * названия, особенно прилагательное-признак («вязаные»), вид изделия не подтверждает. Признаки:
 * 1. в названии строки совпали два и более значимых слова позиции либо слово-существительное
 *    (оно называет сам предмет);
 * 2. категории поставщика (карточка) называют изделие так же полно: совпало не меньше двух слов
 *    позиции (или все слова, если их меньше двух);
 * 3. иначе строка «под сомнением»: её проверяет модель-судья один раз (см. `row-kind-confirm`).
 * Позиция из одного значимого слова решается прежними правилами: сомнения нет.
 */

/** Окончания прилагательных: слово с таким окончанием - признак изделия, а не сам предмет. */
const ADJECTIVE_ENDINGS: readonly string[] = [
  'ый', 'ий', 'ой', 'ая', 'яя', 'ое', 'ее', 'ые', 'ие', 'ых', 'их', 'ую', 'юю', 'ого', 'его',
  'ым', 'им', 'ому', 'ему',
];
/** Слово короче этого окончанием прилагательного не считается: «дом», «мой». */
const ADJECTIVE_MIN_LENGTH = 5;
/** Сколько слов позиции должно совпасть, чтобы вид изделия считался подтверждённым. */
const KIND_CONFIRM_WORDS = 2;

/** Слова позиции, называющие изделие: значимые, без тары. Слово и его основа. */
function kindWordsOf(position: string): Array<{ word: string; stem: string }> {
  const words = wordsOf(productQueryWithoutPackaging(position)).filter(
    (word) => significantProductTokens(word).length > 0,
  );
  const unique = new Map(words.map((word) => [wordFormStem(word), word] as const));
  return [...unique].map(([stem, word]) => ({ word, stem }));
}

/** Слово похоже на прилагательное (признак изделия: «вязаные», «чайный»). */
function looksLikeAdjective(word: string): boolean {
  return (
    Array.from(word).length >= ADJECTIVE_MIN_LENGTH &&
    ADJECTIVE_ENDINGS.some((ending) => word.endsWith(ending))
  );
}

/** Какие слова позиции нашлись в тексте (по основе, как в `sharesProductWord`). */
function matchedKindWords(
  position: string,
  text: string,
): Array<{ word: string; stem: string }> {
  const own = wordsOf(text).map(wordFormStem);
  return kindWordsOf(position).filter(({ stem }) => own.some((word) => sameWordForm(stem, word)));
}

/** Строка под сомнением: позиция из нескольких слов, а название её вид не подтверждает. */
export function isDoubtfulKind(position: string, productName: string): boolean {
  const wanted = kindWordsOf(position);
  if (wanted.length < KIND_CONFIRM_WORDS) return false;
  const matched = matchedKindWords(position, productName);
  if (matched.length >= KIND_CONFIRM_WORDS) return false;
  // Одно совпавшее слово подтверждает вид, только если оно - существительное (предмет).
  return !(matched.length === 1 && !looksLikeAdjective(matched[0]?.word ?? ''));
}

/**
 * Категории поставщика называют изделие позиции: в одной категории совпало не меньше двух её
 * слов. Слова из разных категорий («вязаные носки» и «изделия из пластика») не складываются.
 */
export function categoriesConfirmKind(position: string, categories: readonly string[]): boolean {
  const wanted = kindWordsOf(position);
  const need = Math.min(KIND_CONFIRM_WORDS, wanted.length);
  if (need === 0) return false;
  return categories.some((category) => matchedKindWords(position, category).length >= need);
}

/**
 * Название подтверждает вид изделия для «похожего» товара: позиция из нескольких слов и в
 * названии совпало не меньше двух (одно слово, даже существительное вроде «изделие», вид не
 * подтверждает: жалоба order/60, «На изделие L» на «вязаные изделия»). Позиция из одного
 * значимого слова решается `sharesProductWord`.
 */
export function nameConfirmsKind(position: string, productName: string): boolean {
  if (kindWordsOf(position).length < KIND_CONFIRM_WORDS) return true;
  return matchedKindWords(position, productName).length >= KIND_CONFIRM_WORDS;
}

/** Исход сверки предмета запроса с категориями поставщика. */
export type KindVerdict = 'confirmed' | 'contradicts' | 'unknown';

/** Данные для сверки: справочник родо-видовых связей и синонимов, собранный из категорий базы. */
export interface KindVerdictOptions {
  /**
   * Основа слова -> основы связанных слов (синонимы, род и вид). Это данные, а не код: справочник
   * строится из уже имеющихся категорий базы и подаётся снаружи; пусто - только словоформы.
   */
  related?: ReadonlyMap<string, readonly string[]> | undefined;
}

/**
 * Чистая проверка «предмет запроса - категории поставщика» (бой 16.12, order/2508):
 * - `confirmed` - категории называют предмет так же полно (`categoriesConfirmKind`);
 * - `contradicts` - категории есть, и ни одно слово предмета (и связанное с ним по справочнику)
 *   в них не встречается: поставщик занимается другим;
 * - `unknown` - категорий нет либо совпала лишь часть слов: правило не решает, поставщика не
 *   отнимаем и не подтверждаем. Модели здесь нет; подмена решения «неизвестно» - у вызывающего.
 * Ни товаров, ни слов в правиле нет: только основы слов запроса и категорий.
 */
export function kindVerdict(
  subject: string,
  categories: readonly string[],
  options: KindVerdictOptions = {},
): KindVerdict {
  const named = categories.map((category) => category.trim()).filter((category) => category !== '');
  if (named.length === 0) return 'unknown';
  if (categoriesConfirmKind(subject, named)) return 'confirmed';
  const wanted = kindWordsOf(subject);
  if (wanted.length === 0) return 'unknown';
  const touches = named.some((category) => {
    const own = wordsOf(category).map(wordFormStem);
    return wanted.some(({ stem }) =>
      [stem, ...(options.related?.get(stem) ?? [])].some((candidate) =>
        own.some((word) => sameWordForm(candidate, word)),
      ),
    );
  });
  return touches ? 'unknown' : 'contradicts';
}

/**
 * Имя точки входа для эталона категорий (`EVAL_CATEGORY_CHECK`): запрос и категории поставщика
 * на входе, исход на выходе. Тот же `kindVerdict`, без сети и без модели.
 */
export const checkCategories = kindVerdict;
