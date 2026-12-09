import { crc32, deflateRawSync } from 'node:zlib';

/**
 * Сборка zip из текстовых частей (deflate, без zip64): так устроены xlsx и docx. Общая для
 * анкеты обновления (xlsx) и списка поставщиков в Word (docx): отдельная зависимость ради
 * нескольких XML не нужна. Вынесено из `xlsx-form-workbook.ts` без изменений поведения.
 */

const ZIP_LOCAL_SIGNATURE = 0x04034b50;
const ZIP_CENTRAL_SIGNATURE = 0x02014b50;
const ZIP_END_SIGNATURE = 0x06054b50;
/** Версия формата 2.0: с неё поддерживается deflate. */
const ZIP_VERSION = 20;
const ZIP_DEFLATE = 8;
/** 01.01.1980: время сборки в файл не пишется, одинаковые данные дают одинаковый файл. */
const ZIP_DATE = 0x21;
const ZIP_LOCAL_SIZE = 30;
const ZIP_CENTRAL_SIZE = 46;
const ZIP_END_SIZE = 22;

/** Общая часть локального и центрального заголовков: от версии до длины имени. */
function zipEntryFields(
  name: Buffer,
  content: { crc: number; packed: Buffer; size: number },
): Buffer {
  const fields = Buffer.alloc(ZIP_LOCAL_SIZE - 4);
  fields.writeUInt16LE(ZIP_VERSION, 0);
  fields.writeUInt16LE(0, 2);
  fields.writeUInt16LE(ZIP_DEFLATE, 4);
  fields.writeUInt16LE(0, 6);
  fields.writeUInt16LE(ZIP_DATE, 8);
  fields.writeUInt32LE(content.crc, 10);
  fields.writeUInt32LE(content.packed.length, 14);
  fields.writeUInt32LE(content.size, 18);
  fields.writeUInt16LE(name.length, 22);
  return fields;
}

/**
 * Собрать zip из частей (без zip64: анкета ограничена размером вложения чата, список Word -
 * сотнями строк).
 */
export function zipTextParts(parts: ReadonlyArray<[path: string, xml: string]>): Buffer {
  return zipParts(parts.map(([path, xml]) => [path, Buffer.from(xml, 'utf8')]));
}

/**
 * Собрать zip из частей с готовыми байтами (patch-147: пустой шаблон пересобирается с теми же
 * картинками и прочими двоичными частями). Порядок частей сохраняется.
 */
export function zipParts(parts: ReadonlyArray<[path: string, data: Uint8Array]>): Buffer {
  const local: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const [path, bytes] of parts) {
    const name = Buffer.from(path, 'utf8');
    const data = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const packed = deflateRawSync(data);
    const fields = zipEntryFields(name, { crc: crc32(data), packed, size: data.length });
    const localHead = Buffer.alloc(4);
    localHead.writeUInt32LE(ZIP_LOCAL_SIGNATURE, 0);
    local.push(localHead, fields, name, packed);
    const centralHead = Buffer.alloc(6);
    centralHead.writeUInt32LE(ZIP_CENTRAL_SIGNATURE, 0);
    centralHead.writeUInt16LE(ZIP_VERSION, 4);
    // Комментарий, диск и атрибуты нулевые, в конце - смещение локального заголовка.
    const centralTail = Buffer.alloc(ZIP_CENTRAL_SIZE - centralHead.length - fields.length);
    centralTail.writeUInt32LE(offset, centralTail.length - 4);
    central.push(centralHead, fields, centralTail, name);
    offset += ZIP_LOCAL_SIZE + name.length + packed.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(ZIP_END_SIZE);
  end.writeUInt32LE(ZIP_END_SIGNATURE, 0);
  end.writeUInt16LE(parts.length, 8);
  end.writeUInt16LE(parts.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, directory, end]);
}
