#!/usr/bin/env bun
/**
 * Генератор синтетического xlsx для проверок таблиц до 500 МиБ (п.13 от 07.12).
 *
 * Лист устроен как у прайса: «Артикул», «Название», «Цена», «Остаток» и N строк. Файл добирается
 * до заданного размера M картинками в `xl/media` (случайные байты, без сжатия), привязанными к
 * листу рисунком (`xl/drawings/drawing1.xml`, якорь на две ячейки). Случайные байты не сжимаются,
 * поэтому размер файла на диске равен заданному и gzip/zip его не уменьшают - так выглядят
 * настоящие прайсы с фотографиями товаров. Боевых данных нет: всё синтетика.
 *
 * Пишет потоком на диск: картинки и лист порциями по `chunkBytes`, локальные заголовки zip
 * дописываются позиционной записью (CRC и размеры), поэтому память не растёт с размером файла.
 * zip64 не поддерживается: размер до 4 ГиБ (для таблиц до 500 МиБ хватает).
 *
 * Запуск:
 *   bun tools/synthetic-xlsx.ts --out /tmp/price.xlsx --size 500MiB --rows 20000 --images 400
 *   необязательно: --seed 7 (повторяемые байты), --marker '[PHONE_1]' (текст в первой строке).
 * Итог - одна строка JSON в stdout. Файлы больше свободного места не создавать.
 */

import { createCipheriv, createHash } from 'node:crypto';
import { open, type FileHandle } from 'node:fs/promises';
import { Readable, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { crc32, createDeflateRaw, deflateRawSync } from 'node:zlib';

const BYTES_PER_KIB = 1024;
const BYTES_PER_MIB = BYTES_PER_KIB * BYTES_PER_KIB;
const BYTES_PER_GIB = BYTES_PER_KIB * BYTES_PER_MIB;
/** Порция записи по умолчанию. */
export const DEFAULT_CHUNK_BYTES = BYTES_PER_MIB;
/** Строк листа, которые собираются в одну порцию текста перед сжатием. */
const ROWS_PER_BATCH = 500;
/** Предел числа картинок: рисунок листа собирается в памяти (около 1 КиБ на картинку). */
export const MAX_IMAGES = 10_000;
/** Без zip64 смещения и размеры - 32 бита. */
export const MAX_FILE_BYTES = 0xffff_ffff;
/** Картинка короче сигнатуры PNG и пары байт шума не бывает. */
const MIN_IMAGE_BYTES = 16;

// Структура zip (APPNOTE 4.3): сигнатуры, размеры и смещения полей.
const LOCAL_SIGNATURE = 0x04034b50;
const CENTRAL_SIGNATURE = 0x02014b50;
const END_SIGNATURE = 0x06054b50;
const LOCAL_HEADER_SIZE = 30;
const CENTRAL_HEADER_SIZE = 46;
const END_RECORD_SIZE = 22;
const LOCAL_CRC_OFFSET = 14;
const ZIP_VERSION = 20;
/** Флаг 11: имена в UTF-8. */
const FLAG_UTF8 = 0x0800;
const METHOD_STORED = 0;
const METHOD_DEFLATE = 8;
/** Дата и время записи в формате DOS: 2026-01-01 00:00 (постоянные, файл повторяем). */
const DOS_TIME = 0;
const DOS_DATE = ((2026 - 1980) << 9) | (1 << 5) | 1;

/** Сигнатура PNG в начале каждой картинки: просмотрщики видят png, дальше - шум. */
const PNG_SIGNATURE = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
/** Шифр для повторяемого потока случайных байт: AES-CTR по нулям с ключом из зерна. */
const NOISE_CIPHER = 'aes-256-ctr';
const NOISE_IV_BYTES = 16;

/** Размер картинки на листе (EMU) и шаг якорей по строкам. */
const IMAGE_EMU = 952_500;
const ANCHOR_ROWS = 6;
/** Столбец картинок справа от данных (E = 4 с нуля). */
const IMAGE_COLUMN = 5;
const IMAGE_COLUMN_SPAN = 2;
const PRICE_MODULUS = 1_000_000;
const PRICE_STEP = 7919;
const STOCK_MODULUS = 500;
const STOCK_STEP = 13;
const CENTS = 100;

const NS_MAIN = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const NS_REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const NS_PKG_REL = 'http://schemas.openxmlformats.org/package/2006/relationships';
const NS_DRAWING = 'http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing';
const NS_A = 'http://schemas.openxmlformats.org/drawingml/2006/main';
const XML_HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';

/** Шапка листа как у прайса. */
export const PRICE_HEADER = ['Артикул', 'Название', 'Цена', 'Остаток'] as const;

/** Параметры генератора. */
export interface SyntheticXlsxOptions {
  /** Путь результата (перезаписывается). */
  out: string;
  /** Размер файла, байт: картинки добирают ровно до него. */
  sizeBytes: number;
  /** Строк данных на листе (без шапки). */
  rows: number;
  /** Картинок в `xl/media`, не меньше одной. */
  images: number;
  /** Зерно случайных байт: одинаковые параметры - одинаковый файл. */
  seed?: number | undefined;
  /** Текст в названии первой строки (например, служебный знак для проверки исходящих). */
  marker?: string | undefined;
  /** Порция записи, байт (в тестах меньше). */
  chunkBytes?: number | undefined;
}

/** Итог генерации. */
export interface SyntheticXlsxResult {
  path: string;
  bytes: number;
  rows: number;
  images: number;
  /** Байт картинок всего (без заголовков zip). */
  imageBytes: number;
  /** Самая длинная запись на диск за раз: показывает, что файл не собирался в памяти. */
  maxWriteBytes: number;
}

/** Запись центрального каталога. */
interface CentralEntry {
  name: Buffer;
  method: number;
  crc: number;
  compressedSize: number;
  size: number;
  offset: number;
}

/** Запись файла по позициям с учётом самой длинной записи. */
class PositionalWriter {
  position = 0;
  maxWriteBytes = 0;

  constructor(private readonly handle: FileHandle) {}

  /** Дописать байты в конец. */
  async append(bytes: Uint8Array): Promise<void> {
    await this.writeAt(bytes, this.position);
    this.position += bytes.length;
  }

  /** Записать байты по позиции (заголовок части после её данных). */
  async writeAt(bytes: Uint8Array, position: number): Promise<void> {
    this.maxWriteBytes = Math.max(this.maxWriteBytes, bytes.length);
    let written = 0;
    while (written < bytes.length) {
      const { bytesWritten } = await this.handle.write(
        bytes,
        written,
        bytes.length - written,
        position + written,
      );
      written += bytesWritten;
    }
  }
}

/** Экранировать текст для XML. */
function escapeXml(text: string): string {
  return text.replace(/[<>&"]/g, (char) => `&#${char.charCodeAt(0)};`);
}

/** Буква столбца по номеру с нуля (A..Z хватает: столбцов четыре плюс картинки). */
function columnLetter(index: number): string {
  return String.fromCharCode('A'.charCodeAt(0) + index);
}

/** Ячейка со строкой. */
function textCell(ref: string, text: string): string {
  return `<c r="${ref}" t="inlineStr"><is><t>${escapeXml(text)}</t></is></c>`;
}

/** Ячейка с числом. */
function numberCell(ref: string, value: number): string {
  return `<c r="${ref}"><v>${value}</v></c>`;
}

/** Строка прайса номер `index` (с единицы): повторяемые артикул, название, цена, остаток. */
function priceRow(index: number, marker: string | undefined): string {
  const row = index + 1;
  const sku = `SKU-${String(index).padStart(7, '0')}`;
  const name = index === 1 && marker !== undefined ? `Товар 1 ${marker}` : `Товар ${index}`;
  const price = ((index * PRICE_STEP) % PRICE_MODULUS) / CENTS + 1;
  const stock = (index * STOCK_STEP) % STOCK_MODULUS;
  return (
    `<row r="${row}">${textCell(`A${row}`, sku)}${textCell(`B${row}`, name)}` +
    `${numberCell(`C${row}`, price)}${numberCell(`D${row}`, stock)}</row>`
  );
}

/** Текст листа порциями: шапка, строки пачками, ссылка на рисунок. */
async function* sheetChunks(rows: number, marker: string | undefined): AsyncGenerator<Buffer> {
  const header = PRICE_HEADER.map((title, column) => textCell(`${columnLetter(column)}1`, title));
  yield Buffer.from(
    `${XML_HEAD}<worksheet xmlns="${NS_MAIN}" xmlns:r="${NS_REL}"><sheetData>` +
      `<row r="1">${header.join('')}</row>`,
  );
  for (let start = 1; start <= rows; start += ROWS_PER_BATCH) {
    const end = Math.min(rows, start + ROWS_PER_BATCH - 1);
    let batch = '';
    for (let index = start; index <= end; index += 1) batch += priceRow(index, marker);
    yield Buffer.from(batch);
  }
  yield Buffer.from('</sheetData><drawing r:id="rId1"/></worksheet>');
}

/** Рисунок листа: по якорю на каждую картинку, столбиком справа от данных. */
function drawingXml(images: number): string {
  const anchors: string[] = [];
  for (let index = 1; index <= images; index += 1) {
    const fromRow = (index - 1) * ANCHOR_ROWS + 1;
    anchors.push(
      '<xdr:twoCellAnchor editAs="oneCell">' +
        `<xdr:from><xdr:col>${IMAGE_COLUMN}</xdr:col><xdr:colOff>0</xdr:colOff>` +
        `<xdr:row>${fromRow}</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:from>` +
        `<xdr:to><xdr:col>${IMAGE_COLUMN + IMAGE_COLUMN_SPAN}</xdr:col>` +
        '<xdr:colOff>0</xdr:colOff>' +
        `<xdr:row>${fromRow + ANCHOR_ROWS - 1}</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:to>` +
        `<xdr:pic><xdr:nvPicPr><xdr:cNvPr id="${index + 1}" name="Picture ${index}"/>` +
        '<xdr:cNvPicPr><a:picLocks noChangeAspect="1"/></xdr:cNvPicPr></xdr:nvPicPr>' +
        `<xdr:blipFill><a:blip r:embed="rId${index}"/><a:stretch><a:fillRect/></a:stretch>` +
        '</xdr:blipFill><xdr:spPr><a:xfrm><a:off x="0" y="0"/>' +
        `<a:ext cx="${IMAGE_EMU}" cy="${IMAGE_EMU}"/></a:xfrm>` +
        '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom></xdr:spPr></xdr:pic>' +
        '<xdr:clientData/></xdr:twoCellAnchor>',
    );
  }
  return (
    `${XML_HEAD}<xdr:wsDr xmlns:xdr="${NS_DRAWING}" xmlns:a="${NS_A}" xmlns:r="${NS_REL}">` +
    `${anchors.join('')}</xdr:wsDr>`
  );
}

/** Связи: `[id, тип, цель]`. */
function relsXml(rels: ReadonlyArray<readonly [string, string, string]>): string {
  const items = rels.map(
    ([id, type, target]) =>
      `<Relationship Id="${id}" Type="${NS_REL}/${type}" Target="${target}"/>`,
  );
  return `${XML_HEAD}<Relationships xmlns="${NS_PKG_REL}">${items.join('')}</Relationships>`;
}

/** Мелкие части пакета до листа. */
function headParts(): Array<[string, string]> {
  const contentTypes =
    `${XML_HEAD}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.' +
    'relationships+xml"/>' +
    '<Default Extension="xml" ContentType="application/xml"/>' +
    '<Default Extension="png" ContentType="image/png"/>' +
    '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-' +
    'officedocument.spreadsheetml.sheet.main+xml"/>' +
    '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-' +
    'officedocument.spreadsheetml.worksheet+xml"/>' +
    '<Override PartName="/xl/drawings/drawing1.xml" ContentType="application/vnd.openxmlformats-' +
    'officedocument.drawing+xml"/></Types>';
  const workbook =
    `${XML_HEAD}<workbook xmlns="${NS_MAIN}" xmlns:r="${NS_REL}"><sheets>` +
    '<sheet name="Прайс" sheetId="1" r:id="rId1"/></sheets></workbook>';
  return [
    ['[Content_Types].xml', contentTypes],
    ['_rels/.rels', relsXml([['rId1', 'officeDocument', 'xl/workbook.xml']])],
    ['xl/workbook.xml', workbook],
    ['xl/_rels/workbook.xml.rels', relsXml([['rId1', 'worksheet', 'worksheets/sheet1.xml']])],
  ];
}

/** Мелкие части после листа: связи листа, рисунок и его связи. */
function drawingParts(images: number): Array<[string, string]> {
  const imageRels = Array.from(
    { length: images },
    (_, index) => [`rId${index + 1}`, 'image', `../media/image${index + 1}.png`] as const,
  );
  return [
    [
      'xl/worksheets/_rels/sheet1.xml.rels',
      relsXml([['rId1', 'drawing', '../drawings/drawing1.xml']]),
    ],
    ['xl/drawings/drawing1.xml', drawingXml(images)],
    ['xl/drawings/_rels/drawing1.xml.rels', relsXml(imageRels)],
  ];
}

/** Имя картинки в архиве. */
function imageName(index: number): string {
  return `xl/media/image${index}.png`;
}

/** Локальный заголовок; CRC и размеры - заглушки, их дописывает `finishEntry`. */
function localHeader(name: Buffer, method: number): Buffer {
  const header = Buffer.alloc(LOCAL_HEADER_SIZE);
  header.writeUInt32LE(LOCAL_SIGNATURE, 0);
  header.writeUInt16LE(ZIP_VERSION, 4);
  header.writeUInt16LE(FLAG_UTF8, 6);
  header.writeUInt16LE(method, 8);
  header.writeUInt16LE(DOS_TIME, 10);
  header.writeUInt16LE(DOS_DATE, 12);
  header.writeUInt16LE(name.length, 26);
  return header;
}

/** Дописать CRC и размеры в локальный заголовок уже записанной части. */
async function finishEntry(writer: PositionalWriter, entry: CentralEntry): Promise<void> {
  const sizes = Buffer.alloc(12);
  sizes.writeUInt32LE(entry.crc, 0);
  sizes.writeUInt32LE(entry.compressedSize, 4);
  sizes.writeUInt32LE(entry.size, 8);
  await writer.writeAt(sizes, entry.offset + LOCAL_CRC_OFFSET);
}

/** Записать мелкую часть целиком (сжатую). */
async function writeSmallPart(
  writer: PositionalWriter,
  entries: CentralEntry[],
  nameText: string,
  text: string,
): Promise<void> {
  const name = Buffer.from(nameText, 'utf8');
  const raw = Buffer.from(text, 'utf8');
  const packed = deflateRawSync(raw);
  const entry: CentralEntry = {
    name,
    method: METHOD_DEFLATE,
    crc: crc32(raw),
    compressedSize: packed.length,
    size: raw.length,
    offset: writer.position,
  };
  await writer.append(localHeader(name, METHOD_DEFLATE));
  await writer.append(name);
  await writer.append(packed);
  await finishEntry(writer, entry);
  entries.push(entry);
}

/** Записать лист потоком через deflate; CRC и размер считаются по исходному тексту. */
async function writeSheet(
  writer: PositionalWriter,
  entries: CentralEntry[],
  rows: number,
  marker: string | undefined,
  chunkBytes: number,
): Promise<void> {
  const name = Buffer.from('xl/worksheets/sheet1.xml', 'utf8');
  const entry: CentralEntry = {
    name,
    method: METHOD_DEFLATE,
    crc: 0,
    compressedSize: 0,
    size: 0,
    offset: writer.position,
  };
  await writer.append(localHeader(name, METHOD_DEFLATE));
  await writer.append(name);
  const source = Readable.from(
    (async function* counted(): AsyncGenerator<Buffer> {
      for await (const chunk of sheetChunks(rows, marker)) {
        entry.crc = crc32(chunk, entry.crc);
        entry.size += chunk.length;
        yield chunk;
      }
    })(),
  );
  const sink = new Writable({
    highWaterMark: chunkBytes,
    write(chunk: Buffer, _encoding, done): void {
      entry.compressedSize += chunk.length;
      writer.append(chunk).then(
        () => done(),
        (error: unknown) => done(error instanceof Error ? error : new Error(String(error))),
      );
    },
  });
  const deflate = createDeflateRaw({ chunkSize: Math.min(chunkBytes, BYTES_PER_MIB) });
  await pipeline(source, deflate, sink);
  await finishEntry(writer, entry);
  entries.push(entry);
}

/** Повторяемый поток случайных байт. */
function noiseStream(seed: number): (length: number) => Buffer {
  const key = createHash('sha256').update(`synthetic-xlsx:${seed}`).digest();
  const cipher = createCipheriv(NOISE_CIPHER, key, Buffer.alloc(NOISE_IV_BYTES));
  return (length) => cipher.update(Buffer.alloc(length));
}

/** Записать картинку без сжатия порциями: сигнатура PNG и шум. */
async function writeImage(
  writer: PositionalWriter,
  entries: CentralEntry[],
  index: number,
  size: number,
  noise: (length: number) => Buffer,
  chunkBytes: number,
): Promise<void> {
  const name = Buffer.from(imageName(index), 'utf8');
  const entry: CentralEntry = {
    name,
    method: METHOD_STORED,
    crc: 0,
    compressedSize: size,
    size,
    offset: writer.position,
  };
  await writer.append(localHeader(name, METHOD_STORED));
  await writer.append(name);
  let left = size;
  let first = true;
  while (left > 0) {
    const piece = noise(Math.min(chunkBytes, left));
    if (first) {
      piece.set(PNG_SIGNATURE.subarray(0, Math.min(PNG_SIGNATURE.length, piece.length)));
      first = false;
    }
    entry.crc = crc32(piece, entry.crc);
    await writer.append(piece);
    left -= piece.length;
  }
  await finishEntry(writer, entry);
  entries.push(entry);
}

/** Центральный каталог и конец каталога. */
async function writeDirectory(writer: PositionalWriter, entries: CentralEntry[]): Promise<void> {
  const start = writer.position;
  for (const entry of entries) {
    const header = Buffer.alloc(CENTRAL_HEADER_SIZE);
    header.writeUInt32LE(CENTRAL_SIGNATURE, 0);
    header.writeUInt16LE(ZIP_VERSION, 4);
    header.writeUInt16LE(ZIP_VERSION, 6);
    header.writeUInt16LE(FLAG_UTF8, 8);
    header.writeUInt16LE(entry.method, 10);
    header.writeUInt16LE(DOS_TIME, 12);
    header.writeUInt16LE(DOS_DATE, 14);
    header.writeUInt32LE(entry.crc, 16);
    header.writeUInt32LE(entry.compressedSize, 20);
    header.writeUInt32LE(entry.size, 24);
    header.writeUInt16LE(entry.name.length, 28);
    header.writeUInt32LE(entry.offset, 42);
    await writer.append(Buffer.concat([header, entry.name]));
  }
  const end = Buffer.alloc(END_RECORD_SIZE);
  end.writeUInt32LE(END_SIGNATURE, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(writer.position - start, 12);
  end.writeUInt32LE(start, 16);
  await writer.append(end);
}

/**
 * Байт на картинки: от позиции после мелких частей до заданного размера за вычетом заголовков
 * картинок, центрального каталога и его конца.
 */
function imageBudget(
  position: number,
  entries: readonly CentralEntry[],
  sizeBytes: number,
  images: number,
): number {
  let overhead = END_RECORD_SIZE;
  for (const entry of entries) overhead += CENTRAL_HEADER_SIZE + entry.name.length;
  for (let index = 1; index <= images; index += 1) {
    const nameBytes = Buffer.byteLength(imageName(index));
    overhead += LOCAL_HEADER_SIZE + CENTRAL_HEADER_SIZE + 2 * nameBytes;
  }
  return sizeBytes - position - overhead;
}

/** Проверить параметры; ошибка - понятным текстом. */
function validate(options: SyntheticXlsxOptions): void {
  const whole = (value: number): boolean => Number.isSafeInteger(value) && value >= 0;
  if (!whole(options.sizeBytes) || options.sizeBytes > MAX_FILE_BYTES) {
    throw new Error(`размер: целое от 0 до ${MAX_FILE_BYTES} байт (zip64 не поддерживается)`);
  }
  if (!whole(options.rows)) throw new Error('строк: целое не меньше 0');
  if (!whole(options.images) || options.images < 1 || options.images > MAX_IMAGES) {
    throw new Error(`картинок: от 1 до ${MAX_IMAGES}`);
  }
  const chunk = options.chunkBytes ?? DEFAULT_CHUNK_BYTES;
  if (!whole(chunk) || chunk < 1) throw new Error('порция: целое больше 0');
}

/**
 * Записать синтетический xlsx ровно заданного размера потоком на диск.
 *
 * @param options Путь, размер, строки, картинки, зерно, метка.
 * @returns Что записано и самая длинная запись за раз.
 * @throws Error Неверные параметры или размер меньше листа с картинками.
 */
export async function writeSyntheticXlsx(
  options: SyntheticXlsxOptions,
): Promise<SyntheticXlsxResult> {
  validate(options);
  const chunkBytes = options.chunkBytes ?? DEFAULT_CHUNK_BYTES;
  const handle = await open(options.out, 'w');
  const writer = new PositionalWriter(handle);
  const entries: CentralEntry[] = [];
  try {
    for (const [name, text] of headParts()) await writeSmallPart(writer, entries, name, text);
    await writeSheet(writer, entries, options.rows, options.marker, chunkBytes);
    for (const [name, text] of drawingParts(options.images)) {
      await writeSmallPart(writer, entries, name, text);
    }
    const budget = imageBudget(writer.position, entries, options.sizeBytes, options.images);
    if (budget < options.images * MIN_IMAGE_BYTES) {
      const needed = options.sizeBytes - budget + options.images * MIN_IMAGE_BYTES;
      throw new Error(`размер мал для листа и картинок: нужно не меньше ${needed} байт`);
    }
    const each = Math.floor(budget / options.images);
    const noise = noiseStream(options.seed ?? 1);
    for (let index = 1; index <= options.images; index += 1) {
      const size = index === options.images ? budget - each * (options.images - 1) : each;
      await writeImage(writer, entries, index, size, noise, chunkBytes);
    }
    await writeDirectory(writer, entries);
    return {
      path: options.out,
      bytes: writer.position,
      rows: options.rows,
      images: options.images,
      imageBytes: budget,
      maxWriteBytes: writer.maxWriteBytes,
    };
  } finally {
    await handle.close();
  }
}

/** Множители размера: `500MiB`, `64M`, `1GiB`, `2048K`, просто байты. */
const SIZE_UNITS: Readonly<Record<string, number>> = {
  '': 1,
  b: 1,
  k: BYTES_PER_KIB,
  kib: BYTES_PER_KIB,
  m: BYTES_PER_MIB,
  mib: BYTES_PER_MIB,
  g: BYTES_PER_GIB,
  gib: BYTES_PER_GIB,
};
const SIZE_PATTERN = /^(\d+)\s*([a-z]*)$/i;

/**
 * Разобрать размер: целое с необязательной единицей (двоичные кратные).
 *
 * @throws Error Непонятная запись.
 */
export function parseSize(text: string): number {
  const match = SIZE_PATTERN.exec(text.trim());
  const unit = SIZE_UNITS[(match?.[2] ?? '').toLowerCase()];
  if (match === null || unit === undefined) throw new Error(`непонятный размер: ${text}`);
  return Number(match[1]) * unit;
}

/** Значения по умолчанию командной строки. */
const DEFAULT_ROWS = 1000;
const DEFAULT_IMAGES = 20;

/**
 * Разобрать аргументы командной строки.
 *
 * @throws Error Нет `--out` или `--size`, неизвестный ключ, ключ без значения.
 */
export function parseCliArgs(argv: readonly string[]): SyntheticXlsxOptions {
  const values = new Map<string, string>();
  for (let index = 0; index < argv.length; index += 2) {
    const key = argv[index] ?? '';
    const value = argv[index + 1];
    if (!['--out', '--size', '--rows', '--images', '--seed', '--marker'].includes(key)) {
      throw new Error(`неизвестный ключ: ${key}`);
    }
    if (value === undefined) throw new Error(`нет значения: ${key}`);
    values.set(key, value);
  }
  const out = values.get('--out');
  const size = values.get('--size');
  if (out === undefined || size === undefined) throw new Error('нужны --out и --size');
  const integer = (key: string, fallback: number): number => {
    const raw = values.get(key);
    if (raw === undefined) return fallback;
    if (!/^\d+$/.test(raw)) throw new Error(`${key}: нужно целое`);
    return Number(raw);
  };
  return {
    out,
    sizeBytes: parseSize(size),
    rows: integer('--rows', DEFAULT_ROWS),
    images: integer('--images', DEFAULT_IMAGES),
    seed: integer('--seed', 1),
    marker: values.get('--marker'),
  };
}

/** Код выхода при ошибке параметров или записи. */
const EXIT_ERROR = 1;

if (import.meta.main) {
  try {
    const result = await writeSyntheticXlsx(parseCliArgs(process.argv.slice(2)));
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`synthetic-xlsx: ${message}\n`);
    process.exit(EXIT_ERROR);
  }
}
