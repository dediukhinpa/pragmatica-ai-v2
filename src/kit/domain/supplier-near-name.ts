import { damerauLevenshtein } from '@business-ai/core';
import { normalizeSupplierName } from './shortlist';

/**
 * Название поставщика с опечаткой (patch-165, ужесточено в patch-169). Близкое название - лишь
 * ВАРИАНТ для подтверждения сотрудником: сам по себе он карточку не выбирает. Бой 10.12 с .28:
 * «Упаковка-М» сочлась с «Упаковка-С», «Пром Сервис» с «Проф Сервис», «ТехноСнаб» с
 * «ТехноСнаб2», «Иванов А.А.» с «Иванова А.А.» - это разные компании, не опечатки. Поэтому
 * сравнение идёт по словам (без формы ООО/АО и кавычек), и отличаться может только одно
 * длинное слово, причём не цифрами, не одиночной буквой (инициал) и не окончанием.
 */

/** Слово короче этого сравнивается только точно: «Пром» и «Проф» - разные слова. */
export const NEAR_WORD_MIN_LENGTH = 6;
/** С этой длины слова допускаются две правки (буква, перестановка соседних), короче - одна. */
export const NEAR_WORD_TWO_EDITS_LENGTH = 12;
/**
 * Сколько последних букв слова считается окончанием: правка только в них - другая форма
 * слова или другая фамилия («Иванов» - «Иванова», «Текстильщик» - «Текстильщица»), не опечатка.
 */
export const NEAR_WORD_ENDING_LENGTH = 2;

const DIGITS = /\p{N}+/gu;

/** Цифры слова по порядку: «техноснаб2» -> «2». Разные цифры - разные компании. */
function digitsOf(word: string): string {
  return (word.match(DIGITS) ?? []).join(' ');
}

/** Общее начало двух слов (в буквах). */
function commonPrefixLength(a: readonly string[], b: readonly string[]): number {
  let index = 0;
  while (index < a.length && index < b.length && a[index] === b[index]) index += 1;
  return index;
}

/** Те же буквы в другом порядке (перестановка): «ор» и «ро». */
function sameLetters(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && [...a].sort().join('') === [...b].sort().join('');
}

/** Два разных слова - одно и то же с опечаткой (строгие условия, см. описание модуля). */
function isTypoWord(said: string, stored: string): boolean {
  const a = Array.from(said);
  const b = Array.from(stored);
  const shorter = Math.min(a.length, b.length);
  if (shorter < NEAR_WORD_MIN_LENGTH) return false;
  if (digitsOf(said) !== digitsOf(stored)) return false;
  if (a[0] !== b[0]) return false;
  // Отличие только в окончании (последние буквы разные) - другая форма слова или другая
  // фамилия, а не опечатка. Опечатки в конце слова - пропуск буквы перед тем же концом
  // («кондитерскя») и перестановка двух последних букв («фарфро»).
  const longer = Math.max(a.length, b.length);
  const prefix = commonPrefixLength(a, b);
  const endingOnly = prefix >= longer - NEAR_WORD_ENDING_LENGTH;
  const swapped = sameLetters(a.slice(prefix), b.slice(prefix));
  if (endingOnly && a[a.length - 1] !== b[b.length - 1] && !swapped) return false;
  const limit = shorter < NEAR_WORD_TWO_EDITS_LENGTH ? 1 : 2;
  return damerauLevenshtein(said, stored) <= limit;
}

/**
 * Название из базы может быть тем, что назвал сотрудник, с опечаткой: то же число слов, все
 * слова совпадают, кроме одного, и это одно - опечатка по `isTypoWord`. Точное совпадение
 * (после нормализации) сюда не относится: его проверяет вызывающий. Результат - повод
 * СПРОСИТЬ сотрудника, а не взять карточку.
 */
export function isNearSupplierName(said: string, stored: string): boolean {
  const wanted = normalizeSupplierName(said).split(' ').filter((word) => word !== '');
  const own = normalizeSupplierName(stored).split(' ').filter((word) => word !== '');
  if (wanted.length === 0 || wanted.length !== own.length) return false;
  const differing = wanted.flatMap((word, index) => {
    const other = own[index];
    return other === undefined || other === word ? [] : [[word, other] as const];
  });
  const [only] = differing;
  return differing.length === 1 && only !== undefined && isTypoWord(only[0], only[1]);
}

// --- Подсказка «вы имели в виду …?» (patch-173) ---

/**
 * Щедрое сходство названий для ПОДСКАЗКИ сотруднику (patch-173): несколько опечаток, первая и
 * последняя буква, падежи, слитное и раздельное написание, порядок слов, часть названия. Это
 * только варианты для вопроса: карточку по ним код не берёт. Строгое правило для документов
 * (`isNearSupplierName`) остаётся прежним. Разные цифры и разные одиночные буквы («Склад-12» -
 * «Склад-13», «Упаковка-М» - «Упаковка-С») - всегда разные поставщики, подсказки нет.
 */

/** Правок в слове до 5 букв - одна. */
const SUGGEST_SHORT_WORD = 5;
/** Правок в слове до 8 букв - три (несколько опечаток в одном слове: «фвфров» - «фарфор»). */
const SUGGEST_MIDDLE_WORD = 8;
const SUGGEST_SHORT_EDITS = 1;
const SUGGEST_MIDDLE_EDITS = 3;
const SUGGEST_LONG_EDITS = 4;
/** На всё название - не больше правки на каждые три буквы: «Лето» - «Лента» уже не подсказка. */
const SUGGEST_LETTERS_PER_EDIT = 3;
/** Слитное или раздельное написание: правка на каждые шесть букв. */
const SUGGEST_JOINED_LETTERS_PER_EDIT = 6;
/** Слово короче этого не ищется внутри более длинного названия с опечаткой. */
const SUGGEST_PART_MIN_LENGTH = 6;
/** Падежные окончания, которые снимаются при сравнении слов от пяти букв. */
const CASE_ENDING =
  /(?:ой|ей|ам|ям|ом|ем|ах|ях|ов|ев|ый|ий|ая|яя|ое|ее|ые|ие|ы|и|а|я|у|ю|е|о|ь)$/u;
const CASE_STEM_MIN_LENGTH = 5;

function suggestEdits(length: number): number {
  if (length <= SUGGEST_SHORT_WORD) return SUGGEST_SHORT_EDITS;
  return length <= SUGGEST_MIDDLE_WORD ? SUGGEST_MIDDLE_EDITS : SUGGEST_LONG_EDITS;
}

function caseStem(word: string): string {
  return Array.from(word).length >= CASE_STEM_MIN_LENGTH ? word.replace(CASE_ENDING, '') : word;
}

/** Цена совпадения двух слов (число правок) или null - слова разные. */
function suggestWordCost(said: string, stored: string): number | null {
  if (digitsOf(said) !== digitsOf(stored)) return null;
  if (said === stored) return 0;
  if (caseStem(said) === caseStem(stored)) return 1;
  const shorter = Math.min(Array.from(said).length, Array.from(stored).length);
  const edits = damerauLevenshtein(said, stored);
  return edits <= suggestEdits(shorter) ? edits : null;
}

/** Слова названия: без формы, кавычек и одиночных букв; одиночные буквы - отдельно. */
function splitName(name: string): { words: string[]; letters: string } {
  const all = normalizeSupplierName(name)
    .split(' ')
    .filter((word) => word !== '');
  const single = (word: string): boolean => Array.from(word).length === 1;
  return {
    words: all.filter((word) => !single(word)),
    letters: all.filter(single).sort().join(' '),
  };
}

/** Каждому слову сказанного - своё слово названия; цена пар или null. */
function pairCost(
  said: readonly string[],
  stored: readonly string[],
  cost: (a: string, b: string) => number | null,
): number | null {
  const used = new Set<number>();
  let total = 0;
  for (const word of said) {
    let best = -1;
    let bestCost = Number.POSITIVE_INFINITY;
    stored.forEach((other, index) => {
      if (used.has(index)) return;
      const value = cost(word, other);
      if (value !== null && value < bestCost) {
        best = index;
        bestCost = value;
      }
    });
    if (best < 0) return null;
    used.add(best);
    total += bestCost;
  }
  return total;
}

/**
 * Насколько название из базы похоже на сказанное сотрудником - для подсказки (меньше - ближе);
 * null - подсказывать нельзя. Точное совпадение после нормализации - 0.
 */
export function supplierNameSuggestionCost(said: string, stored: string): number | null {
  const wanted = splitName(said);
  const own = splitName(stored);
  if (wanted.words.length === 0 || own.words.length === 0) return null;
  if (wanted.letters !== own.letters) return null;
  if (digitsOf(wanted.words.join(' ')) !== digitsOf(own.words.join(' '))) return null;
  const letters = Array.from(wanted.words.join('')).length;
  if (wanted.words.length === own.words.length) {
    const total = pairCost(wanted.words, own.words, suggestWordCost);
    const budget = Math.max(1, Math.floor(letters / SUGGEST_LETTERS_PER_EDIT));
    if (total !== null && total <= budget) return total;
  }
  if (wanted.words.length < own.words.length) {
    // Часть названия («Сысерть» - «Фарфор Сысерти»): слово то же с точностью до падежа, а
    // длинное слово - и с опечаткой («фврфор» - «Фарфор Сысерти»).
    const part = (a: string, b: string): number | null => {
      if (caseStem(a) === caseStem(b)) return a === b ? 0 : 1;
      return Array.from(a).length >= SUGGEST_PART_MIN_LENGTH ? suggestWordCost(a, b) : null;
    };
    const total = pairCost(wanted.words, own.words, part);
    const longWord = wanted.words.some((word) => Array.from(word).length >= CASE_STEM_MIN_LENGTH);
    if (total !== null && longWord) return total + own.words.length - wanted.words.length;
  }
  // Слитно или раздельно («фврфорсысерти» - «Фарфор Сысерти»).
  const joinedSaid = wanted.words.join('');
  const joinedOwn = own.words.join('');
  const shorter = Math.min(Array.from(joinedSaid).length, Array.from(joinedOwn).length);
  const edits = damerauLevenshtein(joinedSaid, joinedOwn);
  return edits <= Math.floor(shorter / SUGGEST_JOINED_LETTERS_PER_EDIT) ? edits + 1 : null;
}

// --- Подсказка по товару: категории и бренды (patch-178) ---

/**
 * Правило строже названий поставщиков: на категориях боевой выборки щедрое правило предлагало
 * чужой товар («кабели» - «туристическая мебель»). Здесь слов столько же, на слово одна правка,
 * с семи букв - две, на всё значение - не больше двух. Часть значения не сравнивается: её и так
 * находит поиск по подстроке.
 */
const VALUE_MIN_WORD = 4;
const VALUE_TWO_EDITS_WORD = 7;
const VALUE_EDITS_MAX = 2;

function valueWordCost(said: string, stored: string): number | null {
  if (said === stored) return 0;
  if (caseStem(said) === caseStem(stored)) return 1;
  const shorter = Math.min(Array.from(said).length, Array.from(stored).length);
  if (shorter < VALUE_MIN_WORD) return null;
  const edits = damerauLevenshtein(said, stored);
  return edits <= (shorter >= VALUE_TWO_EDITS_WORD ? VALUE_EDITS_MAX : 1) ? edits : null;
}

/** Значения, похожие на сказанное: ближние первыми, не больше `limit`. */
export function closestValues(said: string, values: readonly string[], limit: number): string[] {
  const wanted = splitName(said).words;
  if (wanted.length === 0) return [];
  const scored: Array<{ value: string; cost: number }> = [];
  for (const value of values) {
    const own = splitName(value).words;
    if (own.length !== wanted.length) continue;
    if (digitsOf(wanted.join(' ')) !== digitsOf(own.join(' '))) continue;
    const cost = pairCost(wanted, own, valueWordCost);
    if (cost !== null && cost <= VALUE_EDITS_MAX) scored.push({ value, cost });
  }
  return scored
    .sort((a, b) => a.cost - b.cost || a.value.localeCompare(b.value, 'ru'))
    .slice(0, limit)
    .map((item) => item.value);
}
