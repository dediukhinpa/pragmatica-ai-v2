import {
  SCHEDULED_WAIT_NAMESPACE,
  baseName,
  closeScheduledWait,
  failureName,
  readState,
  scheduledWaitSchema,
  stableHash,
  stateEntries,
  type FileEntry,
  type Scheduler,
  type WorkflowStateStore,
} from '@business-ai/core';
import { PRICES_AGENT_ID, type PricesDeps } from './agents/prices/deps';
import { supplierAskThreads } from './agents/prices/disk-sync-ask-recipient';
import { closeUnreportedDiskSyncRun } from './agents/prices/disk-sync-close';
import { readSupplierAnswer, readSupplierAsk } from './agents/prices/disk-sync-pending';
import { resolveDiskFileSupplier } from './agents/prices/disk-sync-supplier';
import {
  PRICE_DISK_SYNC_RUN_TASK,
  priceDiskSyncInput,
  reserveRunSlots,
  sourcesWithHashes,
} from './agents/prices/price-disk-sync';
import { selectImportablePriceFiles } from './agents/prices/stale-price-files';
import { listAllSuppliers } from './agents/shared/supplier-email-index';
import {
  DISK_SYNC_THREAD_PREFIX,
  PRICE_DISK_RUN_NAMESPACE,
  assignedDiskFile,
  diskSyncThreadId,
  markDiskRun,
  priceDiskRunSchema,
  readDiskRun,
  readReleased,
  rememberReleased,
  saveDiskRun,
  writeReleased,
  type PriceDiskRun,
} from './price-disk-run';

/**
 * Итог каждого файла, взятого проходом по диску (пакет 232): `written`, `reported` или `failed`.
 * Ход закончился без записи и отчёта - один автоповтор, затем `failed` и одно сообщение тому,
 * кто может ответить за прайс. Итог ставит код, не модель.
 *
 * Порядок всегда «сначала запись, потом постановка или отправка»: поля `scheduled` и `notified`
 * отмечают, что второе действие удалось. Если оно упало, его повторит следующая доставка хука
 * или обязанность мониторинга; ключи идемпотентности не дают дубля.
 *
 * Импортируется только жизненным циклом и расписанием: проходу и инструментам достаточно
 * модуля-листа `price-disk-run.ts`.
 */

export const PRICE_DISK_RUN_RETRY_EVENT = 'price_disk_run_retried';
export const PRICE_DISK_RUN_FAILED_EVENT = 'price_disk_run_failed';
export const PRICE_DISK_RUN_MISSING_EVENT = 'price_disk_run_file_missing';
export const PRICE_DISK_RUN_ERROR_EVENT = 'price_disk_run_settle_failed';
/** Всего запусков агента на файл: первый и один автоповтор. */
const MAX_ATTEMPTS = 2;
/** Запись «в очереди» старше этого срока без итога: хук конца хода до неё не дошёл. */
export const PRICE_DISK_RUN_STALE_MS = 6 * 3_600_000;
/** Код причины для такой записи. */
const STALE_CODE = 'stale';
/** Страница обхода записей и предел страниц. */
const PAGE_SIZE = 200;
const MAX_PAGES = 50;

/** Из какой постановки пришёл конец хода (поля payload задачи `agent.run`). */
export interface RunDelivery {
  hash?: string | undefined;
  attempt: number;
}

/** Очередь для автоповтора. */
export type RunScheduler = Pick<Scheduler, 'schedule'>;

/** Есть ли в базе строки с этим содержимым файла, под любым путём (копии, переименование). */
async function fileInBase(deps: PricesDeps, file: FileEntry): Promise<boolean> {
  const sources = await sourcesWithHashes(deps);
  return sources.some((source) => source.fileHash === file.hash);
}

/** Поставить автоповтор по записи и отметить, что задача в очереди. */
async function enqueueRetry(
  deps: PricesDeps,
  scheduler: RunScheduler | undefined,
  threadId: string,
  run: PriceDiskRun,
): Promise<void> {
  const state = deps.state;
  if (state === undefined || scheduler === undefined) return;
  await scheduler.schedule(
    PRICE_DISK_SYNC_RUN_TASK,
    JSON.stringify({
      agentId: PRICES_AGENT_ID,
      threadId,
      input: priceDiskSyncInput(run.path, deps.fileRefSecret, run.supplierId),
      diskHash: run.hash,
      diskAttempt: run.attempt,
    }),
    new Date(run.at),
    `prices-disk-sync:${run.hash}:retry:${run.attempt}`,
  );
  // Перечитывание: пока задача ставилась, ход мог уже записать итог - его не затираем.
  const current = await readDiskRun(state, threadId);
  if (current?.hash !== run.hash || current.attempt !== run.attempt) return;
  await saveDiskRun(state, threadId, { ...current, scheduled: true });
  deps.log?.(PRICE_DISK_RUN_RETRY_EVENT, { attempt: run.attempt });
}

/** Записать вторую попытку в общей полосе очереди и поставить её. */
async function retry(
  deps: PricesDeps,
  scheduler: RunScheduler | undefined,
  threadId: string,
  file: FileEntry,
  supplierId: string | undefined,
): Promise<void> {
  const state = deps.state;
  if (state === undefined) return;
  const now = deps.clock.now();
  const [slot] = await reserveRunSlots(state, now, 1);
  const run: PriceDiskRun = {
    path: file.path,
    hash: file.hash,
    ...(supplierId === undefined ? {} : { supplierId }),
    attempt: MAX_ATTEMPTS,
    status: 'queued',
    at: (slot ?? now).toISOString(),
    scheduled: false,
  };
  await saveDiskRun(state, threadId, run);
  await enqueueRetry(deps, scheduler, threadId, run);
}

/** Текст сотруднику собирает код: без внутренних имён и слов модели. */
function failedText(path: string): string {
  return (
    `Прайс «${baseName(path)}» с диска не загрузился автоматически после двух попыток. ` +
    'Цены из него в базу не записаны. Проверьте файл или пришлите его мне в чат, и я ' +
    'разберу его вместе с вами.'
  );
}

/** Отправить сообщение о `failed`-файле и отметить это. Ключ: файл, содержимое, адресат. */
async function notifyFailed(deps: PricesDeps, threadId: string, run: PriceDiskRun): Promise<void> {
  const state = deps.state;
  if (state === undefined) return;
  for (const recipient of await supplierAskThreads(deps, run.path)) {
    const key = `prices-disk-run-failed:${stableHash([run.path])}:${run.hash}:${recipient}`;
    await deps.chat.reply(recipient, { text: failedText(run.path) }, key);
  }
  await saveDiskRun(state, threadId, { ...run, notified: true });
}

/** Обе попытки прошли без итога. */
async function fail(
  deps: PricesDeps,
  threadId: string,
  run: PriceDiskRun,
  code: string,
): Promise<void> {
  const state = deps.state;
  if (state === undefined) return;
  const failed: PriceDiskRun = {
    ...run,
    status: 'failed',
    reason: code,
    at: deps.clock.now().toISOString(),
    notified: false,
  };
  await saveDiskRun(state, threadId, failed);
  deps.log?.(PRICE_DISK_RUN_FAILED_EVENT, { code });
  await notifyFailed(deps, threadId, failed);
}

/**
 * Поставщик для повтора треда без записи: ответ сотрудника или то, что определил код; при
 * неточном имени файла - один вызов сверки моделью, как в проходе (`judgeBudgetOf`).
 */
async function supplierForRetry(
  deps: PricesDeps,
  state: WorkflowStateStore,
  file: FileEntry,
): Promise<string | undefined> {
  const answer = await readSupplierAnswer(state, file.hash);
  if (answer !== null) return answer.supplierId;
  const judge = deps.supplierNameJudge === undefined ? undefined : { max: 1, calls: 0 };
  try {
    const suppliers = await listAllSuppliers(deps.suppliers);
    const found = await resolveDiskFileSupplier(deps, suppliers, file, judge);
    return found.kind === 'found' ? found.supplierId : undefined;
  } catch (error) {
    deps.log?.(PRICE_DISK_RUN_ERROR_EVENT, { error: failureName(error) });
    return undefined;
  }
}

/** Файл треда, если проход всё ещё взял бы его: убранный в архив повтором не импортируется. */
async function importableAssigned(
  deps: PricesDeps,
  threadId: string,
): Promise<FileEntry | undefined> {
  const file = await assignedDiskFile(deps, threadId);
  if (file === undefined) return undefined;
  const [importable] = await selectImportablePriceFiles(deps, [file]);
  return importable;
}

/** Тред без записи (завис до пакета 232): итог восстанавливается по файлу и базе. */
async function settleUnrecorded(
  deps: PricesDeps,
  state: WorkflowStateStore,
  scheduler: RunScheduler | undefined,
  threadId: string,
): Promise<void> {
  const file = await importableAssigned(deps, threadId);
  if (file === undefined) {
    deps.log?.(PRICE_DISK_RUN_MISSING_EVENT, {});
    return;
  }
  if (await fileInBase(deps, file)) {
    await markDiskRun(deps, threadId, 'written');
    return;
  }
  // Сотруднику уже задан вопрос «чей прайс» по этому содержимому: запуск поставит ответ.
  const asked = await readSupplierAsk(state, file.hash);
  if (asked !== null && (await readSupplierAnswer(state, file.hash)) === null) {
    await markDiskRun(deps, threadId, 'reported', { reason: 'supplier_ask' });
    return;
  }
  const supplierId = await supplierForRetry(deps, state, file);
  await retry(deps, scheduler, threadId, file, supplierId);
}

/**
 * Файл переименовали между попытками: запись переносится на тред нового пути (по хэшу
 * содержимого), прежняя закрывается. `undefined` - среди файлов, которые берёт проход, такого
 * содержимого нет.
 */
async function moveRun(
  deps: PricesDeps,
  state: WorkflowStateStore,
  threadId: string,
  run: PriceDiskRun,
): Promise<string | undefined> {
  const same = (await deps.files.list()).filter((entry) => entry.hash === run.hash);
  const [file] = await selectImportablePriceFiles(deps, same);
  if (file === undefined) return undefined;
  const target = diskSyncThreadId(file.path);
  // Сначала новая запись: сбой между двумя записями не теряет файл.
  const existing = await readDiskRun(state, target);
  // Запись `renamed` - след прежнего переноса (имя вернули), а не итог файла.
  if (existing?.hash !== run.hash || existing.reason === 'renamed') {
    await saveDiskRun(state, target, { ...run, path: file.path });
  }
  await saveDiskRun(state, threadId, { ...run, status: 'reported', reason: 'renamed' });
  return target;
}

/**
 * Ход агента по файлу диска окончен (или задача снята, или приостановка снята): довести файл до
 * итога. Повторный вызов не даёт второго повтора и второго сообщения.
 * @param delivery постановка, чей ход окончен; без него - вызов обязанности мониторинга.
 */
export async function settleDiskRun(
  deps: PricesDeps,
  scheduler: RunScheduler | undefined,
  threadId: string,
  code: string,
  delivery?: RunDelivery,
): Promise<void> {
  const state = deps.state;
  if (state === undefined || !threadId.startsWith(DISK_SYNC_THREAD_PREFIX)) return;
  const run = await readDiskRun(state, threadId);
  // Первичный импорт и догрузка: итог идёт в их сводку, автоповтор на них не действует.
  if (await closeUnreportedDiskSyncRun(deps, threadId, code)) {
    await markDiskRun(deps, threadId, 'reported', { reason: 'initial_import' });
    return;
  }
  if (run === null) return settleUnrecorded(deps, state, scheduler, threadId);
  if (run.status === 'failed') {
    if (run.notified === false) await notifyFailed(deps, threadId, run);
    return;
  }
  if (run.status !== 'queued') return;
  // Чужая постановка (повторная доставка прежней попытки или прежнего содержимого) и запуск,
  // срок которого не наступил: считать их концом этого запуска нельзя.
  const stale =
    delivery === undefined
      ? Date.parse(run.at) > deps.clock.now().getTime()
      : delivery.attempt < run.attempt ||
        (delivery.hash !== undefined && delivery.hash !== run.hash);
  if (stale) {
    if (run.scheduled === false) await enqueueRetry(deps, scheduler, threadId, run);
    return;
  }
  const file = await importableAssigned(deps, threadId);
  if (file === undefined) {
    const target = await moveRun(deps, state, threadId, run);
    if (target !== undefined) {
      return settleDiskRun(deps, scheduler, target, code, delivery);
    }
    deps.log?.(PRICE_DISK_RUN_MISSING_EVENT, {});
    return;
  }
  // Содержимое сменилось: следующий проход возьмёт файл как изменённый.
  if (file.hash !== run.hash) return;
  if (await fileInBase(deps, file)) {
    await markDiskRun(deps, threadId, 'written');
    return;
  }
  if (run.attempt < MAX_ATTEMPTS) await retry(deps, scheduler, threadId, file, run.supplierId);
  else await fail(deps, threadId, run, code);
}

/** Выполнить шаг обхода, не роняя остальные; `true` - удался. */
async function guarded(deps: PricesDeps, step: () => Promise<void>): Promise<boolean> {
  try {
    await step();
    return true;
  } catch (error) {
    deps.log?.(PRICE_DISK_RUN_ERROR_EVENT, { error: failureName(error) });
    return false;
  }
}

/** Ответ на вопрос снятого треда уже не ждём: ожидание закрывается. */
async function closeWait(state: WorkflowStateStore, threadId: string): Promise<void> {
  const wait = await readState(state, SCHEDULED_WAIT_NAMESPACE, threadId, scheduledWaitSchema);
  if (wait !== null && !wait.resolved) await closeScheduledWait(state, threadId, wait);
}

/** Незавершённые действия по записям: постановка, сообщение, потерянный конец хода. */
async function sweepRuns(
  deps: PricesDeps,
  scheduler: RunScheduler,
  suspended: ReadonlySet<string>,
): Promise<void> {
  const state = deps.state;
  if (state === undefined) return;
  const border = deps.clock.now().getTime() - PRICE_DISK_RUN_STALE_MS;
  const open: Array<{ threadId: string; run: PriceDiskRun }> = [];
  const entries = stateEntries(state, PRICE_DISK_RUN_NAMESPACE, {
    pageSize: PAGE_SIZE,
    maxPages: MAX_PAGES,
  });
  for await (const entry of entries) {
    const parsed = priceDiskRunSchema.safeParse(entry.value);
    if (!parsed.success) continue;
    const { status, scheduled, notified, at } = parsed.data;
    const lost = status === 'queued' && (scheduled === false || Date.parse(at) < border);
    if (lost || (status === 'failed' && notified === false)) {
      open.push({ threadId: entry.key, run: parsed.data });
    }
  }
  if (open.length === 0) return;
  const importable = await selectImportablePriceFiles(deps, await deps.files.list());
  const onDisk = new Set(importable.map((file) => file.hash));
  for (const { threadId, run } of open) {
    if (suspended.has(threadId)) continue;
    await guarded(deps, async () => {
      if (run.status === 'failed') return notifyFailed(deps, threadId, run);
      if (run.scheduled === false) return enqueueRetry(deps, scheduler, threadId, run);
      // Пропавшее содержимое пропускается молча: иначе событие шло бы каждый час.
      if (!onDisk.has(run.hash)) return;
      return settleDiskRun(deps, scheduler, threadId, STALE_CODE);
    });
  }
}

/**
 * Обязанность мониторинга: довести до итога файлы снятых тредов диска и доделать то, что не
 * удалось раньше. Список снятых тредов сохраняется до успеха: сбой диска или очереди не теряет
 * файл. Треды из `suspended` ещё не сняты: они остаются в списке до следующего прохода.
 */
export async function settleBackgroundRuns(
  deps: PricesDeps,
  scheduler: RunScheduler,
  released: readonly string[],
  code: string,
  suspended: ReadonlySet<string> = new Set(),
): Promise<void> {
  const state = deps.state;
  if (state === undefined) return;
  await rememberReleased(state, released);
  const pending = await readReleased(state);
  if (pending.length > 0) {
    const left: string[] = [];
    for (const threadId of pending) {
      if (suspended.has(threadId)) {
        left.push(threadId);
        continue;
      }
      const done = await guarded(deps, async () => {
        await closeWait(state, threadId);
        await settleDiskRun(deps, scheduler, threadId, code);
      });
      if (!done) left.push(threadId);
    }
    await writeReleased(state, left);
  }
  await sweepRuns(deps, scheduler, suspended);
}
