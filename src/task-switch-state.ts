import type { IncomingReading } from './incoming-reading';
import { z } from 'zod';
import { readState, writeState } from '@business-ai/core';
import type { WorkflowStateStore } from '@business-ai/core';
import {
  PARKED_TASKS_MAX,
  TASK_BOARD_TTL_MS,
  applyClassification,
  attachRef,
  classifyMessage,
  emptyBoard,
  switchLine,
  taskBlockText,
  type Classification,
  type TaskBoard,
  type TaskChange,
} from './task-switch';

/**
 * Хранение доски задач треда (fix/urgent-215): текущая и отложенные задачи живут в состоянии
 * workflow по ключу «тред чата». Что хранится: подписи предметов (слова товара без цифр и
 * служебных слов), основы слов и идентификаторы ресурсов бота. Текст реплик не хранится.
 *
 * Строка-объявление о смене (`announce`) лежит рядом с доской до тех пор, пока блок состояния
 * хода её не отдаст: объявление произносится один раз, на ходе смены.
 */

/** Пространство состояния; ключ - тред чата. */
export const TASK_BOARD_NAMESPACE = 'task-switch:board';

const taskSchema = z.object({
  id: z.string().min(1),
  subject: z.object({ label: z.string(), stems: z.array(z.string()) }),
  refs: z.record(z.string(), z.string()),
  createdAt: z.string(),
  updatedAt: z.string(),
});

const recordSchema = z.object({
  current: taskSchema.nullable(),
  parked: z.array(taskSchema).max(PARKED_TASKS_MAX),
  announce: z.string().nullable(),
  savedAt: z.string(),
});

/** Доска с ожидающим объявлением. */
export interface StoredBoard {
  board: TaskBoard;
  announce: string | null;
}

/** Доска треда; нет записи, срок вышел или запись не читается - пустая доска. */
export async function loadBoard(
  store: WorkflowStateStore,
  threadId: string,
  now: Date,
): Promise<StoredBoard> {
  const empty: StoredBoard = { board: emptyBoard(), announce: null };
  if (threadId === '') return empty;
  const record = await readState(store, TASK_BOARD_NAMESPACE, threadId, recordSchema).catch(
    () => null,
  );
  if (record === null) return empty;
  if (now.getTime() - Date.parse(record.savedAt) > TASK_BOARD_TTL_MS) return empty;
  return {
    board: { current: record.current, parked: record.parked },
    announce: record.announce,
  };
}

/** Записать доску (запись `done`: ретенция уберёт её по сроку хранения состояния). */
export async function saveBoard(
  store: WorkflowStateStore,
  threadId: string,
  stored: StoredBoard,
  now: Date,
): Promise<void> {
  if (threadId === '') return;
  await writeState(
    store,
    TASK_BOARD_NAMESPACE,
    threadId,
    {
      current: stored.board.current,
      parked: stored.board.parked,
      announce: stored.announce,
      savedAt: now.toISOString(),
    },
    { done: true },
  );
}

/** Параметры приёма реплики. */
export interface NoteIncomingOptions {
  /** Последнее сообщение бота было вопросом. */
  awaitingAnswer?: boolean;
  /** Служебные слова бота (его объекты), не предмет. */
  ignoreWords?: RegExp;
  /** Проверенное чтение реплики моделью (D19). */
  reading?: IncomingReading;
  /** Идентификатор новой задачи; по умолчанию - от времени реплики. */
  newId?: string;
}

/** Итог приёма реплики: решение, что изменилось на доске и сама доска. */
export interface IncomingOutcome {
  decision: Classification;
  change: TaskChange;
  board: TaskBoard;
}

/**
 * Принять реплику сотрудника (зовёт хук входящих любого бота): классифицировать, применить к
 * доске, сохранить и запомнить строку-объявление. Без платных вызовов. Реплика без текста
 * (файл, кнопка) доску не трогает.
 */
export async function noteIncoming(
  store: WorkflowStateStore,
  threadId: string,
  text: string,
  now: Date,
  options: NoteIncomingOptions = {},
): Promise<IncomingOutcome | null> {
  if (threadId === '' || text.trim() === '') return null;
  const { board } = await loadBoard(store, threadId, now);
  const decision = classifyMessage({
    text,
    board,
    ...(options.awaitingAnswer === undefined ? {} : { awaitingAnswer: options.awaitingAnswer }),
    ...(options.ignoreWords === undefined ? {} : { ignoreWords: options.ignoreWords }),
    ...(options.reading === undefined ? {} : { reading: options.reading }),
  });
  const newId = options.newId ?? `task-${now.getTime().toString(36)}`;
  const applied = applyClassification(board, decision, now, newId);
  await saveBoard(
    store,
    threadId,
    { board: applied.board, announce: switchLine(applied.change) },
    now,
  );
  return { decision, change: applied.change, board: applied.board };
}

/**
 * Текст блока состояния хода и погашение объявления: на следующем ходе строки уже нет. Нет
 * задач - `null`.
 */
export async function takeTaskBlock(
  store: WorkflowStateStore,
  threadId: string,
  now: Date,
): Promise<string | null> {
  const stored = await loadBoard(store, threadId, now);
  const text = taskBlockText(stored.board, stored.announce);
  if (stored.announce !== null) {
    await saveBoard(store, threadId, { ...stored, announce: null }, now);
  }
  return text;
}

/** Привязать ресурс бота к текущей задаче треда и сохранить (`requestId`, `bookId`...). */
export async function attachTaskRef(
  store: WorkflowStateStore,
  threadId: string,
  key: string,
  value: string,
  now: Date,
): Promise<void> {
  const stored = await loadBoard(store, threadId, now);
  const board = attachRef(stored.board, key, value, now);
  if (board !== stored.board) await saveBoard(store, threadId, { ...stored, board }, now);
}
