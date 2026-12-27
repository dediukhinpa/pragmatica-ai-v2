/**
 * Причина отказа инструмента словами для сотрудника. Текст ошибки пишется для модели: какие поля
 * передать. Когда модель застряла на ней, ход заканчивает код (repeat-call-guard), и без этой
 * причины сотрудник видел обрывок: «передаётся вместе с rules или : это столбец...» (27.12).
 */

const reasons = new WeakMap<object, string>();

/** Приложить к ошибке причину для сотрудника; возвращает ту же ошибку. */
export function withEmployeeReason<E extends Error>(error: E, reason: string): E {
  reasons.set(error, reason);
  return error;
}

/** Причина для сотрудника, если автор ошибки её приложил. */
export const employeeReasonOf = (error: unknown): string | undefined =>
  typeof error === 'object' && error !== null ? reasons.get(error) : undefined;
