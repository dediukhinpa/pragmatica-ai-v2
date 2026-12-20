import { z } from 'zod';
import { appendEmployeeText, normalizeEmployeeText } from '../../kit/domain/employee-text';
import { recordTurnCaptions, turnCaptionSource } from '../../turn-captions';
import type { WorkflowStateStore } from '@business-ai/core';
import { readState, writeState } from '@business-ai/core';
import {
  READINGS_KEPT,
  readingDirectiveSchema,
  readingLookup,
  type ReadingDirective,
  type ReadingOf,
} from '../../reading-directive';

/**
 * Текст сообщений сотрудника по треду агента «Подготовка документов». По нему код решает, что
 * реквизит прислал сам сотрудник (отметка `fieldSources: employee` ставится моделью и не
 * доверяется). Пишет только обработчик входящих сообщений чата: ответы агента и результаты
 * веб-поиска сюда не попадают. Значения здесь реальные (до псевдонимизации).
 */

/** Пространство состояния: накопленный нормализованный текст сообщений сотрудника треда. */
export const EMPLOYEE_TEXT_NAMESPACE = 'documents:employee-text';

/** Сколько знаков текста сообщений треда храним для сверки (хвост самый свежий). */
const EMPLOYEE_TEXT_MAX_CHARS = 40_000;

/** `lastAt` - время последней реплики, записанной хуком входящих (старые записи его не имеют). */
const employeeTextSchema = z.object({
  text: z.string(),
  lastAt: z.string().optional(),
  /** D19: проверенное чтение реплик (ключ - строка текста); у старых записей поля нет. */
  readings: z.record(z.string(), readingDirectiveSchema).optional(),
});

/** Параметры записи сообщения. */
export interface NoteEmployeeOptions {
  /** Время реплики из хука входящих: по нему подпись более раннего хода встаёт перед ней. */
  at?: Date | undefined;
  /** Подпись хода, который был раньше последней реплики: встаёт перед ней, а не после. */
  beforeLast?: boolean | undefined;
  /** Проверенное чтение этой реплики: пишется в той же записи рядом со словами. */
  reading?: ReadingDirective | undefined;
}

/** Запомнить сообщение сотрудника в треде. Пустой текст и отсутствие хранилища - без записи. */
export async function noteEmployeeMessage(
  state: WorkflowStateStore | undefined,
  threadId: string,
  text: string,
  options: NoteEmployeeOptions = {},
): Promise<void> {
  if (state === undefined || threadId === '' || text.trim() === '') return;
  const known = await readState(state, EMPLOYEE_TEXT_NAMESPACE, threadId, employeeTextSchema);
  const knownText = known?.text ?? '';
  const lastAt = lastAtOf(known?.lastAt, options.at);
  const next =
    options.beforeLast === true
      ? insertBeforeLast(knownText, text)
      : appendEmployeeText(knownText, text, EMPLOYEE_TEXT_MAX_CHARS);
  const readings = readingsAfter(known?.readings, text, options.reading);
  if (next === knownText && lastAt === known?.lastAt && readings === known?.readings) return;
  await writeState(state, EMPLOYEE_TEXT_NAMESPACE, threadId, {
    text: next,
    ...(lastAt === undefined ? {} : { lastAt }),
    ...(readings === undefined ? {} : { readings }),
  });
}

/** Чтения записи с новым чтением реплики; без нового - те же. Хранятся последние реплики. */
function readingsAfter(
  known: Record<string, ReadingDirective> | undefined,
  text: string,
  reading: ReadingDirective | undefined,
): Record<string, ReadingDirective> | undefined {
  if (reading === undefined) return known;
  const key = normalizeEmployeeText(text);
  const rest = Object.entries(known ?? {}).filter(([line]) => line !== key);
  return Object.fromEntries([...rest, [key, reading]].slice(-READINGS_KEPT));
}

/** Чтение реплик записи этого треда (или автора): по строке текста; старые записи - пусто. */
export async function readEmployeeReadings(
  state: WorkflowStateStore | undefined,
  threadId: string | undefined,
): Promise<ReadingOf> {
  if (state === undefined || threadId === undefined) return readingLookup(undefined);
  const stored = await readState(state, EMPLOYEE_TEXT_NAMESPACE, threadId, employeeTextSchema);
  return readingLookup(stored?.readings);
}

/** Более позднее из записанного времени реплики и нового (подпись времени не двигает). */
function lastAtOf(known: string | undefined, at: Date | undefined): string | undefined {
  if (at === undefined) return known;
  const added = at.toISOString();
  return known === undefined || known < added ? added : known;
}

/** Сообщение перед последним в накопленном тексте; повтор уже записанного не добавляется. */
function insertBeforeLast(known: string, text: string): string {
  const next = normalizeEmployeeText(text);
  const lines = known === '' ? [] : known.split('\n');
  if (next === '' || lines.includes(next)) return known;
  lines.splice(Math.max(0, lines.length - 1), 0, next);
  return lines.join('\n').slice(-EMPLOYEE_TEXT_MAX_CHARS);
}

/**
 * Последние сообщения сотрудника треда (нормализованные), от старых к новым. Сообщения в
 * накопленном тексте разделены переводом строки. Нужны там, где сверка по всему треду слишком
 * щедра: число договора называют в ближайших репликах, а не где-то в разговоре.
 */
export async function readRecentEmployeeMessages(
  state: WorkflowStateStore | undefined,
  threadId: string | undefined,
  count: number,
): Promise<string[]> {
  const text = await readEmployeeText(state, threadId);
  return text === '' ? [] : text.split('\n').slice(-count);
}

/** Нормализованный текст сообщений сотрудника этого треда; пусто, если треда или записи нет. */
export async function readEmployeeText(
  state: WorkflowStateStore | undefined,
  threadId: string | undefined,
): Promise<string> {
  if (state === undefined || threadId === undefined) return '';
  // Этап 9q: подпись к файлу платформа в хук входящих не отдаёт; дописываем её из истории треда.
  await recordTurnCaptions(turnCaptionSource(), threadId, {
    readKnown: () => readStoredText(state, threadId),
    readLastAt: async () => {
      const stored = await readState(state, EMPLOYEE_TEXT_NAMESPACE, threadId, employeeTextSchema);
      return stored?.lastAt === undefined ? undefined : new Date(stored.lastAt);
    },
    note: (text, options) => noteEmployeeMessage(state, threadId, text, options),
    normalize: normalizeEmployeeText,
  });
  return readStoredText(state, threadId);
}

/** Накопленный текст сообщений треда как записан (без дополнения подписями). */
async function readStoredText(state: WorkflowStateStore, threadId: string): Promise<string> {
  const stored = await readState(state, EMPLOYEE_TEXT_NAMESPACE, threadId, employeeTextSchema);
  return stored?.text ?? '';
}
