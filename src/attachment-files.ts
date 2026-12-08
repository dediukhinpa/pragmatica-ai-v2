import { createHash } from 'node:crypto';
import { open } from 'node:fs/promises';
import type { BitrixAttachment, DiskFile, DiskFileHandle } from '@business-ai/core';
import { BYTES_PER_MIB } from './table-files';

/**
 * Вложения Bitrix24 на диске (платформа 1.3.3, `B24_ATTACHMENT_MAX_TABLE_BYTES`). Таблица
 * (xlsx, xls, csv) больше общего предела вложения приходит не байтами, а файлом спула:
 * `BitrixAttachment.file` (`DiskFile`), `bytes` пустые; файл живёт до `release()` результата
 * чтения. Проект собирается и на 1.3.2, где поля `file` в типе нет, поэтому оно берётся по форме
 * (`unknown` и проверка), а не по типу. Без `file` всё как раньше: содержимое в `bytes`.
 */

/**
 * Прежний потолок вложения в памяти, байт: 100 МиБ (`B24_ATTACHMENT_MAX_BYTES` платформа не даёт
 * поднять выше). Пути, которым без байтов никак (заполнение формы, шаблон сайта), читают файл с
 * диска в память, только если он не больше этого: столько они получали и до 1.3.3.
 */
export const ATTACHMENT_MEMORY_MAX_BYTES = 100 * BYTES_PER_MIB;

/** Порция чтения файла с диска (хэш, начало текста). */
const READ_CHUNK_BYTES = BYTES_PER_MIB;
/** Наибольшая длина символа UTF-8 в байтах: столько байт начала файла хватает на символ. */
const UTF8_MAX_BYTES_PER_CHAR = 4;
/** Маска и признак байта продолжения UTF-8 (`10xxxxxx`). */
const UTF8_CONTINUATION_MASK = 0xc0;
const UTF8_CONTINUATION = 0x80;
/** Признаки первого байта символа UTF-8 из 2, 3 и 4 байт. */
const UTF8_LEAD_2 = 0xc0;
const UTF8_LEAD_3 = 0xe0;
const UTF8_LEAD_4 = 0xf0;
const UTF8_LEAD_2_MASK = 0xe0;
const UTF8_LEAD_3_MASK = 0xf0;
const UTF8_LEAD_4_MASK = 0xf8;
const UTF8_LEN_2 = 2;
const UTF8_LEN_3 = 3;
const UTF8_LEN_4 = 4;

/** Похоже ли значение на `DiskFile`: непустой путь, конечный размер, `open` - функция или нет. */
function isDiskFile(value: unknown): value is DiskFile {
  if (typeof value !== 'object' || value === null) return false;
  const shape = value as { path?: unknown; size?: unknown; open?: unknown };
  return (
    typeof shape.path === 'string' &&
    shape.path !== '' &&
    typeof shape.size === 'number' &&
    Number.isFinite(shape.size) &&
    shape.size >= 0 &&
    (shape.open === undefined || typeof shape.open === 'function')
  );
}

/**
 * Файл спула у вложения (платформа 1.3.3) или `undefined`, если содержимое в `bytes`.
 *
 * @param attachment Скачанное вложение.
 */
export function attachmentDiskFile(attachment: object): DiskFile | undefined {
  const file: unknown = (attachment as { file?: unknown }).file;
  return isDiskFile(file) ? file : undefined;
}

/**
 * Размер вложения, байт: у файла на диске - его размер, иначе длина `bytes`.
 *
 * @param attachment Скачанное вложение.
 */
export function attachmentSize(attachment: BitrixAttachment): number {
  return attachmentDiskFile(attachment)?.size ?? attachment.bytes.length;
}

/** Читатель файла по порциям: собственный дескриптор шары (`open`) либо путь. */
async function openReader(file: DiskFile): Promise<DiskFileHandle> {
  if (file.open !== undefined) return file.open();
  const handle = await open(file.path, 'r');
  return {
    read: async (buffer: Uint8Array): Promise<number> =>
      (await handle.read(buffer, 0, buffer.length, null)).bytesRead,
    close: async (): Promise<void> => handle.close(),
  };
}

/**
 * Пройти файл порциями с начала; `take` возвращает false, когда дальше читать не нужно.
 * В памяти одновременно одна порция.
 */
async function eachChunk(file: DiskFile, take: (chunk: Uint8Array) => boolean): Promise<void> {
  const reader = await openReader(file);
  try {
    for (;;) {
      const buffer = new Uint8Array(READ_CHUNK_BYTES);
      const read = await reader.read(buffer);
      if (read <= 0 || !take(buffer.subarray(0, read))) return;
    }
  } finally {
    await reader.close();
  }
}

/**
 * sha256 содержимого вложения (hex). Файл на диске хэшируется потоком, в память целиком не
 * читается; значение то же, что у хэша тех же байтов в памяти.
 *
 * @param attachment Скачанное вложение.
 */
export async function attachmentSha256(attachment: BitrixAttachment): Promise<string> {
  const hash = createHash('sha256');
  const disk = attachmentDiskFile(attachment);
  if (disk === undefined) return hash.update(attachment.bytes).digest('hex');
  await eachChunk(disk, (chunk) => {
    hash.update(chunk);
    return true;
  });
  return hash.digest('hex');
}

/** Без неполного символа UTF-8 в конце (обрезанное начало файла не должно ломать разбор). */
function withoutPartialUtf8(bytes: Uint8Array): Uint8Array {
  let start = bytes.length - 1;
  const lowest = Math.max(0, bytes.length - UTF8_MAX_BYTES_PER_CHAR);
  while (start > lowest && ((bytes[start] ?? 0) & UTF8_CONTINUATION_MASK) === UTF8_CONTINUATION) {
    start -= 1;
  }
  const lead = bytes[start] ?? 0;
  let need = 1;
  if ((lead & UTF8_LEAD_4_MASK) === UTF8_LEAD_4) need = UTF8_LEN_4;
  else if ((lead & UTF8_LEAD_3_MASK) === UTF8_LEAD_3) need = UTF8_LEN_3;
  else if ((lead & UTF8_LEAD_2_MASK) === UTF8_LEAD_2) need = UTF8_LEN_2;
  return start + need > bytes.length ? bytes.subarray(0, start) : bytes;
}

/**
 * Начало текстового файла с диска (csv): столько байт, чтобы хватило на `maxChars` символов.
 * Текст вложения модели всё равно обрезается по лимиту символов, поэтому файл в сотни МиБ
 * целиком не читается.
 *
 * @param file Файл на диске.
 * @param maxChars Сколько символов текста нужно.
 * @returns Байты начала (без неполного последнего символа) и признак, что файл длиннее.
 */
export async function readTextHead(
  file: DiskFile,
  maxChars: number,
): Promise<{ bytes: Uint8Array; truncated: boolean }> {
  const want = Math.max(0, Math.floor(maxChars)) * UTF8_MAX_BYTES_PER_CHAR;
  const parts: Uint8Array[] = [];
  let have = 0;
  if (want > 0) {
    await eachChunk(file, (chunk) => {
      const part = chunk.subarray(0, Math.min(chunk.length, want - have));
      parts.push(part);
      have += part.length;
      return have < want;
    });
  }
  const head = Buffer.concat(parts);
  const truncated = file.size > have;
  return { bytes: truncated ? withoutPartialUtf8(head) : new Uint8Array(head), truncated };
}

/** Вложение с содержимым в памяти либо отказ: файл больше {@link ATTACHMENT_MEMORY_MAX_BYTES}. */
export type InMemoryAttachment =
  | { ok: true; attachment: BitrixAttachment }
  | { ok: false; limitBytes: number };

/**
 * Вложение с байтами в памяти для путей, которым без `Uint8Array` никак. Без файла на диске -
 * то же вложение. Файл на диске читается, только если он не больше `maxBytes`; читать надо до
 * `release()` результата чтения (он удаляет файл спула).
 *
 * @param attachment Скачанное вложение.
 * @param maxBytes Предел чтения в память, байт.
 */
export async function attachmentInMemory(
  attachment: BitrixAttachment,
  maxBytes: number = ATTACHMENT_MEMORY_MAX_BYTES,
): Promise<InMemoryAttachment> {
  const disk = attachmentDiskFile(attachment);
  if (disk === undefined) return { ok: true, attachment };
  if (disk.size > maxBytes) return { ok: false, limitBytes: maxBytes };
  const parts: Uint8Array[] = [];
  let have = 0;
  let over = false;
  await eachChunk(disk, (chunk) => {
    have += chunk.length;
    // Заявленный размер мог соврать: больше предела в память не берём.
    over = have > maxBytes;
    if (!over) parts.push(chunk);
    return !over;
  });
  if (over) return { ok: false, limitBytes: maxBytes };
  const { file: _file, ...rest } = attachment as BitrixAttachment & { file?: unknown };
  return { ok: true, attachment: { ...rest, bytes: new Uint8Array(Buffer.concat(parts)) } };
}

/**
 * Причина отказа: вложение больше предела чтения в память на этом пути (для пометки
 * «не удалось прочитать вложение X (причина)»).
 *
 * @param limitBytes Предел, байт.
 */
export function attachmentTooLargeWhy(limitBytes: number): string {
  const limit = `${Math.floor(limitBytes / BYTES_PER_MIB)} МиБ`;
  return `файл больше ${limit}: здесь он читается целиком, а такие файлы - до ${limit}`;
}

/**
 * Пометка для сотрудника и модели: вложение больше предела чтения в память на этом пути.
 *
 * @param name Имя файла (уже безопасное для показа).
 * @param limitBytes Предел, байт.
 */
export function attachmentTooLargeText(name: string, limitBytes: number): string {
  return `не удалось прочитать вложение ${name} (${attachmentTooLargeWhy(limitBytes)})`;
}
