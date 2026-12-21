/**
 * Охрана вопроса «по прежней заявке или новая?» (F19, живая проверка .84): пока в ходе висит
 * ожидающий вопрос (`kind: 'ask'`), агент не сохраняет заявку заново и не собирает подбор.
 * Ответ сотрудника - новая реплика - снимает вопрос сам (`noteSearchMode` стирает запись).
 */
import { DomainError } from '@business-ai/core';

import type { OrderCalcDeps } from './agents/order-calc/deps';
import { freshPending } from './search-mode-intent';

/** Текст отказа инструмента: его читает модель и пересказывает сотруднику вопросом. */
export const ASK_PENDING_REFUSAL =
  'Сначала спроси сотрудника: по прежней заявке или это новая? Пока он не ответил, новую ' +
  'заявку не сохраняй и подбор не собирай.';

/** Отказать, если по треду ждёт ответа вопрос о связи с прежней заявкой. */
export async function assertNoPendingAsk(
  deps: Pick<OrderCalcDeps, 'state' | 'clock'>,
  threadId: string,
): Promise<void> {
  const pending = await freshPending(deps.state, threadId, deps.clock.now());
  if (pending?.kind === 'ask') throw new DomainError('invalid_input', ASK_PENDING_REFUSAL);
}
