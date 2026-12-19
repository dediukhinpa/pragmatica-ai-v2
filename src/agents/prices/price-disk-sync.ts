import { z } from 'zod';
import type { FileEntry, Scheduler, WorkflowStateStore } from '@business-ai/core';
import { baseName, failureName, readState, stableHash, writeState } from '@business-ai/core';
import { listAllSuppliers } from '../shared/supplier-email-index';
import { PRICES_AGENT_ID, responsibleThread, type PricesDeps } from './deps';
import {
  loadDiskSyncOutcomes,
  queueDiskSyncOutcome,
  recordDiskSyncOutcome,
} from './disk-sync-outcome';
import { buildInitialImportSummary, pendingOutcomes } from './initial-import-summary';
import { requireState } from './price-state';
import { fileRefOf } from './file-ref';
import {
  resolveDiskFileSupplier,
  type DiskFileSupplier,
  type SupplierJudgeBudget,
} from './disk-sync-supplier';
import { supplierAskThreads } from './disk-sync-ask-recipient';
import {
  listPendingSupplierFiles,
  readFolderAsk,
  readSupplierAnswer,
  readSupplierAsk,
  writeFolderAsk,
  writeSupplierAnswer,
  writeSupplierAsk,
} from './disk-sync-pending';
import { exactNameMatches, priceFileSupplierName } from './disk-sync-file-name';
import { createAutoSupplierCard } from '../suppliers/draft-card';
import type { Supplier } from '../../kit/domain/models';
import type { SourceFileHash } from '../../kit/ports/repositories.owned';
import { hasPriceWordInFileName } from '../../kit/domain/price-table-signal';
import { selectImportablePriceFiles } from './stale-price-files';
import {
  loadDiskImportMetas,
  loadMetaHashes,
  refreshPriceSourceStates,
} from './price-source-state';
import {
  DEFAULT_PRICE_STALE_EXCLUDE_PATTERN,
  createPriceStaleScope,
} from '../../kit/domain/price-stale-scope';

/**
 * Синхронизация цен с диска (решение владельца 26.10.2026: диск - источник правды). Плановая
 * задача смотрит изменения файлов на диске и на каждый новый или изменённый прайс ставит запуск
 * агента прайсов с прямым поручением импортировать этот файл. Колонки сопоставляет агент, с
 * теми же проверками записи; поставщика определяет КОД тика (этап 145, `disk-sync-supplier`):
 * нашёл - поручение с его id, надёжное название - код заводит новую карточку,
 * иначе вопрос сотруднику.
 *
 * Расписание (решение владельца 08.12, п.5): проход два раза в сутки в заданные часы (задача
 * проекта «в часы дня»), за проход - все новые и изменённые прайсы, предела в 5 файлов нет.
 * Чтобы длинный проход не мешал сотрудникам, запуски агента на файлы ставятся в очередь с
 * интервалом `PRICE_DISK_SYNC_FILE_SPACING_MS` (общая «полоса» прохода и догрузки), а
 * определение поставщиков за один запуск ограничено временем: остаток доделывает продолжение.
 */

const MS_PER_MINUTE = 60_000;
/**
 * Интервал между запусками агента на файлы диска. Столько же в среднем давал прежний предел
 * (5 файлов за 10 минут), но без пачек: второй исполнитель очереди остаётся свободным для
 * ответов сотрудникам и других задач.
 */
const FILE_SPACING_MINUTES = 2;
export const PRICE_DISK_SYNC_FILE_SPACING_MS = FILE_SPACING_MINUTES * MS_PER_MINUTE;
/**
 * Сколько времени один запуск прохода тратит на определение поставщиков (чтение шапок, сверка
 * имён). Меньше таймаута обработчика задачи (15 минут): остаток откладывается и доделывается
 * продолжением прохода, а не обрывается таймаутом.
 */
const PASS_BUDGET_MINUTES = 10;
export const PRICE_DISK_SYNC_PASS_BUDGET_MS = PASS_BUDGET_MINUTES * MS_PER_MINUTE;
/** Предел вызовов модели сверки имён за проход, если настройка не задана. */
export const PRICE_DISK_SUPPLIER_MODEL_DEFAULT_MAX_CALLS = 30;
/** Тип задачи запуска агента (совпадает с `AGENT_RUN_JOB` службы). */
export const PRICE_DISK_SYNC_RUN_TASK = 'agent.run';
/** Известный список файлов диска (ключ `known`). */
export const PRICE_DISK_SYNC_NAMESPACE = 'prices:disk-sync';
const KNOWN_KEY = 'known';
/** Префикс треда запуска агента на файл с диска. */
export const DISK_SYNC_THREAD_PREFIX = `${PRICES_AGENT_ID}-disk-sync-`;
/** Отметка первичного импорта (ключ в том же пространстве): запущен ли он и дочитан ли диск. */
const INITIAL_IMPORT_KEY = 'initial-import';
/** Следующий свободный срок запуска агента на файл (полоса очереди прохода и догрузки). */
const LANE_KEY = 'lane';
/** Вызовы модели сверки имён в текущем проходе (проход - срез расписания и его продолжения). */
const MODEL_CALLS_KEY = 'model-calls';

/** Попытки загрузки файлов, чей хэш известен, а строк в базе нет (ключ `unloaded-attempts`). */
const UNLOADED_ATTEMPTS_KEY = 'unloaded-attempts';
/** Сколько раз проход ставит один файл (по хэшу): первая загрузка и одна повторная. */
export const PRICE_DISK_SYNC_MAX_ATTEMPTS = 2;
/** Не чаще одной повторной постановки файла в сутки: прежняя задача должна успеть отработать. */
export const PRICE_DISK_SYNC_RETRY_MS = 24 * 60 * MS_PER_MINUTE;
/** Сколько известных файлов без строк проход ставит за раз (не заливать очередь). */
export const PRICE_DISK_SYNC_UNLOADED_PER_PASS = 3;

const attemptsSchema = z.object({
  /** sha256 файла -> число постановок и время последней (ISO). */
  files: z.record(z.string(), z.object({ count: z.number().int().positive(), at: z.string() })),
});

const laneSchema = z.object({ nextAt: z.string() });
const modelCallsSchema = z.object({ pass: z.string(), calls: z.number().int().nonnegative() });

const knownSchema = z.object({
  entries: z.array(z.object({ path: z.string(), mtimeMs: z.number(), hash: z.string() })),
});

/**
 * Отметка первичного импорта. Появляется один раз, когда импорт включён явным флагом:
 * повторный запуск с тем же флагом ничего не сбрасывает. `scanComplete` - все существующие
 * прайсы поставлены в работу (отложенных не осталось).
 */
const markSchema = z.object({
  startedAt: z.string(),
  scanComplete: z.boolean(),
  /** Сводка ответственному отправлена (один раз за запуск). */
  summarySent: z.boolean().optional(),
});
type InitialImportMark = z.infer<typeof markSchema>;

/**
 * Отметка первичного импорта из хранилища состояния (только чтение): `null` - не запускался.
 * Нужна смете, чтобы показать, начат ли импорт.
 */
export async function initialImportState(
  state: WorkflowStateStore,
): Promise<{ startedAt: string; scanComplete: boolean } | null> {
  return readState(state, PRICE_DISK_SYNC_NAMESPACE, INITIAL_IMPORT_KEY, markSchema);
}

/** Параметры тика. */
export interface PriceDiskSyncOptions {
  /**
   * Первичный импорт существующих прайсов (`PRICE_DISK_INITIAL_IMPORT_ENABLED`). Выключен -
   * прежнее поведение: первый тик только запоминает диск. Включается явным действием
   * владельца и не запускается сам.
   */
  initialImport?: boolean | undefined;
  /** Время на определение поставщиков за запуск, мс (по умолчанию 10 минут). */
  passBudgetMs?: number | undefined;
  /** Отмена по таймауту обработчика: оставшиеся файлы откладываются, как при нехватке времени. */
  signal?: AbortSignal | undefined;
  /**
   * Метка прохода (срез расписания): предел вызовов модели считается на весь проход вместе с
   * продолжениями. Не задана - предел на этот запуск.
   */
  passId?: string | undefined;
}

/** Итог тика: только счётчики (без путей). */
export interface PriceDiskSyncResult {
  status: 'baseline' | 'synced';
  enqueued: number;
  deferred: number;
  /** Заведено новых карточек за тик (только число). */
  suppliersCreated?: number | undefined;
  /** Задано вопросов сотруднику «чей прайс» за тик (только число). */
  suppliersAsked?: number | undefined;
  /** Состояние первичного импорта; нет поля - режим выключен и не запускался. */
  initialImport?: 'running' | 'completed' | undefined;
  /** Переименованные или перенесённые файлы с уже известным содержимым: пропущены. */
  renamed?: number | undefined;
  /** Строк прайса, у которых `source_file` обновлён на новый путь переименованного файла. */
  movedRows?: number | undefined;
  /** Вызовов модели сверки имён за этот запуск. */
  supplierModelCalls?: number | undefined;
}

/**
 * Занять сроки запуска для `count` файлов в общей полосе очереди: первый - не раньше `now` и не
 * раньше конца прежней очереди, следующие - через `PRICE_DISK_SYNC_FILE_SPACING_MS`. Так файлы
 * прохода и догрузки не идут пачкой и не занимают оба исполнителя очереди сразу.
 */
export async function reserveRunSlots(
  state: WorkflowStateStore,
  now: Date,
  count: number,
): Promise<Date[]> {
  if (count <= 0) return [];
  const lane = await readState(state, PRICE_DISK_SYNC_NAMESPACE, LANE_KEY, laneSchema);
  const tail = lane === null ? Number.NaN : Date.parse(lane.nextAt);
  const start = Number.isFinite(tail) ? Math.max(now.getTime(), tail) : now.getTime();
  const slots = Array.from(
    { length: count },
    (_, index) => new Date(start + index * PRICE_DISK_SYNC_FILE_SPACING_MS),
  );
  const nextAt = new Date(start + count * PRICE_DISK_SYNC_FILE_SPACING_MS).toISOString();
  await writeState(state, PRICE_DISK_SYNC_NAMESPACE, LANE_KEY, { nextAt });
  return slots;
}

/** Счётчик вызовов модели на проход: продолжение того же прохода продолжает счёт. */
async function judgeBudgetOf(
  deps: PricesDeps,
  passId: string | undefined,
): Promise<SupplierJudgeBudget | undefined> {
  if (deps.supplierNameJudge === undefined) return undefined;
  const max = deps.supplierNameJudgeMaxCalls ?? PRICE_DISK_SUPPLIER_MODEL_DEFAULT_MAX_CALLS;
  if (passId === undefined) return { max, calls: 0 };
  const stored = await readState(
    requireState(deps),
    PRICE_DISK_SYNC_NAMESPACE,
    MODEL_CALLS_KEY,
    modelCallsSchema,
  );
  return { max, calls: stored?.pass === passId ? stored.calls : 0 };
}

/**
 * Поручение агенту: импортировать один файл с диска и записать его. Файл назван не путём, а
 * непрозрачным идентификатором: в имени бывает фамилия, путь маскируется как ПДн и возвращается
 * моделью искажённым (этап 107). Идентификатор принимают все инструменты в поле path.
 */
export function priceDiskSyncInput(
  path: string,
  fileRefSecret: string,
  supplierId?: string,
): string {
  // Поставщика определил код тика: модель его не ищет и не заводит.
  const supplier =
    supplierId === undefined
      ? 'Поставщика определи по searchSuppliers; нет в базе или неоднозначно - файл не ' +
        'записывай, сообщи reportToManager (needs_review). '
      : `Поставщик файла уже определён кодом: supplierId=${supplierId}. Записывай цены с этим ` +
        'supplierId, поставщика не ищи и новую карточку не заводи. ';
  return (
    `Плановая синхронизация цен с диска: файл ${fileRefOf(path, fileRefSecret)} на сетевом ` +
    'диске новый или изменён. Везде, где инструменты просят path, передавай этот ' +
    'идентификатор как есть, ' +
    'целиком и без изменений (это не путь, переписывать его не нужно). ' +
    'Импортируй именно этот файл в базу (readPriceFile, normalizePriceTable, savePriceImport ' +
    'или stagePriceRows + commitPriceImport) и запиши его. ' +
    supplier +
    'Если записать нельзя (needs_review, structure_changed, скан), ничего не записывай и ' +
    'сообщи reportToManager с причиной.'
  );
}

/**
 * Один запуск прохода. Первый запуск (известного списка нет) только запоминает текущее
 * состояние диска: старые файлы не импортируются все разом. Исключение - явно включённый
 * первичный импорт: тогда «известный» список начинается пустым, и все существующие прайсы
 * (кроме исключённых областью проверки: «Архив...», «НЕ БРАТЬ», файлы-блокировки) идут через
 * ту же очередь; не успевшие за время запуска откладываются продолжению прохода (`deferred`).
 * Задача на файл идемпотентна по хэшу содержимого: тот же файл не ставится повторно, а
 * переименованный или перенесённый файл с известным содержимым не разбирается заново (клиент
 * переименовывает прайсы к 14.12: иначе каждый ушёл бы на сверку имени и вопросы).
 */
export async function runPriceDiskSync(
  deps: PricesDeps,
  scheduler: Pick<Scheduler, 'schedule'>,
  options: PriceDiskSyncOptions = {},
): Promise<PriceDiskSyncResult> {
  const state = requireState(deps);
  let stored = await readState(state, PRICE_DISK_SYNC_NAMESPACE, KNOWN_KEY, knownSchema);
  let mark = await readState(state, PRICE_DISK_SYNC_NAMESPACE, INITIAL_IMPORT_KEY, markSchema);
  if (options.initialImport === true && mark === null) {
    // Явный запуск первичного импорта: диск считается «неизвестным» целиком.
    mark = { startedAt: deps.clock.now().toISOString(), scanComplete: false };
    await writeState(state, PRICE_DISK_SYNC_NAMESPACE, INITIAL_IMPORT_KEY, mark);
    stored = { entries: [] };
    // Пустой «известный» список пишется сразу вслед за отметкой, а не только в конце тика.
    await writeState(state, PRICE_DISK_SYNC_NAMESPACE, KNOWN_KEY, stored);
  } else if (stored === null && mark !== null && !mark.scanComplete) {
    // Сбой между записью отметки и списка (или посреди тика): отметка уже стоит, а списка нет.
    // Без этой ветки следующий тик принял бы весь диск за baseline и импорт был бы потерян.
    stored = { entries: [] };
  }
  if (stored === null) {
    await writeState(state, PRICE_DISK_SYNC_NAMESPACE, KNOWN_KEY, {
      entries: await deps.files.list(),
    });
    return { status: 'baseline', enqueued: 0, deferred: 0 };
  }
  const changes = await deps.files.changesSince(stored.entries);
  const moved = await relocateRenamedSources(deps);
  // Признак «файла прайса нет на диске»: после переноса путей и только по успешно прочитанному
  // диску; ошибка сверки проход не ломает (признак пересчитается в следующий).
  const current = await deps.files.list();
  await refreshSourceStates(deps, current, stored.entries);
  const touched = changes.filter((change) => change.kind !== 'removed').map((c) => c.entry);
  // То же содержимое уже было известно под другим путём: импорт и вопросы по нему уже были.
  const knownHashes = new Set(stored.entries.map((entry) => entry.hash));
  const freshNew = touched.filter((entry) => !knownHashes.has(entry.hash));
  const attempts = await readState(
    state,
    PRICE_DISK_SYNC_NAMESPACE,
    UNLOADED_ATTEMPTS_KEY,
    attemptsSchema,
  );
  // Известный хэш без строк в базе - не загруженный файл (D9): иначе файл, который «видели», но не
  // загрузили (не разобран, переименован до загрузки), не берётся никогда.
  const unloaded = await pickUnloaded(
    deps,
    onDiskUnchanged(stored.entries, current),
    new Set(touched.map((entry) => entry.path)),
    attempts?.files ?? {},
  );
  const prices = [...(await selectImportablePriceFiles(deps, freshNew)), ...unloaded];
  const now = deps.clock.now();
  // Итоги по файлам ведутся только пока идёт первичный импорт (до дочитывания диска).
  const trackedRun = mark !== null && !mark.scanComplete ? mark.startedAt : null;
  const judge = await judgeBudgetOf(deps, options.passId);
  const callsBefore = judge?.calls ?? 0;
  const tick = await resolveTickFiles(deps, prices, {
    budgetMs: options.passBudgetMs ?? PRICE_DISK_SYNC_PASS_BUDGET_MS,
    signal: options.signal,
    judge,
    quiet: new Set(unloaded.map((entry) => entry.path)),
  });
  if (judge !== undefined && options.passId !== undefined) {
    await writeState(state, PRICE_DISK_SYNC_NAMESPACE, MODEL_CALLS_KEY, {
      pass: options.passId,
      calls: judge.calls,
    });
  }
  const taken = tick.taken;
  const slots = await reserveRunSlots(state, now, taken.length);
  for (const [index, { entry, supplierId, draft }] of taken.entries()) {
    const runAt = slots[index] ?? now;
    if (trackedRun !== null) {
      // Срок ожидания итога считается от планового запуска файла, а не от постановки.
      await queueDiskSyncOutcome(
        state,
        diskSyncThreadId(entry.path),
        trackedRun,
        entry.path,
        runAt.toISOString(),
      );
      if (draft !== undefined) {
        await recordDiskSyncOutcome(deps, diskSyncThreadId(entry.path), { draft });
      }
    }
    const payload = JSON.stringify({
      agentId: PRICES_AGENT_ID,
      threadId: diskSyncThreadId(entry.path),
      input: priceDiskSyncInput(entry.path, deps.fileRefSecret, supplierId),
    });
    await scheduler.schedule(
      PRICE_DISK_SYNC_RUN_TASK,
      payload,
      runAt,
      `prices-disk-sync:${entry.hash}`,
    );
  }
  await recordAttempts(
    state,
    attempts?.files ?? {},
    [...taken.map((file) => file.entry.hash), ...tick.unclear],
    new Set([...stored.entries, ...touched].map((entry) => entry.hash)),
    now,
  );
  // Отложенные прайсы остаются «неизвестными»: продолжение прохода увидит их снова.
  // Файлы в ожидании ответа сотрудника тоже остаются «неизвестными», но отложенными не
  // считаются: иначе первичный импорт не дочитывался бы, пока на вопросы не ответят.
  const deferred = new Set(tick.deferred);
  const waiting = new Set(tick.waiting);
  const known = new Map(stored.entries.map((entry): [string, FileEntry] => [entry.path, entry]));
  for (const change of changes) {
    if (change.kind === 'removed') known.delete(change.entry.path);
    else if (!deferred.has(change.entry.path) && !waiting.has(change.entry.path)) {
      known.set(change.entry.path, change.entry);
    }
  }
  await writeState(state, PRICE_DISK_SYNC_NAMESPACE, KNOWN_KEY, { entries: [...known.values()] });
  const initialImport = await advanceInitialImport(deps, mark, deferred.size);
  if (initialImport === 'completed') await sendInitialImportSummary(deps);
  return {
    status: 'synced',
    enqueued: taken.length,
    deferred: deferred.size,
    suppliersCreated: tick.created,
    suppliersAsked: tick.asked,
    renamed: touched.length - freshNew.length,
    movedRows: moved,
    supplierModelCalls: (judge?.calls ?? 0) - callsBefore,
    ...(initialImport === undefined ? {} : { initialImport }),
  };
}

/** Записи известного списка, чьи файлы лежат на диске с тем же содержимым. */
function onDiskUnchanged(known: readonly FileEntry[], current: readonly FileEntry[]): FileEntry[] {
  const hashes = new Map(current.map((entry): [string, string] => [entry.path, entry.hash]));
  return known.filter((entry) => hashes.get(entry.path) === entry.hash);
}

/** Попытки загрузки файлов по sha256 (см. `attemptsSchema`). */
type AttemptMap = z.infer<typeof attemptsSchema>['files'];

/** sha256 файлов, чьи строки уже лежат в базе (по ключу импорта или по происхождению импорта). */
async function loadedHashes(deps: PricesDeps): Promise<Set<string>> {
  const sources = await deps.prices.listPriceSources();
  const loaded = new Set<string>();
  const suppliersWithRows = new Set<string>();
  for (const source of sources) {
    suppliersWithRows.add(source.supplierId);
    if (source.fileHash !== undefined) loaded.add(source.fileHash);
  }
  // Строки, записанные без хэша в ключе (дозаполнение путей), помнят файл только в происхождении
  // импорта; запись при этом должна быть у поставщика, у которого строки ещё есть.
  for (const meta of await loadDiskImportMetas(deps)) {
    if (suppliersWithRows.has(meta.supplierId)) loaded.add(meta.fileHash);
  }
  return loaded;
}

/**
 * Файлы с «прайс» в имени, которые проход знает по хэшу, но чьих строк в базе нет: ставятся заново, не чаще
 * `PRICE_DISK_SYNC_MAX_ATTEMPTS` раз (отсчёт по хэшу, между попытками не меньше суток) и не больше
 * `PRICE_DISK_SYNC_UNLOADED_PER_PASS` за проход. Файл, не давший строк (не разобран, пуст), так не
 * разбирается каждый проход. Файлы, изменённые в этот проход, берутся обычным порядком.
 */
async function pickUnloaded(
  deps: PricesDeps,
  known: readonly FileEntry[],
  touchedPaths: ReadonlySet<string>,
  attempts: AttemptMap,
): Promise<FileEntry[]> {
  const now = deps.clock.now().getTime();
  const due = known.filter((entry) => {
    if (touchedPaths.has(entry.path)) return false;
    // Только файлы, которые сами называют себя прайсом: остальные известные файлы диска (каталоги,
    // сметы, презентации) никогда не грузились и грузиться не должны.
    if (!hasPriceWordInFileName(entry.path)) return false;
    const done = attempts[entry.hash];
    return (
      done === undefined ||
      (done.count < PRICE_DISK_SYNC_MAX_ATTEMPTS &&
        now - Date.parse(done.at) >= PRICE_DISK_SYNC_RETRY_MS)
    );
  });
  if (due.length === 0) return [];
  // Дорогая проверка (чтение списка источников и происхождения импортов) - только если есть кого.
  const loaded = await loadedHashes(deps);
  const seen = new Set<string>();
  const unloaded = due.filter((entry) => {
    if (loaded.has(entry.hash) || seen.has(entry.hash)) return false;
    seen.add(entry.hash);
    return true;
  });
  const importable = await selectImportablePriceFiles(deps, unloaded);
  return importable
    .sort((a, b) => a.path.localeCompare(b.path))
    .slice(0, PRICE_DISK_SYNC_UNLOADED_PER_PASS);
}

/** Записать постановки файлов; хэши, которых больше нет на диске, из записи уходят. */
async function recordAttempts(
  state: WorkflowStateStore,
  attempts: AttemptMap,
  queued: readonly string[],
  present: ReadonlySet<string>,
  now: Date,
): Promise<void> {
  const next: AttemptMap = {};
  for (const [hash, done] of Object.entries(attempts)) {
    if (present.has(hash)) next[hash] = done;
  }
  for (const hash of queued) {
    next[hash] = { count: (next[hash]?.count ?? 0) + 1, at: now.toISOString() };
  }
  if (JSON.stringify(next) === JSON.stringify(attempts)) return;
  await writeState(state, PRICE_DISK_SYNC_NAMESPACE, UNLOADED_ATTEMPTS_KEY, { files: next });
}

/** Источник строк не с диска: схема в начале («mail:…», чат и т. п.). */
const NON_DISK_SOURCE = /^[a-z][a-z0-9+.-]*:/iu;

/** Сколько известных источников в пропавшем каталоге делают пропажу «целиком», а не одиночной. */
const MIN_FILES_FOR_DIR_LOSS = 2;

/** Каталог пути (всё до последней «/»); у файла в корне - пустая строка. */
function dirOf(path: string): string {
  const cut = path.lastIndexOf('/');
  return cut < 0 ? '' : path.slice(0, cut);
}

/** Первая часть пути (корень диска). */
function rootOf(path: string): string {
  const cut = path.indexOf('/');
  return cut < 0 ? '' : path.slice(0, cut);
}

/**
 * Файл переименован или перенесён без изменения содержимого: строки прайса остаются со старым
 * `source_file`, которого на диске нет. Проход находит такие пути по sha256 файла в ключе
 * импорта и переносит строки пары (поставщик, старый путь, sha256) на новый путь. Границы:
 * - только источники с корнем диска (не «mail:…», не чат);
 * - поставщик и строки не меняются и не удаляются; строки других поставщиков и других версий
 *   файла по тому же пути не трогаются;
 * - пустой список диска, пропавший корень и пропавший целиком каталог файла (сбой
 *   недоступного подкаталога, а не одиночное переименование) - ничего не переносится;
 * - цель одна: файлы с тем же содержимым в архиве («архив», «не брать»), в папке, где лежат
 *   только файлы других поставщиков, и уже занятые путями не считаются; нескольких целей или
 *   двух претендентов на одну цель - ничего (состояние «в архиве» ведёт другой исполнитель);
 * - у нового пути уже есть строки или старый файл на месте - тоже ничего (копия не
 *   загружается и строки не задваиваются).
 */
async function relocateRenamedSources(deps: PricesDeps): Promise<number> {
  const prices = deps.prices;
  const current = await deps.files.list();
  // Пустой список - скорее сбой диска, чем «все файлы исчезли».
  if (current.length === 0) return 0;
  const onDisk = new Set(current.map((entry) => entry.path));
  const roots = new Set(current.map((entry) => rootOf(entry.path)));
  const liveDirs = new Set<string>();
  for (const entry of current) {
    // Все каталоги-предки живого файла: каталог «жив», если в нём или под ним есть файл.
    let dir = dirOf(entry.path);
    while (dir !== '' && !liveDirs.has(dir)) {
      liveDirs.add(dir);
      dir = dirOf(dir);
    }
  }
  const allSources = await sourcesWithHashes(deps);
  const sources = allSources.filter((source) => !NON_DISK_SOURCE.test(source.sourceFile));
  const used = new Set(sources.map((source) => source.sourceFile));
  const suppliersByDir = new Map<string, Set<string>>();
  for (const source of sources) {
    const dir = dirOf(source.sourceFile);
    suppliersByDir.set(dir, (suppliersByDir.get(dir) ?? new Set()).add(source.supplierId));
  }
  const notArchive = createPriceStaleScope({
    prefixes: [],
    excludePattern: DEFAULT_PRICE_STALE_EXCLUDE_PATTERN,
  });
  // Каталог пропал целиком: в нём известно несколько источников и ни одного живого файла.
  // Это скорее недоступный подкаталог, чем переименование файлов, - такие не переносятся.
  const knownInDir = new Map<string, number>();
  for (const source of sources) {
    const dir = dirOf(source.sourceFile);
    knownInDir.set(dir, (knownInDir.get(dir) ?? 0) + 1);
  }
  const vanishedDir = (path: string): boolean => {
    const dir = dirOf(path);
    return dir !== '' && !liveDirs.has(dir) && (knownInDir.get(dir) ?? 0) >= MIN_FILES_FOR_DIR_LOSS;
  };
  const missing = sources.filter(
    (source) =>
      !onDisk.has(source.sourceFile) &&
      roots.has(rootOf(source.sourceFile)) &&
      !vanishedDir(source.sourceFile),
  );
  const byHash = new Map<string, string[]>();
  for (const entry of current) {
    if (used.has(entry.path) || !notArchive(entry.path)) continue;
    byHash.set(entry.hash, [...(byHash.get(entry.hash) ?? []), entry.path]);
  }
  const plan: Array<{ source: SourceFileHash; target: string }> = [];
  for (const source of missing) {
    const targets = (byHash.get(source.fileHash) ?? []).filter((path) => {
      // Папка, где лежат только файлы других поставщиков, принадлежит им.
      const owners = suppliersByDir.get(dirOf(path));
      return owners === undefined || owners.has(source.supplierId);
    });
    const [target] = targets;
    if (target !== undefined && targets.length === 1) plan.push({ source, target });
  }
  const claims = new Map<string, number>();
  for (const { target } of plan) claims.set(target, (claims.get(target) ?? 0) + 1);
  let moved = 0;
  for (const { source, target } of plan) {
    if ((claims.get(target) ?? 0) !== 1) continue;
    moved += await prices.moveSourceFile(
      source.supplierId,
      source.fileHash,
      source.sourceFile,
      target,
    );
  }
  return moved;
}

/**
 * Источники строк с хэшем файла: из ключа импорта, а у строк без хэша в ключе (дозаполнение путей
 * после прежнего импорта) - из происхождения импорта по имени файла: поставщик в ключе происхождения
 * бывает другим, поэтому берётся только путь.
 */
async function sourcesWithHashes(deps: PricesDeps): Promise<SourceFileHash[]> {
  const found = await deps.prices.listSourceFileHashes();
  const withHash = new Set(found.map((source) => `${source.supplierId}\n${source.sourceFile}`));
  const bare = (await deps.prices.listPriceSources()).filter(
    (source) =>
      source.fileHash === undefined && !withHash.has(`${source.supplierId}\n${source.sourceFile}`),
  );
  if (bare.length === 0) return found;
  const metaHashes = await loadMetaHashes(deps);
  for (const source of bare) {
    for (const fileHash of metaHashes.get(source.sourceFile) ?? []) {
      found.push({ sourceFile: source.sourceFile, supplierId: source.supplierId, fileHash });
    }
  }
  return found;
}

/** Пересчитать признак источников; сбой сверки только в журнал (синхронизация цен важнее). */
async function refreshSourceStates(
  deps: PricesDeps,
  current: readonly FileEntry[],
  known: readonly FileEntry[],
): Promise<void> {
  try {
    await refreshPriceSourceStates(deps, current, known);
  } catch (error) {
    deps.log?.('price_source_state_failed', { error: failureName(error) });
  }
}

/** Файл тика с определённым кодом поставщиком. */
interface TickFile {
  entry: FileEntry;
  supplierId: string;
  /** Карточка заведена кодом в этом тике (для итогов первичного импорта). */
  draft?: { supplierId: string; name: string } | undefined;
}

/** Что решил код по подходящим файлам тика. */
interface TickFiles {
  taken: TickFile[];
  /** Не успели за время запуска: продолжение прохода. */
  deferred: string[];
  /** Ждут ответа сотрудника: остаются «неизвестными», пока поставщика не назовут. */
  waiting: string[];
  created: number;
  asked: number;
  /** sha256 файлов повторной загрузки, чей поставщик неясен: в журнал, сотруднику не пишем. */
  unclear: string[];
}

/** Происхождение новой карточки в заметке: файл заведён кодом синхронизации диска. */
const DRAFT_ORIGIN = 'синхронизация диска';

/** Параметры разбора файлов одного запуска. */
interface TickLimits {
  /** Время на определение поставщиков, мс. */
  budgetMs: number;
  signal?: AbortSignal | undefined;
  /** Предел вызовов модели сверки имён; нет - модель не вызывается. */
  judge?: SupplierJudgeBudget | undefined;
  /**
   * Пути файлов повторной загрузки известного файла без строк: неясный поставщик здесь не вопрос
   * сотруднику и не новая карточка, а запись в журнал (файл не новый, шума быть не должно).
   */
  quiet?: ReadonlySet<string> | undefined;
}

/**
 * Текст вопроса сотруднику (собирается кодом, свободного текста модели в нём нет). Название из
 * имени файла, не найденное в базе, - отдельный вариант «новый поставщик»: карточка по нему
 * заводится только ответом сотрудника, выбравшего этот вариант (решение владельца от 08.12
 * (вечер) заменяет ответ по п.4 от 08.12 про черновик карточки).
 */
function supplierQuestionText(
  path: string,
  candidates: readonly string[],
  proposedName?: string | undefined,
  folderFiles: readonly FileEntry[] = [],
): string {
  const options = candidates.length === 0 ? '' : ` Возможно: ${candidates.join(', ')}.`;
  const proposal =
    proposedName === undefined
      ? ''
      : ` ${candidates.length === 0 ? 'Вариант' : 'Или'}: новый поставщик «${proposedName}» ` +
        '(название из имени файла; карточку заведу, только если вы выберете этот вариант).';
  const tail = 'Напишите, чей это прайс, или назовите нового поставщика.';
  if (folderFiles.length > 1) {
    // Один вопрос на папку: ответ касается всех её файлов, число и примеры имён - для узнавания.
    const names = folderFiles.slice(0, FOLDER_QUESTION_SAMPLE).map((file) => `«${baseName(file.path)}»`);
    return (
      `Прайсы папки «${folderOf(path)}» на диске (файлов: ${folderFiles.length}, ` +
      `например ${names.join(', ')}): не удалось определить поставщика.${options}${proposal} ` +
      `${tail} Ответ относится ко всем файлам папки.`
    );
  }
  return `Прайс «${baseName(path)}» на диске: не удалось определить поставщика.${options}${proposal} ${tail}`;
}

/** Сколько имён файлов папки показывать в вопросе. */
const FOLDER_QUESTION_SAMPLE = 3;

/** Папка файла (без имени); пусто - файл лежит в корне. */
function folderOf(path: string): string {
  const parts = path.replace(/\\/g, '/').split('/').filter((part) => part !== '');
  return parts.slice(0, -1).join('/');
}

/** Ключ вопроса: у файла в папке - ключ папки, у файла в корне - его хэш (корень не группируется). */
function askKeyOf(entry: FileEntry): string {
  const folder = folderOf(entry.path);
  return folder === '' ? entry.hash : `f:${stableHash([folder])}`;
}

/** Решение по одному файлу: поручение, новая карточка или вопрос сотруднику. */
async function decideFile(
  deps: PricesDeps,
  suppliers: Supplier[],
  entry: FileEntry,
  result: TickFiles,
  limits: TickLimits,
  folderFiles: readonly FileEntry[] = [],
): Promise<void> {
  const state = requireState(deps);
  const decision: DiskFileSupplier = await resolveDiskFileSupplier(
    deps,
    suppliers,
    entry,
    limits.judge,
  );
  if (decision.kind === 'found') {
    result.taken.push({ entry, supplierId: decision.supplierId });
    return;
  }
  if (limits.quiet?.has(entry.path) === true) {
    deps.log?.('price_disk_unloaded_supplier_unclear', { decision: decision.kind });
    result.unclear.push(entry.hash);
    return;
  }
  if (decision.kind === 'create') {
    const card = await createAutoSupplierCard(
      deps.suppliers,
      { name: decision.name, inn: decision.inn },
      { userId: PRICES_AGENT_ID, nowIso: deps.clock.now().toISOString(), origin: DRAFT_ORIGIN },
    );
    if (card.created) {
      result.created += 1;
      suppliers.push(card.card);
    }
    result.taken.push({
      entry,
      supplierId: card.card.id,
      draft: { supplierId: card.card.id, name: card.card.name },
    });
    return;
  }
  // Без ответа сотрудника карточка не заводится: название из имени файла - только вариант.
  // Вопрос один на папку: если он уже задан (по другому файлу), новый не отправляется.
  const askKey = askKeyOf(entry);
  const folderAsk = await readFolderAsk(state, askKey);
  let threads: string[];
  if (folderAsk === null) {
    const text = supplierQuestionText(
      entry.path,
      decision.candidates,
      decision.proposedName,
      folderFiles,
    );
    // Адресат - сотрудник, положивший файл (этап 148): ему и отвечать за прайс.
    threads = await supplierAskThreads(deps, entry.path);
    for (const threadId of threads) {
      // Ключ общего адресата прежний (вопросы этапа 145 не дублируются); личный - с тредом.
      const key =
        threadId === responsibleThread(deps)
          ? `prices-supplier-ask:${askKey}`
          : `prices-supplier-ask:${askKey}:${threadId}`;
      await deps.chat.reply(threadId, { text }, key);
    }
    // Запись о вопросе пишется ПОСЛЕ успешной отправки: при сбое отправки вопрос не теряется
    // и уйдёт в следующем тике, а дубль исключает ключ идемпотентности сообщения.
    await writeFolderAsk(state, askKey, {
      path: entry.path,
      askedAt: deps.clock.now().toISOString(),
      threadIds: threads,
    });
    result.asked += 1;
  } else {
    threads = folderAsk.threadIds ?? [];
  }
  await writeSupplierAsk(state, entry.hash, {
    path: entry.path,
    askedAt: deps.clock.now().toISOString(),
    threadIds: threads,
  });
  result.waiting.push(entry.path);
}

/**
 * Ожидающий ответа файл переименован: одна карточка с точным или нормализованным совпадением
 * названия из нового имени - она и есть поставщик. Решение записывается как ответ: вопрос снят
 * (в ожидающих его больше нет), следующие проходы берут файл как отвеченный. Иначе - `null`,
 * файл ждёт ответа дальше.
 */
async function resolveRenamedByName(
  deps: PricesDeps,
  entry: FileEntry,
  suppliers: readonly Supplier[],
): Promise<string | null> {
  const name = priceFileSupplierName(entry.path);
  if (name === null) return null;
  const [only, ...rest] = exactNameMatches(name, suppliers);
  if (only === undefined || rest.length > 0) return null;
  await writeSupplierAnswer(requireState(deps), entry.hash, {
    supplierId: only.id,
    answeredAt: deps.clock.now().toISOString(),
  });
  return only.id;
}

/**
 * Определить поставщика каждого подходящего файла до постановки поручения. Предела по числу
 * файлов нет (решение владельца 08.12): за проход - все новые и изменённые. Ограничено только
 * время запуска: что не успели (или отменено таймаутом), откладывается продолжению прохода.
 * Хотя бы один файл разбирается всегда, поэтому продолжения не ходят по кругу.
 */
async function resolveTickFiles(
  deps: PricesDeps,
  prices: readonly FileEntry[],
  limits: TickLimits,
): Promise<TickFiles> {
  const state = requireState(deps);
  const result: TickFiles = {
    taken: [],
    deferred: [],
    waiting: [],
    created: 0,
    asked: 0,
    unclear: [],
  };
  const startedAt = deps.clock.now().getTime();
  let worked = 0;
  let suppliers: Supplier[] | null = null;
  // Файлы одной папки: вопрос «чей прайс» один на папку, ответ по одному файлу берут все.
  const byFolder = new Map<string, FileEntry[]>();
  for (const entry of prices) {
    if (folderOf(entry.path) === '') continue;
    const key = askKeyOf(entry);
    byFolder.set(key, [...(byFolder.get(key) ?? []), entry]);
  }
  const folderAnswers = new Map<string, string | null>();
  const folderAnswerOf = async (entry: FileEntry): Promise<string | null> => {
    const key = askKeyOf(entry);
    const siblings = byFolder.get(key);
    if (siblings === undefined) return null;
    if (!folderAnswers.has(key)) {
      let found: string | null = null;
      // Ответ на любой файл папки (в том числе заданный до вопроса по папке) - ответ на все.
      for (const sibling of siblings) {
        const given = await readSupplierAnswer(state, sibling.hash);
        if (given !== null) {
          found = given.supplierId;
          break;
        }
      }
      folderAnswers.set(key, found);
    }
    return folderAnswers.get(key) ?? null;
  };
  for (const entry of prices) {
    let answer = await readSupplierAnswer(state, entry.hash);
    if (answer === null) {
      const adopted = await folderAnswerOf(entry);
      if (adopted !== null) {
        // Папку уже назвали: файл берётся в работу без повторного вопроса.
        answer = { supplierId: adopted, answeredAt: deps.clock.now().toISOString() };
        await writeSupplierAnswer(state, entry.hash, answer);
      }
    }
    const ask = answer === null ? await readSupplierAsk(state, entry.hash) : null;
    // Вопрос уже задан: ждём ответа, файл не читаем заново и время не расходуем.
    if (ask !== null) {
      if (ask.path !== entry.path) {
        // Файл переименовали, пока ждали ответа (ревью patch-135, находка 5): точное совпадение
        // по новому имени решает без сотрудника. Модель здесь не зовётся.
        suppliers ??= await listAllSuppliers(deps.suppliers);
        const supplierId = await resolveRenamedByName(deps, entry, suppliers);
        if (supplierId !== null) {
          result.taken.push({ entry, supplierId });
          continue;
        }
      }
      result.waiting.push(entry.path);
      continue;
    }
    if (answer !== null) {
      result.taken.push({ entry, supplierId: answer.supplierId });
      continue;
    }
    const outOfTime =
      limits.signal?.aborted === true ||
      deps.clock.now().getTime() - startedAt >= limits.budgetMs;
    if (worked > 0 && outOfTime) {
      result.deferred.push(entry.path);
      continue;
    }
    worked += 1;
    suppliers ??= await listAllSuppliers(deps.suppliers);
    try {
      await decideFile(deps, suppliers, entry, result, limits, byFolder.get(askKeyOf(entry)) ?? []);
    } catch (error) {
      // Сбой одного файла не должен останавливать остальные: файл остаётся «неизвестным» и
      // будет разобран в следующем тике. В журнал - только код ошибки.
      deps.log?.('price_disk_supplier_failed', { error: failureName(error) });
      result.waiting.push(entry.path);
    }
  }
  return result;
}

/** Тред запуска агента на один файл (детерминирован по пути). */
export function diskSyncThreadId(path: string): string {
  return `${DISK_SYNC_THREAD_PREFIX}${stableHash([path])}`;
}

/**
 * Сводка ответственному, когда все поставленные в работу файлы получили итог (или срок
 * ожидания итога истёк). Отправляется один раз за запуск: повтор защищён отметкой и ключом
 * идемпотентности сообщения.
 */
async function sendInitialImportSummary(deps: PricesDeps): Promise<void> {
  const state = requireState(deps);
  const mark = await readState(state, PRICE_DISK_SYNC_NAMESPACE, INITIAL_IMPORT_KEY, markSchema);
  if (mark === null || !mark.scanComplete || mark.summarySent === true) return;
  const { outcomes, truncated } = await loadDiskSyncOutcomes(state, mark.startedAt);
  if (pendingOutcomes(outcomes, deps.clock.now()) > 0) return;
  const waiting = await listPendingSupplierFiles(state);
  const text = buildInitialImportSummary(outcomes, truncated, {
    files: waiting.length,
    folders: new Set(waiting.map((file) => folderOf(file.path))).size,
  });
  await deps.chat.reply(
    responsibleThread(deps),
    { text },
    `prices-initial-import-summary:${mark.startedAt}`,
  );
  await writeState(state, PRICE_DISK_SYNC_NAMESPACE, INITIAL_IMPORT_KEY, {
    ...mark,
    summarySent: true,
  });
}

/** Первичный импорт дочитал диск, когда в очереди не осталось отложенных прайсов. */
async function advanceInitialImport(
  deps: PricesDeps,
  mark: InitialImportMark | null,
  deferred: number,
): Promise<'running' | 'completed' | undefined> {
  if (mark === null) return undefined;
  if (mark.scanComplete) return 'completed';
  if (deferred > 0) return 'running';
  await writeState(requireState(deps), PRICE_DISK_SYNC_NAMESPACE, INITIAL_IMPORT_KEY, {
    ...mark,
    scanComplete: true,
  });
  return 'completed';
}
