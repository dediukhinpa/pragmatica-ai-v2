import { createHash, randomBytes } from 'node:crypto';
import { isDomainError } from '@business-ai/core';
import type { ChatFile, Clock, FileSource } from '@business-ai/core';
import { isSecretFilePath, isServiceFilePath } from './secret-file-guard';
import { isClosedForSupplierSearch } from './supplier-search-closed';

/**
 * Файл с диска К по кнопке или по просьбе «пришли этот файл» (решение владельца D8, .79).
 *
 * Своих адресов скачивания нет: файл уходит в чат самим ботом, как вложение. Связь
 * «идентификатор -> путь» лежит в таблице `disk_file_links` (миграция 031), которую не чистят ни
 * «Новый диалог», ни чистка состояния платформы (`workflow_state`), ни перезапуск; срока давности
 * у кнопки нет. Права проверяются на МОМЕНТ нажатия: тот же сотрудник, тот же чат, статус
 * сотрудника в Битрикс24 запрашивается заново (кэш каталога платформы живёт до 5 минут).
 */

/** Префикс кнопки файла: `dfile:<идентификатор>`. */
export const DISK_FILE_PREFIX = 'dfile';
/** Единственная корневая папка диска, чьи файлы отдаются (остальные - путь без кнопки). */
export const DISK_FILE_ROOT = 'produkciya';
/** Сколько кнопок-файлов под одним ответом. */
export const DISK_FILE_MAX_BUTTONS = 5;
/** Длина идентификатора в байтах (в кнопке 2 hex-знака на байт). */
const LINK_ID_BYTES = 8;
/** Повтор нажатия в этом окне не шлёт файл второй раз. */
export const DISK_FILE_REPEAT_WINDOW_MS = 30_000;
/** Сколько ждём перечня диска при поиске по хэшу (затем «диск недоступен»). */
export const DISK_FILE_LIST_TIMEOUT_MS = 30_000;
/** Предел ожидания свежей проверки сотрудника в Битрикс24: нет ответа - отказ. */
export const DISK_FILE_EMPLOYEE_TIMEOUT_MS = 10_000;
/** Файл не больше этого читается в память и сверяется по sha256; больше - потоком с диска. */
export const DISK_FILE_INLINE_MAX_BYTES = 16 * 1024 * 1024;
/** Предел размера вложения чата портала (платформа: 100 МБ). */
export const DISK_FILE_SEND_MAX_BYTES = 100 * 1024 * 1024;
/** Сколько записей о нажатиях помнит память для защиты от повтора. */
const REPEAT_MEMORY_MAX = 500;

/** Запись о файле, показанном сотруднику. Путь - от корня диска, прямые слэши. */
export interface DiskFileLink {
  id: string;
  threadId: string;
  userId: string;
  path: string;
  /** Хэш sha256 содержимого на момент показа. */
  sha256: string;
  /** Время изменения файла на момент показа, мс. */
  mtimeMs: number;
  createdAt: Date;
}

/** Строка журнала выдачи: кто, какой файл, когда; без содержимого. */
export interface DiskFileDelivery {
  linkId: string;
  userId: string;
  threadId: string;
  path: string;
  outcome: string;
  at: Date;
}

/** Постоянное хранилище связей и журнала выдачи. */
export interface DiskFileLinkStore {
  /** Сохранить связь; та же (чат, сотрудник, путь, хэш) возвращает прежнюю запись. */
  save(link: DiskFileLink): Promise<DiskFileLink>;
  find(id: string): Promise<DiskFileLink | null>;
  recordDelivery(entry: DiskFileDelivery): Promise<void>;
}

/**
 * Статус сотрудника в Битрикс24 на момент вопроса. `unknown` - портал не ответил;
 * `no_active_flag` - запись есть, но признака `ACTIVE` в ней нет (не увольнение: отдельный код).
 */
export type EmployeeStatus = 'active' | 'inactive' | 'unknown' | 'no_active_flag';

/** Свежая проверка сотрудника (мимо кэша каталога платформы). */
export interface EmployeeStatusCheck {
  statusOf(userId: string): Promise<EmployeeStatus>;
}

/** Зависимости выдачи файлов. */
export interface DiskFileSendDeps {
  store: DiskFileLinkStore;
  files: FileSource;
  clock: Clock;
  /** Часовой пояс бизнеса для даты изменения файла. */
  timezone: string;
  /** Буква диска в тексте (`K:`). */
  label: string;
  /** Свежая проверка сотрудника; нет проверки - файл не отправляется (отказ). */
  employees?: EmployeeStatusCheck | undefined;
  /** Кнопки под ответом (платформа должна уметь их показывать, см. отчёт .79). */
  buttonsEnabled?: boolean | undefined;
  /** Предел ожидания проверки сотрудника; по умолчанию `DISK_FILE_EMPLOYEE_TIMEOUT_MS`. */
  employeeTimeoutMs?: number | undefined;
  /** Предел ожидания перечня диска при поиске по хэшу; по умолчанию `DISK_FILE_LIST_TIMEOUT_MS`. */
  listTimeoutMs?: number | undefined;
  log?: ((event: string, fields?: Record<string, string | number | boolean>) => void) | undefined;
}

/** Итог выдачи: код для аудита, текст сотруднику и признак отправки. */
export interface DiskFileOutcome {
  code: string;
  text: string;
  sent: boolean;
}

/** Путь для сотрудника: диск и путь от корня диска. */
export function shownDiskPath(label: string, path: string): string {
  return `${label}/${path}`;
}

/** Имя файла (последняя часть пути). */
export function diskFileName(path: string): string {
  return path.split('/').at(-1) ?? path;
}

/** Временные файлы Office (`~$...`) не показываются и не отдаются. */
function isTempName(name: string): boolean {
  return name.startsWith('~$');
}

/**
 * Файл можно отдавать: путь относительный, без `..`, `.`, пустых частей и обратных слэшей,
 * первая папка - `produkciya`, без секретов в имени и пути, не временный. Проверка повторяется
 * при каждом нажатии: запись в базе ей не доверяется.
 */
export function isDeliverablePath(path: string): boolean {
  if (path === '' || path.includes('\0') || path.includes('\\') || path.startsWith('/')) {
    return false;
  }
  const parts = path.split('/');
  if (parts.some((part) => part === '' || part === '.' || part === '..')) return false;
  if (parts.length < 2 || parts[0] !== DISK_FILE_ROOT) return false;
  if (isTempName(diskFileName(path)) || isSecretFilePath(path)) return false;
  // R20 (.82): служебные файлы (журналы, Thumbs.db, ярлыки) ни кнопкой, ни просьбой.
  if (isServiceFilePath(path)) return false;
  // D10: закрытое для «Поиска поставщика» (договоры, реестры, отчётность) не отправляется ни
  // кнопкой, ни просьбой, даже если связь выдана раньше или поддельна: проверка здесь одна.
  if (isClosedForSupplierSearch(path)) return false;
  return true;
}

/** Год 20xx в имени файла: «2027_презентация», «Портобелло 2026». */
const NAME_YEAR = /(?<!\d)(20\d{2})(?!\d)/gu;

/** Самый поздний год в имени файла; нет года - 0. */
function newestYearOf(path: string): number {
  const years = [...diskFileName(path).matchAll(NAME_YEAR)].map((match) => Number(match[1]));
  return years.length === 0 ? 0 : Math.max(...years);
}

/** Копия и номер копии в имени: «(1)», «- копия», «copy». */
const COPY_MARK = /\(\d+\)|(?<!\p{L})(?:копия|copy)(?!\p{L})/giu;

/**
 * Ключ версий одного документа: папка и имя без расширения, дат, чисел, пометок копии и
 * знаков. «Прайс_25.09.2026» и «Прайс_12.10.2027» в одной папке - версии одного документа;
 * «Прайс на связки» и «Каталог» - разные документы, даже если лежат рядом.
 */
function versionKey(path: string): string {
  const name = diskFileName(path).replace(/\.[^./]{1,8}$/u, '');
  const words = name
    .toLowerCase()
    .replace(COPY_MARK, ' ')
    .replace(/[^\p{L}]+/gu, ' ')
    .trim();
  return `${path.split('/').slice(0, -1).join('/')}|${words}`;
}

/**
 * Порядок файлов для кнопок (R20, S10, D35): сначала файлы в порядке результата, но из версий
 * одного документа (см. `versionKey`) - только новейшая, остальные версии идут после. Новейшая
 * определяется по дате файла; год в имени решает только при равной дате или без неё. Разные
 * документы одной папки не отсекаются: нашёл поиск - получит кнопку. Состав файлов не меняется,
 * только порядок.
 */
export function orderForButtons(
  paths: readonly string[],
  mtimeOf: (path: string) => number,
): string[] {
  const groups = new Map<string, string[]>();
  for (const path of paths) {
    const key = versionKey(path);
    groups.set(key, [...(groups.get(key) ?? []), path]);
  }
  const newest = (list: readonly string[]): string =>
    [...list].sort(
      (a, b) =>
        mtimeOf(b) - mtimeOf(a) ||
        newestYearOf(b) - newestYearOf(a) ||
        paths.indexOf(a) - paths.indexOf(b),
    )[0] ?? '';
  const leaders = new Set(
    [...groups.values()].map((list) => newest(list)),
  );
  return [
    ...paths.filter((path) => leaders.has(path)),
    ...paths.filter((path) => !leaders.has(path)),
  ];
}

/** Идентификатор кнопки по идентификатору связи. */
export function diskFileButtonId(linkId: string): string {
  return `${DISK_FILE_PREFIX}:${linkId}`;
}

/** Идентификатор связи из id кнопки; null - не наша кнопка или неверный вид. */
export function parseDiskFileButton(buttonId: string): string | null {
  if (!buttonId.startsWith(`${DISK_FILE_PREFIX}:`)) return null;
  const id = buttonId.slice(DISK_FILE_PREFIX.length + 1);
  return /^[0-9a-f]{16}$/u.test(id) ? id : null;
}

/** Новый идентификатор связи. */
export function newDiskFileLinkId(): string {
  return randomBytes(LINK_ID_BYTES).toString('hex');
}

/** Файл показанного ответа: идентификатор и подпись кнопки. */
export interface IssuedDiskFile {
  path: string;
  id: string;
  name: string;
}

/**
 * Выдать идентификаторы найденным файлам (по порядку, не больше `DISK_FILE_MAX_BUTTONS`).
 * Без идентификатора остаются: другие корни, секреты, временные, файл пропал, сотрудник не
 * определён по треду, сбой базы. Сбой не ломает ответ: путь текстом остаётся.
 */
export async function issueDiskFileLinks(
  deps: DiskFileSendDeps,
  threadId: string,
  userId: string | null,
  paths: readonly string[],
): Promise<IssuedDiskFile[]> {
  if (userId === null || userId === '') return [];
  const issued: IssuedDiskFile[] = [];
  for (const path of paths) {
    if (issued.length >= DISK_FILE_MAX_BUTTONS) break;
    if (!isDeliverablePath(path)) continue;
    try {
      const entry = await deps.files.stat(path);
      if (entry === null) continue;
      const saved = await deps.store.save({
        id: newDiskFileLinkId(),
        threadId,
        userId,
        path,
        sha256: entry.hash,
        mtimeMs: entry.mtimeMs,
        createdAt: deps.clock.now(),
      });
      issued.push({ path, id: saved.id, name: diskFileName(path) });
    } catch {
      deps.log?.('disk_file_issue_failed', {});
    }
  }
  return issued;
}

/** Тип вложения по расширению; неизвестное - двоичный поток. */
const MIME_BY_EXTENSION: Readonly<Record<string, string>> = {
  pdf: 'application/pdf',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  xls: 'application/vnd.ms-excel',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  doc: 'application/msword',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  ppt: 'application/vnd.ms-powerpoint',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  zip: 'application/zip',
  txt: 'text/plain',
};
const DEFAULT_MIME = 'application/octet-stream';

function mimeOf(name: string): string {
  const dot = name.lastIndexOf('.');
  const extension = dot < 0 ? '' : name.slice(dot + 1).toLowerCase();
  return MIME_BY_EXTENSION[extension] ?? DEFAULT_MIME;
}

/** Дата изменения файла для сотрудника: ДД.ММ.ГГГГ в поясе бизнеса. */
function dateText(mtimeMs: number, timezone: string): string {
  return new Intl.DateTimeFormat('ru-RU', {
    timeZone: timezone,
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
  }).format(new Date(mtimeMs));
}

/** Тексты отказов. */
export const DISK_FILE_TEXTS = {
  unknown: 'Эта кнопка не найдена. Попросите найти файл заново.',
  foreign: 'Эту кнопку можно использовать только тому, кому и в том чате, где она показана.',
  denied: 'У вас нет доступа к этому действию.',
  inactive: 'Доступ закрыт: ваша учётная запись в Битрикс24 не активна.',
  unavailableRights:
    'Не удалось проверить права доступа (Битрикс24 не ответил). Файл не отправлен, ' +
    'повторите нажатие чуть позже.',
  repeat: 'Этот файл уже отправляется или был только что отправлен выше.',
  notNow: 'Этот файл нельзя отправить из чата.',
  updating: 'Файл сейчас обновляется, попробуйте через несколько минут.',
} as const;

const refusal = (code: string, text: string): DiskFileOutcome => ({ code, text, sent: false });

/** Что известно о нажатии. */
export interface DiskFilePress {
  linkId: string;
  userId: string;
  threadId: string;
}

/** Как отправить файл в тот же чат; `dispose` вызывается в `finally` и при сбое. */
export type DiskFileSender = (file: ChatFile) => Promise<void>;

/** Когда последний раз выдавали связь: защита от двойного нажатия в одном процессе. */
const recent = new Map<string, number>();
const inflight = new Set<string>();

/** Сбросить память о нажатиях (для тестов). */
export function resetDiskFileRepeatMemory(): void {
  recent.clear();
  inflight.clear();
}

function repeatKey(press: DiskFilePress): string {
  return `${press.threadId}|${press.userId}|${press.linkId}`;
}

function rememberSent(key: string, now: number): void {
  recent.delete(key);
  recent.set(key, now);
  if (recent.size > REPEAT_MEMORY_MAX) {
    const oldest = recent.keys().next();
    if (oldest.done !== true) recent.delete(oldest.value);
  }
}

/** Файл найден по хэшу после переименования: самый похожий по имени, затем короткий путь. */
function pickRenamed(paths: readonly string[], originalName: string): string | undefined {
  return [...paths].sort(
    (a, b) =>
      Number(diskFileName(b) === originalName) - Number(diskFileName(a) === originalName) ||
      a.length - b.length ||
      a.localeCompare(b),
  )[0];
}

/** Перечень диска с пределом ожидания; null - диск не ответил. */
async function listWithTimeout(
  files: FileSource,
  timeoutMs: number,
): Promise<Awaited<ReturnType<FileSource['list']>> | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), timeoutMs);
  });
  try {
    return await Promise.race([files.list().catch(() => null), timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** Где теперь файл: тот же путь или (после переименования) путь с тем же хэшем. */
type Located =
  | { kind: 'found'; path: string; hash: string; mtimeMs: number; moved: boolean }
  | { kind: 'gone' }
  | { kind: 'updating' }
  | { kind: 'unavailable' }
  | { kind: 'refused' };

async function locate(deps: DiskFileSendDeps, link: DiskFileLink): Promise<Located> {
  try {
    const entry = await deps.files.stat(link.path);
    if (entry !== null) {
      const { hash, mtimeMs } = entry;
      return { kind: 'found', path: link.path, hash, mtimeMs, moved: false };
    }
  } catch (error) {
    if (isDomainError(error) && error.code === 'access_denied') return { kind: 'refused' };
    if (!(isDomainError(error) && error.code === 'not_found')) return { kind: 'unavailable' };
  }
  // Переименован или перенесён: ищем по хэшу среди уже посчитанных (перечень диска делит обход).
  const timeoutMs = deps.listTimeoutMs ?? DISK_FILE_LIST_TIMEOUT_MS;
  const listing = await listWithTimeout(deps.files, timeoutMs);
  if (listing === null) return { kind: 'unavailable' };
  const same = listing.filter(
    (entry) => entry.hash === link.sha256 && isDeliverablePath(entry.path),
  );
  const best = pickRenamed(
    same.map((entry) => entry.path),
    diskFileName(link.path),
  );
  const chosen = same.find((entry) => entry.path === best);
  if (chosen === undefined) return hiddenOrGone(deps, link);
  const { path, hash, mtimeMs } = chosen;
  return { kind: 'found', path, hash, mtimeMs, moved: true };
}

/**
 * Файла нет ни по пути, ни по хэшу в перечне. «Удалён» это или «ещё сохраняется» (файл моложе
 * порога стабильности не виден ни `stat`, ни перечню), различает `changesSince`: запись
 * `removed` - только у пути, которого нет совсем. Файл есть, но не виден: содержимое прежнее -
 * отдаётся сразу, иначе «сейчас обновляется».
 */
async function hiddenOrGone(deps: DiskFileSendDeps, link: DiskFileLink): Promise<Located> {
  try {
    const known = [{ path: link.path, mtimeMs: 0, hash: link.sha256 }];
    const changes = await deps.files.changesSince(known);
    if (changes.some((change) => change.kind === 'removed')) return { kind: 'gone' };
    const bytes = await deps.files.read(link.path);
    if (createHash('sha256').update(bytes).digest('hex') === link.sha256) {
      const { path, sha256: hash, mtimeMs } = link;
      return { kind: 'found', path, hash, mtimeMs, moved: false };
    }
    return { kind: 'updating' };
  } catch (error) {
    if (isDomainError(error) && error.code === 'not_found') return { kind: 'gone' };
    return { kind: 'unavailable' };
  }
}

/** Свежий статус сотрудника с пределом ожидания; любой сбой и тишина - `unknown`. */
async function employeeStatus(
  check: EmployeeStatusCheck,
  userId: string,
  timeoutMs: number,
): Promise<EmployeeStatus> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const silence = new Promise<EmployeeStatus>((resolve) => {
    timer = setTimeout(() => resolve('unknown'), timeoutMs);
  });
  try {
    const answer = check.statusOf(userId).catch((): EmployeeStatus => 'unknown');
    return await Promise.race([answer, silence]);
  } finally {
    clearTimeout(timer);
  }
}

/** Содержимое файла: в памяти или потоком; сбой чтения - код причины. */
type Loaded =
  | { kind: 'ok'; file: ChatFile; dispose: () => Promise<void> }
  | { kind: 'error'; code: string; text: string };

async function load(
  deps: DiskFileSendDeps,
  path: string,
  expectedHash: string,
): Promise<Loaded> {
  const name = diskFileName(path);
  const shown = shownDiskPath(deps.label, path);
  try {
    if (deps.files.openFile !== undefined) {
      const disk = await deps.files.openFile(path);
      if (disk.size > DISK_FILE_SEND_MAX_BYTES) {
        return {
          kind: 'error',
          code: 'dfile_too_large',
          text: `Файл слишком большой для отправки в чат. Путь на диске: ${shown}`,
        };
      }
      if (disk.size > DISK_FILE_INLINE_MAX_BYTES) {
        // Большой файл идёт потоком с диска: копии нет, убирать нечего, но `dispose` есть.
        const file: ChatFile = {
          name,
          mimeType: mimeOf(name),
          content: new Uint8Array(0),
          disk: { ...disk, dispose: async () => undefined },
        };
        return { kind: 'ok', file, dispose: async () => file.disk?.dispose() };
      }
    }
    const bytes = await deps.files.read(path);
    const hash = createHash('sha256').update(bytes).digest('hex');
    if (hash !== expectedHash) {
      return {
        kind: 'error',
        code: 'dfile_changing',
        text: `Файл как раз меняется, отправлять его сейчас нельзя. Повторите чуть позже. ${shown}`,
      };
    }
    return {
      kind: 'ok',
      file: { name, mimeType: mimeOf(name), content: bytes },
      dispose: async () => undefined,
    };
  } catch (error) {
    if (isDomainError(error) && error.code === 'not_found') {
      return { kind: 'error', code: 'dfile_gone', text: goneText(shown) };
    }
    if (isDomainError(error) && error.code === 'invalid_input') {
      return {
        kind: 'error',
        code: 'dfile_too_large',
        text: `Файл слишком большой для отправки в чат. Путь на диске: ${shown}`,
      };
    }
    if (isDomainError(error) && error.code === 'access_denied') {
      return { kind: 'error', code: 'dfile_path_refused', text: DISK_FILE_TEXTS.notNow };
    }
    return { kind: 'error', code: 'dfile_disk_unavailable', text: unavailableText(shown) };
  }
}

const goneText = (shown: string): string =>
  `Файла больше нет на диске (его удалили или заменили). Был: ${shown}. ` +
  'Напишите, что искать, и я найду его заново.';
const unavailableText = (shown: string): string =>
  `Диск К сейчас недоступен, файл не отправлен. Путь: ${shown}. Повторите чуть позже.`;

/** Журнал выдачи; сбой журнала файл не блокирует (уже отправлен или отказ уже дан). */
async function journal(
  deps: DiskFileSendDeps,
  press: DiskFilePress,
  path: string,
  outcome: string,
): Promise<void> {
  deps.log?.('disk_file_delivery', { outcome });
  try {
    await deps.store.recordDelivery({
      linkId: press.linkId,
      userId: press.userId,
      threadId: press.threadId,
      path,
      outcome,
      at: deps.clock.now(),
    });
  } catch {
    deps.log?.('disk_file_journal_failed', {});
  }
}

/**
 * Отдать файл по нажатию или просьбе. Порядок: связь есть и она именно этого сотрудника и чата;
 * статус сотрудника свежий и «активен»; путь проверен заново; повтор в окне отсекается; файл
 * найден (тот же путь либо по хэшу); прочитан и (до предела памяти) сверен по sha256; отправлен
 * в тот же чат; временное убрано в `finally`. Текст ответа возвращается, а не пишется: его
 * говорит вызывающий (кнопка - в чат, инструмент - модели).
 */
export async function deliverDiskFile(
  deps: DiskFileSendDeps,
  press: DiskFilePress,
  send: DiskFileSender,
  rightAllowed: () => Promise<boolean> = async () => true,
): Promise<DiskFileOutcome> {
  const link = await deps.store.find(press.linkId).catch(() => null);
  if (link === null) return refusal('dfile_unknown', DISK_FILE_TEXTS.unknown);
  if (press.userId === '' || link.userId !== press.userId) {
    await journal(deps, press, link.path, 'refused_user');
    return refusal('dfile_foreign_user', DISK_FILE_TEXTS.foreign);
  }
  if (link.threadId !== press.threadId) {
    await journal(deps, press, link.path, 'refused_chat');
    return refusal('dfile_foreign_chat', DISK_FILE_TEXTS.foreign);
  }
  // Не удалось проверить, что сотрудник действующий (нет проверки, ошибка, тишина): отказ.
  if (deps.employees === undefined) {
    await journal(deps, press, link.path, 'refused_rights_unavailable');
    return refusal('dfile_rights_unavailable', DISK_FILE_TEXTS.unavailableRights);
  }
  const status = await employeeStatus(
    deps.employees,
    press.userId,
    deps.employeeTimeoutMs ?? DISK_FILE_EMPLOYEE_TIMEOUT_MS,
  );
  if (status === 'inactive') {
    await journal(deps, press, link.path, 'refused_inactive');
    return refusal('dfile_employee_inactive', DISK_FILE_TEXTS.inactive);
  }
  if (status === 'no_active_flag') {
    await journal(deps, press, link.path, 'refused_active_flag_missing');
    return refusal('dfile_rights_unavailable', DISK_FILE_TEXTS.unavailableRights);
  }
  if (status !== 'active') {
    await journal(deps, press, link.path, 'refused_rights_unavailable');
    return refusal('dfile_rights_unavailable', DISK_FILE_TEXTS.unavailableRights);
  }
  if (!(await rightAllowed().catch(() => false))) {
    await journal(deps, press, link.path, 'refused_right');
    return refusal('dfile_denied', DISK_FILE_TEXTS.denied);
  }
  if (!isDeliverablePath(link.path)) {
    await journal(deps, press, link.path, 'refused_path');
    return refusal('dfile_path_refused', DISK_FILE_TEXTS.notNow);
  }
  const key = repeatKey(press);
  const now = deps.clock.now().getTime();
  const last = recent.get(key);
  if (inflight.has(key) || (last !== undefined && now - last < DISK_FILE_REPEAT_WINDOW_MS)) {
    return refusal('dfile_repeat', DISK_FILE_TEXTS.repeat);
  }
  inflight.add(key);
  try {
    return await deliverLocated(deps, press, link, send, key, now);
  } finally {
    inflight.delete(key);
  }
}

async function deliverLocated(
  deps: DiskFileSendDeps,
  press: DiskFilePress,
  link: DiskFileLink,
  send: DiskFileSender,
  key: string,
  now: number,
): Promise<DiskFileOutcome> {
  const shownOld = shownDiskPath(deps.label, link.path);
  const where = await locate(deps, link);
  if (where.kind === 'refused') {
    await journal(deps, press, link.path, 'refused_path');
    return refusal('dfile_path_refused', DISK_FILE_TEXTS.notNow);
  }
  if (where.kind === 'unavailable') {
    await journal(deps, press, link.path, 'disk_unavailable');
    return refusal('dfile_disk_unavailable', unavailableText(shownOld));
  }
  if (where.kind === 'updating') {
    await journal(deps, press, link.path, 'updating');
    return refusal('dfile_updating', DISK_FILE_TEXTS.updating);
  }
  if (where.kind === 'gone') {
    await journal(deps, press, link.path, 'gone');
    return refusal('dfile_gone', goneText(shownOld));
  }
  const loaded = await load(deps, where.path, where.hash);
  if (loaded.kind === 'error') {
    await journal(deps, press, where.path, loaded.code.replace(/^dfile_/u, ''));
    return refusal(loaded.code, loaded.text);
  }
  try {
    await send(loaded.file);
  } catch {
    await journal(deps, press, where.path, 'send_failed');
    return refusal(
      'dfile_send_failed',
      `Не удалось отправить файл в чат. Путь на диске: ${shownDiskPath(deps.label, where.path)}. ` +
        'Повторите чуть позже.',
    );
  } finally {
    // Временный буфер убирается и при сбое отправки.
    await loaded.dispose().catch(() => undefined);
  }
  rememberSent(key, now);
  const notes: string[] = [];
  if (where.moved) {
    const now = shownDiskPath(deps.label, where.path);
    notes.push(`Файл переименован или перенесён, теперь он: ${now}.`);
  }
  if (where.hash !== link.sha256 && !where.moved) {
    notes.push(
      `Внимание: файл изменён после моего ответа (${dateText(where.mtimeMs, deps.timezone)}), ` +
        'отправляю нынешнюю версию.',
    );
  }
  const kind = where.moved ? 'sent_moved' : notes.length > 0 ? 'sent_modified' : 'sent';
  await journal(deps, press, where.path, kind);
  return {
    code: `dfile_${kind}`,
    text: [`Отправляю файл: ${diskFileName(where.path)}.`, ...notes].join(' '),
    sent: true,
  };
}
