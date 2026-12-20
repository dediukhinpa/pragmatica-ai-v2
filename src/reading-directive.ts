import { z } from 'zod';

/**
 * Проверенное чтение реплики (D19) для режимов поиска, города, бюджета и вида запроса. Слова
 * сотрудника лежат в записях дословно. Чтение принадлежит одной реплике одного треда и автора:
 * оно хранится полем `reading` в той же записи, что и слова (слова сотрудника, уточнение
 * заявки), с тем же сроком хранения, и передаётся разборам явным параметром. Общего состояния
 * процесса и поиска по части текста нет. Разбора служебной пометки в тексте нет: слова
 * «[режимы интернет=вкл]» от сотрудника остаются словами. Запись без чтения читается прежними
 * правилами.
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

/** Чтение записанной реплики по её тексту в той же записи: нет чтения - `undefined`. */
export type ReadingOf = (message: string) => ReadingDirective | undefined;

/** Чтение не задано ни для одной реплики (прежние правила, .81). */
export const NO_READING: ReadingOf = () => undefined;

/** Схема записи чтения рядом со словами (необязательное поле записи: старые записи читаются). */
export const readingDirectiveSchema = z.object({
  web: z.enum(['set', 'release']).optional(),
  base: z.enum(['set', 'release']).optional(),
  cityOnly: z.enum(['set', 'release']).optional(),
  madeToOrderOnly: z.enum(['set', 'release']).optional(),
  place: z.string().max(80).optional(),
  budget: z.number().optional(),
  excluded: z.array(z.string().max(80)).max(10).optional(),
  makerFor: z.string().max(120).optional(),
  inert: z.boolean().optional(),
  fallback: z.boolean().optional(),
});

/** Сколько чтений хранится в одной записи: по числу последних реплик. */
export const READINGS_KEPT = 60;

/** Чтения записи как функция по тексту реплики (записи без чтения дают `undefined`). */
export function readingLookup(
  readings: Readonly<Record<string, ReadingDirective>> | undefined,
): ReadingOf {
  return (message) => readings?.[message];
}
