import { DomainError } from '@business-ai/core';

/**
 * Общие части проверки исходящих файлов (`outgoing-guard.ts`): вид служебного знака, разбор
 * XML-сущностей, снятие тегов, кодировка windows-1251 и структура zip. Ими пользуются и
 * проверка в памяти, и потоковая проверка больших таблиц с диска (`outgoing-guard-stream.ts`),
 * поэтому правило «что считать знаком» и «как читать текст части» одно на обе проверки.
 */

/** Предел размера проверяемого файла целиком: больше - отказ, а не пропуск. */
export const MAX_CHECKED_FILE_BYTES = 256 * 1024 * 1024;
/** Предел числа записей в центральном каталоге архива. */
export const MAX_ZIP_ENTRIES = 4096;

// Структура zip (APPNOTE): сигнатуры и смещения полей.
const EOCD_SIGNATURE = 0x06054b50;
export const EOCD_MIN_SIZE = 22;
const EOCD_MAX_COMMENT = 0xffff;
/** Сколько байт с конца файла надо просмотреть, чтобы найти конец центрального каталога. */
export const EOCD_SEARCH_BYTES = EOCD_MIN_SIZE + EOCD_MAX_COMMENT;
const EOCD_ENTRIES_OFFSET = 10;
const EOCD_CD_OFFSET_OFFSET = 16;
const CENTRAL_SIGNATURE = 0x02014b50;
const CENTRAL_HEADER_SIZE = 46;
const CENTRAL_FLAGS_OFFSET = 8;
const CENTRAL_METHOD_OFFSET = 10;
const CENTRAL_COMPRESSED_OFFSET = 20;
const CENTRAL_UNCOMPRESSED_OFFSET = 24;
const CENTRAL_NAME_LEN_OFFSET = 28;
const CENTRAL_EXTRA_LEN_OFFSET = 30;
const CENTRAL_COMMENT_LEN_OFFSET = 32;
const CENTRAL_LOCAL_OFFSET_OFFSET = 42;
export const LOCAL_SIGNATURE = 0x04034b50;
export const LOCAL_HEADER_SIZE = 30;
export const LOCAL_NAME_LEN_OFFSET = 26;
export const LOCAL_EXTRA_LEN_OFFSET = 28;
export const ZIP_FLAG_ENCRYPTED = 0x0001;
export const ZIP_METHOD_STORED = 0;
export const ZIP_METHOD_DEFLATE = 8;
const ZIP64_MARKER_16 = 0xffff;
const ZIP64_MARKER_32 = 0xffffffff;
/** Длина сигнатуры в начале файла (`PK\x03\x04`). */
export const ZIP_SIGNATURE_BYTES = 4;

/** Текстовые части архива: xml (тело, колонтитулы, комментарии, строки, свойства), связи и т.п. */
export const ZIP_TEXT_PART = /\.(xml|rels|vml|txt|csv|json)$/i;
/** Расширения файлов, которые читаются как обычный текст. */
export const PLAIN_TEXT_EXTENSION = /\.(txt|csv|tsv|md|markdown|json)$/i;

/**
 * Виды знаков, которые реально выдаёт псевдонимизатор (как в защите шлюза): любой другой текст в
 * квадратных скобках («[XL_2]» в артикуле) знаком не считается, иначе исправный файл не уходил бы.
 */
const TOKEN_KIND_LIST = [
  'PERSON',
  'PHONE',
  'EMAIL',
  'INN',
  'OGRNIP',
  'OGRN',
  'SNILS',
  'PASSPORT',
  'CONTACT',
  'ORG',
  'CARD',
  'ACCOUNT',
  'ADDRESS',
] as const;
/** Виды знаков одной строкой для регулярок (порядок важен: OGRNIP раньше OGRN). */
export const TOKEN_KINDS = TOKEN_KIND_LIST.join('|');
/** Необязательная падежная пометка знака: `[PERSON_1|datv]`. */
const CASE_CODE_LIST = ['nomn', 'gent', 'datv', 'accs', 'ablt', 'loct'] as const;
export const CASE_CODES = CASE_CODE_LIST.join('|');
/** Наибольшее число цифр номера знака. */
const TOKEN_MAX_DIGITS = 6;

/**
 * Служебный знак платформы `[PERSON_1]`. Регулярка
 * платформы (`/\[[A-Z][A-Z_]*_\d+\]/`) - частный случай этой. Наш легальный маркер
 * `[ЗАПОЛНИТЬ: номер договора]` не совпадает: в нём нет `_<число>]`.
 */
const UNRESOLVED_TOKEN = new RegExp(
  `\\[(?:${TOKEN_KINDS})_\\d{1,${TOKEN_MAX_DIGITS}}(?:\\|(?:${CASE_CODES}))?\\]`,
  'gu',
);

/** Длина самой длинной строки списка. */
function longest(items: readonly string[]): number {
  return Math.max(...items.map((item) => item.length));
}

/**
 * Наибольшая длина знака в символах: `[` + вид + `_` + цифры + `|` + падеж + `]`. Потоковая
 * проверка держит хвост на символ короче, чтобы знак на стыке порций склеился.
 */
export const MAX_TOKEN_CHARS =
  1 + longest(TOKEN_KIND_LIST) + 1 + TOKEN_MAX_DIGITS + 1 + longest(CASE_CODE_LIST) + 1;

/**
 * Уникальные служебные знаки в тексте (в порядке появления). Ловит и знаки платформы
 * `[PERSON_1]`, и вариант с кириллицей `[ФИО_1]`; маркер `[ЗАПОЛНИТЬ: ...]` знаком не считается.
 */
export function findUnresolvedTokens(text: string): string[] {
  return [...new Set(text.match(UNRESOLVED_TOKEN) ?? [])];
}

/** Имена тегов, закрывающих абзац, ячейку, строку: на их месте ставится перевод строки. */
export const BLOCK_END_TAG_NAMES: readonly string[] = [
  'w:p',
  'a:p',
  'w:tc',
  'w:tr',
  'si',
  'row',
  'c',
  'text:p',
];
/** Теги, закрывающие абзац, ячейку, строку: на их месте ставится перевод строки. */
export const BLOCK_END_TAG = new RegExp(`</(?:${BLOCK_END_TAG_NAMES.join('|')})>`, 'g');
export const ANY_TAG = /<[^>]*>/g;
const XML_ENTITY = /&(#x[0-9a-f]+|#\d+|lt|gt|amp|quot|apos);/gi;
export const NAMED_ENTITIES: Readonly<Record<string, string>> = {
  lt: '<',
  gt: '>',
  amp: '&',
  quot: '"',
  apos: "'",
};
const HEX_RADIX = 16;
const DECIMAL_RADIX = 10;

/** Причина, по которой файл не удалось проверить (во внешнее сообщение не попадает). */
export type FileCheckFailure =
  | 'broken_archive'
  | 'archive_too_large'
  | 'archive_unsupported'
  | 'file_too_large'
  | 'unreadable';

/** Вид файла в отказе по размеру: таблица (xlsx, xls, csv) или любой другой файл. */
export type CheckedFileKind = 'table' | 'other';

/** Предел, в который упёрлась проверка: вид файла и сам предел, байт. */
export interface CheckLimit {
  kind: CheckedFileKind;
  bytes: number;
}

/** Байт в МиБ (для текста отказа). */
const BYTES_PER_MIB = 1024 * 1024;
/** Общий текст отказа проверки (причина наружу не называется). */
const CHECK_FAILED_TEXT = 'Не удалось проверить файл перед отправкой. Файл не отправлен.';

/** Предел для человека: целые МиБ, дробные МиБ с одним знаком или байты (меньше МиБ). */
function limitText(bytes: number): string {
  if (bytes < BYTES_PER_MIB) return `${bytes} байт`;
  const mib = bytes / BYTES_PER_MIB;
  const shown = Number.isInteger(mib) ? String(mib) : mib.toFixed(1).replace('.', ',');
  return `${shown} МиБ`;
}

/**
 * Текст отказа проверки по размеру (п.12 от 08.12): называет предел, в который упёрся файл.
 * У таблиц с диска он выше, чем у прочих файлов, поэтому без предела и вида сотрудник не
 * поймёт, что прислать вместо (например, таблицу вместо PDF того же размера).
 *
 * @param limit Вид файла и предел проверки, байт.
 */
export function fileTooLargeText(limit: CheckLimit): string {
  const size = limitText(limit.bytes);
  if (limit.kind === 'table') {
    return `Таблица больше предела проверки перед отправкой: ${size} для xlsx, xls, csv. ` +
      'Файл не отправлен.';
  }
  return `Файл больше предела проверки перед отправкой: ${size} (больше бывают только ` +
    'таблицы xlsx, xls, csv). Файл не отправлен.';
}

/** Файл не удалось проверить: он не отправляется (fail closed). */
export class OutgoingFileCheckError extends DomainError {
  readonly reason: FileCheckFailure;
  /** Предел, в который упёрся файл (только у отказа по размеру `file_too_large`). */
  readonly limit: CheckLimit | undefined;

  constructor(reason: FileCheckFailure, options?: { cause?: unknown; limit?: CheckLimit }) {
    const limit = reason === 'file_too_large' ? options?.limit : undefined;
    super('validation_failed', limit === undefined ? CHECK_FAILED_TEXT : fileTooLargeText(limit));
    this.name = 'OutgoingFileCheckError';
    this.reason = reason;
    this.limit = limit;
    if (options?.cause !== undefined) this.cause = options.cause;
  }
}

/**
 * Отказ по размеру с пределом для текста.
 *
 * @param kind Вид файла, для которого действует предел.
 * @param bytes Предел, байт.
 */
export function fileTooLargeError(kind: CheckedFileKind, bytes: number): OutgoingFileCheckError {
  return new OutgoingFileCheckError('file_too_large', { limit: { kind, bytes } });
}

/** Код символа из числовой сущности; некорректный код даёт пустую строку. */
function codePointToString(code: number): string {
  try {
    return String.fromCodePoint(code);
  } catch {
    return '';
  }
}

/** Декодирует XML-сущности (`&lt;`, `&#91;`, `&#x5D;`). */
export function decodeXmlEntityRefs(text: string): string {
  return text.replace(XML_ENTITY, (_whole, body: string) => {
    const lower = body.toLowerCase();
    if (lower.startsWith('#x')) return codePointToString(parseInt(lower.slice(2), HEX_RADIX));
    if (lower.startsWith('#')) return codePointToString(parseInt(lower.slice(1), DECIMAL_RADIX));
    return NAMED_ENTITIES[lower] ?? '';
  });
}

/** Декодирует записанные процентами скобки (`%5B`, `%5D` в ссылках). */
export function decodePercentBrackets(text: string): string {
  return text.replace(/%5B/gi, '[').replace(/%5D/gi, ']');
}

/** Декодирует XML-сущности и записанные процентами скобки (`%5B`, `%5D` в ссылках). */
export function decodeEntities(text: string): string {
  return decodePercentBrackets(decodeXmlEntityRefs(text));
}

/** Переставляет байты каждой пары (UTF-16BE -> UTF-16LE). */
export function swapPairs(bytes: Uint8Array): Uint8Array {
  const out = new Uint8Array(bytes.length - (bytes.length % 2));
  for (let index = 0; index + 1 < bytes.length; index += 2) {
    out[index] = bytes[index + 1] ?? 0;
    out[index + 1] = bytes[index] ?? 0;
  }
  return out;
}

// Кодировка windows-1251: среда выполнения её не поддерживает, кириллицу раскладываем сами.
const CP1251_CYRILLIC_START = 0xc0;
const CP1251_CAPITAL_A = 0x0410;
const CP1251_YO_BYTE = 0xa8;
const CP1251_YO_SMALL_BYTE = 0xb8;
const CODE_YO = 0x0401;
const CODE_YO_SMALL = 0x0451;
const CP1251_CHUNK = 8192;

/** Байты windows-1251 -> строка (кириллица, ASCII; прочие байты как latin1). */
export function decodeCp1251(bytes: Uint8Array): string {
  let result = '';
  for (let start = 0; start < bytes.length; start += CP1251_CHUNK) {
    const codes: number[] = [];
    for (const byte of bytes.subarray(start, start + CP1251_CHUNK)) {
      if (byte >= CP1251_CYRILLIC_START) {
        codes.push(CP1251_CAPITAL_A + byte - CP1251_CYRILLIC_START);
      }
      else if (byte === CP1251_YO_BYTE) codes.push(CODE_YO);
      else if (byte === CP1251_YO_SMALL_BYTE) codes.push(CODE_YO_SMALL);
      else codes.push(byte);
    }
    result += String.fromCharCode(...codes);
  }
  return result;
}

/** Начинается ли файл с локальной сигнатуры zip (`PK\x03\x04`). */
export function looksLikeZip(bytes: Uint8Array): boolean {
  return (
    bytes.length >= ZIP_SIGNATURE_BYTES &&
    Buffer.from(bytes.subarray(0, ZIP_SIGNATURE_BYTES)).readUInt32LE(0) === LOCAL_SIGNATURE
  );
}

/** Запись центрального каталога zip, нужная для чтения текстовой части. */
export interface ZipEntry {
  name: string;
  flags: number;
  method: number;
  compressedSize: number;
  uncompressedSize: number;
  localOffset: number;
}

/** Ищет конец центрального каталога с конца буфера; -1, если это не zip. */
export function findEndOfCentralDirectory(buf: Buffer): number {
  const lowest = Math.max(0, buf.length - EOCD_SEARCH_BYTES);
  for (let pos = buf.length - EOCD_MIN_SIZE; pos >= lowest; pos--) {
    if (buf.readUInt32LE(pos) === EOCD_SIGNATURE) return pos;
  }
  return -1;
}

/** Сколько записей в каталоге и где он начинается (смещение от начала файла). */
export interface CentralDirectoryInfo {
  total: number;
  offset: number;
}

/**
 * Читает запись конца каталога: число записей и смещение каталога. zip64 не поддерживается,
 * слишком много записей - отказ.
 */
export function readEndOfCentralDirectory(buf: Buffer, eocd: number): CentralDirectoryInfo {
  const total = buf.readUInt16LE(eocd + EOCD_ENTRIES_OFFSET);
  const offset = buf.readUInt32LE(eocd + EOCD_CD_OFFSET_OFFSET);
  if (total === ZIP64_MARKER_16 || offset === ZIP64_MARKER_32) {
    throw new OutgoingFileCheckError('archive_unsupported');
  }
  if (total > MAX_ZIP_ENTRIES) throw new OutgoingFileCheckError('archive_too_large');
  return { total, offset };
}

/**
 * Читает `total` записей каталога, начиная с позиции `start` буфера. Чтение за границей буфера
 * бросает RangeError (= битый архив).
 */
export function readCentralEntries(buf: Buffer, start: number, total: number): ZipEntry[] {
  const entries: ZipEntry[] = [];
  let pos = start;
  for (let index = 0; index < total; index++) {
    if (buf.readUInt32LE(pos) !== CENTRAL_SIGNATURE) {
      throw new OutgoingFileCheckError('broken_archive');
    }
    const nameLength = buf.readUInt16LE(pos + CENTRAL_NAME_LEN_OFFSET);
    const extraLength = buf.readUInt16LE(pos + CENTRAL_EXTRA_LEN_OFFSET);
    const commentLength = buf.readUInt16LE(pos + CENTRAL_COMMENT_LEN_OFFSET);
    const nameStart = pos + CENTRAL_HEADER_SIZE;
    if (nameStart + nameLength > buf.length) throw new OutgoingFileCheckError('broken_archive');
    entries.push({
      name: buf.toString('utf8', nameStart, nameStart + nameLength),
      flags: buf.readUInt16LE(pos + CENTRAL_FLAGS_OFFSET),
      method: buf.readUInt16LE(pos + CENTRAL_METHOD_OFFSET),
      compressedSize: buf.readUInt32LE(pos + CENTRAL_COMPRESSED_OFFSET),
      uncompressedSize: buf.readUInt32LE(pos + CENTRAL_UNCOMPRESSED_OFFSET),
      localOffset: buf.readUInt32LE(pos + CENTRAL_LOCAL_OFFSET_OFFSET),
    });
    pos = nameStart + nameLength + extraLength + commentLength;
  }
  return entries;
}

/** Начало данных записи по её локальному заголовку (заголовок должен лежать в `local`). */
export function localDataOffset(local: Buffer, localOffset: number): number {
  if (local.readUInt32LE(0) !== LOCAL_SIGNATURE) {
    throw new OutgoingFileCheckError('broken_archive');
  }
  return (
    localOffset +
    LOCAL_HEADER_SIZE +
    local.readUInt16LE(LOCAL_NAME_LEN_OFFSET) +
    local.readUInt16LE(LOCAL_EXTRA_LEN_OFFSET)
  );
}
