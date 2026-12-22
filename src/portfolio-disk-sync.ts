import { createHash } from 'node:crypto';
import {
  DomainError,
  type Clock,
  type FileEntry,
  type FileSource,
  type WorkflowStateStore,
  readState,
  writeState,
} from '@business-ai/core';
import { z } from 'zod';
import { MemoryRunLock, type RunLock } from './adapters/run-lock';
import { parseSupplierChoice } from './agents/prices/disk-sync-file-name';
import { listAllSuppliers } from './agents/shared/supplier-email-index';
import type { Supplier } from './kit/domain/models';
import type { PriceFileSupplierJudge } from './kit/ports/price-file-supplier-judge';
import { normalizeSupplierCard, validateSupplierCard } from './kit/domain/supplier-card';
import type { SupplierRepository } from './kit/ports/repositories.owned';
import type { MaterialsDisk, SupplierFolder } from './portfolio-disk';
import {
  buildPortfolioCardIndex,
  matchPortfolioSupplier,
  type MatchCard,
  type PortfolioMatch,
} from './portfolio-match';
import {
  isCandidateExtension,
  portfolioFileVerdict,
  selectPortfolioFiles,
} from './portfolio-select';

/**
 * Презентации и каталоги с диска К -> папка поставщика на Диске Битрикс24 -> ссылка в поле
 * «портфолио» карточки (требование владельца 18.12: портфолио и презентации сохраняются при
 * разборе диска). Перенос из ветки материалов (`mail-card-materials`): та же папка
 * `Портфолио поставщиков/<имя> (<метка>)`, та же метка по id карточки, тот же текст поля, поэтому
 * уже записанные разово карточки не дублируются.
 *
 * Поставщик файла - только надёжное сопоставление (`portfolio-match.ts`): папка пути (от глубокой
 * к верхней, без папок каталога с номером), имя файла и сайт карточки называют ровно одну карточку.
 * Нет карточки или несколько («спорно») - файл пропущен (карточку по папке не заводим). Какие файлы
 * брать, решает `portfolio-select.ts`; корни `zakupki` и `sait` - только командой по папке
 * (`portfolio-folder-fill.ts`, решение D6). Поле, заполненное
 * человеком чужим текстом, не перезаписывается и файлы такой карточки не загружаются.
 * Идемпотентность: отметка по (путь, хэш) в состоянии и метка файла в имени на Диске.
 * Конкретных поставщиков и слов поставщиков в коде нет.
 */

/** Подпись ссылки в поле карточки (как у разового инструмента). */
export const PORTFOLIO_LABEL = 'Портфолио';
/** Предел размера файла: он целиком в памяти. */
export const PORTFOLIO_MAX_FILE_BYTES = 50 * 1024 * 1024;
/** Сколько файлов загружается за один тик службы. */
export const PORTFOLIO_MAX_UPLOADS_PER_TICK = 20;
const TAG_HEX_CHARS = 16;
const DISK_BASE_MAX_CHARS = 40;
const FOLDER_NAME_MAX_CHARS = 60;
const DISK_NAME_FORBIDDEN = /[\\/:*?"<>|[\]]/gu;
export const PORTFOLIO_ACTOR = 'supplier-portfolio-disk-sync';
export const PORTFOLIO_FILE_NAMESPACE = 'suppliers:portfolio-disk-file.v1';
/** Ответы сверки моделью по файлу: «нет» запоминается, пока файл и кандидаты те же. */
export const PORTFOLIO_JUDGE_NAMESPACE = 'suppliers:portfolio-disk-judge.v1';
/** Сколько вызовов сверки моделью за проход, если предел не задан. */
const DEFAULT_JUDGE_MAX_CALLS = 20;
/** Сколько ждать ответа модели на сверку одного файла. */
const JUDGE_TIMEOUT_MS = 30_000;
/** Сколько карточек читается за один запрос сайтов. */
const CARD_BATCH = 200;
const CONFLICT_RETRIES = 1;

export const markSchema = z.object({
  at: z.string().min(1),
  supplierId: z.string().min(1),
  outcome: z.enum(['uploaded', 'present']),
});

/** Срок блокировки загрузки и период продления, мс. */
const UPLOAD_LOCK_TTL_MS = 15 * 60 * 1000;
const UPLOAD_LOCK_RENEW_MS = 60 * 1000;
/** Блокировка внутри процесса, если общей нет (тесты, разовые запуски без базы). */
const processLock = new MemoryRunLock();

/** Снятие блокировки загрузки; `lost()` - продление отвергнуто, блокировка уже не наша. */
export type UploadLockRelease = (() => Promise<void>) & { lost: () => boolean };

/**
 * Занять загрузку карточки одним условным запросом (`RunLock`): `null` - уже грузит другой
 * проход или режим папки. Возвращает функцию снятия; блокировка продлевается, пока держится,
 * а при сбое процесса истекает сама. Отвергнутое продление (`false`: срок истёк, блокировку
 * мог взять другой) помечает блокировку потерянной: вызывающий не грузит следующий файл.
 * Сбой самого запроса продления потерей не считается: срок ещё идёт, следующая попытка через
 * минуту.
 */
export async function acquireUploadLock(
  deps: Pick<PortfolioSyncDeps, 'lock' | 'lockRenewMs'>,
  supplierId: string,
): Promise<UploadLockRelease | null> {
  const lease = await (deps.lock ?? processLock).acquire(
    `portfolio-upload:${supplierId}`,
    UPLOAD_LOCK_TTL_MS,
  );
  if (lease === null) return null;
  let lost = false;
  const timer = setInterval(() => {
    lease
      .renew(UPLOAD_LOCK_TTL_MS)
      .then((kept) => {
        if (!kept) lost = true;
      })
      .catch(() => undefined);
  }, deps.lockRenewMs ?? UPLOAD_LOCK_RENEW_MS);
  const release = async (): Promise<void> => {
    clearInterval(timer);
    await lease.release().catch(() => undefined);
  };
  return Object.assign(release, { lost: (): boolean => lost });
}

/** Сколько неудач сверки подряд, после которых файл не спрашивается неделю. */
const JUDGE_MAX_FAILS = 3;
const JUDGE_PAUSE_MS = 7 * 24 * 60 * 60 * 1000;

const judgeMemoSchema = z.object({
  at: z.string().min(1),
  outcome: z.enum(['none', 'match', 'failed']),
  supplierId: z.string().min(1).optional(),
  /** Неудач подряд (пусто, «не знаю», номер вне списка, сбой модели). */
  fails: z.number().int().optional(),
  /** До какого времени файл не спрашивается после серии неудач. */
  pausedUntil: z.string().optional(),
});

/** Зависимости шага. */
export interface PortfolioSyncDeps {
  files: FileSource;
  suppliers: SupplierRepository;
  disk: MaterialsDisk;
  state: WorkflowStateStore;
  clock: Clock;
  /** Префиксы области диска (как у синхронизации прайсов). */
  prefixes?: readonly string[] | undefined;
  /**
   * Сверка моделью для спорного слабого совпадения (одно слово названия): модель выбирает номер
   * из кандидатов кода или отвечает 0, ответ проверяет код (`parseSupplierChoice`). Не задана -
   * такие файлы остаются со строкой «спорно».
   */
  judge?: PriceFileSupplierJudge | undefined;
  /** Предел вызовов сверки за проход. */
  judgeMaxCalls?: number | undefined;
  /**
   * Общая блокировка загрузки по карточке (в базе, между процессами): тик по расписанию и режим
   * папки не грузят одну карточку одновременно. Не задана - блокировка только в этом процессе.
   */
  lock?: RunLock | undefined;
  /** Период продления блокировки загрузки, мс; по умолчанию минута (тесты ставят меньше). */
  lockRenewMs?: number | undefined;
  log?: ((event: string, fields?: Record<string, string | number | boolean>) => void) | undefined;
}

export interface PortfolioSyncOptions {
  apply: boolean;
  /** Предел загрузок за запуск. */
  maxUploads: number;
}

/** Строка отчёта: поставщик и файл (без содержимого). */
export interface PortfolioLine {
  supplier: string;
  path: string;
  size: number | undefined;
  action:
    | 'upload'
    | 'uploaded'
    | 'present'
    | 'too_large'
    | 'foreign_field'
    | 'read_failed'
    | 'rejected'
    | 'doubtful'
    | 'busy'
    | 'no_supplier'
    | 'ambiguous';
  /** Причина для таблицы сухого прогона (у отказов - почему файл не взят). */
  reason?: string | undefined;
}

export interface PortfolioSyncResult {
  /** Файлы, прошедшие отбор. */
  candidates: number;
  /** PDF и презентации, не прошедшие отбор (строки `rejected`). */
  rejected: number;
  /** Файлы, по которым отбор не уверен («спорно», строки `doubtful`): не загружаются. */
  doubtful: number;
  /** Файлы без карточки или со спорной карточкой (последние - `ambiguous`). */
  ambiguous: number;
  noSupplier: number;
  alreadyDone: number;
  uploaded: number;
  fieldWritten: number;
  lines: PortfolioLine[];
}

const extensionOf = (name: string): string => {
  const dot = name.lastIndexOf('.');
  return dot < 0 ? '' : name.slice(dot + 1).toLowerCase();
};
export const baseOf = (path: string): string => path.slice(path.lastIndexOf('/') + 1);

/** Файл берётся в портфолио по имени и папкам (копии и годы - `selectPortfolioFiles`). */
export function isPortfolioFile(path: string): boolean {
  return portfolioFileVerdict(path).take;
}

/**
 * Единственная карточка, названная папками пути или именем файла; иначе `null` (нет карточки
 * или их несколько). Правило - `matchPortfolioSupplier`.
 */
export function matchSupplierByFolders<T extends MatchCard>(
  path: string,
  prefixes: readonly string[],
  suppliers: readonly T[],
): T | null {
  const found = matchPortfolioSupplier(path, prefixes, buildPortfolioCardIndex(suppliers));
  return found.kind === 'match' ? found.supplier : null;
}

const cleanName = (text: string): string => text.replace(/\s+/gu, ' ').trim();

/** Папка поставщика на Диске: имя для человека и метка карточки (как у разового инструмента). */
export function supplierFolderOf(card: { id: string; name: string }): SupplierFolder {
  const tag = createHash('sha256').update(card.id).digest('hex').slice(0, TAG_HEX_CHARS);
  const clean = cleanName(card.name).replace(DISK_NAME_FORBIDDEN, '_');
  const short = Array.from(clean).slice(0, FOLDER_NAME_MAX_CHARS).join('').trim();
  return { name: `${short} (${tag})`, tag };
}

/** Метка файла на Диске: карточка и содержимое. */
export function materialTag(supplierId: string, sha256: string): string {
  return createHash('sha256')
    .update(JSON.stringify([supplierId, sha256]))
    .digest('hex')
    .slice(0, TAG_HEX_CHARS);
}

/** Имя файла на Диске: короткое имя и метка. */
export function materialDiskName(fileName: string, tag: string): string {
  const clean = cleanName(fileName).replace(DISK_NAME_FORBIDDEN, '_');
  const ext = extensionOf(clean);
  const base = ext === '' ? clean : clean.slice(0, -(ext.length + 1));
  const short = Array.from(base).slice(0, DISK_BASE_MAX_CHARS).join('').trim();
  return `${short} (${tag})${ext === '' ? '' : `.${ext}`}`;
}

export const sha256Of = (bytes: Uint8Array): string =>
  createHash('sha256').update(bytes).digest('hex');

export async function sizeOf(files: FileSource, path: string): Promise<number | undefined> {
  if (files.openFile === undefined) return undefined;
  try {
    const handle = await files.openFile(path);
    return handle.size;
  } catch {
    return undefined;
  }
}

/** Ссылка записана в пустое поле или поле уже содержит эту ссылку; чужой текст - не трогаем. */
type FieldState = 'empty' | 'ours' | 'foreign';

export function fieldState(value: string | undefined, link: string | null): FieldState {
  const text = (value ?? '').trim();
  if (text === '') return 'empty';
  // Своя запись: «Портфолио: <ссылка на папку>»; метка папки в ссылке одна и та же.
  if (link !== null && text.includes(link)) return 'ours';
  if (!text.startsWith(`${PORTFOLIO_LABEL}:`)) return 'foreign';
  // Своя запись - только со ссылкой нашей папки. Любое другое значение после метки (с «http»
  // или без: «www…», «site.ru/…») вписал человек - оно чужое. Ссылки папки пока нет (папку на
  // Диске удалили): своей считается прежняя запись нашего вида, с адресом «http».
  return link === null && /https?:\/\//iu.test(text) ? 'ours' : 'foreign';
}

export async function writeLink(
  deps: PortfolioSyncDeps,
  supplierId: string,
  link: string,
): Promise<'written' | 'skipped'> {
  for (let attempt = 0; ; attempt += 1) {
    const current = await deps.suppliers.getCard(supplierId);
    if (current === null) return 'skipped';
    if (fieldState(current.pragmatikaPortfolio, link) !== 'empty') return 'skipped';
    const nowIso = deps.clock.now().toISOString();
    const next = normalizeSupplierCard({
      ...current,
      pragmatikaPortfolio: `${PORTFOLIO_LABEL}: ${link}`,
    });
    if (validateSupplierCard(next).length > 0) return 'skipped';
    try {
      await deps.suppliers.saveCard(
        { ...next, updatedBy: PORTFOLIO_ACTOR, updatedAt: nowIso },
        current.updatedAt === undefined ? {} : { expectedUpdatedAt: current.updatedAt },
      );
      return 'written';
    } catch (error) {
      const conflict = error instanceof DomainError && error.code === 'conflict';
      if (!conflict || attempt >= CONFLICT_RETRIES) throw error;
    }
  }
}

/**
 * Слабое совпадение (одно слово названия): модель выбирает карточку из кандидатов кода, ответ
 * проверяет код. Модели нет, предел исчерпан, сбой, «нет» или непригодный ответ - `null`.
 */
async function judgeWeak(
  deps: PortfolioSyncDeps,
  match: Extract<PortfolioMatch<MatchCard>, { kind: 'weak' }>,
  entry: FileEntry,
  budget: { calls: number; max: number },
  remember: boolean,
): Promise<MatchCard | null> {
  const judge = deps.judge;
  if (judge === undefined) return null;
  // Ответ уже был для этого файла и этого набора кандидатов - модель не зовётся.
  const memoKey = createHash('sha256')
    .update(JSON.stringify([entry.path, entry.hash, match.candidates.map((c) => c.id).sort()]))
    .digest('hex');
  const memo = await readState(deps.state, PORTFOLIO_JUDGE_NAMESPACE, memoKey, judgeMemoSchema);
  const nowMs = deps.clock.now().getTime();
  if (memo !== null && memo.outcome !== 'failed') {
    return memo.outcome === 'match'
      ? (match.candidates.find((item) => item.id === memo.supplierId) ?? null)
      : null;
  }
  // Серия неудач подряд: до конца паузы файл не спрашивается.
  if (memo?.pausedUntil !== undefined && Date.parse(memo.pausedUntil) > nowMs) return null;
  if (budget.calls >= budget.max) return null;
  budget.calls += 1;
  // Не «нет», а неудача (сбой модели, пусто, «не знаю», номер вне списка): повтор в следующий
  // проход, но не бесконечно - после `JUDGE_MAX_FAILS` подряд пауза на неделю.
  const failed = async (kind: string): Promise<null> => {
    deps.log?.('portfolio_disk_judge', { outcome: kind });
    if (!remember) return null;
    const fails = (memo?.fails ?? 0) + 1;
    await writeState(deps.state, PORTFOLIO_JUDGE_NAMESPACE, memoKey, {
      at: deps.clock.now().toISOString(),
      outcome: 'failed',
      fails,
      ...(fails >= JUDGE_MAX_FAILS
        ? { pausedUntil: new Date(nowMs + JUDGE_PAUSE_MS).toISOString() }
        : {}),
    });
    return null;
  };
  let answer: string;
  try {
    answer = await judge.choose(
      {
        fileName: baseOf(entry.path),
        name: match.text,
        candidates: match.candidates.map((item) => item.name),
      },
      { signal: AbortSignal.timeout(JUDGE_TIMEOUT_MS) },
    );
  } catch {
    return failed('failed');
  }
  const choice = parseSupplierChoice(answer, match.candidates.length);
  if (choice.kind === 'invalid') return failed('invalid');
  deps.log?.('portfolio_disk_judge', { outcome: choice.kind, candidates: match.candidates.length });
  const chosen = choice.kind === 'match' ? (match.candidates[choice.index] ?? null) : null;
  // В сухом прогоне состояние не пишется. Запоминается только явное «0» или выбор.
  if (remember) {
    await writeState(deps.state, PORTFOLIO_JUDGE_NAMESPACE, memoKey, {
      at: deps.clock.now().toISOString(),
      outcome: chosen === null ? 'none' : 'match',
      ...(chosen === null ? {} : { supplierId: chosen.id }),
    });
  }
  return chosen;
}

/** Карточки с сайтами: список поставщиков не несёт сайт, его читают пачками. */
async function cardsWithSites(
  deps: PortfolioSyncDeps,
  suppliers: readonly Supplier[],
): Promise<MatchCard[]> {
  const sites = new Map<string, string | undefined>();
  for (let from = 0; from < suppliers.length; from += CARD_BATCH) {
    const ids = suppliers.slice(from, from + CARD_BATCH).map((item) => item.id);
    for (const card of await deps.suppliers.getCards(ids)) sites.set(card.id, card.website);
  }
  return suppliers.map((item) => ({
    id: item.id,
    name: item.name,
    unclearName: item.unclearName,
    website: sites.get(item.id),
  }));
}

/** Файлы диска: кандидаты в портфолио без обращения к Диску Б24; отказы идут в строки. */
async function candidatesOf(
  deps: PortfolioSyncDeps,
  suppliers: readonly Supplier[],
  result: PortfolioSyncResult,
  apply: boolean,
  doneSuppliers: Set<string>,
): Promise<Array<{ entry: FileEntry; supplier: Supplier }>> {
  const prefixes = deps.prefixes ?? [];
  const listed = (await deps.files.list()).filter((entry) => isCandidateExtension(entry.path));
  const verdicts = selectPortfolioFiles(listed.map((entry) => entry.path));
  const index = buildPortfolioCardIndex(await cardsWithSites(deps, suppliers));
  const byId = new Map(suppliers.map((item) => [item.id, item]));
  const found: Array<{ entry: FileEntry; supplier: Supplier }> = [];
  const budget = { calls: 0, max: deps.judgeMaxCalls ?? DEFAULT_JUDGE_MAX_CALLS };
  const reject = (
    entry: FileEntry,
    action: PortfolioLine['action'],
    reason: string,
    supplier = '',
  ): void => {
    result.lines.push({ supplier, path: entry.path, size: undefined, action, reason });
  };
  for (const entry of listed) {
    const verdict = verdicts.get(entry.path);
    if (verdict === undefined || !verdict.take) {
      if (verdict?.take === false && verdict.doubtful === true) {
        result.doubtful += 1;
        reject(entry, 'doubtful', verdict.reason);
        continue;
      }
      result.rejected += 1;
      reject(entry, 'rejected', verdict?.take === false ? verdict.reason : 'не прошёл отбор');
      continue;
    }
    result.candidates += 1;
    const match = matchPortfolioSupplier(entry.path, prefixes, index);
    if (match.kind === 'none') {
      result.noSupplier += 1;
      reject(entry, 'no_supplier', match.reason);
      continue;
    }
    if (match.kind === 'ambiguous') {
      result.noSupplier += 1;
      result.ambiguous += 1;
      reject(entry, 'ambiguous', match.reason);
      continue;
    }
    const chosen =
      match.kind === 'weak' ? await judgeWeak(deps, match, entry, budget, apply) : match.supplier;
    if (chosen === null) {
      result.noSupplier += 1;
      result.ambiguous += 1;
      reject(entry, 'ambiguous', match.kind === 'weak' ? match.reason : '');
      continue;
    }
    const supplier = byId.get(chosen.id);
    if (supplier === undefined) continue;
    const mark = await readState(
      deps.state,
      PORTFOLIO_FILE_NAMESPACE,
      stateKey(entry),
      markSchema,
    );
    if (mark !== null) {
      result.alreadyDone += 1;
      // Ссылка в поле могла не записаться в тот проход: дописывается следующим.
      doneSuppliers.add(mark.supplierId);
      continue;
    }
    found.push({ entry, supplier });
  }
  return found;
}

export const stateKey = (entry: FileEntry): string =>
  createHash('sha256').update(JSON.stringify([entry.path, entry.hash])).digest('hex');

/**
 * Один проход. `apply=false` - ничего не пишет и не загружает: только список. Загрузка идёт
 * до записи ссылки; ссылка пишется один раз в пустое поле (или уже наше).
 */
export async function runPortfolioSync(
  deps: PortfolioSyncDeps,
  options: PortfolioSyncOptions,
): Promise<PortfolioSyncResult> {
  const result: PortfolioSyncResult = {
    candidates: 0,
    rejected: 0,
    doubtful: 0,
    ambiguous: 0,
    noSupplier: 0,
    alreadyDone: 0,
    uploaded: 0,
    fieldWritten: 0,
    lines: [],
  };
  const suppliers = await listAllSuppliers(deps.suppliers);
  const doneBefore = new Set<string>();
  const todo = await candidatesOf(deps, suppliers, result, options.apply, doneBefore);
  const linked = new Set<string>();
  let uploads = 0;
  // Блокировки загрузки по карточкам: берутся при первом файле карточки, снимаются в конце.
  const releases = new Map<string, UploadLockRelease>();
  const busy = new Set<string>();
  try {
    for (const { entry, supplier } of todo) {
      const card = await deps.suppliers.getCard(supplier.id);
      if (card === null) continue;
      if (options.apply && !releases.has(supplier.id)) {
        const release = busy.has(supplier.id) ? null : await acquireUploadLock(deps, supplier.id);
        if (release === null) {
          busy.add(supplier.id);
          result.lines.push({
            supplier: supplier.name,
            path: entry.path,
            size: undefined,
            action: 'busy',
            reason: 'карточку сейчас грузит другой запуск',
          });
          continue;
        }
        releases.set(supplier.id, release);
      }
      const folder = supplierFolderOf(card);
      const existingLink = await deps.disk.link(folder);
      if (fieldState(card.pragmatikaPortfolio, existingLink) === 'foreign') {
        result.lines.push({
          supplier: supplier.name,
          path: entry.path,
          size: undefined,
          action: 'foreign_field',
        });
        continue;
      }
      const size = await sizeOf(deps.files, entry.path);
      if (size !== undefined && size > PORTFOLIO_MAX_FILE_BYTES) {
        result.lines.push({ supplier: supplier.name, path: entry.path, size, action: 'too_large' });
        continue;
      }
      if (!options.apply) {
        result.lines.push({ supplier: supplier.name, path: entry.path, size, action: 'upload' });
        continue;
      }
      if (uploads >= options.maxUploads) break;
      // Продление блокировки отвергнуто: другой запуск мог начать грузить ту же карточку.
      if (releases.get(supplier.id)?.lost() === true) {
        result.lines.push({
          supplier: supplier.name,
          path: entry.path,
          size,
          action: 'busy',
          reason: 'блокировка карточки потеряна, загрузка остановлена',
        });
        continue;
      }
      let bytes: Uint8Array;
      try {
        bytes = await deps.files.read(entry.path);
      } catch {
        result.lines.push({
          supplier: supplier.name,
          path: entry.path,
          size,
          action: 'read_failed',
        });
        continue;
      }
      if (bytes.length > PORTFOLIO_MAX_FILE_BYTES) {
        result.lines.push({
          supplier: supplier.name,
          path: entry.path,
          size: bytes.length,
          action: 'too_large',
        });
        continue;
      }
      const tag = materialTag(supplier.id, sha256Of(bytes));
      const onDisk = (await deps.disk.list(folder)) ?? [];
      const present = onDisk.some((item) => item.name.includes(tag));
      if (!present) {
        await deps.disk.upload(folder, materialDiskName(baseOf(entry.path), tag), bytes);
        uploads += 1;
        result.uploaded += 1;
      }
      await writeState(deps.state, PORTFOLIO_FILE_NAMESPACE, stateKey(entry), {
        at: deps.clock.now().toISOString(),
        supplierId: supplier.id,
        outcome: present ? 'present' : 'uploaded',
      });
      linked.add(supplier.id);
      result.lines.push({
        supplier: supplier.name,
        path: entry.path,
        size: bytes.length,
        action: present ? 'present' : 'uploaded',
      });
    }
  } finally {
    for (const release of releases.values()) await release();
  }

  // Поставщики уже сделанных файлов с пустым полем: ссылка дописывается (если не записалась).
  if (options.apply) for (const supplierId of doneBefore) linked.add(supplierId);
  for (const supplierId of linked) {
    const card = await deps.suppliers.getCard(supplierId);
    if (card === null) continue;
    const link = await deps.disk.link(supplierFolderOf(card));
    if (link === null) {
      deps.log?.('portfolio_disk_no_link', {});
      continue;
    }
    if ((await writeLink(deps, supplierId, link)) === 'written') result.fieldWritten += 1;
  }
  deps.log?.('portfolio_disk_sync', {
    candidates: result.candidates,
    noSupplier: result.noSupplier,
    alreadyDone: result.alreadyDone,
    uploaded: result.uploaded,
    fieldWritten: result.fieldWritten,
  });
  return result;
}
