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
import { loadProposal } from './agents/order-calc/state';
import { directiveOfReading, validateReading, type IncomingReading } from './incoming-reading';
import { authorTextKey } from './request-intake-grounding';
import type { ReadingDirective } from './reading-directive';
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
  userId = '',
): Promise<ReadResult> {
  const reader = incomingReader();
  if (reader === undefined || threadId === '' || text.trim() === '') return NOT_READ;
  if (isServiceRequestText(text)) return NOT_READ;
  try {
    const { board } = await loadBoard(store, threadId, now);
    // R37: уточнение идёт в заявку автора (своей нет - в активную общую): модели и сверке
    // «нового товара» передаётся именно она.
    const ownId =
      deps === undefined || userId === ''
        ? null
        : await activeRequestId(deps, authorTextKey(threadId, userId));
    const sharedId = deps === undefined ? null : await activeRequestId(deps, threadId);
    const requestId = ownId ?? sharedId;
    // Своей заявки у автора нет, а в треде уже есть чужая: задача доски принадлежит другому.
    const otherAuthors = userId !== '' && ownId === null && sharedId !== null;
    const request =
      requestId === null || deps === undefined ? null : await deps.requests.get(requestId);
    // Чужая заявка модели не передаётся: для автора без своей заявки текущей нет.
    // Список показан, если по заявке есть сохранённый шорт-лист.
    const listShown =
      !otherAuthors && deps !== undefined && requestId !== null
        ? (await loadProposal(deps, requestId)) !== null
        : false;
    const items = otherAuthors ? [] : (request?.items ?? []).map((item) => item.name);
    const input: ReadingInput = {
      text,
      currentSubject: otherAuthors ? null : (items[0] ?? board.current?.subject.label ?? null),
      currentItems: items,
      parked: board.parked.map((task) => task.subject.label),
      listShown,
    };
    const raw = await reader.read(input);
    if (raw === null) return { fallback: true };
    const reading = validateReading(raw, {
      text,
      board,
      requestItems: items,
      otherAuthorsCurrent: otherAuthors,
      listShown,
      // R16: город уже назван в текущей заявке (чужая заявка не в счёт).
      requestHasCity:
        !otherAuthors && (request?.items ?? []).some((item) => item.criteria?.city !== undefined),
    });
    if (reading === null) return { fallback: true };
    log(INCOMING_READING_CHECK_EVENT, { link: reading.link, rejected: reading.rejected.length });
    return { reading: { ...reading, currentLabel: input.currentSubject }, fallback: false };
  } catch {
    return { fallback: true };
  }
}

/** Чтение, которое годится для разборов; `action` и отсутствие чтения - прежние правила. */
export function directiveOfRead(read: ReadResult): ReadingDirective | undefined {
  if (read.reading === undefined) return read.fallback ? { fallback: true } : undefined;
  if (read.reading.link === 'action') return undefined;
  if (read.reading.link === 'list_question' ||
    read.reading.link === 'other' ||
    read.reading.link === 'unclear') {
    return { inert: true };
  }
  return directiveOfReading(read.reading);
}
