import { crc32 } from 'node:zlib';

/**
 * ZIP с фото для сотрудника. Записи без сжатия (jpeg и png уже сжаты), имена в UTF-8, только
 * относительные имена без каталогов: архив не может выйти из папки распаковки (zip-slip).
 */

/** Предел длины имени записи без расширения. */
export const ZIP_NAME_MAX_CHARS = 120;
/** Размер одного архива, байт: с запасом под вложение чата; больше - несколько архивов. */
export const ZIP_PART_MAX_BYTES = 18 * 1024 * 1024;
/** Имена, которые Windows не принимает как файлы (с любым расширением). */
const RESERVED_NAMES = /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])$/i;
// eslint-disable-next-line no-control-regex
const FORBIDDEN = /[\u0000-\u001F\u007F-\u009F<>:"|?*\\/]/g;
const ZIP_LOCAL = 0x04034b50;
const ZIP_CENTRAL = 0x02014b50;
const ZIP_END = 0x06054b50;
/** Версия для распаковки 2.0 и флаг «имя в UTF-8». */
const ZIP_VERSION = 20;
const ZIP_UTF8_FLAG = 0x0800;
const ZIP_METHOD_STORED = 0;
/** Дата и время MS-DOS: 2026-01-01 00:00 (фиксированы, архив воспроизводим). */
const DOS_DATE = ((2026 - 1980) << 9) | (1 << 5) | 1;
const DOS_TIME = 0;
const LOCAL_HEADER_BYTES = 30;
const CENTRAL_HEADER_BYTES = 46;
const END_RECORD_BYTES = 22;
const ZIP_MAX_ENTRIES = 0xfffe;

/**
 * Безопасное имя записи: без разделителей путей, управляющих и нулевых знаков, без ведущих
 * точек и «..», без зарезервированных имён, не длиннее предела. Расширение сохраняется.
 */
export function safeEntryName(raw: string, fallback = 'photo'): string {
  const dot = raw.lastIndexOf('.');
  const hasExt = dot > 0 && raw.length - dot <= 6;
  const stemRaw = hasExt ? raw.slice(0, dot) : raw;
  const extRaw = hasExt ? raw.slice(dot + 1) : '';
  let stem = stemRaw
    .replace(FORBIDDEN, ' ')
    .replace(/\.{2,}/g, '.')
    .replace(/\s+/g, '_')
    .replace(/^[._\s-]+|[._\s]+$/g, '')
    .slice(0, ZIP_NAME_MAX_CHARS);
  if (stem === '' || RESERVED_NAMES.test(stem)) stem = stem === '' ? fallback : `${stem}_`;
  const ext = extRaw.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 5);
  return ext === '' ? stem : `${stem}.${ext}`;
}

/** Имена записей без повторов (без учёта регистра): повтор получает суффикс `_2`, `_3`. */
export function uniqueEntryNames(names: readonly string[]): string[] {
  const used = new Set<string>();
  return names.map((name) => {
    const safe = safeEntryName(name);
    const dot = safe.lastIndexOf('.');
    const stem = dot > 0 ? safe.slice(0, dot) : safe;
    const ext = dot > 0 ? safe.slice(dot) : '';
    let candidate = safe;
    for (let n = 2; used.has(candidate.toLowerCase()); n += 1) candidate = `${stem}_${n}${ext}`;
    used.add(candidate.toLowerCase());
    return candidate;
  });
}

export interface ZipEntryInput {
  name: string;
  bytes: Uint8Array;
}

/** Собрать ZIP из записей; имена должны быть уже безопасными (`uniqueEntryNames`). */
export function buildZip(entries: readonly ZipEntryInput[]): Uint8Array {
  if (entries.length > ZIP_MAX_ENTRIES) throw new RangeError('В архиве слишком много файлов.');
  const encoder = new TextEncoder();
  const chunks: Uint8Array[] = [];
  const central: Uint8Array[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = encoder.encode(entry.name);
    const crc = crc32(entry.bytes) >>> 0;
    const local = new DataView(new ArrayBuffer(LOCAL_HEADER_BYTES));
    local.setUint32(0, ZIP_LOCAL, true);
    local.setUint16(4, ZIP_VERSION, true);
    local.setUint16(6, ZIP_UTF8_FLAG, true);
    local.setUint16(8, ZIP_METHOD_STORED, true);
    local.setUint16(10, DOS_TIME, true);
    local.setUint16(12, DOS_DATE, true);
    local.setUint32(14, crc, true);
    local.setUint32(18, entry.bytes.length, true);
    local.setUint32(22, entry.bytes.length, true);
    local.setUint16(26, name.length, true);
    local.setUint16(28, 0, true);
    chunks.push(new Uint8Array(local.buffer), name, entry.bytes);
    const head = new DataView(new ArrayBuffer(CENTRAL_HEADER_BYTES));
    head.setUint32(0, ZIP_CENTRAL, true);
    head.setUint16(4, ZIP_VERSION, true);
    head.setUint16(6, ZIP_VERSION, true);
    head.setUint16(8, ZIP_UTF8_FLAG, true);
    head.setUint16(10, ZIP_METHOD_STORED, true);
    head.setUint16(12, DOS_TIME, true);
    head.setUint16(14, DOS_DATE, true);
    head.setUint32(16, crc, true);
    head.setUint32(20, entry.bytes.length, true);
    head.setUint32(24, entry.bytes.length, true);
    head.setUint16(28, name.length, true);
    head.setUint32(42, offset, true);
    central.push(new Uint8Array(head.buffer), name);
    offset += LOCAL_HEADER_BYTES + name.length + entry.bytes.length;
  }
  const centralSize = central.reduce((sum, part) => sum + part.length, 0);
  const end = new DataView(new ArrayBuffer(END_RECORD_BYTES));
  end.setUint32(0, ZIP_END, true);
  end.setUint16(8, entries.length, true);
  end.setUint16(10, entries.length, true);
  end.setUint32(12, centralSize, true);
  end.setUint32(16, offset, true);
  const all = [...chunks, ...central, new Uint8Array(end.buffer)];
  const out = new Uint8Array(all.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of all) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

/** Размер архива из записей: заголовки дважды плюс имена и данные. */
export function zipSizeOf(entries: readonly ZipEntryInput[]): number {
  const encoder = new TextEncoder();
  return (
    END_RECORD_BYTES +
    entries.reduce(
      (sum, entry) =>
        sum +
        LOCAL_HEADER_BYTES +
        CENTRAL_HEADER_BYTES +
        2 * encoder.encode(entry.name).length +
        entry.bytes.length,
      0,
    )
  );
}

/** Разбить записи на архивы не больше `limit` байт; одна запись больше предела идёт отдельно. */
export function splitForZip<T extends ZipEntryInput>(
  entries: readonly T[],
  limit = ZIP_PART_MAX_BYTES,
): T[][] {
  const parts: T[][] = [];
  let current: T[] = [];
  for (const entry of entries) {
    const next = [...current, entry];
    if (current.length > 0 && zipSizeOf(next) > limit) {
      parts.push(current);
      current = [entry];
    } else {
      current = next;
    }
  }
  if (current.length > 0) parts.push(current);
  return parts;
}
