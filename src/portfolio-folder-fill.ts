import { z } from 'zod';
import { readState, writeState } from '@business-ai/core';
import {
  PORTFOLIO_FILE_NAMESPACE,
  PORTFOLIO_MAX_FILE_BYTES,
  PORTFOLIO_MAX_UPLOADS_PER_TICK,
  baseOf,
  fieldState,
  markSchema,
  materialDiskName,
  materialTag,
  sha256Of,
  sizeOf,
  stateKey,
  supplierFolderOf,
  writeLink,
  type PortfolioSyncDeps,
} from './portfolio-disk-sync';
import { isSecretFilePath } from './secret-file-guard';

/**
 * Отдельный режим `portfolio-disk-fill --folder=<путь от корня диска> --supplier=<id карточки>`:
 * все файлы ровно этой папки (без подпапок) - в портфолио указанной карточки. Привязка по
 * папке, а не по имени файла, и без правил отбора: это единственный путь для `zakupki` (решение
 * D6). Проход - не больше `PORTFOLIO_MAX_UPLOADS_PER_TICK` файлов; повторный запуск продолжает
 * с места остановки: сделанное помечено (путь, хэш) и опознаётся по метке в имени на Диске.
 * Файлы больше `PORTFOLIO_MAX_FILE_BYTES` не грузятся и перечисляются. Папка поставщика на Диске
 * Б24 и ссылка - те же, что у обычного прохода: ссылка пишется только в пустое поле, заполненное
 * не перезаписывается (чужой текст - и файлы не грузятся). Права папок на Диске не меняются.
 */

/** Одна строка отчёта по файлу папки. */
export interface FillLine {
  path: string;
  size: number | undefined;
  action:
    | 'upload'
    | 'uploaded'
    | 'present'
    | 'done_before'
    | 'too_large'
    | 'skipped'
    | 'excluded'
    | 'read_failed'
    | 'failed'
    | 'foreign_field';
  reason: string;
}

export interface FolderFillOptions {
  /** Путь папки от корня диска, прямые слэши. */
  folder: string;
  supplierId: string;
  apply: boolean;
  maxUploads: number;
  /** Имена файлов папки, которые не грузятся (`--exclude-file`); каждое должно быть в папке. */
  exclude?: readonly string[] | undefined;
  /** Не доверять отметке «загружен ранее»: сверить с Диском Б24 (файл там могли удалить). */
  recheck?: boolean | undefined;
}

export interface FolderFillResult {
  /** Ошибка задания (нет папки, нет карточки): ничего не сделано. */
  error?: string | undefined;
  /** Файлов в папке, пригодных к загрузке (без секретных и временных). */
  inFolder: number;
  /** Загружено за всё время: раньше, плюс в этом проходе. */
  done: number;
  /** Из них в этом проходе. */
  doneNow: number;
  remaining: number;
  /** Файлы из списка исключений (в `inFolder` не входят). */
  excluded: number;
  tooLarge: number;
  fieldWritten: number;
  /** Файлы, на которых проход сорвался (проход продолжился): путь и причина. */
  failed: Array<{ path: string; reason: string }>;
  /** Расширения, которые режим берёт (печатается в сухом прогоне). */
  extensions: string[];
  lines: FillLine[];
}

/**
 * Расширения бланков и портфолио: у списка Дарры - только `pptx`; остальные - презентации,
 * PDF и изображения. Прочее (таблицы, документы, архивы) в режим папки не берётся.
 */
export const FOLDER_FILL_EXTENSIONS: readonly string[] = [
  'pptx', 'ppt', 'pdf', 'jpg', 'jpeg', 'png', 'webp',
];

/** Блокировка второго запуска по той же карточке: пространство состояния и срок, мс. */
const LOCK_NAMESPACE = 'suppliers:portfolio-folder-fill-lock.v1';
const LOCK_TTL_MS = 30 * 60 * 1000;
const lockSchema = z.object({ at: z.string() });
/** Запуски этого процесса: защита от гонки, пока запись состояния ещё не видна. */
const runningHere = new Set<string>();

const extensionOf = (name: string): string => {
  const cut = name.lastIndexOf('.');
  return cut < 0 ? '' : name.slice(cut + 1).toLowerCase();
};

const TEMP_FILE_RE = /^~\$/u;

/** Путь папки в единый вид: прямые слэши, без краёв; `null` - путь недопустим. */
export function normalizeFolder(folder: string): string | null {
  const parts = folder
    .replaceAll('\\', '/')
    .split('/')
    .filter((part) => part !== '');
  if (parts.length === 0 || parts.some((part) => part === '..' || part === '.')) return null;
  return parts.join('/');
}

const dirOf = (path: string): string =>
  path
    .replaceAll('\\', '/')
    .split('/')
    .filter((part) => part !== '')
    .slice(0, -1)
    .join('/');

const emptyResult = (error?: string): FolderFillResult => ({
  error,
  inFolder: 0,
  done: 0,
  doneNow: 0,
  remaining: 0,
  excluded: 0,
  tooLarge: 0,
  fieldWritten: 0,
  failed: [],
  extensions: [...FOLDER_FILL_EXTENSIONS],
  lines: [],
});

/**
 * Один проход по папке. Без `apply` ничего не загружается и не пишется. С `apply` второй
 * запуск по той же карточке, пока идёт первый (срок `LOCK_TTL_MS`), отклоняется: иначе оба
 * увидели бы файл не загруженным и выложили бы дубль.
 */
export async function runPortfolioFolderFill(
  deps: PortfolioSyncDeps,
  options: FolderFillOptions,
): Promise<FolderFillResult> {
  if (!options.apply) return fillOnce(deps, options);
  const key = options.supplierId;
  const now = deps.clock.now();
  const held = await readState(deps.state, LOCK_NAMESPACE, key, lockSchema);
  const fresh = held !== null && now.getTime() - Date.parse(held.at) < LOCK_TTL_MS;
  if (runningHere.has(key) || fresh) {
    return emptyResult('по этой карточке уже идёт загрузка (повторите позже)');
  }
  runningHere.add(key);
  try {
    await writeState(deps.state, LOCK_NAMESPACE, key, { at: now.toISOString() });
    return await fillOnce(deps, options);
  } finally {
    runningHere.delete(key);
    // Блокировка снимается записью давнего времени: хранилище не умеет удалять запись.
    await writeState(deps.state, LOCK_NAMESPACE, key, { at: new Date(0).toISOString() });
  }
}

async function fillOnce(
  deps: PortfolioSyncDeps,
  options: FolderFillOptions,
): Promise<FolderFillResult> {
  const folder = normalizeFolder(options.folder);
  if (folder === null) return emptyResult('недопустимый путь папки');
  const card = await deps.suppliers.getCard(options.supplierId);
  if (card === null) return emptyResult('карточка с таким id не найдена');
  const inDir = (await deps.files.list())
    .filter((entry) => dirOf(entry.path) === folder)
    .sort((a, b) => a.path.localeCompare(b.path));
  if (inDir.length === 0) return emptyResult('в папке нет файлов (проверьте путь от корня диска)');
  // Имя из списка, которого в папке нет, - ошибка до любой загрузки (опечатка не должна
  // молча превратиться в загрузку файла, который исключали).
  // Имена сравниваются без различий регистра и формы записи Юникода (NFC): список набирали
  // вручную, а имя на диске может быть записано иначе.
  const nameKey = (name: string): string => name.normalize('NFC').toLowerCase();
  const names = (options.exclude ?? []).map((name) => name.trim()).filter((n) => n !== '');
  const exclude = new Set(names.map(nameKey));
  const present = new Set(inDir.map((entry) => nameKey(baseOf(entry.path))));
  const missing = names.filter((name) => !present.has(nameKey(name)));
  if (missing.length > 0) {
    return emptyResult(`в папке нет файлов из списка исключений: ${missing.join('; ')}`);
  }
  const result = emptyResult();
  const target = supplierFolderOf(card);
  const link = await deps.disk.link(target);
  const foreign = fieldState(card.pragmatikaPortfolio, link) === 'foreign';
  const limit = Math.min(options.maxUploads, PORTFOLIO_MAX_UPLOADS_PER_TICK);
  const onDisk = new Set((await deps.disk.list(target) ?? []).map((item) => item.name));
  let processed = 0;
  for (const entry of inDir) {
    const name = baseOf(entry.path);
    if (TEMP_FILE_RE.test(name) || isSecretFilePath(entry.path)) {
      result.lines.push({
        path: entry.path,
        size: undefined,
        action: 'skipped',
        reason: 'временный или секретный файл',
      });
      continue;
    }
    if (!FOLDER_FILL_EXTENSIONS.includes(extensionOf(name))) {
      result.lines.push({
        path: entry.path,
        size: undefined,
        action: 'skipped',
        reason: 'расширение не бланка и не портфолио',
      });
      continue;
    }
    if (exclude.has(nameKey(name))) {
      result.excluded += 1;
      result.lines.push({
        path: entry.path,
        size: undefined,
        action: 'excluded',
        reason: 'исключён по списку',
      });
      continue;
    }
    result.inFolder += 1;
    const mark = await readState(deps.state, PORTFOLIO_FILE_NAMESPACE, stateKey(entry), markSchema);
    if (mark !== null && mark.supplierId === card.id && options.recheck !== true) {
      result.done += 1;
      result.lines.push({
        path: entry.path,
        size: undefined,
        action: 'done_before',
        reason: 'загружен ранее',
      });
      continue;
    }
    const size = await sizeOf(deps.files, entry.path);
    if (size !== undefined && size > PORTFOLIO_MAX_FILE_BYTES) {
      result.tooLarge += 1;
      result.lines.push({
        path: entry.path, size,
        action: 'too_large',
        reason: 'больше 50 МБ, пропущен',
      });
      continue;
    }
    if (foreign) {
      result.lines.push({
        path: entry.path, size,
        action: 'foreign_field',
        reason: 'в поле портфолио карточки чужой текст',
      });
      continue;
    }
    if (!options.apply || processed >= limit) {
      const reason = options.apply ? 'дойдёт до следующего запуска' : 'будет загружен';
      result.lines.push({ path: entry.path, size, action: 'upload', reason });
      continue;
    }
    let bytes: Uint8Array;
    try {
      bytes = await deps.files.read(entry.path);
    } catch {
      result.lines.push({
        path: entry.path, size,
        action: 'read_failed',
        reason: 'файл не прочитан',
      });
      continue;
    }
    if (bytes.length > PORTFOLIO_MAX_FILE_BYTES) {
      result.tooLarge += 1;
      result.lines.push({
        path: entry.path,
        size: bytes.length,
        action: 'too_large',
        reason: 'больше 50 МБ, пропущен',
      });
      continue;
    }
    const tag = materialTag(card.id, sha256Of(bytes));
    const present = [...onDisk].some((diskName) => diskName.includes(tag));
    const diskName = materialDiskName(name, tag);
    try {
      if (!present) {
        await deps.disk.upload(target, diskName, bytes);
        onDisk.add(diskName);
      }
      await writeState(deps.state, PORTFOLIO_FILE_NAMESPACE, stateKey(entry), {
        at: deps.clock.now().toISOString(),
        supplierId: card.id,
        outcome: present ? 'present' : 'uploaded',
      });
    } catch (error) {
      // Сбой на одном файле не роняет проход: файл остаётся незагруженным до следующего запуска.
      const reason = error instanceof Error ? error.message.slice(0, 200) : 'сбой загрузки';
      result.failed.push({ path: entry.path, reason });
      result.lines.push({ path: entry.path, size, action: 'failed', reason });
      continue;
    }
    // С проверкой Диска «уже на Диске» не считается загрузкой и лимит не тратит.
    if (!present || options.recheck !== true) processed += 1;
    result.done += 1;
    result.doneNow += 1;
    result.lines.push({
      path: entry.path,
      size: bytes.length,
      action: present ? 'present' : 'uploaded',
      reason: present ? 'уже на Диске' : 'загружен',
    });
  }
  if (options.apply && result.done > 0 && !foreign) {
    const finalLink = await deps.disk.link(target);
    if (finalLink !== null && (await writeLink(deps, card.id, finalLink)) === 'written') {
      result.fieldWritten += 1;
    }
  }
  result.remaining = result.inFolder - result.done;
  deps.log?.('portfolio_disk_fill', {
    inFolder: result.inFolder,
    done: result.done,
    doneNow: result.doneNow,
    remaining: result.remaining,
    excluded: result.excluded,
    tooLarge: result.tooLarge,
    fieldWritten: result.fieldWritten,
    failed: result.failed.length,
  });
  return result;
}
