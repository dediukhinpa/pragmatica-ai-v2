import { normalizeProductName } from './price-diff';
import { SERVICE_WORDS, wordStartMatches } from './product-search';

/**
 * Запросы к Telegram-каналу по ключевым словам позиции и порядок найденных постов (08.12).
 *
 * Поиск Telegram ищет посты, где есть все слова запроса, поэтому полное название позиции
 * («Кружка керамическая с логотипом 330 мл») почти ничего не находит, а главное слово («кружка») -
 * десятки постов (проверка на шлюзе 08.12: 0 против 20 на 12 из 14 примеров). Поэтому в канал
 * уходят 1-2 ключевых слова: главное существительное без размеров, тиражей и «с логотипом», и
 * пара «прилагательное + существительное», если она есть. Остальные слова названия (материал,
 * технология нанесения, упаковка) в запрос не идут: по ним код сам упорядочивает найденные посты.
 */

/** Запросов к каналу на одну позицию не больше этого: у Telegram лимиты на поиск. */
export const TELEGRAM_QUERIES_PER_POSITION_MAX = 3;
/** HTTP-статус «слишком много запросов»: Telegram (через шлюз) отказал по лимиту поиска. */
const STATUS_TOO_MANY_REQUESTS = 429;

/**
 * Отказ канала по лимиту Telegram: ошибка сервиса со статусом 429 (так её отдаёт общий
 * HTTP-клиент адаптера) или с видом `rate_limited`. После такого отказа канал в этой сборке
 * больше не спрашивают: повторы только продлевают блокировку. Прочие сбои (таймаут, 5xx, сеть)
 * лимитом не считаются.
 */
export function isTelegramRateLimit(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const status = 'status' in error ? error.status : undefined;
  const kind = 'kind' in error ? error.kind : undefined;
  return status === STATUS_TOO_MANY_REQUESTS || kind === 'rate_limited';
}

/** Ключевые слова позиции для канала. */
export interface ChannelKeywords {
  /** Главное существительное позиции (нормализованное: строчные, «ё» -> «е»): «кружка». */
  head: string;
  /** Прилагательное рядом с главным словом, в порядке названия: «кружка керамическая». */
  pair?: string | undefined;
  /** Остальные значимые слова названия: для порядка постов, в запрос не идут. */
  qualifiers: string[];
}

/** Слова названия: буквы и цифры, дефис внутри слова сохраняется («зонт-трость»). */
const NAME_WORD = /[\p{L}\p{N}]+(?:-[\p{L}\p{N}]+)*/gu;
const HAS_DIGIT = /\p{N}/u;
/**
 * Предлоги: после первого из них в названии идёт уточнение («на стекле», «с тиснением»),
 * главного слова там нет.
 */
const PREPOSITIONS: ReadonlySet<string> = new Set([
  'с', 'со', 'в', 'во', 'к', 'ко', 'о', 'об', 'у', 'для', 'без', 'под', 'над', 'при', 'про',
  'из', 'на', 'по', 'от', 'до', 'за', 'через',
]);
/** Союзы и частицы: пропускаются, уточнением название не делают. */
const CONJUNCTIONS: ReadonlySet<string> = new Set(['и', 'или', 'а', 'как', 'либо']);
/** Меры и единицы, которых нет в `SERVICE_WORDS`: размер и тираж в запрос не идут. */
const UNIT_WORDS: ReadonlySet<string> = new Set([
  'л', 'г', 'см', 'мм', 'м', 'мач', 'гб', 'мб', 'вт', 'мп', 'дюйм', 'дюйма', 'дюймов',
  'тираж', 'тиражом', 'тиража', 'экз', 'стр', 'листов', 'лист', 'х', 'x',
]);
/**
 * Основы слов «с логотипом», «с нанесением» и подобных: это требование к заказу, а не товар.
 * В посте поставщика их обычно нет, а слово в запросе Telegram делает выдачу пустой.
 */
const BRANDING_STEMS: readonly string[] = [
  'логотип', 'нанесени', 'брендир', 'брендован', 'фирменн', 'корпоратив', 'символик', 'надпис',
  'персонализ', 'персонифик',
];
/** Полные окончания прилагательных в именительном падеже («керамическая», «ёлочный»). */
const ADJECTIVE_ENDING = /(?:ый|ий|ой|ая|яя|ое|ее|ые|ие)$/u;
/**
 * Существительные на «-ие» («нанесение», «издание», «покрытие», «изделие»), а не
 * прилагательные во множественном числе («летние», «синие», «осенние»).
 */
const VERBAL_NOUN_ENDING = /(?:ение|ание|тие|лие|дие|рие)$/u;
/** Короче этого слово не считается прилагательным («мой», «бук»). */
const ADJECTIVE_MIN_LENGTH = 5;
/** Окончания для основы слова при сравнении с постом; длинные проверяются первыми. */
const STEM_ENDINGS: readonly string[] = [
  'иями', 'ями', 'ами', 'ого', 'его', 'ому', 'ему', 'ыми', 'ими', 'ией', 'ая', 'яя', 'ое', 'ее',
  'ые', 'ие', 'ый', 'ий', 'ой', 'ей', 'ую', 'юю', 'ом', 'ем', 'ам', 'ям', 'ах', 'ях', 'ов', 'ев',
  'ью', 'ия', 'ья', 'ию', 'ии', 'а', 'я', 'о', 'е', 'ы', 'и', 'у', 'ю', 'ь', 'й',
];
/** Короче этого основа не обрезается: «шар», «чай» сравниваются целиком. */
const STEM_MIN_LENGTH = 3;
const CONSONANT = '[бвгджзклмнпрстфхцчшщ]';
/** Беглая гласная в конце основы: «хлопок» - «хлопка», «кружка» - «кружек». */
const FLEETING_VOWEL = new RegExp(`(${CONSONANT})[ео](${CONSONANT})$`, 'u');
const TWO_CONSONANTS = new RegExp(`${CONSONANT}${CONSONANT}$`, 'u');
/** Вес главного слова в оценке поста: пост без него ниже любого поста с ним. */
const HEAD_WEIGHT = 2;

interface NameWord {
  word: string;
  /** Слово после первого предлога: уточнение, а не главное слово. */
  tail: boolean;
}

function isBranding(word: string): boolean {
  return BRANDING_STEMS.some((stem) => word.startsWith(stem));
}

function isNoise(word: string): boolean {
  return (
    HAS_DIGIT.test(word) || UNIT_WORDS.has(word) || SERVICE_WORDS.has(word) || isBranding(word)
  );
}

function isAdjective(word: string): boolean {
  if (word.includes('-') || Array.from(word).length < ADJECTIVE_MIN_LENGTH) return false;
  return ADJECTIVE_ENDING.test(word) && !VERBAL_NOUN_ENDING.test(word);
}

/** Значимые слова названия по порядку, с пометкой «после предлога». */
function nameWords(name: string): NameWord[] {
  const words: NameWord[] = [];
  let tail = false;
  for (const match of normalizeProductName(name).matchAll(NAME_WORD)) {
    const word = match[0];
    if (PREPOSITIONS.has(word)) {
      // Предлог в самом начале («для кухни ...») уточнением не делает всё название.
      if (words.length > 0) tail = true;
      continue;
    }
    if (CONJUNCTIONS.has(word) || isNoise(word)) continue;
    words.push({ word, tail });
  }
  return words;
}

/**
 * Ключевые слова позиции: главное существительное (первое слово до предлога, которое не
 * прилагательное), соседнее с ним прилагательное и остальные значимые слова. Нет значимых
 * слов (только числа, единицы и «с логотипом») - `null`.
 */
export function channelKeywords(name: string): ChannelKeywords | null {
  const words = nameWords(name);
  if (words.length === 0) return null;
  const front = words.filter((item) => !item.tail);
  const pool = front.length > 0 ? front : words;
  const nounIndex = pool.findIndex((item) => !isAdjective(item.word));
  const headIndex = nounIndex >= 0 ? nounIndex : pool.length - 1;
  const head = pool[headIndex]?.word ?? '';
  const before = pool[headIndex - 1]?.word;
  const after = pool[headIndex + 1]?.word;
  const pair =
    before !== undefined && isAdjective(before)
      ? `${before} ${head}`
      : after !== undefined && isAdjective(after)
        ? `${head} ${after}`
        : undefined;
  const qualifiers = [...new Set(words.map((item) => item.word).filter((word) => word !== head))];
  return { head, ...(pair === undefined ? {} : { pair }), qualifiers };
}

/**
 * Запросы к каналу по позиции, не больше `TELEGRAM_QUERIES_PER_POSITION_MAX`: сначала главное
 * слово (у составного «зонт-трость» - его первая часть, так находится больше постов), затем
 * пара с прилагательным и само составное слово. Нет ключевых слов - пустой список.
 */
export function channelQueriesOf(name: string): string[] {
  const keywords = channelKeywords(name);
  if (keywords === null) return [];
  const [firstPart] = keywords.head.split('-');
  const queries = [firstPart ?? keywords.head, keywords.pair, keywords.head];
  const unique = [...new Set(queries.filter((query): query is string => query !== undefined))];
  return unique.slice(0, TELEGRAM_QUERIES_PER_POSITION_MAX);
}

/** Основа слова: без окончания, если остаётся не меньше `STEM_MIN_LENGTH` букв. */
function stemOf(word: string): string {
  const ending = STEM_ENDINGS.find(
    (end) => word.endsWith(end) && Array.from(word).length - end.length >= STEM_MIN_LENGTH,
  );
  return ending === undefined ? word : word.slice(0, -ending.length);
}

/** Варианты основы с беглой гласной: «кружк» - и «кружек»; «хлопок» - и «хлопк». */
function stemVariants(word: string): string[] {
  const stem = stemOf(word);
  const variants = [stem];
  if (FLEETING_VOWEL.test(stem)) variants.push(stem.replace(FLEETING_VOWEL, '$1$2'));
  if (Array.from(stem).length > STEM_MIN_LENGTH && TWO_CONSONANTS.test(stem)) {
    const [start, last] = [stem.slice(0, -1), stem.slice(-1)];
    variants.push(`${start}е${last}`, `${start}о${last}`);
  }
  return variants;
}

/** Слово названия есть в тексте поста по началу слова (с учётом окончаний и беглой гласной). */
function wordInText(word: string, text: string): boolean {
  return word
    .split('-')
    .every((part) => stemVariants(part).some((stem) => wordStartMatches(stem, text)));
}

/**
 * Общие с фильтром товарной группы поставщиков (patch-147): то же сравнение слов по основам, с
 * окончаниями и беглой гласной, и то же правило «прилагательное или нет» для главного слова.
 */
export const isAdjectiveWord = isAdjective;
export const wordStemVariants = stemVariants;
export const wordInPhrase = wordInText;

/**
 * Оценка поста для одной позиции: главное слово весит `HEAD_WEIGHT`, плюс доля найденных
 * остальных слов (0..1).
 */
function scoreFor(keywords: ChannelKeywords, text: string): number {
  const head = wordInText(keywords.head, text) ? HEAD_WEIGHT : 0;
  if (keywords.qualifiers.length === 0) return head;
  const found = keywords.qualifiers.filter((word) => wordInText(word, text)).length;
  return head + found / keywords.qualifiers.length;
}

/** Оценка поста: лучшая по позициям заявки. Нет ключевых слов - 0. */
export function postRelevance(text: string, keywords: readonly ChannelKeywords[]): number {
  return keywords.reduce((best, item) => Math.max(best, scoreFor(item, text)), 0);
}

/**
 * Посты по убыванию оценки (`postRelevance`), при равенстве свежие раньше, затем порядок
 * выдачи. Исходный массив не меняется.
 */
export function rankPostsByKeywords<T extends { text: string; date: string }>(
  posts: readonly T[],
  keywords: readonly ChannelKeywords[],
): T[] {
  return posts
    .map((post, index) => ({ post, index, score: postRelevance(post.text, keywords) }))
    .sort(
      (a, b) =>
        b.score - a.score ||
        (a.post.date === b.post.date ? 0 : a.post.date < b.post.date ? 1 : -1) ||
        a.index - b.index,
    )
    .map((item) => item.post);
}
