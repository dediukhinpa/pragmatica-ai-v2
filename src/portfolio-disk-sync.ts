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
import { supplierFolderCandidates } from './agents/prices/disk-sync-supplier';
import { nameTokens } from './agents/shared/supplier-name-index';
import { listAllSuppliers } from './agents/shared/supplier-email-index';
import type { Supplier } from './kit/domain/models';
import { normalizeSupplierCard, validateSupplierCard } from './kit/domain/supplier-card';
import type { SupplierRepository } from './kit/ports/repositories.owned';
import type { MaterialsDisk, SupplierFolder } from './portfolio-disk';
import { isSecretFilePath } from './secret-file-guard';

/**
 * Презентации и каталоги с диска К -> папка поставщика на Диске Битрикс24 -> ссылка в поле
 * «портфолио» карточки (требование владельца 18.12: портфолио и презентации сохраняются при
 * разборе диска). Перенос из ветки материалов (`mail-card-materials`): та же папка
 * `Портфолио поставщиков/<имя> (<метка>)`, та же метка по id карточки, тот же текст поля, поэтому
 * уже записанные разово карточки не дублируются.
 *
 * Поставщик файла - только надёжное сопоставление: папка пути (от глубокой к верхней, без папок
 * каталога с номером, `supplierFolderCandidates`) совпадает с названием ровно одной карточки.
 * Нет карточки или несколько - файл пропущен (карточку по папке не заводим). Поле, заполненное
 * человеком чужим текстом, не перезаписывается и файлы такой карточки не загружаются.
 * Идемпотентность: отметка по (путь, хэш) в состоянии и метка файла в имени на Диске.
 * Конкретных поставщиков и слов поставщиков в коде нет.
 */

/** Подпись ссылки в поле карточки (как у разового инструмента). */
export const PORTFOLIO_LABEL = 'Портфолио';
/** Расширения презентаций: берутся без слов в имени. */
const PRESENTATION_EXTS: ReadonlySet<string> = new Set(['pptx', 'ppt', 'key', 'odp']);
/** Расширения, которым нужно слово в имени (иначе это любой pdf). */
const WORD_EXTS: ReadonlySet<string> = new Set(['pdf']);
const NAME_WORDS_RE = /презентац|каталог|портфолио|presentation|catalog|portfolio/iu;
const PRICE_WORDS_RE = /прайс|price/iu;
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
const MIN_FOLDER_WORD_CHARS = 4;
const CONFLICT_RETRIES = 1;

const markSchema = z.object({
  at: z.string().min(1),
  supplierId: z.string().min(1),
  outcome: z.enum(['uploaded', 'present']),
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
  action: 'upload' | 'uploaded' | 'present' | 'too_large' | 'foreign_field' | 'read_failed';
}

export interface PortfolioSyncResult {
  candidates: number;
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
const baseOf = (path: string): string => path.slice(path.lastIndexOf('/') + 1);

/** Презентация или каталог по расширению и словам имени; прайс и секреты - нет. */
export function isPortfolioFile(path: string): boolean {
  if (isSecretFilePath(path)) return false;
  const name = baseOf(path);
  const ext = extensionOf(name);
  const words = NAME_WORDS_RE.test(name);
  if (PRICE_WORDS_RE.test(name) && !words) return false;
  if (PRESENTATION_EXTS.has(ext)) return true;
  return WORD_EXTS.has(ext) && words;
}

const tokensKey = (text: string): string => nameTokens(text).join(' ');

/**
 * Единственная карточка, названная папкой: точное совпадение ядра названия либо слова папки (не
 * короче 4 знаков) целиком входят в название ровно одной карточки. Иначе - `null`.
 */
export function matchSupplierByFolders(
  path: string,
  prefixes: readonly string[],
  suppliers: readonly Supplier[],
): Supplier | null {
  for (const folder of supplierFolderCandidates(path, prefixes)) {
    const key = tokensKey(folder);
    if (key === '') continue;
    const exact = suppliers.filter((item) => tokensKey(item.name) === key);
    if (exact.length === 1) return exact[0] ?? null;
    if (exact.length > 1) return null;
    const words = nameTokens(folder);
    const long = words.filter((word) => word.length >= MIN_FOLDER_WORD_CHARS);
    if (long.length === 0 || long.length !== words.length) continue;
    const part = suppliers.filter((item) => {
      const have = new Set(nameTokens(item.name));
      return words.every((word) => have.has(word));
    });
    if (part.length === 1) return part[0] ?? null;
    if (part.length > 1) return null;
  }
  return null;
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

const sha256Of = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

async function sizeOf(files: FileSource, path: string): Promise<number | undefined> {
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

function fieldState(value: string | undefined, link: string | null): FieldState {
  const text = (value ?? '').trim();
  if (text === '') return 'empty';
  // Своя запись: «Портфолио: <ссылка на папку>»; метка папки в ссылке одна и та же.
  if (link !== null && text.includes(link)) return 'ours';
  return text.startsWith(`${PORTFOLIO_LABEL}:`) ? 'ours' : 'foreign';
}

async function writeLink(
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

/** Файлы диска: кандидаты в портфолио без обращения к Диску Б24. */
async function candidatesOf(
  deps: PortfolioSyncDeps,
  suppliers: readonly Supplier[],
  result: PortfolioSyncResult,
): Promise<Array<{ entry: FileEntry; supplier: Supplier }>> {
  const prefixes = deps.prefixes ?? [];
  const found: Array<{ entry: FileEntry; supplier: Supplier }> = [];
  for (const entry of await deps.files.list()) {
    if (!isPortfolioFile(entry.path)) continue;
    result.candidates += 1;
    const supplier = matchSupplierByFolders(entry.path, prefixes, suppliers);
    if (supplier === null) {
      result.noSupplier += 1;
      continue;
    }
    const mark = await readState(
      deps.state,
      PORTFOLIO_FILE_NAMESPACE,
      stateKey(entry),
      markSchema,
    );
    if (mark !== null) {
      result.alreadyDone += 1;
      continue;
    }
    found.push({ entry, supplier });
  }
  return found;
}

const stateKey = (entry: FileEntry): string =>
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
    noSupplier: 0,
    alreadyDone: 0,
    uploaded: 0,
    fieldWritten: 0,
    lines: [],
  };
  const suppliers = await listAllSuppliers(deps.suppliers);
  const todo = await candidatesOf(deps, suppliers, result);
  const linked = new Set<string>();
  let uploads = 0;
  for (const { entry, supplier } of todo) {
    const card = await deps.suppliers.getCard(supplier.id);
    if (card === null) continue;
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
    let bytes: Uint8Array;
    try {
      bytes = await deps.files.read(entry.path);
    } catch {
      result.lines.push({ supplier: supplier.name, path: entry.path, size, action: 'read_failed' });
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
