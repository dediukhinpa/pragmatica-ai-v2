import type { RequestCriteria } from './kit/domain/models';
import { kindMarkerLabels } from './kit/domain/request-supply-kind';
import { extractRequestCriteria } from './request-criteria';

/**
 * Основания заявки в словах сотрудника (жалобы 1, 2, 10а, решение 07.12 п.2: вид запроса - по
 * запросу сотрудника). Модель дописывала в требования «изготовление под заказ, нанесение
 * логотипа, stock и contract», которых сотрудник не писал, и подбор уходил в контрактную
 * продукцию. Код оставляет признак вида (контракт, нанесение, технология) только если он назван
 * в последних сообщениях сотрудника. Нет текста сообщений - проверять нечем, ничего не убираем.
 */

/** Сколько последних сообщений сотрудника считаются «его словами» для заявки. */
export const EMPLOYEE_MESSAGES_FOR_GROUNDING = 4;

/** Внутренние слова разбора («stock», «contract») - не речь сотрудника. */
const INTERNAL_KIND_WORDS = /(?<![\p{L}])(?:stock|contract)(?![\p{L}])/iu;
/** Части требований: по запятой, точке с запятой и точке. */
const FRAGMENT_SPLIT = /\s*[;,.]\s*/u;

/** Все признаки вида фрагмента названы сотрудником (подмножество его признаков). */
function groundedByEmployee(fragment: string, employeeLabels: ReadonlySet<string>): boolean {
  if (INTERNAL_KIND_WORDS.test(fragment)) return false;
  return kindMarkerLabels(fragment).every((label) => employeeLabels.has(label));
}

/** Метки признаков вида в словах сотрудника. */
function employeeLabelsOf(employeeText: string): Set<string> {
  return new Set(kindMarkerLabels(employeeText));
}

/** Требования без фрагментов с признаками вида, которых сотрудник не называл. */
export function kindGroundedText(text: string, employeeText: string): string {
  if (employeeText.trim() === '') return text;
  const labels = employeeLabelsOf(employeeText);
  return text
    .split(FRAGMENT_SPLIT)
    .filter((part) => part.trim() !== '' && groundedByEmployee(part, labels))
    .join(', ');
}

/** Оборот названия «с …», «под …» - отделяется от товара. */
const NAME_TAIL = /\s(?:с|со|под|для|без)\s/u;

/** Название позиции без оборота с признаком вида, которого сотрудник не называл. */
export function kindGroundedName(name: string, employeeText: string): string {
  if (employeeText.trim() === '') return name;
  const match = NAME_TAIL.exec(name);
  if (match === null) return name;
  const head = name.slice(0, match.index).trim();
  const tail = name.slice(match.index);
  return head === '' || groundedByEmployee(tail, employeeLabelsOf(employeeText)) ? name : head;
}

/** Слова короче этого - не основа названия позиции. */
const STEM_MIN_WORD = 4;
/** Длина начала слова для поиска позиции в сообщении. */
const STEM_LENGTH = 5;
/** Сообщение короче стольких слов - ответ на вопрос бота, не источник критериев. */
const MIN_REQUEST_WORDS = 4;

function wordsOf(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/ё/gu, 'е')
    .split(/[^\p{L}\p{N}]+/u)
    .filter((word) => word !== '');
}

/** Основы значимых слов названия позиции. */
function stemsOf(name: string): string[] {
  return wordsOf(name)
    .filter((word) => word.length >= STEM_MIN_WORD)
    .map((word) => word.slice(0, STEM_LENGTH));
}

/** Сообщение называет позицию (хотя бы одно значимое слово названия). */
function mentions(message: string, stems: readonly string[]): boolean {
  const words = wordsOf(message);
  return stems.some((stem) => words.some((word) => word.startsWith(stem)));
}

/**
 * Критерии позиции из слов сотрудника: берётся последнее сообщение, называющее позицию (при
 * одной позиции - последнее содержательное). Цвет, объём и бюджет - из предложения, где названа
 * позиция, если позиций несколько; город относится ко всей заявке. Нет сообщений - `undefined`.
 */
export function criteriaForItem(
  itemName: string,
  messages: readonly string[],
  itemCount: number,
): RequestCriteria | undefined {
  const stems = stemsOf(itemName);
  const pool = [...messages].reverse();
  const named = pool.find((message) => mentions(message, stems));
  const lastRequest =
    itemCount === 1 ? pool.find((text) => wordsOf(text).length >= MIN_REQUEST_WORDS) : undefined;
  const message = named ?? lastRequest;
  if (message === undefined) return undefined;
  if (itemCount === 1) return extractRequestCriteria(message);
  const sentence = message.split(/[.;\n]/u).find((part) => mentions(part, stems)) ?? '';
  const own = extractRequestCriteria(sentence);
  const city = extractRequestCriteria(message)?.city;
  const merged: RequestCriteria = { ...(own ?? {}), ...(city === undefined ? {} : { city }) };
  return Object.keys(merged).length === 0 ? undefined : merged;
}
