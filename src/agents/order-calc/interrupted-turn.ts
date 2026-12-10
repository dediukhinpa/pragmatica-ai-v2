import { z } from 'zod';
import { readState, writeState } from '@business-ai/core';
import type { OrderCalcDeps } from './deps';

/**
 * Прерванный ход по активной заявке (patch-152). Бой: ход «мёд, 200 шт» упал по пределу шагов
 * (заявка сохранилась на последнем шаге), а следующий вопрос сотрудника («как мне обновить базу
 * поставщиков?») модель приняла за продолжение и прислала шорт-лист мёда. Код помнит, что ход
 * по заявке оборвался, и блок активной заявки один раз говорит модели: не продолжай без явной
 * просьбы, сначала ответь на текущее сообщение. Запись одна на тред и перезаписывается.
 */
export const INTERRUPTED_TURN_NAMESPACE = 'order-calc:interrupted-turn';

/** Строка блока активной заявки после прерванного хода. */
export const INTERRUPTED_TURN_LINE =
  'Прошлый ход по этой заявке прерван (ошибка или предел шагов), сотрудник ответа не получил. ' +
  'Не продолжай её без явной просьбы («продолжай», «да», «дальше») или новых данных заявки: ' +
  'сначала ответь на текущее сообщение сотрудника.';

const interruptedSchema = z.object({
  requestId: z.string().min(1),
  at: z.string(),
  /** Строка уже показана модели: второй раз не подаётся. */
  shown: z.boolean(),
});

/** Запомнить: ход по заявке `requestId` в треде прерван. */
export async function saveInterruptedTurn(
  deps: Pick<OrderCalcDeps, 'state' | 'clock'>,
  threadId: string,
  requestId: string,
): Promise<void> {
  await writeState(deps.state, INTERRUPTED_TURN_NAMESPACE, threadId, {
    requestId,
    at: deps.clock.now().toISOString(),
    shown: false,
  });
}

/**
 * Был ли прерван прошлый ход по этой заявке и не сказано ли об этом модели. true - отметка
 * снимается (показана): строка подаётся один раз, дальше действует общее правило блока.
 */
export async function takeInterruptedTurn(
  deps: Pick<OrderCalcDeps, 'state'>,
  threadId: string,
  requestId: string,
): Promise<boolean> {
  const record = await readState(
    deps.state,
    INTERRUPTED_TURN_NAMESPACE,
    threadId,
    interruptedSchema,
  );
  if (record === null || record.shown || record.requestId !== requestId) return false;
  await writeState(deps.state, INTERRUPTED_TURN_NAMESPACE, threadId, { ...record, shown: true });
  return true;
}
