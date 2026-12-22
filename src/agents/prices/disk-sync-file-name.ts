import type { Supplier } from '../../kit/domain/models';
import { supplierSearchName } from '../../kit/domain/price-draft-name';
import { supplierNameAliases } from '../../kit/domain/shortlist';
import { baseName } from '@business-ai/core';
import {
  buildSupplierNameIndex,
  isGenericNameWord,
  nameTokens,
} from '../shared/supplier-name-index';

/**
 * Поставщик в имени файла прайса (п.4 доработок 07.12). До 14.12 клиент переименует прайсы так,
 * что в имени будет поставщик; формат не прислан, поэтому имя разбирается гибко: срезаются
 * расширение, даты и месяцы, «прайс» и служебные слова, кавычки, организационная форма,
 * регистр и «ё». Совпадение с базой: точное или нормализованное - поставщик найден без модели;
 * неточное - кандидатов отбирает этот код, а модель только выбирает из них или отвечает «нет».
 * Чистые функции, без диска и модели.
 */

/** Наименьшее число букв в названии из имени файла. */
const MIN_NAME_LETTERS = 3;
/** Наименьшая длина слитного написания для нормализованного совпадения и вхождения. */
const MIN_COMPACT_CHARS = 4;
/** Наименьшая длина слова, общего у названия и карточки, чтобы считать её кандидатом. */
const MIN_SHARED_WORD_CHARS = 4;
/** Сколько кандидатов показывать модели (и предлагать сотруднику). */
export const SUPPLIER_JUDGE_MAX_CANDIDATES = 5;
/** Порог похожести слитных написаний (коэффициент Дайса по парам букв). */
const SIMILARITY_THRESHOLD = 0.6;
/** Вес кандидата по виду сходства: вхождение названия сильнее похожести и общего слова. */
const SCORE_CONTAINED = 2;
const SCORE_SHARED_WORD = 0.5;

/** Даты: 12.2026, 01.12.26, 2026-12-01, 2026г, 2026 г. (разделители заменены позже). */
const DATE_RE =
  /(?<![\p{L}\p{N}])\d{1,4}(?:[._\-/]\d{1,4}){0,2}\s*(?:г(?:ода?|\.)?)?(?![\p{L}\p{N}])/giu;
/**
 * Месяцы целым словом (только формы месяцев: «Мартин» и «Маяк» не задеваются); слово через
 * дефис («Май-Маркет») - часть названия, а не месяц.
 */
const MONTH_RE = new RegExp(
  '(?<!\\p{L}|\\p{L}-)(?:январ[ьяе]|феврал[ьяе]|март[ае]?|апрел[ьяе]|ма[йяе]|июн[ьяе]|июл[ьяе]|' +
    'август[ае]?|сентябр[ьяе]|октябр[ьяе]|ноябр[ьяе]|декабр[ьяе]|янв|фев|мар|апр|авг|сен|сент|' +
    'окт|ноя|дек|january|february|march|april|may|june|july|august|september|october|november|' +
    'december|jan|feb|apr|jun|jul|aug|sep|sept|oct|nov|dec)(?!\\p{L}|-\\p{L})',
  'giu',
);
/**
 * Служебные слова имени прайса сверх тех, что срезает `supplierSearchName`: слитный «прайслист»,
 * предлоги перед датой, «копия», «новый», версии.
 */
const SERVICE_RE = new RegExp(
  '(?<![\\p{L}])(?:прайслист\\p{L}*|pricelist|прайс\\p{L}*|price\\p{L}*|от|на|по|до|для|с|за|' +
    'копия|copy|новый|новая|новые|нов|итог|final|версия|ред|редакция)(?![\\p{L}])',
  'giu',
);
/**
 * Полные названия организационных форм (короткие срезает `nameTokens`). Предлог «с» необязателен:
 * из имени файла его срезают служебные слова раньше.
 */
const LONG_ORG_FORM_RE = new RegExp(
  '(?:общество\\s+(?:с\\s+)?ограниченной\\s+ответственностью|' +
    'индивидуальный\\s+предприниматель|' +
    '(?:(?:закрытое|открытое|публичное)\\s+)?акционерное\\s+общество)',
  'giu',
);
/** Латинские буквы, похожие на кириллицу: в кириллическом слове заменяются на кириллицу. */
const LATIN_LOOKALIKES: Readonly<Record<string, string>> = {
  a: 'а',
  b: 'в',
  c: 'с',
  e: 'е',
  h: 'н',
  k: 'к',
  m: 'м',
  o: 'о',
  p: 'р',
  t: 'т',
  x: 'х',
  y: 'у',
};
const CYRILLIC_RE = /[а-яё]/u;
const LATIN_LOOKALIKE_RE = /[abcehkmoptxy]/gu;
/** Расширение файла. */
const EXTENSION_RE = /\.[A-Za-z0-9]{2,5}$/u;
const LETTER_RE = /\p{L}/gu;

/** Слова названия: без регистра, кавычек, «ё», организационных форм; кириллица без латиницы. */
export function normalizedNameWords(text: string): string[] {
  return nameTokens(text.replace(LONG_ORG_FORM_RE, ' ')).map((word) =>
    CYRILLIC_RE.test(word)
      ? word.replace(LATIN_LOOKALIKE_RE, (letter) => LATIN_LOOKALIKES[letter] ?? letter)
      : word,
  );
}

/** Ядро названия одной строкой (слова через пробел). */
function coreOf(text: string): string {
  return normalizedNameWords(text).join(' ');
}

/** Слитное написание: «Ромашка-Опт», «Ромашка Опт» и «РомашкаОпт» совпадают. */
function compactOf(text: string): string {
  return normalizedNameWords(text).join('');
}

/**
 * Название поставщика из имени файла прайса; `null`, если после чистки не осталось
 * осмысленного названия («Прайс 12.2026.xlsx», «Новинки декабрь.xlsx»).
 */
export function priceFileSupplierName(path: string): string | null {
  const stem = baseName(path).replace(EXTENSION_RE, '');
  const cleaned = supplierSearchName(
    stem.replace(DATE_RE, ' ').replace(MONTH_RE, ' ').replace(SERVICE_RE, ' '),
  )
    .replace(SERVICE_RE, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
  const words = normalizedNameWords(cleaned);
  const letters = words.join('').match(LETTER_RE)?.length ?? 0;
  if (letters < MIN_NAME_LETTERS) return null;
  if (words.every((word) => isGenericNameWord(word))) return null;
  return cleaned;
}

/**
 * Прежние написания переименованной карточки: название при пометке (`unclearName`) и оно же,
 * очищенное как имя файла («Бакалея 2026г» - «Бакалея»).
 */
export function pastSupplierNames(supplier: Pick<Supplier, 'unclearName'>): string[] {
  const past = supplier.unclearName;
  if (past === undefined) return [];
  const cleaned = priceFileSupplierName(past);
  return cleaned === null ? [past] : [past, cleaned];
}

/** Карточки с тем же ядром названия, иначе с тем же слитным написанием. */
function matchByNames(
  name: string,
  suppliers: readonly Supplier[],
  namesOf: (supplier: Supplier) => readonly string[],
): Supplier[] {
  const core = coreOf(name);
  if (core === '') return [];
  const exact = suppliers.filter((item) => namesOf(item).some((alias) => coreOf(alias) === core));
  if (exact.length > 0) return exact;
  const compact = compactOf(name);
  if (compact.length < MIN_COMPACT_CHARS) return [];
  return suppliers.filter((item) => namesOf(item).some((alias) => compactOf(alias) === compact));
}

/**
 * Точное или нормализованное совпадение с базой: то же ядро названия, иначе то же слитное
 * написание; настоящих совпадений нет - по прежним названиям переименованных карточек.
 * Несколько карточек - вызывающий спрашивает сотрудника.
 */
export function exactNameMatches(name: string, suppliers: readonly Supplier[]): Supplier[] {
  // Имена карточки: название, часть вне скобок, имена в скобках (`supplierNameAliases`).
  const current = matchByNames(name, suppliers, (item) => supplierNameAliases(item.name));
  return current.length > 0 ? current : matchByNames(name, suppliers, pastSupplierNames);
}

/** Пары соседних букв строки (для коэффициента Дайса). */
function bigrams(text: string): Map<string, number> {
  const pairs = new Map<string, number>();
  for (let index = 0; index < text.length - 1; index += 1) {
    const pair = text.slice(index, index + 2);
    pairs.set(pair, (pairs.get(pair) ?? 0) + 1);
  }
  return pairs;
}

/** Похожесть двух строк по парам букв, 0..1. */
export function nameSimilarity(left: string, right: string): number {
  const a = bigrams(left);
  const b = bigrams(right);
  const total = [...a.values(), ...b.values()].reduce((sum, count) => sum + count, 0);
  if (total === 0) return 0;
  let shared = 0;
  for (const [pair, count] of a) shared += Math.min(count, b.get(pair) ?? 0);
  return (2 * shared) / total;
}

/** Есть ли у названий общее отличительное слово (не общее торговое, не короче порога). */
function sharesDistinctWord(left: readonly string[], right: readonly string[]): boolean {
  return left.some(
    (word) =>
      word.length >= MIN_SHARED_WORD_CHARS && !isGenericNameWord(word) && right.includes(word),
  );
}

/**
 * Похожие карточки для неточного совпадения, лучшие первыми, не больше
 * `SUPPLIER_JUDGE_MAX_CANDIDATES`. Отбирает код: название карточки входит в имя файла (с
 * окончанием), имя входит в название карточки, написания похожи (опечатка, лишняя буква) или
 * есть общее отличительное слово. Пусто - похожих нет, модель не нужна.
 */
export function similarSuppliers(name: string, suppliers: readonly Supplier[]): Supplier[] {
  const words = normalizedNameWords(name);
  const compact = words.join('');
  if (compact.length < MIN_COMPACT_CHARS) return [];
  const contained = new Set(buildSupplierNameIndex(suppliers, { pastNames: true }).find(name).map((item) => item.id));
  const scored: { supplier: Supplier; score: number }[] = [];
  for (const supplier of suppliers) {
    const theirWords = normalizedNameWords(supplier.name);
    const theirs = theirWords.join('');
    if (theirs.length === 0) continue;
    const similarity = nameSimilarity(compact, theirs);
    let score = 0;
    if (contained.has(supplier.id) || (theirs.includes(compact) && compact !== theirs)) {
      score = SCORE_CONTAINED + similarity;
    } else if (similarity >= SIMILARITY_THRESHOLD) {
      score = similarity;
    } else if (sharesDistinctWord(words, theirWords)) {
      score = SCORE_SHARED_WORD * similarity;
    } else {
      continue;
    }
    scored.push({ supplier, score });
  }
  return scored
    .sort((a, b) => b.score - a.score)
    .slice(0, SUPPLIER_JUDGE_MAX_CANDIDATES)
    .map((item) => item.supplier);
}

/** Разобранный ответ модели: номер кандидата (с 1), «нет» или непригодный ответ. */
export type SupplierChoice =
  | { kind: 'match'; index: number }
  | { kind: 'none' }
  | { kind: 'invalid' };

/** Ответ - одно число, возможно с точкой, или JSON `{"match": n}`. */
const NUMBER_ANSWER_RE = /^\s*(\d{1,3})\s*\.?\s*$/u;
const JSON_ANSWER_RE = /^\s*\{\s*"match"\s*:\s*(\d{1,3})\s*\}\s*$/u;

/**
 * Проверка ответа модели кодом: принимается только номер из списка кандидатов или 0 («нет»).
 * Текст, номер вне списка, несколько чисел - непригодный ответ (решение тогда без модели).
 */
export function parseSupplierChoice(answer: string, candidates: number): SupplierChoice {
  const found = NUMBER_ANSWER_RE.exec(answer) ?? JSON_ANSWER_RE.exec(answer);
  if (found === null) return { kind: 'invalid' };
  const value = Number(found[1]);
  if (value === 0) return { kind: 'none' };
  if (!Number.isInteger(value) || value < 1 || value > candidates) return { kind: 'invalid' };
  return { kind: 'match', index: value - 1 };
}
