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
