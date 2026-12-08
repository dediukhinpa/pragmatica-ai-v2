import { open } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { createInflateRaw } from 'node:zlib';
import type { DiskFile, DiskFileHandle } from '@business-ai/core';
import {
  ANY_TAG,
  BLOCK_END_TAG,
  BLOCK_END_TAG_NAMES,
  EOCD_SEARCH_BYTES,
  LOCAL_HEADER_SIZE,
  MAX_CHECKED_FILE_BYTES,
  MAX_TOKEN_CHARS,
  NAMED_ENTITIES,
  OutgoingFileCheckError,
  PLAIN_TEXT_EXTENSION,
  ZIP_FLAG_ENCRYPTED,
  ZIP_METHOD_DEFLATE,
  ZIP_METHOD_STORED,
  ZIP_TEXT_PART,
  decodeCp1251,
  decodePercentBrackets,
  decodeXmlEntityRefs,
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
import { BYTES_PER_MIB, tableKindOf, type TableFileKind } from './table-files';

/**
 * Потоковая проверка исходящей таблицы (xlsx, xls, csv) на диске: файл до 500 МиБ целиком в
 * память не читается (п.8, решение владельца 08.12). Ищется то же, что ищет проверка в памяти
 * (`extractFileText` + `findUnresolvedTokens`): служебные знаки `[PERSON_1]` в тех же
 * «взглядах» на текст, только текст идёт порциями.
 *
 * - xlsx (и любой zip): центральный каталог читается с хвоста файла, распаковываются только
 *   текстовые части (листы, общие строки, рисунки-связи, свойства), каждая с пределом;
 *   картинки `xl/media` не читаются вовсе.
 * - csv: как текст (UTF-8, BOM, UTF-16, windows-1251), порциями.
 * - xls и прочее: сырые байты как latin1, UTF-8 и UTF-16 в обоих выравниваниях, порциями.
 *
 * Память не растёт с размером файла: держатся порция чтения, хвост каталога и короткие хвосты
 * незавершённых конструкций (знак, сущность, тег) на стыке порций. Любой сбой - отказ
 * (fail closed), как и у проверки в памяти.
 */

/**
 * Потолок таблицы на диске. Канал принимает таблицу до 500 МиБ (`BITRIX24_MAX_TABLE_FILE_BYTES`),
 * а результат правки бывает чуть больше исходника (листы сжаты заново), поэтому запас 100 МиБ.
 */
export const MAX_CHECKED_TABLE_FILE_BYTES = 600 * BYTES_PER_MIB;
/**
 * Предел распакованного размера одной текстовой части (лист, общие строки). Столько же данных
 * листов берётся в разбор сервисом документов (вопрос 8.7), больше - отказ, а не пропуск.
 */
export const MAX_TABLE_PART_UNPACKED_BYTES = 256 * BYTES_PER_MIB;
/** Предел суммы распакованных текстовых частей одной таблицы (защита от зип-бомбы). */
export const MAX_TABLE_UNPACKED_BYTES = 512 * BYTES_PER_MIB;
/**
 * Предел байт от начала центрального каталога до конца файла (каталог, его конец и
 * комментарий). У прайса с сотнями картинок это десятки КиБ.
 */
export const MAX_TABLE_CENTRAL_DIRECTORY_BYTES = 8 * BYTES_PER_MIB;
/** Порция чтения с диска. */
const TABLE_READ_CHUNK_BYTES = BYTES_PER_MIB;
/**
 * Предел незакрытого тега (`<` без `>`), который ждёт следующей порции. В настоящих частях
 * xlsx тег короткий; незакрытый тег длиннее - отказ проверки (fail closed), а не рост памяти.
 */
const MAX_PENDING_TAG_CHARS = BYTES_PER_MIB;
/** Предел незавершённой XML-сущности (`&#000...`) на стыке порций; дальше - отказ проверки. */
const MAX_PENDING_ENTITY_CHARS = 4096;
/** Хвост порции, в котором может начинаться разрезанный знак. */
const TOKEN_CARRY_CHARS = MAX_TOKEN_CHARS - 1;
/** Самый длинный закрывающий тег блока (`</text:p>`). */
const MAX_BLOCK_TAG_CHARS = Math.max(...BLOCK_END_TAG_NAMES.map((name) => `</${name}>`.length));
/** Сигнатура составного документа OLE2 (старый `.xls`). */
const OLE2_SIGNATURE = Uint8Array.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
/** Обязательная часть книги xlsx. */
const XLSX_WORKBOOK_PART = 'xl/workbook.xml';
/** Числовая сущность, ещё не закрытая `;`: `#`, `#12`, `#x5`. */
const NUMERIC_ENTITY_PREFIX = /^#(?:x[0-9a-f]*|\d*)$/i;
/** Самое длинное имя именованной сущности (`quot`, `apos`). */
const MAX_NAMED_ENTITY_CHARS = Math.max(...Object.keys(NAMED_ENTITIES).map((name) => name.length));
/** Байт BOM UTF-16. */
const BOM_FF = 0xff;
const BOM_FE = 0xfe;

/** Пределы потоковой проверки таблицы (в тестах - маленькие). */
export interface TableCheckLimits {
  /** Потолок размера таблицы на диске. */
  maxFileBytes: number;
  /**
   * Общий потолок проверяемого файла. Таблица больше него проверяется, только если содержимое
   * совпадает с расширением (xlsx - zip с книгой, xls - OLE2, csv - не zip и не OLE2).
   */
  generalMaxFileBytes: number;
  /** Предел одной распакованной текстовой части. */
  maxPartUnpackedBytes: number;
  /** Предел суммы распакованных текстовых частей. */
  maxTotalUnpackedBytes: number;
  /** Предел байт от начала центрального каталога до конца файла. */
  maxCentralDirectoryBytes: number;
  /** Порция чтения с диска. */
  chunkBytes: number;
}

/** Пределы по умолчанию. */
export const DEFAULT_TABLE_CHECK_LIMITS: Readonly<TableCheckLimits> = {
  maxFileBytes: MAX_CHECKED_TABLE_FILE_BYTES,
  generalMaxFileBytes: MAX_CHECKED_FILE_BYTES,
  maxPartUnpackedBytes: MAX_TABLE_PART_UNPACKED_BYTES,
  maxTotalUnpackedBytes: MAX_TABLE_UNPACKED_BYTES,
  maxCentralDirectoryBytes: MAX_TABLE_CENTRAL_DIRECTORY_BYTES,
  chunkBytes: TABLE_READ_CHUNK_BYTES,
};

/** Произвольное чтение файла с известным фактическим размером. */
export interface RandomReader {
  /** Фактический размер файла, байт. */
  readonly size: number;
  /** Читает до `length` байт с позиции `position`; короче - достигнут конец файла. */
  read(position: number, length: number): Promise<Uint8Array>;
  /** Закрывает файл; повтор безопасен. */
  close(): Promise<void>;
}

/** Локальный файл: чтение по позиции, размер с диска. */
export async function openLocalReader(path: string): Promise<RandomReader> {
  const handle = await open(path, 'r');
  let size: number;
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new OutgoingFileCheckError('unreadable');
    size = info.size;
  } catch (error) {
    await handle.close();
    throw error;
  }
  let closed = false;
  return {
    size,
    read: async (position, length) => {
      const buffer = new Uint8Array(length);
      let filled = 0;
      while (filled < length) {
        const { bytesRead } = await handle.read(buffer, filled, length - filled, position + filled);
        if (bytesRead <= 0) break;
        filled += bytesRead;
      }
      return buffer.subarray(0, filled);
    },
    close: async () => {
      if (closed) return;
      closed = true;
      await handle.close();
    },
  };
}

/** Прочитать из последовательного дескриптора до `length` байт в начало нового буфера. */
async function readSequential(handle: DiskFileHandle, length: number): Promise<Uint8Array> {
  const buffer = new Uint8Array(length);
  let filled = 0;
  while (filled < length) {
    const read = await handle.read(buffer.subarray(filled));
    if (read <= 0) break;
    filled += read;
  }
  return buffer.subarray(0, filled);
}

/**
 * Файл сетевой шары: открывается только своим способом и читается последовательно. Первый
 * проход узнаёт фактический размер и держит хвост файла (конец каталога и сам каталог), не
 * храня остальное. Дальше чтение по позиции: вперёд - пропуском, назад - переоткрытием;
 * части zip читаются по возрастанию смещения, поэтому переоткрытие одно.
 */
export async function openShareReader(
  openFile: () => Promise<DiskFileHandle>,
  limits: TableCheckLimits,
): Promise<RandomReader> {
  const tailCapacity = Math.max(EOCD_SEARCH_BYTES, limits.maxCentralDirectoryBytes);
  const pieces: Uint8Array[] = [];
  /** Первая порция файла: сигнатура и первые части zip читаются без переоткрытия. */
  let head: Uint8Array = new Uint8Array();
  let kept = 0;
  let size = 0;
  const first = await openFile();
  try {
    for (;;) {
      const piece = await readSequential(first, limits.chunkBytes);
      if (piece.length === 0) break;
      if (size === 0) head = piece;
      size += piece.length;
      if (size > limits.maxFileBytes) throw fileTooLargeError('table', limits.maxFileBytes);
      pieces.push(piece);
      kept += piece.length;
      while (pieces.length > 1 && kept - (pieces[0]?.length ?? 0) >= tailCapacity) {
        kept -= pieces.shift()?.length ?? 0;
      }
    }
  } finally {
    await first.close();
  }
  const tail = Buffer.concat(pieces);
  const tailStart = size - tail.length;
  /** Буфер для пропуска байт вперёд: пропущенное не хранится. */
  const scratch = new Uint8Array(limits.chunkBytes);
  let handle: DiskFileHandle | undefined;
  let cursor = 0;
  const reopen = async (): Promise<DiskFileHandle> => {
    await handle?.close();
    handle = await openFile();
    cursor = 0;
    return handle;
  };
  return {
    size,
    read: async (position, length) => {
      if (position >= tailStart) {
        return new Uint8Array(tail.subarray(position - tailStart, position - tailStart + length));
      }
      if (position + length <= head.length) {
        return new Uint8Array(head.subarray(position, position + length));
      }
      const current = handle !== undefined && position >= cursor ? handle : await reopen();
      while (cursor < position) {
        const step = Math.min(scratch.length, position - cursor);
        const skipped = await current.read(scratch.subarray(0, step));
        if (skipped <= 0) return new Uint8Array();
        cursor += skipped;
      }
      const data = await readSequential(current, length);
      cursor += data.length;
      return data;
    },
    close: async () => {
      const last = handle;
      handle = undefined;
      await last?.close();
    },
  };
}

/** Приёмник текста одного «взгляда»: порции по порядку, затем конец. */
interface TextSink {
  push(text: string): void;
  end(): void;
}

/**
 * Последнее звено: служебные знаки взгляда без повторов в порядке появления. Хвост прошлой
 * порции (на символ короче самого длинного знака) приклеивается к новой: знак на стыке
 * находится, а знак целиком в хвосте уже найден раньше и не повторяется.
 */
class TokenSink implements TextSink {
  readonly tokens: string[] = [];
  private readonly seen = new Set<string>();
  private tail = '';

  push(text: string): void {
    if (text === '') return;
    const joined = this.tail + text;
    for (const token of findUnresolvedTokens(joined)) {
      if (this.seen.has(token)) continue;
      this.seen.add(token);
      this.tokens.push(token);
    }
    this.tail = joined.slice(-TOKEN_CARRY_CHARS);
  }

  end(): void {
    this.tail = '';
  }
}

/** Где начинается незавершённый хвост текста (его ещё может изменить следующая порция). */
type PendingFrom = (text: string) => number;

/**
 * Звено «замена по регулярке» над потоком: та же замена, что у проверки в памяти, но хвост,
 * который может оказаться началом совпадения, ждёт следующей порции. Порция режется только там,
 * где ни одно совпадение не может пересечь разрез, поэтому итог равен замене во всём тексте.
 */
class ReplaceStage implements TextSink {
  private carry = '';

  constructor(
    private readonly next: TextSink,
    private readonly replace: (text: string) => string,
    private readonly pendingFrom: PendingFrom,
    private readonly maxCarry: number,
  ) {}

  push(text: string): void {
    const joined = this.carry + text;
    const cut = this.pendingFrom(joined);
    if (joined.length - cut > this.maxCarry) {
      throw new OutgoingFileCheckError('archive_unsupported');
    }
    this.carry = joined.slice(cut);
    if (cut > 0) this.next.push(this.replace(joined.slice(0, cut)));
  }

  end(): void {
    // Незавершённая конструкция в конце текста остаётся как есть - как у замены целиком.
    if (this.carry !== '') this.next.push(this.replace(this.carry));
    this.carry = '';
    this.next.end();
  }
}

/** Может ли тело после `&` ещё стать сущностью `&lt;`, `&#91;`, `&#x5D;` (нет `;`). */
function isEntityPrefix(body: string): boolean {
  if (body.startsWith('#')) return NUMERIC_ENTITY_PREFIX.test(body);
  if (body.length > MAX_NAMED_ENTITY_CHARS) return false;
  const lower = body.toLowerCase();
  return Object.keys(NAMED_ENTITIES).some((name) => name.startsWith(lower));
}

/**
 * Хвост с последнего `&`, если он ещё может стать сущностью. Сущность не содержит `&` внутри,
 * поэтому решить может только последний; остальные уже совпали или уже не совпадут. Хвост
 * длиннее предела ждал бы числовую сущность из одних цифр: звено откажет по пределу.
 */
function pendingEntity(text: string): number {
  const at = text.lastIndexOf('&');
  if (at < 0) return text.length;
  if (text.charAt(at + 1) !== '#' && text.length - at - 1 > MAX_NAMED_ENTITY_CHARS) {
    return text.length;
  }
  return isEntityPrefix(text.slice(at + 1)) ? at : text.length;
}

/** Хвост `%` или `%5`: следующая порция может дать `%5B` / `%5D`. */
function pendingPercent(text: string): number {
  if (text.endsWith('%5')) return text.length - '%5'.length;
  if (text.endsWith('%')) return text.length - 1;
  return text.length;
}

/** Хвост с последнего `<`, если он ещё может стать закрывающим тегом блока (`</w:p>`). */
function pendingBlockTag(text: string): number {
  const at = text.lastIndexOf('<');
  if (at < 0 || text.length - at >= MAX_BLOCK_TAG_CHARS) return text.length;
  const tail = text.slice(at);
  return BLOCK_END_TAG_NAMES.some((name) => `</${name}>`.startsWith(tail)) ? at : text.length;
}

/**
 * Хвост с первого `<` после последнего `>`: незакрытый тег. Тег снимается от `<` до первого
 * `>`; `<` без `>` до конца текста остаётся текстом - поэтому ждём `>` или конца.
 */
function pendingTag(text: string): number {
  const at = text.indexOf('<', text.lastIndexOf('>') + 1);
  return at < 0 ? text.length : at;
}

/** Декодирование сущностей и скобок `%5B`/`%5D` - как `decodeEntities` проверки в памяти. */
function entityDecoder(next: TextSink): TextSink {
  const brackets = new ReplaceStage(next, decodePercentBrackets, pendingPercent, '%5'.length);
  return new ReplaceStage(brackets, decodeXmlEntityRefs, pendingEntity, MAX_PENDING_ENTITY_CHARS);
}

/** Снятие тегов: конец блока - перевод строки, прочие теги - пусто (как `xmlViews`). */
function tagStripper(next: TextSink): TextSink {
  const strip = new ReplaceStage(
    next,
    (text) => text.replace(ANY_TAG, ''),
    pendingTag,
    MAX_PENDING_TAG_CHARS,
  );
  return new ReplaceStage(
    strip,
    (text) => text.replace(BLOCK_END_TAG, '\n'),
    pendingBlockTag,
    MAX_BLOCK_TAG_CHARS,
  );
}

/** Объединить знаки взглядов в порядке взглядов: как поиск по склеенному тексту всех взглядов. */
function mergeTokens(target: string[], seen: Set<string>, tokens: readonly string[]): void {
  for (const token of tokens) {
    if (seen.has(token)) continue;
    seen.add(token);
    target.push(token);
  }
}

/** Знаки, найденные несколькими взглядами, по порядку взглядов. */
function tokensOfViews(views: readonly TokenSink[]): string[] {
  const tokens: string[] = [];
  const seen = new Set<string>();
  for (const view of views) mergeTokens(tokens, seen, view.tokens);
  return tokens;
}

/** Байтовый поток файла, разобранный на взгляды. */
interface ByteViews {
  push(chunk: Uint8Array): void;
  /** Конец потока: знаки всех взглядов по порядку. */
  end(): string[];
}

/**
 * XML-часть архива: взгляд «с тегами» (значения атрибутов) и «чистый текст» (теги сняты, знак из
 * нескольких фрагментов форматирования склеен) - как `xmlViews`.
 */
function xmlPartViews(): ByteViews {
  const decoder = new TextDecoder('utf-8', { ignoreBOM: true });
  const raw = new TokenSink();
  const stripped = new TokenSink();
  const rawChain = entityDecoder(raw);
  const strippedChain = tagStripper(entityDecoder(stripped));
  const pushText = (text: string): void => {
    rawChain.push(text);
    strippedChain.push(text);
  };
  return {
    push: (chunk) => pushText(decoder.decode(chunk, { stream: true })),
    end: () => {
      pushText(decoder.decode());
      rawChain.end();
      strippedChain.end();
      return tokensOfViews([raw, stripped]);
    },
  };
}

/** Текстовый файл (csv): UTF-16 по BOM, иначе UTF-8 и windows-1251 - как `plainTextViews`. */
function plainTextViews(head: Uint8Array): ByteViews {
  const [first, second] = head;
  if (first === BOM_FF && second === BOM_FE) return utf16Views(false);
  if (first === BOM_FE && second === BOM_FF) return utf16Views(true);
  const utf8 = new TextDecoder('utf-8');
  const utf8View = new TokenSink();
  const cp1251View = new TokenSink();
  return {
    push: (chunk) => {
      utf8View.push(utf8.decode(chunk, { stream: true }));
      cp1251View.push(decodeCp1251(chunk));
    },
    end: () => {
      utf8View.push(utf8.decode());
      return tokensOfViews([utf8View, cp1251View]);
    },
  };
}

/** UTF-16 с BOM; `bigEndian` - байты пар переставляются, нечётный последний байт отбрасывается. */
function utf16Views(bigEndian: boolean): ByteViews {
  const decoder = new TextDecoder('utf-16le');
  const view = new TokenSink();
  /** Байт без пары с конца прошлой порции (только для UTF-16BE). */
  let odd: number | undefined;
  return {
    push: (chunk) => {
      if (!bigEndian) {
        view.push(decoder.decode(chunk, { stream: true }));
        return;
      }
      let bytes = chunk;
      if (odd !== undefined) {
        bytes = new Uint8Array(chunk.length + 1);
        bytes[0] = odd;
        bytes.set(chunk, 1);
      }
      const paired = bytes.length - (bytes.length % 2);
      odd = paired < bytes.length ? bytes[paired] : undefined;
      view.push(decoder.decode(swapPairs(bytes.subarray(0, paired)), { stream: true }));
    },
    end: () => {
      view.push(decoder.decode());
      return view.tokens.slice();
    },
  };
}

/**
 * Сырые байты (xls и прочее): latin1, UTF-8 и UTF-16LE в обоих выравниваниях - как `rawViews`.
 * Отличие одно и намеренное: проверка в памяти смотрит UTF-16 только у файлов до 16 МиБ (иначе
 * взгляд занимал бы вдвое больше памяти, чем файл), потоковая - всегда. Строки xls с
 * кириллицей хранятся в UTF-16, так знак в большом xls тоже находится.
 */
function rawByteViews(): ByteViews {
  const latin1 = new TokenSink();
  const utf8View = new TokenSink();
  const evenView = new TokenSink();
  const oddView = new TokenSink();
  const utf8 = new TextDecoder('utf-8');
  const even = new TextDecoder('utf-16le');
  const shifted = new TextDecoder('utf-16le');
  let started = false;
  return {
    push: (chunk) => {
      latin1.push(Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength).toString('latin1'));
      utf8View.push(utf8.decode(chunk, { stream: true }));
      evenView.push(even.decode(chunk, { stream: true }));
      oddView.push(shifted.decode(started ? chunk : chunk.subarray(1), { stream: true }));
      started = true;
    },
    end: () => {
      utf8View.push(utf8.decode());
      evenView.push(even.decode());
      oddView.push(shifted.decode());
      return tokensOfViews([latin1, utf8View, evenView, oddView]);
    },
  };
}

/** Порции диапазона файла; файл кончился раньше - битый архив. */
async function* readRange(
  reader: RandomReader,
  start: number,
  length: number,
  chunkBytes: number,
): AsyncGenerator<Uint8Array> {
  const end = start + length;
  for (let position = start; position < end; ) {
    const chunk = await reader.read(position, Math.min(chunkBytes, end - position));
    if (chunk.length === 0) throw new OutgoingFileCheckError('broken_archive');
    position += chunk.length;
    yield chunk;
  }
}

/** Распакованные порции deflate-данных диапазона (порции распаковщика по 16 КиБ). */
async function* inflateRange(
  reader: RandomReader,
  start: number,
  length: number,
  chunkBytes: number,
): AsyncGenerator<Uint8Array> {
  const inflater = createInflateRaw();
  const source = Readable.from(readRange(reader, start, length, chunkBytes));
  // Сбой чтения (обрезанный файл) доходит до цикла ниже через распаковщик, а не теряется.
  source.on('error', (error: unknown) => {
    inflater.destroy(error instanceof Error ? error : new Error(String(error)));
  });
  source.pipe(inflater);
  try {
    for await (const piece of inflater) yield piece as Uint8Array;
  } finally {
    source.destroy();
    inflater.destroy();
  }
}

/** Остаток бюджета распаковки таблицы. */
interface UnpackBudget {
  left: number;
}

/** Распаковать текстовую часть потоком и найти в ней знаки. */
async function partTokens(
  reader: RandomReader,
  entry: ZipEntry,
  limits: TableCheckLimits,
  budget: UnpackBudget,
): Promise<string[]> {
  if ((entry.flags & ZIP_FLAG_ENCRYPTED) !== 0) {
    throw new OutgoingFileCheckError('archive_unsupported');
  }
  const allowed = Math.min(limits.maxPartUnpackedBytes, budget.left);
  if (entry.uncompressedSize > allowed) throw new OutgoingFileCheckError('archive_too_large');
  const header = Buffer.from(await reader.read(entry.localOffset, LOCAL_HEADER_SIZE));
  const start = localDataOffset(header, entry.localOffset);
  if (start + entry.compressedSize > reader.size) {
    throw new OutgoingFileCheckError('broken_archive');
  }
  let pieces: AsyncIterable<Uint8Array>;
  if (entry.method === ZIP_METHOD_STORED) {
    if (entry.compressedSize > allowed) throw new OutgoingFileCheckError('archive_too_large');
    pieces = readRange(reader, start, entry.compressedSize, limits.chunkBytes);
  } else if (entry.method === ZIP_METHOD_DEFLATE) {
    pieces = inflateRange(reader, start, entry.compressedSize, limits.chunkBytes);
  } else {
    throw new OutgoingFileCheckError('archive_unsupported');
  }
  const views = xmlPartViews();
  let unpacked = 0;
  for await (const piece of pieces) {
    unpacked += piece.length;
    // Заявленный в каталоге размер может лгать: предел действует и на сам поток.
    if (unpacked > allowed) throw new OutgoingFileCheckError('archive_too_large');
    views.push(piece);
  }
  budget.left -= unpacked;
  return [...findUnresolvedTokens(entry.name), ...views.end()];
}

/**
 * zip с диска: каталог с хвоста файла, затем текстовые части по возрастанию смещения (для
 * шары - один проход вперёд). Знаки собираются в порядке каталога, как у проверки в памяти.
 */
async function zipTokens(
  reader: RandomReader,
  limits: TableCheckLimits,
  requireWorkbook: boolean,
): Promise<string[]> {
  const tailLength = Math.min(reader.size, EOCD_SEARCH_BYTES);
  const tail = Buffer.from(await reader.read(reader.size - tailLength, tailLength));
  const eocd = findEndOfCentralDirectory(tail);
  if (eocd < 0) throw new OutgoingFileCheckError('broken_archive');
  const { total, offset } = readEndOfCentralDirectory(tail, eocd);
  if (offset > reader.size) throw new OutgoingFileCheckError('broken_archive');
  if (reader.size - offset > limits.maxCentralDirectoryBytes) {
    throw new OutgoingFileCheckError('archive_too_large');
  }
  // Каталог обычно целиком в уже прочитанном хвосте; иначе - одно чтение не больше предела.
  const tailStart = reader.size - tail.length;
  const directory =
    offset >= tailStart
      ? tail.subarray(offset - tailStart)
      : Buffer.from(await reader.read(offset, reader.size - offset));
  const entries = readCentralEntries(directory, 0, total);
  if (requireWorkbook && !entries.some((entry) => entry.name === XLSX_WORKBOOK_PART)) {
    // Без книги это не таблица: для неё действует общий предел прочих файлов.
    throw fileTooLargeError('other', limits.generalMaxFileBytes);
  }
  const textParts = entries
    .map((entry, order) => ({ entry, order }))
    .filter(({ entry }) => ZIP_TEXT_PART.test(entry.name))
    .sort((a, b) => a.entry.localOffset - b.entry.localOffset || a.order - b.order);
  const found = new Map<number, string[]>();
  const budget: UnpackBudget = { left: limits.maxTotalUnpackedBytes };
  for (const { entry, order } of textParts) {
    found.set(order, await partTokens(reader, entry, limits, budget));
  }
  const tokens: string[] = [];
  const seen = new Set<string>();
  for (const order of [...found.keys()].sort((a, b) => a - b)) {
    mergeTokens(tokens, seen, found.get(order) ?? []);
  }
  return tokens;
}

/** Начинаются ли байты с сигнатуры OLE2. */
function looksLikeOle2(head: Uint8Array): boolean {
  return OLE2_SIGNATURE.every((byte, index) => head[index] === byte);
}

/** Совпадает ли содержимое с видом таблицы: xlsx - zip, xls - OLE2, csv - ни то ни другое. */
function contentMatches(kind: TableFileKind, head: Uint8Array): boolean {
  if (kind === 'xlsx') return looksLikeZip(head);
  if (kind === 'xls') return looksLikeOle2(head);
  return !looksLikeZip(head) && !looksLikeOle2(head);
}

/** Открыть файл на чтение по позиции: локальный - напрямую, шару - её способом. */
async function openReader(disk: DiskFile, limits: TableCheckLimits): Promise<RandomReader> {
  return disk.open === undefined ? openLocalReader(disk.path) : openShareReader(disk.open, limits);
}

/**
 * Знаки в таблице с диска, без чтения файла целиком.
 *
 * @param reader Открытый файл.
 * @param name Имя файла (по расширению - вид таблицы и способ чтения текста).
 * @param limits Пределы проверки.
 * @returns Уникальные знаки в порядке появления (пусто - файл чистый или пустой).
 * @throws OutgoingFileCheckError Файл слишком велик, содержимое не совпадает с расширением у
 *   таблицы больше общего потолка, битый архив, зип-бомба, незакрытая конструкция.
 */
export async function scanTableTokens(
  reader: RandomReader,
  name: string,
  limits: TableCheckLimits,
): Promise<string[]> {
  if (reader.size > limits.maxFileBytes) throw fileTooLargeError('table', limits.maxFileBytes);
  if (reader.size === 0) return [];
  const head = await reader.read(0, OLE2_SIGNATURE.length);
  const kind = tableKindOf(name);
  // Выше общего потолка принимаются только таблицы (решение владельца 08.12): содержимое
  // должно совпасть с расширением, переименованный PDF или архив получает прежний отказ.
  const large = reader.size > limits.generalMaxFileBytes;
  if (large && (kind === null || !contentMatches(kind, head))) {
    throw fileTooLargeError('other', limits.generalMaxFileBytes);
  }
  if (looksLikeZip(head)) {
    try {
      return await zipTokens(reader, limits, large && kind === 'xlsx');
    } catch (error) {
      if (error instanceof OutgoingFileCheckError) throw error;
      throw new OutgoingFileCheckError('broken_archive', { cause: error });
    }
  }
  const views = PLAIN_TEXT_EXTENSION.test(name) ? plainTextViews(head) : rawByteViews();
  for await (const chunk of readRange(reader, 0, reader.size, limits.chunkBytes)) {
    views.push(chunk);
  }
  return views.end();
}

/**
 * Знаки в таблице на диске (xlsx, xls, csv) потоком: файл открывается сам, читается порциями и
 * закрывается при любом исходе.
 *
 * @param disk Файл на диске (локальный или шары со своим способом открытия).
 * @param name Имя файла, с которым он уйдёт сотруднику.
 * @param limits Пределы проверки.
 */
export async function findDiskTableTokens(
  disk: DiskFile,
  name: string,
  limits: TableCheckLimits = DEFAULT_TABLE_CHECK_LIMITS,
): Promise<string[]> {
  if (disk.size > limits.maxFileBytes) throw fileTooLargeError('table', limits.maxFileBytes);
  const reader = await openReader(disk, limits);
  try {
    return await scanTableTokens(reader, name, limits);
  } finally {
    await reader.close();
  }
}
