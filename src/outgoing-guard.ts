import { readFile } from 'node:fs/promises';
import { inflateRawSync } from 'node:zlib';
import { DomainError } from '@business-ai/core';
import type { ChatChannel, ChatFile } from '@business-ai/core';
import {
  ANY_TAG,
  BLOCK_END_TAG,
  CASE_CODES,
  MAX_CHECKED_FILE_BYTES,
  OutgoingFileCheckError,
  PLAIN_TEXT_EXTENSION,
  TOKEN_KINDS,
  ZIP_FLAG_ENCRYPTED,
  ZIP_METHOD_DEFLATE,
  ZIP_METHOD_STORED,
  ZIP_TEXT_PART,
  decodeCp1251,
  decodeEntities,
  fileTooLargeError,
  findEndOfCentralDirectory,
  findUnresolvedTokens,
  localDataOffset,
  looksLikeZip,
  readCentralEntries,
  readEndOfCentralDirectory,
  swapPairs,
  type ZipEntry,
} from './outgoing-guard-common';
import {
  DEFAULT_TABLE_CHECK_LIMITS,
  findDiskTableTokens,
  type TableCheckLimits,
} from './outgoing-guard-stream';
import { isTableFileName } from './table-files';

export {
  MAX_CHECKED_FILE_BYTES,
  MAX_ZIP_ENTRIES,
  OutgoingFileCheckError,
  fileTooLargeText,
  findUnresolvedTokens,
  type CheckLimit,
  type CheckedFileKind,
  type FileCheckFailure,
} from './outgoing-guard-common';
export { MAX_CHECKED_TABLE_FILE_BYTES, type TableCheckLimits } from './outgoing-guard-stream';

/**
 * Проверка исходящих файлов: агенты видят только обезличенный текст (персональные данные
 * заменены служебными знаками вида `[PERSON_1]`), а шлюз подставляет настоящие значения обратно.
 * Если подстановка не сработала, служебный знак остаётся в файле. Любой файл, который уходит
 * сотруднику, проходит эту проверку; найден неподставленный знак - файл НЕ отправляется
 * (fail closed). Любой сбой самой проверки (битый архив, слишком большой файл) - тоже отказ.
 *
 * Таблица (xlsx, xls, csv) на диске проверяется потоком (`outgoing-guard-stream.ts`): до 500 МиБ
 * без чтения файла целиком, те же знаки в тех же взглядах на текст. Прочие файлы и таблицы в
 * памяти проверяются, как раньше: содержимое целиком, не больше `MAX_CHECKED_FILE_BYTES`.
 */

/** Предел суммарного размера распакованных текстовых частей архива (защита от зип-бомбы). */
export const MAX_UNPACKED_BYTES = 64 * 1024 * 1024;
/** Размер порции при чтении файла с диска через собственный дескриптор шары. */
const DISK_READ_CHUNK_BYTES = 1024 * 1024;
/** До этого размера «сырой» файл дополнительно просматривается как UTF-16 (старые .doc/.xls). */
const RAW_UTF16_MAX_BYTES = 16 * 1024 * 1024;

/** Разбор знака на вид и номер. */
const TOKEN_PARTS = new RegExp(`^\\[(${TOKEN_KINDS})_(\\d+)(?:\\|(?:${CASE_CODES}))?\\]$`, 'u');

/** Вид служебного знака -> русское слово для сотрудника. */
const KIND_WORDS: Readonly<Record<string, string>> = {
  PERSON: 'ФИО',
  ORG: 'организация',
  PHONE: 'телефон',
  EMAIL: 'e-mail',
  ADDRESS: 'адрес',
};
/** Слово для вида, которого в таблице нет. */
const UNKNOWN_KIND_WORD = 'данные';

/** Вид служебного знака (`PHONE` из `[PHONE_3]`); пусто, если это не знак. */
function tokenKind(token: string): string {
  return TOKEN_PARTS.exec(token)?.[1] ?? '';
}

/** Найденные виды, без повторов и в порядке появления. */
function uniqueKinds(tokens: readonly string[]): string[] {
  const kinds: string[] = [];
  for (const token of tokens) {
    const kind = tokenKind(token);
    if (kind !== '' && !kinds.includes(kind)) kinds.push(kind);
  }
  return kinds;
}

/** Русская подпись вида для сотрудника. */
function kindWord(kind: string): string {
  return KIND_WORDS[kind] ?? UNKNOWN_KIND_WORD;
}

/**
 * В файле (или тексте) остались неподставленные служебные значения. Сообщение для сотрудника
 * называет только число и вид (ФИО, организация, телефон...), самих знаков не показывает и
 * слов «токен»/«метка» не использует.
 */
export class UnresolvedTokensInFileError extends DomainError {
  /** Число найденных уникальных знаков. */
  readonly count: number;
  /** Виды найденных знаков в исходной записи (`PHONE`, `EMAIL`...), без повторов. */
  readonly kinds: readonly string[];

  constructor(tokens: readonly string[], place: 'file' | 'text' = 'file') {
    const kinds = uniqueKinds(tokens);
    const words = [...new Set(kinds.map(kindWord))];
    const listed = words.length > 0 ? ` (${words.join(', ')})` : '';
    const where = place === 'file' ? 'файле' : 'тексте';
    const tail = place === 'file' ? ' Файл не отправлен.' : '';
    super(
      'validation_failed',
      `В ${where} остались неподставленные значения${listed}, всего ${tokens.length}.${tail}`,
    );
    this.name = 'UnresolvedTokensInFileError';
    this.count = tokens.length;
    this.kinds = kinds;
  }
}

/** Бросает UnresolvedTokensInFileError, если в тексте остался хотя бы один служебный знак. */
export function assertNoUnresolvedTokens(text: string): void {
  const tokens = findUnresolvedTokens(text);
  if (tokens.length > 0) throw new UnresolvedTokensInFileError(tokens, 'text');
}

/**
 * Два взгляда на xml-часть: «с тегами» (значения атрибутов: alt-текст, ссылки, имена листов) и
 * «чистый текст» (теги сняты без разделителей, чтобы знак, разбитый на несколько фрагментов
 * форматирования, склеился).
 */
function xmlViews(xml: string): string[] {
  const stripped = xml.replace(BLOCK_END_TAG, '\n').replace(ANY_TAG, '');
  return [decodeEntities(xml), decodeEntities(stripped)];
}

/** Читает центральный каталог. Чтение за границей буфера бросает RangeError (= битый архив). */
function readCentralDirectory(buf: Buffer): ZipEntry[] {
  const eocd = findEndOfCentralDirectory(buf);
  if (eocd < 0) throw new OutgoingFileCheckError('broken_archive');
  const { total, offset } = readEndOfCentralDirectory(buf, eocd);
  return readCentralEntries(buf, offset, total);
}

/** Достаёт и распаковывает запись; `budget` - сколько байт ещё можно распаковать. */
function unpackEntry(buf: Buffer, entry: ZipEntry, budget: number): Buffer {
  if ((entry.flags & ZIP_FLAG_ENCRYPTED) !== 0) {
    throw new OutgoingFileCheckError('archive_unsupported');
  }
  if (entry.uncompressedSize > budget) throw new OutgoingFileCheckError('archive_too_large');
  const start = localDataOffset(buf.subarray(entry.localOffset), entry.localOffset);
  const end = start + entry.compressedSize;
  if (end > buf.length) throw new OutgoingFileCheckError('broken_archive');
  const packed = buf.subarray(start, end);
  if (entry.method === ZIP_METHOD_STORED) {
    if (packed.length > budget) throw new OutgoingFileCheckError('archive_too_large');
    return packed;
  }
  if (entry.method !== ZIP_METHOD_DEFLATE) throw new OutgoingFileCheckError('archive_unsupported');
  try {
    // Заявленный в каталоге размер может лгать: предел действует и на сам поток.
    return inflateRawSync(packed, { maxOutputLength: Math.max(1, budget) });
  } catch (error) {
    const tooLarge = error instanceof RangeError || /larger than|too large/i.test(String(error));
    throw new OutgoingFileCheckError(tooLarge ? 'archive_too_large' : 'broken_archive', {
      cause: error,
    });
  }
}

/** Текст всех текстовых частей zip-файла (docx/xlsx/pptx и подобных). */
function zipText(bytes: Uint8Array): string[] {
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const views: string[] = [];
  let budget = MAX_UNPACKED_BYTES;
  try {
    for (const entry of readCentralDirectory(buf)) {
      if (!ZIP_TEXT_PART.test(entry.name)) continue;
      const data = unpackEntry(buf, entry, budget);
      budget -= data.length;
      const text = data.toString('utf8');
      views.push(entry.name, ...xmlViews(text));
    }
  } catch (error) {
    if (error instanceof OutgoingFileCheckError) throw error;
    throw new OutgoingFileCheckError('broken_archive', { cause: error });
  }
  return views;
}

/** Байты -> строка в заданной кодировке; неподдерживаемая кодировка даёт пустую строку. */
function decodeAs(label: string, bytes: Uint8Array): string {
  try {
    return new TextDecoder(label).decode(bytes);
  } catch {
    return '';
  }
}

/** Взгляды на обычный текстовый файл: UTF-8 (с BOM или без), UTF-16 по BOM, windows-1251. */
function plainTextViews(bytes: Uint8Array): string[] {
  const [first, second] = bytes;
  if (first === 0xff && second === 0xfe) return [decodeAs('utf-16le', bytes)];
  if (first === 0xfe && second === 0xff) return [decodeAs('utf-16le', swapPairs(bytes))];
  return [decodeAs('utf-8', bytes), decodeCp1251(bytes)];
}

/** Взгляды на «сырой» файл: latin1 и utf-8 (метка в несжатом PDF), для небольших - и UTF-16. */
function rawViews(bytes: Uint8Array): string[] {
  const views = [Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('latin1')];
  views.push(decodeAs('utf-8', bytes));
  if (bytes.length <= RAW_UTF16_MAX_BYTES) {
    views.push(decodeAs('utf-16le', bytes));
    views.push(decodeAs('utf-16le', bytes.subarray(1)));
  }
  return views;
}

/** Содержимое файла: из памяти или с диска (по собственному дескриптору шары либо по пути). */
async function readFileBytes(file: ChatFile): Promise<Uint8Array> {
  // Здесь действует общий предел. Таблица с диска проверяется потоком (findFileTokens), сюда
  // она попадает, только если лежит в памяти: тогда и для неё предел общий.
  const tooLarge = (): OutgoingFileCheckError =>
    fileTooLargeError(isTableFileName(file.name) ? 'table' : 'other', MAX_CHECKED_FILE_BYTES);
  const disk = file.disk;
  if (disk === undefined) {
    if (file.content.length > MAX_CHECKED_FILE_BYTES) throw tooLarge();
    return file.content;
  }
  if (disk.size > MAX_CHECKED_FILE_BYTES) throw tooLarge();
  if (disk.open === undefined) return new Uint8Array(await readFile(disk.path));
  const handle = await disk.open();
  try {
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const chunk = new Uint8Array(DISK_READ_CHUNK_BYTES);
      const read = await handle.read(chunk);
      if (read <= 0) break;
      total += read;
      if (total > MAX_CHECKED_FILE_BYTES) throw tooLarge();
      chunks.push(chunk.subarray(0, read));
    }
    return new Uint8Array(Buffer.concat(chunks));
  } finally {
    await handle.close();
  }
}

/**
 * Достаёт весь текст файла для проверки. docx/xlsx/pptx (и любой zip) разбирается по
 * центральному каталогу: тело, колонтитулы, сноски, комментарии, строки и листы таблиц, слайды,
 * заметки, свойства документа. txt/csv/md/json читаются как текст (UTF-8, BOM, UTF-16,
 * windows-1251). Любой другой формат и PDF проверяются по сырым байтам как latin1 и utf-8:
 * метка в несжатом тексте PDF видна, внутри сжатого потока FlateDecode - нет.
 *
 * @returns Текст всех частей или `null`, если файл пуст (проверять нечего).
 * @throws OutgoingFileCheckError Файл не удалось прочитать или разобрать (битый архив, зип-бомба,
 * слишком большой файл): вызывающий обязан считать это отказом, а не пропуском.
 */
export async function extractFileText(file: ChatFile): Promise<string | null> {
  try {
    const bytes = await readFileBytes(file);
    if (bytes.length === 0) return null;
    let views: string[];
    if (looksLikeZip(bytes)) views = zipText(bytes);
    else if (PLAIN_TEXT_EXTENSION.test(file.name)) views = plainTextViews(bytes);
    else views = rawViews(bytes);
    return views.join('\n');
  } catch (error) {
    if (error instanceof OutgoingFileCheckError) throw error;
    throw new OutgoingFileCheckError('unreadable', { cause: error });
  }
}

/** Настройка проверки исходящих файлов. */
export interface OutgoingGuardOptions {
  /** Пределы потоковой проверки таблиц на диске (в тестах - маленькие); по умолчанию боевые. */
  tableLimits?: Partial<TableCheckLimits> | undefined;
}

/**
 * Служебные знаки, оставшиеся в файле (уникальные, в порядке появления). Таблица (xlsx, xls,
 * csv) на диске проверяется потоком, без чтения целиком и с табличным потолком
 * `MAX_CHECKED_TABLE_FILE_BYTES`; остальное - через `extractFileText`, как раньше.
 *
 * @throws OutgoingFileCheckError Файл не удалось проверить: это отказ, а не пропуск.
 */
export async function findFileTokens(
  file: ChatFile,
  options: OutgoingGuardOptions = {},
): Promise<string[]> {
  if (file.disk === undefined || !isTableFileName(file.name)) {
    const text = await extractFileText(file);
    return text === null ? [] : findUnresolvedTokens(text);
  }
  const limits = { ...DEFAULT_TABLE_CHECK_LIMITS, ...options.tableLimits };
  try {
    return await findDiskTableTokens(file.disk, file.name, limits);
  } catch (error) {
    if (error instanceof OutgoingFileCheckError) throw error;
    throw new OutgoingFileCheckError('unreadable', { cause: error });
  }
}

/** Что известно об отказе отправить файл (для журнала; самих знаков и текста файла нет). */
export interface OutgoingRefusal {
  fileName: string;
  /** Виды найденных знаков (`PHONE`, `EMAIL`...); пусто, если отказ из-за сбоя проверки. */
  kinds: string[];
  /** Почему отказ: найдены знаки или файл не удалось проверить. */
  reason?: 'unresolved' | 'unchecked';
}

/** Вызов обратного вызова журнала так, чтобы его сбой не заменил исходный отказ. */
function notifyRefused(
  onRefused: ((info: OutgoingRefusal) => void) | undefined,
  info: OutgoingRefusal,
): void {
  if (onRefused === undefined) return;
  try {
    onRefused(info);
  } catch {
    // Журнал не должен ломать отказ.
  }
}

/**
 * Проверяет файл перед отправкой.
 *
 * @throws UnresolvedTokensInFileError В файле остались служебные знаки.
 * @throws OutgoingFileCheckError Файл не удалось проверить.
 */
async function assertFileClean(
  file: ChatFile,
  onRefused: ((info: OutgoingRefusal) => void) | undefined,
  options: OutgoingGuardOptions,
): Promise<void> {
  let tokens: string[];
  try {
    tokens = await findFileTokens(file, options);
  } catch (error) {
    notifyRefused(onRefused, { fileName: file.name, kinds: [], reason: 'unchecked' });
    throw error;
  }
  if (tokens.length === 0) return;
  const error = new UnresolvedTokensInFileError(tokens);
  notifyRefused(onRefused, { fileName: file.name, kinds: [...error.kinds], reason: 'unresolved' });
  throw error;
}

/**
 * Декоратор канала: `sendFile` сначала проверяет файл и при неподставленных знаках или сбое
 * проверки бросает ошибку, ничего не отправляя. Остальные члены канала (reply, typing,
 * updateMessage, onEvent) делегируются исходному каналу как есть с сохранением `this`;
 * необязательные методы, которых у исходного канала нет, в обёртке тоже отсутствуют
 * (это прокси, а не копия).
 *
 * @param chat Исходный канал.
 * @param onRefused Необязательный обратный вызов для журнала при отказе.
 * @param options Пределы проверки (по умолчанию боевые).
 */
export function guardOutgoingFiles(
  chat: ChatChannel,
  onRefused?: (info: OutgoingRefusal) => void,
  options: OutgoingGuardOptions = {},
): ChatChannel {
  return new Proxy(chat, {
    get(target, property): unknown {
      const value: unknown = Reflect.get(target, property, target);
      if (property === 'sendFile' && typeof value === 'function') {
        return async (threadId: string, file: ChatFile, key: string): Promise<void> => {
          await assertFileClean(file, onRefused, options);
          await Reflect.apply(value, target, [threadId, file, key]);
        };
      }
      if (typeof value === 'function') {
        return (...args: unknown[]): unknown => Reflect.apply(value, target, args);
      }
      return value;
    },
  });
}
