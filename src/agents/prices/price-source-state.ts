import type { FileEntry } from '@business-ai/core';
import { baseName, readState, stateEntries, writeState } from '@business-ai/core';
import { z } from 'zod';
import type { PriceSourceState } from '../../kit/domain/models';
import { normalizeProductName } from '../../kit/domain/price-diff';
import type { PriceSourceInfo, PriceSourceStateUpdate } from '../../kit/ports/repositories.owned';
import { IMPORT_META_NAMESPACE, type PricesDeps } from './deps';
import { importMetaSchema } from './price-state';

/**
 * Признак «файла прайса нет на диске» у строк (решение владельца 19.12, D9). Проход считает его
 * после УСПЕШНОГО чтения диска и записывает в `price_items.source_state`; цена пометку получает
 * от кода (`priceDateNotes`), диск при запросе цены не читается.
 *
 * Состояния источника: на месте (признак снят), перенесён (путь обновил `relocateRenamedSources`
 * по хэшу), в архиве, удалён, не разобран. «Удалён» ставится, только если файла нет ни по
 * записанному пути, ни по хэшу, ни под другим именем; есть кандидат, но сверки не было - строки
 * не помечаются, пара идёт в журнал прохода. Правило общее: ни названий папок, товаров и
 * поставщиков, ни списков слов в коде нет.
 */

/** Пространство состояния прохода и ключ журнала сверки источников. */
const JOURNAL_NAMESPACE = 'prices:disk-sync';
const JOURNAL_KEY = 'source-state';
/** Ключ журнала кандидатов в «удалён»: пары (поставщик, путь), которых не было в прошлом проходе. */
const CANDIDATES_KEY = 'source-deleted-candidates';
/** Сколько записей «не разобран» хранится в журнале. */
const JOURNAL_MAX_ROWS = 300;
/** Папка архива: имя каталога начинается с этого слова («Архив», «Архив НЕ БРАТЬ», «archive»). */
const ARCHIVE_FOLDER_PATTERN = /^(архив|archive)/iu;
/** Корень пропал или обмелел: в корне осталось меньше этой доли файлов прошлого прохода. */
const ROOT_SHRINK_RATIO = 0.5;
/** Слово имени значимо, если оно встречается меньше чем в этой доле имён файлов диска. */
const GENERIC_WORD_RATIO = 0.01;
/** Не короче этого слова имени в сверке (короче - служебные «от», «для»). */
const WORD_MIN_CHARS = 3;
/** Слова имени сравниваются по основе: окончания и падежи не мешают. */
const WORD_STEM_CHARS = 5;
/** Общих позиций (название или артикул), с которых файл считается тем же прайсом. */
const MIN_SHARED_PRODUCTS = 1;
/** Страница и предел обхода происхождения импортов (как в истории файлов поставщика). */
const META_PAGE = 200;
const META_MAX_PAGES = 50;
const SHA256_PATTERN = /^[0-9a-f]{64}$/u;
const SEGMENT_SEPARATOR = '/';

/** Почему источник «не разобран»: файл, возможно, переименован, но сверки не было. */
export type UnresolvedReason = 'hash_elsewhere' | 'same_name' | 'similar_name' | 'similar_products';

/** Решение по одному источнику. */
export type SourceVerdict =
  | { kind: 'present' }
  | { kind: 'archived'; by: 'path' | 'hash' | 'name'; found: string }
  | { kind: 'deleted' }
  | { kind: 'unresolved'; reason: UnresolvedReason; candidate: string }
  | { kind: 'skipped'; reason: 'root_unavailable' | 'not_confirmed' | 'first_pass' };

/** Запись «не разобран» для журнала и таблицы проверки. */
export interface UnresolvedSource {
  file: string;
  supplierId: string;
  reason: UnresolvedReason;
  candidate: string;
}

/** Итог прохода сверки источников. */
export interface SourceStateResult {
  /** `false` - диск пуст или не читался: ничего не менялось. */
  checked: boolean;
  present: number;
  archived: number;
  deleted: number;
  unresolved: number;
  skipped: number;
  /** Строк, у которых признак изменился. */
  rowsChanged: number;
  verdicts: Array<{ source: PriceSourceInfo; verdict: SourceVerdict }>;
}

const EMPTY_RESULT: SourceStateResult = {
  checked: false,
  present: 0,
  archived: 0,
  deleted: 0,
  unresolved: 0,
  skipped: 0,
  rowsChanged: 0,
  verdicts: [],
};

/** Первый сегмент пути: корень диска (`produkciya`, `sait`, ...). */
export function rootOf(path: string): string {
  return path.split(SEGMENT_SEPARATOR)[0] ?? '';
}

/** Папка файла: путь без имени. */
function folderOf(path: string): string {
  const at = path.lastIndexOf(SEGMENT_SEPARATOR);
  return at < 0 ? '' : path.slice(0, at);
}

/** Файл лежит в папке архива (проверяются только папки, не имя файла). */
export function isArchivePath(path: string): boolean {
  return path
    .split(SEGMENT_SEPARATOR)
    .slice(0, -1)
    .some((segment) => ARCHIVE_FOLDER_PATTERN.test(segment.trim()));
}

/** Имя файла без расширения, нижний регистр. */
function stemOfName(path: string): string {
  const name = baseName(path).toLowerCase().normalize('NFKC');
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(0, dot) : name;
}

/** Слова имени: буквы, не короче порога, без цифр (даты и номера версий - не смысл). */
function wordsOfName(path: string): string[] {
  return stemOfName(path)
    .replaceAll('ё', 'е')
    .split(/[^\p{L}\p{N}]+/u)
    .filter((word) => word.length >= WORD_MIN_CHARS && !/\d/u.test(word))
    .map((word) => word.slice(0, WORD_STEM_CHARS));
}

/** Ключ позиции для сверки: артикул, иначе нормализованное название. */
function productKeyOf(item: { productName: string; sku?: string | undefined }): string {
  const sku = (item.sku ?? '').trim().toLowerCase();
  return sku === '' ? `n:${normalizeProductName(item.productName)}` : `s:${sku}`;
}

/** Данные диска, общие для всех источников прохода. */
interface DiskIndex {
  byPath: ReadonlyMap<string, FileEntry>;
  byHash: ReadonlyMap<string, readonly string[]>;
  byName: ReadonlyMap<string, readonly string[]>;
  byFolder: ReadonlyMap<string, readonly string[]>;
  /** Основы слов имён, встречающиеся слишком во многих файлах (служебные для прайсов). */
  genericWords: ReadonlySet<string>;
}

function pushTo(map: Map<string, string[]>, key: string, value: string): void {
  map.set(key, [...(map.get(key) ?? []), value]);
}

/** Индексы текущего списка файлов. */
export function indexDisk(current: readonly FileEntry[]): DiskIndex {
  const byPath = new Map<string, FileEntry>();
  const byHash = new Map<string, string[]>();
  const byName = new Map<string, string[]>();
  const byFolder = new Map<string, string[]>();
  const wordFiles = new Map<string, number>();
  for (const entry of current) {
    byPath.set(entry.path, entry);
    pushTo(byHash, entry.hash, entry.path);
    pushTo(byName, baseName(entry.path).toLowerCase().normalize('NFKC'), entry.path);
    pushTo(byFolder, folderOf(entry.path), entry.path);
    for (const word of new Set(wordsOfName(entry.path))) {
      wordFiles.set(word, (wordFiles.get(word) ?? 0) + 1);
    }
  }
  const limit = Math.max(1, current.length * GENERIC_WORD_RATIO);
  const genericWords = new Set(
    [...wordFiles].filter(([, files]) => files > limit).map(([word]) => word),
  );
  return { byPath, byHash, byName, byFolder, genericWords };
}

/** Что нужно сверке одного источника кроме диска. */
export interface JudgeContext {
  disk: DiskIndex;
  /** Хэши файла: из ключа импорта строк и из происхождения импортов (`prices:import-meta`). */
  hashesOf: (source: PriceSourceInfo) => readonly string[];
  /** Пути на диске, записанные источниками этой же карточки (кроме самого источника). */
  siblingsOf: (source: PriceSourceInfo) => readonly string[];
  /** Позиции файла из базы (для сверки «под другим именем»). */
  productsOf: (path: string) => Promise<ReadonlyArray<{ productName: string; sku?: string }>>;
  /** Файл записан у какой-либо карточки (для него в базе есть позиции). */
  isRecorded: (path: string) => boolean;
}

/** Разделить пути на лежащие вне архива и в архиве. */
function splitArchive(paths: readonly string[]): { live: string[]; archived: string[] } {
  return {
    live: paths.filter((path) => !isArchivePath(path)),
    archived: paths.filter((path) => isArchivePath(path)),
  };
}

/**
 * Решение по источнику, чьего корня диск не потерял. Порядок: путь на месте; тот же хэш; то же
 * имя; похожий файл в той же папке или у той же карточки (общие значимые слова имени или
 * общие позиции); иначе файла нет нигде. Файл вне архива сильнее файла в архиве.
 */
export async function judgeSource(
  source: PriceSourceInfo,
  context: JudgeContext,
): Promise<SourceVerdict> {
  const { disk } = context;
  const own = source.sourceFile;
  if (disk.byPath.has(own)) {
    return isArchivePath(own) ? { kind: 'archived', by: 'path', found: own } : { kind: 'present' };
  }
  const byHash = splitArchive(
    context.hashesOf(source).flatMap((hash) => disk.byHash.get(hash) ?? []),
  );
  const [liveHash] = byHash.live;
  if (liveHash !== undefined) {
    return { kind: 'unresolved', reason: 'hash_elsewhere', candidate: liveHash };
  }
  const byName = splitArchive(
    (disk.byName.get(baseName(own).toLowerCase().normalize('NFKC')) ?? []).filter(
      (path) => path !== own,
    ),
  );
  const [liveName] = byName.live;
  if (liveName !== undefined) {
    return { kind: 'unresolved', reason: 'same_name', candidate: liveName };
  }
  const [archivedHash] = byHash.archived;
  if (archivedHash !== undefined) return { kind: 'archived', by: 'hash', found: archivedHash };
  const [archivedName] = byName.archived;
  if (archivedName !== undefined) return { kind: 'archived', by: 'name', found: archivedName };
  const similar = await similarFile(source, context);
  return similar === undefined ? { kind: 'deleted' } : { kind: 'unresolved', ...similar };
}

/** Похожий файл в той же папке или у той же карточки; `undefined` - похожих нет. */
async function similarFile(
  source: PriceSourceInfo,
  context: JudgeContext,
): Promise<{ reason: UnresolvedReason; candidate: string } | undefined> {
  const { disk } = context;
  const own = source.sourceFile;
  const candidates = [
    ...new Set([...(disk.byFolder.get(folderOf(own)) ?? []), ...context.siblingsOf(source)]),
  ].filter((path) => path !== own && disk.byPath.has(path));
  const words = new Set(wordsOfName(own).filter((word) => !disk.genericWords.has(word)));
  // Лучший кандидат по именам: больше общих слов, при равенстве - то же расширение (прайс к
  // прайсу, а не к презентации), затем путь по алфавиту: журнал не прыгает между проходами.
  const extension = (path: string): string => path.slice(path.lastIndexOf('.')).toLowerCase();
  const shared = (path: string): number =>
    new Set(wordsOfName(path).filter((word) => words.has(word))).size;
  const [byWords] = candidates
    .filter((path) => shared(path) > 0)
    .sort(
      (a, b) =>
        shared(b) - shared(a) ||
        Number(extension(b) === extension(own)) - Number(extension(a) === extension(own)) ||
        a.localeCompare(b),
    );
  if (byWords !== undefined) return { reason: 'similar_name', candidate: byWords };
  const recorded = candidates.filter((path) => context.isRecorded(path));
  if (recorded.length === 0) return undefined;
  const mine = new Set((await context.productsOf(own)).map(productKeyOf));
  if (mine.size === 0) return undefined;
  for (const path of recorded) {
    const theirs = await context.productsOf(path);
    const shared = theirs.filter((item) => mine.has(productKeyOf(item))).length;
    if (shared >= MIN_SHARED_PRODUCTS) return { reason: 'similar_products', candidate: path };
  }
  return undefined;
}

/**
 * Корни диска, которым можно верить: есть в списке и не обмелели относительно прошлого прохода.
 * Корень, который был и пропал или потерял больше половины файлов, - сбой диска, а не удаление.
 */
export function healthyRoots(
  current: readonly FileEntry[],
  known: readonly FileEntry[],
): { healthy: Set<string>; all: Set<string> } {
  const now = new Map<string, number>();
  const before = new Map<string, number>();
  for (const entry of current) now.set(rootOf(entry.path), (now.get(rootOf(entry.path)) ?? 0) + 1);
  for (const entry of known) {
    before.set(rootOf(entry.path), (before.get(rootOf(entry.path)) ?? 0) + 1);
  }
  const all = new Set([...now.keys(), ...before.keys()]);
  const healthy = new Set(
    [...all].filter((root) => {
      const present = now.get(root) ?? 0;
      return present > 0 && present >= (before.get(root) ?? 0) * ROOT_SHRINK_RATIO;
    }),
  );
  return { healthy, all };
}

/** Один импорт файла с диска из `prices:import-meta`: поставщик, sha256 файла и путь. */
export interface DiskImportMeta {
  supplierId: string;
  fileHash: string;
  fileName: string;
}

/** Импорты файлов с диска по происхождению импортов (ключ `<карта>:<sha>`, `<карта>` - поставщик). */
export async function loadDiskImportMetas(deps: PricesDeps): Promise<DiskImportMeta[]> {
  const found: DiskImportMeta[] = [];
  if (deps.state === undefined) return found;
  const entries = stateEntries(deps.state, IMPORT_META_NAMESPACE, {
    pageSize: META_PAGE,
    maxPages: META_MAX_PAGES,
  });
  for await (const entry of entries) {
    const meta = importMetaSchema.safeParse(entry.value);
    if (!meta.success || meta.data.source !== 'disk' || meta.data.fileName === undefined) continue;
    const cut = entry.key.lastIndexOf(':');
    const fileHash = entry.key.slice(cut + 1);
    if (!SHA256_PATTERN.test(fileHash)) continue;
    found.push({
      supplierId: entry.key.slice(0, cut),
      fileHash,
      fileName: meta.data.fileName,
    });
  }
  return found;
}

/** Хэши файлов по путям из происхождения импортов. */
export async function loadMetaHashes(deps: PricesDeps): Promise<Map<string, Set<string>>> {
  const found = new Map<string, Set<string>>();
  for (const meta of await loadDiskImportMetas(deps)) {
    const set = found.get(meta.fileName) ?? new Set<string>();
    set.add(meta.fileHash);
    found.set(meta.fileName, set);
  }
  return found;
}

const candidatesSchema = z.object({ pairs: z.array(z.string()) });

/** Нужное состояние строк по решению; `undefined` - решение не меняет признак. */
function targetState(verdict: SourceVerdict): PriceSourceState | null | undefined {
  switch (verdict.kind) {
    case 'present':
    case 'unresolved':
      // Файл на месте или судьба неясна: не утверждаем, что файла нет.
      return null;
    case 'archived':
      return 'archived';
    case 'deleted':
      return 'deleted';
    case 'skipped':
      return undefined;
  }
}

/** Запись журнала: что не разобрано, чтобы человек посмотрел пары. */
function journalOf(
  result: SourceStateResult,
  at: string,
): { at: string; counts: Record<string, number>; unresolved: UnresolvedSource[] } {
  const unresolved = result.verdicts.flatMap(({ source, verdict }) =>
    verdict.kind === 'unresolved'
      ? [
          {
            file: source.sourceFile,
            supplierId: source.supplierId,
            reason: verdict.reason,
            candidate: verdict.candidate,
          },
        ]
      : [],
  );
  return {
    at,
    counts: {
      present: result.present,
      archived: result.archived,
      deleted: result.deleted,
      unresolved: result.unresolved,
      skipped: result.skipped,
      rowsChanged: result.rowsChanged,
    },
    unresolved: unresolved.slice(0, JOURNAL_MAX_ROWS),
  };
}

/** Ключ пары (поставщик, путь) для журнала кандидатов. */
const pairKey = (source: PriceSourceInfo): string =>
  JSON.stringify([source.supplierId, source.sourceFile]);

/**
 * Пути, которых нет на диске наверняка: источник сам отвечает, что файл не просто «не виден».
 * Файл в каталоге, который не удалось прочитать, и файл, который только что пересохранён
 * (ещё не «стабилен»), в списке `list()` отсутствуют, но и удалёнными не считаются: это
 * различает `changesSince` (запись `removed` только у пути, которого нет ни среди стабильных,
 * ни среди ещё меняющихся, ни под нечитаемым каталогом).
 */
async function confirmedAbsent(deps: PricesDeps, paths: readonly string[]): Promise<Set<string>> {
  if (paths.length === 0) return new Set();
  const asKnown: FileEntry[] = paths.map((path) => ({ path, mtimeMs: 0, hash: '' }));
  const changes = await deps.files.changesSince(asKnown);
  return new Set(changes.flatMap((change) => (change.kind === 'removed' ? [change.entry.path] : [])));
}

/** Кандидаты прошлого прохода (пары, у которых «удалён» уже выходил один раз подряд). */
async function loadCandidates(deps: PricesDeps): Promise<Set<string>> {
  if (deps.state === undefined) return new Set();
  const stored = await readState(deps.state, JOURNAL_NAMESPACE, CANDIDATES_KEY, candidatesSchema);
  return new Set(stored?.pairs ?? []);
}

/**
 * Сверить источники строк прайса с диском и записать признак. Ничего не меняет, если список
 * файлов пуст (сбой сетевой папки), если корень источника пропал или обмелел, и для источников
 * не с диска (почта, чат, ручная запись: корень пути не из корней диска).
 *
 * @param deps зависимости агента прайсов
 * @param current список файлов диска, прочитанный в этом проходе
 * @param known список прошлого прохода (для проверки, что корни не обмелели)
 * @param apply `false` - только решения, без записи (проверка на боевых данных)
 */
export async function refreshPriceSourceStates(
  deps: PricesDeps,
  current: readonly FileEntry[],
  known: readonly FileEntry[],
  apply = true,
): Promise<SourceStateResult> {
  if (current.length === 0) return EMPTY_RESULT;
  const { healthy, all } = healthyRoots(current, known);
  const sources = (await deps.prices.listPriceSources()).filter((source) =>
    all.has(rootOf(source.sourceFile)),
  );
  const disk = indexDisk(current);
  const metaHashes = await loadMetaHashes(deps);
  const bySupplier = new Map<string, string[]>();
  for (const source of sources) pushTo(bySupplier, source.supplierId, source.sourceFile);
  const recorded = new Set(sources.map((source) => source.sourceFile));
  const productCache = new Map<string, Promise<Array<{ productName: string; sku?: string }>>>();
  const context: JudgeContext = {
    disk,
    hashesOf: (source) => [
      ...new Set([
        ...(source.fileHash === undefined ? [] : [source.fileHash]),
        ...(metaHashes.get(source.sourceFile) ?? []),
      ]),
    ],
    siblingsOf: (source) => bySupplier.get(source.supplierId) ?? [],
    productsOf: (path) => {
      const cached = productCache.get(path) ?? deps.prices.listSourceProducts(path);
      productCache.set(path, cached);
      return cached;
    },
    isRecorded: (path) => recorded.has(path),
  };
  const result: SourceStateResult = { ...EMPTY_RESULT, checked: true, verdicts: [] };
  const updates: PriceSourceStateUpdate[] = [];
  // Источник судится, только если диск подтвердил отсутствие файла: нечитаемый каталог и файл,
  // который ещё сохраняется, не «пропали» (D9: недоступность части диска не помечает).
  const absent = await confirmedAbsent(
    deps,
    sources.filter((source) => !disk.byPath.has(source.sourceFile)).map((s) => s.sourceFile),
  );
  const previous = await loadCandidates(deps);
  const candidates = new Set<string>();
  for (const source of sources.sort((a, b) => a.sourceFile.localeCompare(b.sourceFile))) {
    let verdict: SourceVerdict;
    if (!healthy.has(rootOf(source.sourceFile))) {
      verdict = { kind: 'skipped', reason: 'root_unavailable' };
    } else if (!disk.byPath.has(source.sourceFile) && !absent.has(source.sourceFile)) {
      verdict = { kind: 'skipped', reason: 'not_confirmed' };
    } else {
      verdict = await judgeSource(source, context);
    }
    if (verdict.kind === 'deleted') {
      // «Удалён» - только если файла нет и в прошлом проходе: первый раз это кандидат.
      candidates.add(pairKey(source));
      if (!previous.has(pairKey(source))) verdict = { kind: 'skipped', reason: 'first_pass' };
    }
    result.verdicts.push({ source, verdict });
    result[verdict.kind] += 1;
    const wanted = targetState(verdict);
    if (wanted !== undefined && (source.state ?? null) !== wanted) {
      updates.push({
        supplierId: source.supplierId,
        sourceFile: source.sourceFile,
        state: wanted,
      });
    }
  }
  if (!apply) return result;
  if (deps.state !== undefined) {
    await writeState(deps.state, JOURNAL_NAMESPACE, CANDIDATES_KEY, { pairs: [...candidates] });
  }
  result.rowsChanged = await deps.prices.setSourceStates(updates);
  deps.log?.('price_source_state', {
    deleted: result.deleted,
    archived: result.archived,
    unresolved: result.unresolved,
    skipped: result.skipped,
    rows: result.rowsChanged,
  });
  if (deps.state !== undefined) {
    await writeState(
      deps.state,
      JOURNAL_NAMESPACE,
      JOURNAL_KEY,
      journalOf(result, deps.clock.now().toISOString()),
    );
  }
  return result;
}
