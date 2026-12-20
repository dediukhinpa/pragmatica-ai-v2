/**
 * Чтение реплики в хуке входящих (D19): собрать сведения о диалоге, вызвать читателя, проверить
 * ответ. Любой сбой - `undefined`: дальше работают словарные правила, а сомнение в них означает
 * продолжение текущей заявки. Вызов только для обычной реплики сотрудника агента заказов:
 * пустой текст, служебные команды и события без автора модель не читает.
 */
import type { WorkflowStateStore } from '@business-ai/core';
import { isServiceRequestText } from './agents/order-calc/digest-switch';
import { activeRequestId } from './agents/order-calc/active-request';
import type { OrderCalcDeps } from './agents/order-calc/deps';
import { validateReading, type IncomingReading } from './incoming-reading';
import { incomingReader, type ReadingInput } from './incoming-reading-model';
import { loadBoard } from './task-switch-state';

/** Событие журнала проверки: связь и число отброшенных полей, без текста. */
export const INCOMING_READING_CHECK_EVENT = 'incoming_reading_checked';

/** Итог чтения: проверенное чтение и признак запасного пути (читатель есть, ответа нет). */
export interface ReadResult {
  reading?: IncomingReading;
  /** Модель не ответила вовремя или ответ негоден: режимы - только по однозначной фразе. */
  fallback: boolean;
}

/** Реплика не для чтения или читателя нет: прежние правила, без пометки запасного пути. */
const NOT_READ: ReadResult = { fallback: false };

/** Прочитать реплику. */
export async function readIncoming(
  store: WorkflowStateStore,
  deps: Pick<OrderCalcDeps, 'state' | 'requests'> | undefined,
  threadId: string,
  text: string,
  now: Date,
  log: (event: string, fields: Record<string, string | number>) => void,
): Promise<ReadResult> {
  const reader = incomingReader();
  if (reader === undefined || threadId === '' || text.trim() === '') return NOT_READ;
  if (isServiceRequestText(text)) return NOT_READ;
  try {
    const { board } = await loadBoard(store, threadId, now);
    const requestId = deps === undefined ? null : await activeRequestId(deps, threadId);
    const request =
      requestId === null || deps === undefined ? null : await deps.requests.get(requestId);
    const input: ReadingInput = {
      text,
      currentSubject: board.current?.subject.label ?? null,
      currentItems: (request?.items ?? []).map((item) => item.name),
      parked: board.parked.map((task) => task.subject.label),
    };
    const raw = await reader.read(input);
    if (raw === null) return { fallback: true };
    const reading = validateReading(raw, { text, board });
    if (reading === null) return { fallback: true };
    log(INCOMING_READING_CHECK_EVENT, { link: reading.link, rejected: reading.rejected.length });
    return { reading: { ...reading, currentLabel: input.currentSubject }, fallback: false };
  } catch {
    return { fallback: true };
  }
}
