import { z } from 'zod';
import {
  DomainError,
  readState,
  stableHash,
  writeState,
  type FileEntry,
  type WorkflowStateStore,
} from '@business-ai/core';
import type { PRICES_AGENT_ID, PricesDeps } from './agents/prices/deps';

/**
 * Запись об итоге файла диска (пакет 232) и тред его запуска. Модуль-лист: им пользуются проход
 * и инструменты прайсов, поэтому он не импортирует модули агента (только типы), иначе кольцо
 * импортов. Доведение до итога - в `price-disk-settle.ts`.
 */

/** Идентификатор агента повторён значением: тип не даст ему разойтись с `deps`. */
const AGENT_ID: typeof PRICES_AGENT_ID = 'prices';
/** Префикс треда запуска агента на файл с диска. */
export const DISK_SYNC_THREAD_PREFIX = `${AGENT_ID}-disk-sync-`;
/** Пространство записей о файлах: ключ - тред запуска агента. */
export const PRICE_DISK_RUN_NAMESPACE = 'prices:disk-sync-run';
/** Пространство и ключ списка снятых тредов, по которым итог ещё не поставлен. */
const PENDING_NAMESPACE = 'prices:disk-sync-run-released';
const PENDING_KEY = 'pending';

/** Тред запуска агента на один файл (детерминирован по пути). */
export function diskSyncThreadId(path: string): string {
  return `${DISK_SYNC_THREAD_PREFIX}${stableHash([path])}`;
}

export const priceDiskRunSchema = z.object({
  path: z.string(),
  hash: z.string(),
  supplierId: z.string().optional(),
  attempt: z.number().int().positive(),
  status: z.enum(['queued', 'written', 'reported', 'failed']),
  reason: z.string().optional(),
  /** Срок запуска агента (для `queued`) или время итога. */
  at: z.string(),
  /** `false` - автоповтор записан, но задача в очередь ещё не поставлена. */
  scheduled: z.boolean().optional(),
  /** `false` - файл `failed`, а сообщение ещё не отправлено. */
  notified: z.boolean().optional(),
});
export type PriceDiskRun = z.infer<typeof priceDiskRunSchema>;

const pendingSchema = z.object({ threadIds: z.array(z.string()) });

/** Запись о файле треда; `null` - её нет (в том числе у тредов до пакета 232). */
export function readDiskRun(
  state: WorkflowStateStore,
  threadId: string,
): Promise<PriceDiskRun | null> {
  return readState(state, PRICE_DISK_RUN_NAMESPACE, threadId, priceDiskRunSchema);
}

/** Сохранить запись о файле треда. */
export function saveDiskRun(
  state: WorkflowStateStore,
  threadId: string,
  run: PriceDiskRun,
): Promise<void> {
  return writeState(state, PRICE_DISK_RUN_NAMESPACE, threadId, run);
}

/**
 * Файл взят проходом: новая запись с первой попытки. Уже записанное то же содержимое не
 * переоткрывается. `runAt` - плановый срок запуска агента.
 */
export async function startDiskRun(
  state: WorkflowStateStore,
  file: { path: string; hash: string; supplierId?: string | undefined },
  runAt: string,
): Promise<void> {
  const threadId = diskSyncThreadId(file.path);
  const current = await readDiskRun(state, threadId);
  if (current?.hash === file.hash && current.status === 'written') return;
  await saveDiskRun(state, threadId, {
    path: file.path,
    hash: file.hash,
    ...(file.supplierId === undefined ? {} : { supplierId: file.supplierId }),
    attempt: 1,
    status: 'queued',
    at: runAt,
  });
}

/**
 * Файл диска, назначенный треду запуска; `undefined` - не тред диска или файла нет.
 * @throws DomainError('external_failure') если диск отдал пустой список: это сбой, а не
 * пропажа файла.
 */
export async function assignedDiskFile(
  deps: Pick<PricesDeps, 'files'>,
  threadId: string,
): Promise<FileEntry | undefined> {
  if (!threadId.startsWith(DISK_SYNC_THREAD_PREFIX)) return undefined;
  const entries = await deps.files.list();
  if (entries.length === 0) {
    throw new DomainError('external_failure', 'Диск с прайсами сейчас недоступен.');
  }
  return entries.find((entry) => diskSyncThreadId(entry.path) === threadId);
}

/** Что вызывающий знает об итоге: причина и хэш содержимого, по которому шёл ход. */
export interface RunOutcomeDetails {
  reason?: string | undefined;
  hash?: string | undefined;
}

/** Хэш из отчёта пишет модель: сверяется только то, что похоже на sha256. */
const SHA256_RE = /^[0-9a-f]{64}$/u;

/**
 * Итог хода: прайс записан или о файле отчитались. `written` позднейшим отчётом не меняется.
 * Ход по прежнему содержимому (хэш известен и другой) запись нового не закрывает.
 */
export async function markDiskRun(
  deps: Pick<PricesDeps, 'state' | 'clock' | 'files'>,
  threadId: string,
  status: 'written' | 'reported',
  details: RunOutcomeDetails = {},
): Promise<void> {
  const { reason } = details;
  const hash = SHA256_RE.test(details.hash ?? '') ? details.hash : undefined;
  const state = deps.state;
  if (state === undefined || !threadId.startsWith(DISK_SYNC_THREAD_PREFIX)) return;
  let current = await readDiskRun(state, threadId);
  if (current === null) {
    // Отчёт или запись уже сделаны: недоступный диск не должен превращать их в сбой.
    const file = await assignedDiskFile(deps, threadId).catch(() => undefined);
    if (file === undefined) return;
    current = { path: file.path, hash: file.hash, attempt: 1, status: 'queued', at: '' };
  }
  if (current.status === 'written' || (hash !== undefined && current.hash !== hash)) return;
  await saveDiskRun(state, threadId, {
    ...current,
    status,
    reason,
    at: deps.clock.now().toISOString(),
  });
}

/** Треды диска, по которым ещё нужен итог. */
export async function readReleased(state: WorkflowStateStore): Promise<string[]> {
  const saved = await readState(state, PENDING_NAMESPACE, PENDING_KEY, pendingSchema);
  return saved?.threadIds ?? [];
}

/** Заменить список тредов, по которым ещё нужен итог. */
export function writeReleased(state: WorkflowStateStore, threadIds: string[]): Promise<void> {
  return writeState(state, PENDING_NAMESPACE, PENDING_KEY, { threadIds });
}

/** Запомнить треды диска, по которым нужен итог; пишется до снятия их приостановки. */
export async function rememberReleased(
  state: WorkflowStateStore,
  threadIds: readonly string[],
): Promise<void> {
  await writeReleased(state, [...new Set([...(await readReleased(state)), ...threadIds])]);
}
