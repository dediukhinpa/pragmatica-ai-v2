import { randomUUID } from 'node:crypto';

/**
 * Тред псевдонимизации на вызов модели (patch-145, `PSEUDONYMIZER_THREAD_PER_CALL`).
 *
 * Сервис псевдонимизации хранит таблицу замен и леммы «ФИО» по треду: слово товара, однажды
 * принятое за ФИО, маскируется дальше во всём треде. У служебных вызовов с постоянным id
 * (рейтинг, прайсы, почта) такая порча копилась бы без срока. Свой тред на вызов - запрос,
 * его восстановление и повтор того же вызова идут одним id, следующий вызов начинает с чистой
 * таблицы.
 */

/**
 * Разделитель постоянного id и уникальной части. Сервис (схема ключей v3) выводит ключи
 * шифрования по части id до первого `:`: тред вызова остаётся в ключах своего постоянного
 * треда, а журнал, потолки и температура по имени находят его по той же части.
 */
export const CALL_THREAD_SEPARATOR = ':';

/** Выдаёт id треда псевдонимизации для одного вызова модели по постоянному id треда. */
export type CallThreadIds = (baseThreadId: string) => string;

/** Прежнее поведение (переменная выключена): постоянный тред, id байт в байт прежний. */
export const persistentThreadIds: CallThreadIds = (baseThreadId) => baseThreadId;

/** Свой тред на каждый вызов: `<постоянный id>:<uuid>`. */
export const perCallThreadIds: CallThreadIds = (baseThreadId) =>
  `${baseThreadId}${CALL_THREAD_SEPARATOR}${randomUUID()}`;

/** Источник id по значению переменной: `true` - свой тред на вызов, иначе постоянный. */
export function callThreadIdsOf(perCall: boolean): CallThreadIds {
  return perCall ? perCallThreadIds : persistentThreadIds;
}

/** Постоянный id треда по id вызова: часть до первого `:` (без него - весь id). */
export function baseThreadIdOf(threadId: string): string {
  const at = threadId.indexOf(CALL_THREAD_SEPARATOR);
  return at < 0 ? threadId : threadId.slice(0, at);
}

/**
 * Принадлежит ли id треда вызова постоянному треду `baseThreadId` (он сам или
 * `<baseThreadId>:...`). Нужен повтору: чужой ключ не должен стать тредом этого вызова.
 */
export function isCallThreadOf(threadId: string, baseThreadId: string): boolean {
  return (
    threadId === baseThreadId || threadId.startsWith(`${baseThreadId}${CALL_THREAD_SEPARATOR}`)
  );
}
