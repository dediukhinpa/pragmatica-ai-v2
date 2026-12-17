import { z } from 'zod';
import { readState, writeState } from '@business-ai/core';
import type { ToolContext } from '@business-ai/core';
import type { TemplateHeader } from '@business-ai/core';
import type { SiteExportDeps } from './deps';
import { SITE_PHOTO_SLOTS } from './site-photo-names';

/**
 * Позиции, записанные в рабочую книгу, и учёт фото (патч 214). Модель не обязана помнить, что
 * фото из каталога нужны по умолчанию: sendTemplateFile сам берёт позиции отсюда. Хранится
 * отдельно от книги: запись книги пересохраняется целиком и защищена версией.
 */
export const TEMPLATE_ROWS_NAMESPACE = 'site-template-rows.v1';
/** Ход, в котором фото каталога уже отправлялись: тред -> номер реплики сотрудника. */
export const PHOTOS_TURN_NAMESPACE = 'site-photos-turn.v1';
/** Позиций в учёте одной книги: выше предела записи не ведутся (книга порядка тысяч строк). */
export const TEMPLATE_ROWS_MAX = 2000;

const rowsSchema = z.object({
  /** Строка листа -> артикул и название позиции, как записал агент. */
  rows: z.record(
    z.string(),
    z.object({ sku: z.string().optional(), name: z.string().optional() }),
  ),
  /** Строки, для которых подбор фото уже выполнялся (найдено или нет): повторно не берутся. */
  attempted: z.array(z.number().int()),
});
type RowsRecord = z.infer<typeof rowsSchema>;

/** Позиция книги для подбора фото. */
export interface RowItem {
  row: number;
  sku?: string | undefined;
  name?: string | undefined;
}

async function readRows(deps: SiteExportDeps, workbookId: string): Promise<RowsRecord> {
  return (
    (await readState(deps.state, TEMPLATE_ROWS_NAMESPACE, workbookId, rowsSchema)) ?? {
      rows: {},
      attempted: [],
    }
  );
}

/** Запомнить артикулы и названия записанных строк (пусто - строка не меняется). */
export async function recordRowItems(
  deps: SiteExportDeps,
  workbookId: string,
  items: readonly RowItem[],
): Promise<void> {
  if (items.length === 0) return;
  const current = await readRows(deps, workbookId);
  for (const item of items) {
    const before = current.rows[String(item.row)] ?? {};
    const sku = (item.sku ?? before.sku ?? '').trim();
    const name = (item.name ?? before.name ?? '').trim();
    if (sku === '' && name === '') continue;
    if (Object.keys(current.rows).length >= TEMPLATE_ROWS_MAX && !(String(item.row) in current.rows)) {
      continue;
    }
    current.rows[String(item.row)] = {
      ...(sku === '' ? {} : { sku }),
      ...(name === '' ? {} : { name }),
    };
  }
  await writeState(deps.state, TEMPLATE_ROWS_NAMESPACE, workbookId, current, { done: true });
}

/** Строки книги, для которых фото ещё не подбирались. */
export async function pendingPhotoRows(
  deps: SiteExportDeps,
  workbookId: string,
): Promise<RowItem[]> {
  const current = await readRows(deps, workbookId);
  const done = new Set(current.attempted);
  return Object.entries(current.rows)
    .map(([row, item]) => ({ row: Number(row), ...item }))
    .filter((item) => !done.has(item.row))
    .sort((a, b) => a.row - b.row);
}

/** Отметить строки обработанными: подбор фото по ним не повторяется. */
export async function markRowsAttempted(
  deps: SiteExportDeps,
  workbookId: string,
  rows: readonly number[],
): Promise<void> {
  const current = await readRows(deps, workbookId);
  await writeState(
    deps.state,
    TEMPLATE_ROWS_NAMESPACE,
    workbookId,
    {
      ...current,
      attempted: [...new Set([...current.attempted, ...rows])],
    },
    { done: true },
  );
}

const turnSchema = z.object({ turnNumber: z.number().int() });

/** Фото каталога отправлены в этом ходе (сам инструмент или автошаг): второй раз не нужны. */
export async function markPhotosTurn(deps: SiteExportDeps, context: ToolContext): Promise<void> {
  await writeState(
    deps.state,
    PHOTOS_TURN_NAMESPACE,
    context.threadId,
    { turnNumber: context.turnNumber },
    { done: true },
  );
}

export async function photosSentThisTurn(
  deps: SiteExportDeps,
  context: ToolContext,
): Promise<boolean> {
  const stored = await readState(deps.state, PHOTOS_TURN_NAMESPACE, context.threadId, turnSchema);
  return stored !== null && stored.turnNumber === context.turnNumber;
}

const MAIN_PHOTO_HEADER = /основн\S*\s+фото/i;
const EXTRA_PHOTO_HEADER = /доп\S*\s*фото\s*(\d)/i;

/**
 * Колонки фото шаблона по слотам (`SITE_PHOTO_SLOTS`): «Основное фото» и «Допфото 1-3» по
 * тексту шапки. Нет колонки основного фото - шаблон без фото, пустой результат.
 */
export function photoColumns(headers: readonly TemplateHeader[]): Map<string, TemplateHeader> {
  const slots = new Map<string, TemplateHeader>();
  const main = headers.find((header) => MAIN_PHOTO_HEADER.test(header.text));
  if (main === undefined) return slots;
  slots.set(SITE_PHOTO_SLOTS[0], main);
  for (const header of headers) {
    const match = EXTRA_PHOTO_HEADER.exec(header.text);
    const slot = match === null ? undefined : SITE_PHOTO_SLOTS[Number(match[1])];
    if (slot !== undefined && !slots.has(slot)) slots.set(slot, header);
  }
  return slots;
}

/**
 * Попытка заполнить книгу в ходе (перенос или запись строк), в том числе неудачная: по ней
 * отправка файла отличает «чистый шаблон по просьбе» от «заполнение не удалось».
 */
export const FILL_ATTEMPT_NAMESPACE = 'site-fill-attempt.v1';

const fillAttemptSchema = z.object({
  /** Ход сотрудника, в котором была первая попытка заполнить книгу. */
  turnNumber: z.number().int(),
  /** Была ли в этом ходе реальная запись ячеек (в том числе правка уже записанных). */
  wrote: z.boolean().default(false),
});
export type FillAttempt = z.infer<typeof fillAttemptSchema>;

/**
 * Отметить попытку заполнения (первая за ход остаётся). Сбой записи ход не ломает: без отметки
 * защита отправки пропадает, и файл уходит как раньше (осознанный выбор: отметка вторична).
 */
export async function markFillAttempt(
  deps: SiteExportDeps,
  workbookId: string,
  turnNumber: number,
): Promise<void> {
  try {
    const current = await readState(
      deps.state,
      FILL_ATTEMPT_NAMESPACE,
      workbookId,
      fillAttemptSchema,
    );
    if (current !== null && current.turnNumber === turnNumber) return;
    await writeState(
      deps.state,
      FILL_ATTEMPT_NAMESPACE,
      workbookId,
      { turnNumber, wrote: false },
      { done: true },
    );
  } catch {
    // Отметка вторична: без неё отправка работает как раньше.
  }
}

/** Отметить реальную запись ячеек в этом ходе (после успешного сохранения книги). */
export async function markFillWrote(
  deps: SiteExportDeps,
  workbookId: string,
  turnNumber: number,
): Promise<void> {
  try {
    await writeState(
      deps.state,
      FILL_ATTEMPT_NAMESPACE,
      workbookId,
      { turnNumber, wrote: true },
      { done: true },
    );
  } catch {
    // Отметка вторична: см. markFillAttempt.
  }
}

/** Отметка попытки; сбой чтения не мешает отправке, поэтому он даёт null. */
export async function readFillAttempt(
  deps: SiteExportDeps,
  workbookId: string,
): Promise<FillAttempt | null> {
  try {
    return await readState(deps.state, FILL_ATTEMPT_NAMESPACE, workbookId, fillAttemptSchema);
  } catch {
    return null;
  }
}

/** Учёт попыток переноса прайса в книгу: повтор в том же ходе заменяет строки прошлой попытки. */
export const TRANSFER_ATTEMPT_NAMESPACE = 'site-transfer-attempt.v1';

const attemptSchema = z.object({
  /** Ход сотрудника, в котором шла попытка. */
  turnNumber: z.number().int(),
  /** Источник: файл и номер таблицы. */
  source: z.string(),
  /** Номер попытки в ходе (с 1). */
  attempt: z.number().int(),
  /** Строки шаблона, записанные попыткой. */
  rows: z.array(z.number().int()),
  /** Строки источника, перенесённые за ход (для проверки пропущенных до firstRow). */
  sourceRows: z.array(z.number().int()),
  /** Первая строка шаблона, куда попытка начала писать (для повтора с тем же началом). */
  startRow: z.number().int().optional(),
  /** Диапазон строк источника последнего вызова переноса (повтор того же вызова его заменяет). */
  lastCall: z
    .object({
      first: z.number().int(),
      last: z.number().int(),
      /** Вызов был с явным firstRow (продолжение), а не с начала диапазона. */
      explicit: z.boolean().optional(),
    })
    .optional(),
  /** Пары [строка источника, строка шаблона] записанного: по ним повтор очищает свои строки. */
  pairs: z.array(z.tuple([z.number().int(), z.number().int()])).default([]),
  /** Пройденные диапазоны строк источника по источникам, независимо от хода. */
  coverage: z
    .array(z.object({ source: z.string(), first: z.number().int(), last: z.number().int() }))
    .default([]),
});
export type TransferAttempt = z.infer<typeof attemptSchema>;

export async function readTransferAttempt(
  deps: SiteExportDeps,
  workbookId: string,
): Promise<TransferAttempt | null> {
  return readState(deps.state, TRANSFER_ATTEMPT_NAMESPACE, workbookId, attemptSchema);
}

export async function writeTransferAttempt(
  deps: SiteExportDeps,
  workbookId: string,
  attempt: TransferAttempt,
): Promise<void> {
  await writeState(deps.state, TRANSFER_ATTEMPT_NAMESPACE, workbookId, attempt, { done: true });
}

/**
 * Строки, записанные дозаполнением после переноса в этом же ходе, - свои строки попытки:
 * сверка перед отправкой не считает их остатками прежних попыток. Нет попытки этого хода - ничего.
 */
export async function addRowsToTransferAttempt(
  deps: SiteExportDeps,
  workbookId: string,
  turnNumber: number,
  rows: readonly number[],
): Promise<void> {
  if (rows.length === 0) return;
  const attempt = await readTransferAttempt(deps, workbookId);
  if (attempt === null || attempt.turnNumber !== turnNumber) return;
  const merged = [...new Set([...attempt.rows, ...rows])].sort((a, b) => a - b);
  if (merged.length === attempt.rows.length) return;
  await writeTransferAttempt(deps, workbookId, { ...attempt, rows: merged });
}

/** Забыть позиции строк (строки прошлой попытки очищены): фото по ним не подбираются. */
export async function forgetRowItems(
  deps: SiteExportDeps,
  workbookId: string,
  rows: readonly number[],
): Promise<void> {
  if (rows.length === 0) return;
  const current = await readRows(deps, workbookId);
  const drop = new Set(rows);
  const kept = Object.fromEntries(
    Object.entries(current.rows).filter(([row]) => !drop.has(Number(row))),
  );
  await writeState(
    deps.state,
    TEMPLATE_ROWS_NAMESPACE,
    workbookId,
    { rows: kept, attempted: current.attempted.filter((row) => !drop.has(row)) },
    { done: true },
  );
}
