/**
 * Проверенное чтение реплики (D19) для режимов поиска, города, бюджета и вида запроса. Слова
 * сотрудника лежат в записях дословно, текст в них не меняется. Чтение хранится отдельно: в
 * реестре памяти по тексту реплики (его читают синхронные разборы `searchModeOf`,
 * `extractRequestCriteria`, `makerAskForItem`) и в записи состояния рядом
 * (`incoming-reading-flow`), откуда реестр поднимается после перезапуска. Разбора служебной
 * пометки в тексте нет: слова «[режимы интернет=вкл]» от сотрудника остаются словами.
 * Запись без чтения читается прежними правилами. Модуль без зависимостей.
 */

/** Что сделать с режимом: включить, снять; не названо - поля нет. */
export type DirectiveSetting = 'set' | 'release';

/** Проверенное чтение, сведённое к полям, которые читают разборы. */
export interface ReadingDirective {
  web?: DirectiveSetting | undefined;
  base?: DirectiveSetting | undefined;
  cityOnly?: DirectiveSetting | undefined;
  madeToOrderOnly?: DirectiveSetting | undefined;
  /** Город справочника (подпись цели), нужный сотруднику. */
  place?: string | undefined;
  /** Бюджет за единицу, ₽. */
  budget?: number | undefined;
  /** Города, которые сотрудник исключил: словарное правило не делает их нужными. */
  excluded?: readonly string[] | undefined;
  /** Реплика - вопрос о показанном списке или прочее: критериев и режимов она не задаёт. */
  inert?: boolean | undefined;
  /** Товар, чьего изготовителя ищут (вид запроса из чтения, а не из слов реплики). */
  makerFor?: string | undefined;
  /**
   * Модель не ответила вовремя: режимы ставятся только по однозначной словарной фразе, город с
   * отказом («не надо») не записывается, спорное остаётся как было.
   */
  fallback?: boolean | undefined;
}

/** Сколько чтений держит реестр памяти: старые вытесняются. */
const REGISTRY_MAX = 300;
/** Короче этого длина текста для поиска чтения по части реплики не используется. */
const PART_MIN_CHARS = 8;
const registry = new Map<string, ReadingDirective>();

/** Ключ реплики: слова без регистра, «ё» и знаков препинания. */
export function readingKey(text: string): string {
  return text
    .toLowerCase()
    .replaceAll('ё', 'е')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

/** Запомнить чтение реплики. */
export function registerDirective(text: string, directive: ReadingDirective): void {
  const key = readingKey(text);
  if (key === '') return;
  registry.delete(key);
  registry.set(key, directive);
  if (registry.size > REGISTRY_MAX) {
    const oldest = registry.keys().next().value;
    if (oldest !== undefined) registry.delete(oldest);
  }
}

/** Забыть все чтения (тесты). */
export function clearDirectives(): void {
  registry.clear();
}

/**
 * Чтение реплики; нет - `undefined` (тогда режимы читают словарные правила). Текст может быть
 * репликой целиком, несколькими репликами подряд или её частью (разбор по позициям).
 */
export function directiveIn(text: string): ReadingDirective | undefined {
  const key = readingKey(text);
  if (key === '') return undefined;
  const exact = registry.get(key);
  if (exact !== undefined) return exact;
  let found: ReadingDirective | undefined;
  for (const [known, directive] of registry) {
    const joined = ` ${key} `.includes(` ${known} `);
    const part = key.length >= PART_MIN_CHARS && ` ${known} `.includes(` ${key} `);
    if (joined || part) found = directive;
  }
  return found;
}
