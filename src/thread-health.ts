import type { PgClient } from '@business-ai/adapters';
import { failureName, hasSlot, markSlot, type WorkflowStateStore } from '@business-ai/core';
import { DISK_SYNC_THREAD_PREFIX } from './agents/prices/price-disk-sync';

/**
 * Самоисцеление застрявших тредов (patch-199).
 *
 * Тред `suspended` без ответа сотрудника или `running` после умершего хода не должен висеть
 * сутками: платформа сама такие треды не чистит (ждущие человека она не трогает). Фоновая
 * обязанность тика мониторинга раз в час снимает приостановки старше суток и закрывает
 * зависшие `running` без свежей записи, затем сообщает оператору число найденных. Список тредов
 * берётся прямым запросом к таблице `threads` (в порте платформы его нет); платформа не правится.
 * В журнал и аудит идут только числа: ни идентификаторов тредов, ни текстов.
 *
 * Треды синхронизации диска (пакет 232) никто из людей не ждёт: они снимаются уже через час, а
 * их файлы доводятся до итога (`settleBackground`). Треды чатов это не затрагивает.
 */

/** Обязанность тика мониторинга. */
export const THREAD_HEALTH_DUTY = 'stale_threads';
/** Приостановка старше этого числа часов снимается (ответа на вопрос уже не ждут). */
export const SUSPENDED_RELEASE_AFTER_HOURS = 24;
/** Приостановка треда синхронизации диска старше этого числа часов снимается. */
export const BACKGROUND_RELEASE_AFTER_HOURS = 1;
/** `running` без свежей записи старше этого числа часов закрывается (ход давно умер). */
export const RUNNING_RELEASE_AFTER_HOURS = 6;
/** Приостановка старше этого числа часов попадает в сигнал оператору, даже если ещё не снята. */
export const SUSPENDED_ALERT_AFTER_HOURS = 6;
/** Событие журнала: найдены застрявшие треды (только числа). */
export const STALE_THREADS_EVENT = 'stale_threads_found';
/** Событие журнала: часть застрявших тредов осталась неснятой (числа), оператору - сигнал. */
export const STALE_THREADS_PENDING_EVENT = 'stale_threads_pending';
/** Код сбоя обязанности для сигнала оператору. */
export const STALE_THREADS_CODE = 'stale_threads';

const MS_PER_HOUR = 3_600_000;
const HOUR_KEY_LENGTH = 13;
/** Событие журнала: итог файлов снятых тредов поставить не удалось (только имя ошибки). */
export const BACKGROUND_SETTLE_FAILED_EVENT = 'background_settle_failed';

/** Итог прохода: сколько тредов снято и сколько ждёт дольше порога сигнала. */
export interface ThreadHealthReport {
  releasedSuspended: number;
  releasedRunning: number;
  /** Приостановок старше порога сигнала, оставшихся после снятия (между сигналом и снятием). */
  pendingSuspended: number;
  /** Снятые треды синхронизации диска (входят в `releasedSuspended`); нет - таких не было. */
  releasedBackground?: string[] | undefined;
}

/** Хранилище для самоисцеления: только запросы по таблице `threads`. */
export interface ThreadHealthStore {
  /** Снять приостановки, не менявшиеся с `before`; возвращает число снятых. */
  releaseSuspended(before: Date): Promise<number>;
  /** Закрыть `running`, не менявшиеся с `before`; возвращает число закрытых. */
  releaseRunning(before: Date): Promise<number>;
  /** Сколько приостановок не менялось с `before`. */
  countSuspended(before: Date): Promise<number>;
  /** Снять приостановки тредов синхронизации диска; возвращает их идентификаторы. */
  releaseBackgroundSuspended?(before: Date): Promise<string[]>;
}

/** Реализация на Postgres. Условие по `updated_at` стоит и в самом запросе: гонки нет. */
export function pgThreadHealth(db: Pick<PgClient, 'query'>): ThreadHealthStore {
  return {
    async releaseBackgroundSuspended(before) {
      const rows = await db.query(
        `UPDATE threads SET status = 'completed', suspension = NULL, updated_at = now()
         WHERE status = 'suspended' AND updated_at < $1::timestamptz AND id LIKE $2
         RETURNING id`,
        [before.toISOString(), `${DISK_SYNC_THREAD_PREFIX}%`],
      );
      return rows.map((row) => String(row['id']));
    },
    async releaseSuspended(before) {
      const rows = await db.query(
        `UPDATE threads SET status = 'completed', suspension = NULL, updated_at = now()
         WHERE status = 'suspended' AND updated_at < $1::timestamptz RETURNING id`,
        [before.toISOString()],
      );
      return rows.length;
    },
    async releaseRunning(before) {
      const rows = await db.query(
        `UPDATE threads SET status = 'completed', updated_at = now()
         WHERE status = 'running' AND updated_at < $1::timestamptz RETURNING id`,
        [before.toISOString()],
      );
      return rows.length;
    },
    async countSuspended(before) {
      const rows = await db.query(
        `SELECT count(*)::int AS n FROM threads
         WHERE status = 'suspended' AND updated_at < $1::timestamptz`,
        [before.toISOString()],
      );
      const n = rows[0]?.['n'];
      return typeof n === 'number' ? n : 0;
    },
  };
}

const hoursAgo = (now: Date, hours: number): Date => new Date(now.getTime() - hours * MS_PER_HOUR);

/** Один проход: снять застрявшее и посчитать то, что ждёт сигнала. */
export async function healThreads(
  store: ThreadHealthStore,
  now: Date,
): Promise<ThreadHealthReport> {
  // Треды диска - первыми: у них свой, короткий срок.
  const background =
    (await store.releaseBackgroundSuspended?.(hoursAgo(now, BACKGROUND_RELEASE_AFTER_HOURS))) ??
    [];
  const releasedSuspended =
    background.length +
    (await store.releaseSuspended(hoursAgo(now, SUSPENDED_RELEASE_AFTER_HOURS)));
  const releasedRunning = await store.releaseRunning(hoursAgo(now, RUNNING_RELEASE_AFTER_HOURS));
  const pendingSuspended = await store.countSuspended(hoursAgo(now, SUSPENDED_ALERT_AFTER_HOURS));
  return {
    releasedSuspended,
    releasedRunning,
    pendingSuspended,
    ...(background.length === 0 ? {} : { releasedBackground: background }),
  };
}

/** Зависимости обязанности. */
export interface ThreadHealthDutyDeps {
  store: ThreadHealthStore;
  state: WorkflowStateStore;
  log: (event: string, fields?: Record<string, string | number>) => void;
  /** Сообщить оператору (в проекте - `signalDutyFailure` платформы); сбой сигнала не роняет. */
  signal: (code: string) => Promise<void>;
  /** Довести до итога файлы снятых тредов диска; вызывается каждый проход, и с пустым списком. */
  settleBackground?: ((threadIds: readonly string[]) => Promise<void>) | undefined;
}

/**
 * Обязанность тика (каждые 15 минут): проход не чаще раза в час по слоту `YYYY-MM-DDTHH`.
 * Всё снято - событие `stale_threads_found` (info) без сообщений оператору. Остались неснятые -
 * событие `stale_threads_pending` (serious) и сигнал сбоя оператору.
 */
export async function runThreadHealthDuty(deps: ThreadHealthDutyDeps, now: Date): Promise<string> {
  const hourKey = now.toISOString().slice(0, HOUR_KEY_LENGTH);
  if (await hasSlot(deps.state, THREAD_HEALTH_DUTY, hourKey)) return 'already_done';
  const report = await healThreads(deps.store, now);
  await markSlot(deps.state, THREAD_HEALTH_DUTY, hourKey, now);
  try {
    await deps.settleBackground?.(report.releasedBackground ?? []);
  } catch (error) {
    deps.log(BACKGROUND_SETTLE_FAILED_EVENT, { error: failureName(error) });
  }
  const found = report.releasedSuspended + report.releasedRunning + report.pendingSuspended;
  if (found === 0) return 'clean';
  const fields = {
    released_suspended: report.releasedSuspended,
    released_running: report.releasedRunning,
    pending_suspended: report.pendingSuspended,
  };
  // patch-208: «ошибкой» (signalDutyFailure) - только если что-то осталось неснятым. Успешное
  // снятие оператору не сообщается вовсе (иначе владелец читает «ошибка», где действий не нужно):
  // остаётся событие уровня info.
  if (report.pendingSuspended === 0) {
    deps.log(STALE_THREADS_EVENT, fields);
    return 'released';
  }
  deps.log(STALE_THREADS_PENDING_EVENT, fields);
  await deps.signal(STALE_THREADS_CODE);
  return 'found';
}
