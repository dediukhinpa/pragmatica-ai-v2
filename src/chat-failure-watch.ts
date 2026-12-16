import { stableHash, type AuditRepository } from '@business-ai/core';

/**
 * Сигнал о сообщениях сотрудников, закончившихся не успехом (patch-199).
 *
 * Насос чата пишет в аудит `chat.message` с кодом результата. Раньше `result=conflict` у
 * сотрудницы (тред, который не возобновлялся) видно было только в таблице аудита: ни события, ни
 * сигнала. Теперь любой результат, кроме штатных, пишет событие журнала с кодом, а повтор подряд
 * у одного сотрудника - отдельное событие и сообщение оператору в тот же тред владельца, что у
 * остальных сигналов службы. Только коды и числа: ни текстов, ни идентификаторов (сотрудник - в
 * виде короткого хеша).
 */

/** Событие журнала: сообщение сотрудника закончилось не успехом (код результата). */
export const CHAT_MESSAGE_FAILED_EVENT = 'chat_message_failed';
/** Событие журнала: у того же сотрудника уже не первое подряд сообщение с отказом. */
export const CHAT_MESSAGE_FAILED_REPEAT_EVENT = 'chat_message_failed_repeat';
/** Действие аудита, за которым следим. */
const CHAT_MESSAGE_ACTION = 'chat.message';
/** Штатные результаты: не сбой. */
const NORMAL_RESULTS: ReadonlySet<string> = new Set([
  'ok',
  'merged_into_turn',
  'interrupted',
  'turn_abandoned',
]);
/** Сколько отказов подряд у одного сотрудника - повтор. */
export const REPEAT_FAILURES = 2;
/** Не чаще одного сообщения оператору на сотрудника за это время, мс (15 минут). */
export const OPERATOR_THROTTLE_MS = 900_000;
const MAX_TRACKED = 500;
const HASH_CHARS = 8;
const CODE_MAX_CHARS = 40;

/** Репозитории, у которых наблюдение уже стоит (повторная сборка не оборачивает дважды). */
const watched = new WeakSet<object>();

/** Журнал: только коды и числа. */
type WatchLog = (event: string, fields?: Record<string, string | number>) => void;

/** Настройка наблюдения. */
export interface ChatFailureWatchOptions {
  log: WatchLog;
  /** Сообщить оператору текстом; нет - только журнал. Сбой не влияет на аудит. */
  alertOperator?: ((text: string, key: string) => Promise<void>) | undefined;
  now?: (() => number) | undefined;
}

/** Код результата для журнала: только безопасные знаки. */
function codeOf(result: string | undefined): string {
  const text = (result ?? 'unknown').replace(/[^a-z0-9_+.-]/giu, '_');
  return text.slice(0, CODE_MAX_CHARS) || 'unknown';
}

/**
 * Обернуть `append` репозитория аудита на самом объекте (тот же объект держит насос чата).
 * Запись в аудит идёт как прежде и первой; наблюдение не бросает.
 */
export function watchChatFailures(audit: AuditRepository, options: ChatFailureWatchOptions): void {
  if (watched.has(audit)) return;
  watched.add(audit);
  const now = options.now ?? Date.now;
  const original = audit.append.bind(audit);
  const failures = new Map<string, number>();
  const alerted = new Map<string, number>();
  const observe = (actor: string, agent: string, result: string | undefined): void => {
    const user = stableHash(actor).slice(0, HASH_CHARS);
    if (result === undefined || NORMAL_RESULTS.has(result)) {
      if (result === 'ok') failures.delete(user);
      return;
    }
    if (failures.size >= MAX_TRACKED) failures.clear();
    const count = (failures.get(user) ?? 0) + 1;
    failures.set(user, count);
    const code = codeOf(result);
    options.log(CHAT_MESSAGE_FAILED_EVENT, { agent, code, user, in_row: count });
    if (count < REPEAT_FAILURES) return;
    options.log(CHAT_MESSAGE_FAILED_REPEAT_EVENT, { agent, code, user, in_row: count });
    const last = alerted.get(user);
    const throttled = last !== undefined && now() - last < OPERATOR_THROTTLE_MS;
    if (options.alertOperator === undefined || throttled) return;
    alerted.set(user, now());
    const text =
      `Сотрудник (метка ${user}) получает отказ на сообщения подряд: ${count} раз, код ` +
      `«${code}», агент ${agent}. Проверьте журнал и тред.`;
    const key = `chat-failure:${user}:${Math.floor(now() / OPERATOR_THROTTLE_MS)}`;
    void options.alertOperator(text, key).catch(() => undefined);
  };
  audit.append = async (entry, key) => {
    await original(entry, key);
    if (entry.action !== CHAT_MESSAGE_ACTION) return;
    try {
      observe(entry.actor, entry.agent ?? 'unknown', entry.result);
    } catch {
      // Наблюдение вторично: аудит уже записан.
    }
  };
}
