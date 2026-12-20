/**
 * Чтение реплики в хуке входящих (D19): собрать сведения о диалоге, вызвать читателя, проверить
 * ответ. Любой сбой - `undefined`: дальше работают словарные правила, а сомнение в них означает
 * продолжение текущей заявки. Вызов только для обычной реплики сотрудника агента заказов:
 * пустой текст, служебные команды и события без автора модель не читает.
 */
import { z } from 'zod';
import { readState, writeState } from '@business-ai/core';
import type { WorkflowStateStore } from '@business-ai/core';
import { isServiceRequestText } from './agents/order-calc/digest-switch';
import { activeRequestId } from './agents/order-calc/active-request';
import type { OrderCalcDeps } from './agents/order-calc/deps';
import { directiveOfReading, validateReading, type IncomingReading } from './incoming-reading';
import { authorTextKey } from './request-intake-grounding';
import { registerDirective, type ReadingDirective } from './reading-directive';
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
    const requestId =
      deps === undefined
        ? null
        : ((userId === '' ? null : await activeRequestId(deps, authorTextKey(threadId, userId))) ??
          (await activeRequestId(deps, threadId)));
    const request =
      requestId === null || deps === undefined ? null : await deps.requests.get(requestId);
    const items = (request?.items ?? []).map((item) => item.name);
    const input: ReadingInput = {
      text,
      currentSubject: items[0] ?? board.current?.subject.label ?? null,
      currentItems: items,
      parked: board.parked.map((task) => task.subject.label),
    };
    const raw = await reader.read(input);
    if (raw === null) return { fallback: true };
    const reading = validateReading(raw, { text, board, requestItems: items });
    if (reading === null) return { fallback: true };
    log(INCOMING_READING_CHECK_EVENT, { link: reading.link, rejected: reading.rejected.length });
    return { reading: { ...reading, currentLabel: input.currentSubject }, fallback: false };
  } catch {
    return { fallback: true };
  }
}

/** Пространство состояния: чтения реплик треда (рядом со словами, а не внутри них). */
export const READING_NAMESPACE = 'incoming-reading:directives';
/** Сколько чтений треда хранится. */
const READINGS_KEPT = 60;

const directiveSchema = z.object({
  web: z.enum(['set', 'release']).optional(),
  base: z.enum(['set', 'release']).optional(),
  cityOnly: z.enum(['set', 'release']).optional(),
  madeToOrderOnly: z.enum(['set', 'release']).optional(),
  place: z.string().optional(),
  budget: z.number().optional(),
  excluded: z.array(z.string()).optional(),
  makerFor: z.string().optional(),
  inert: z.boolean().optional(),
  fallback: z.boolean().optional(),
});
const storedSchema = z.object({
  items: z.array(z.object({ text: z.string(), directive: directiveSchema })),
});
type StoredReadings = z.infer<typeof storedSchema>;

/** Поднятые в реестр треды: после перезапуска чтения читаются из состояния один раз. */
const hydrated = new Set<string>();
/** Для тестов: забыть, какие треды подняты. */
export const hydratedForTests = { clear: (): void => hydrated.clear() };

/** Поднять чтения треда из состояния в реестр памяти (записи без чтения читаются правилами). */
export async function hydrateReadings(store: WorkflowStateStore, threadId: string): Promise<void> {
  if (hydrated.has(threadId)) return;
  hydrated.add(threadId);
  const stored = await readState(store, READING_NAMESPACE, threadId, storedSchema);
  for (const item of stored?.items ?? []) registerDirective(item.text, item.directive);
}

/** Чтение, которое годится для разборов; `action` и отсутствие чтения - прежние правила. */
export function directiveOfRead(read: ReadResult): ReadingDirective | undefined {
  if (read.reading === undefined) return read.fallback ? { fallback: true } : undefined;
  if (read.reading.link === 'action') return undefined;
  if (read.reading.link === 'list_question' || read.reading.link === 'other') {
    return { inert: true };
  }
  return directiveOfReading(read.reading);
}

/** Запомнить чтение реплики: реестр памяти и запись состояния рядом со словами. */
export async function noteReading(
  store: WorkflowStateStore,
  threadId: string,
  text: string,
  read: ReadResult,
): Promise<void> {
  const directive = directiveOfRead(read);
  if (directive === undefined) return;
  registerDirective(text, directive);
  const known = await readState(store, READING_NAMESPACE, threadId, storedSchema);
  const items = [...(known?.items ?? []), { text, directive }].slice(-READINGS_KEPT);
  const next: StoredReadings = { items };
  await writeState(store, READING_NAMESPACE, threadId, next);
}
