import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { crc32, gzipSync, inflateRawSync } from 'node:zlib';
import { checkIntakeHead } from '@business-ai/core';
import {
  findEndOfCentralDirectory,
  localDataOffset,
  readCentralEntries,
  readEndOfCentralDirectory,
  type ZipEntry,
} from '../../src/outgoing-guard-common';
import { extractFileText, findUnresolvedTokens } from '../../src/outgoing-guard';
import { findDiskTableTokens } from '../../src/outgoing-guard-stream';
import {
  MAX_FILE_BYTES,
  PRICE_HEADER,
  parseCliArgs,
  parseSize,
  writeSyntheticXlsx,
  type SyntheticXlsxOptions,
} from '../../tools/synthetic-xlsx';

/**
 * П.13 от 07.12: генератор синтетического xlsx. Файлы маленькие (сотни КиБ): большой размер
 * задаётся тем же параметром и пишется тем же потоком.
 */

const ROOT = join(import.meta.dir, '..', '..');
const SCRIPT = join(ROOT, 'tools', 'synthetic-xlsx.ts');
const KIB = 1024;
const SIZE = 256 * KIB;
const ROWS = 50;
const IMAGES = 3;
const MARKER = '[PHONE_5]';
/** Порция записи в тесте меньше картинки: видно, что картинка пишется частями. */
const SMALL_CHUNK = 16 * KIB;
/** Доля, до которой gzip сжимает файл: случайные картинки почти не сжимаются. */
const MIN_GZIP_SHARE = 0.97;
const CENTRAL_CRC_OFFSET = 16;
const LOCAL_CRC_OFFSET = 14;
const CENTRAL_HEADER_SIZE = 46;
const CENTRAL_NAME_LEN_OFFSET = 28;
const CENTRAL_EXTRA_LEN_OFFSET = 30;
const CENTRAL_COMMENT_LEN_OFFSET = 32;
const ZIP_METHOD_STORED = 0;
const ZIP_METHOD_DEFLATE = 8;
const PNG_HEAD = [0x89, 0x50, 0x4e, 0x47];
/** Срок одного запуска командной строки, мс. */
const CLI_TIMEOUT_MS = 60_000;

let dir = '';
let path = '';
let bytes = Buffer.alloc(0);
let maxWriteBytes = 0;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'synthetic-xlsx-'));
  path = join(dir, 'Прайс.xlsx');
  const options: SyntheticXlsxOptions = {
    out: path,
    sizeBytes: SIZE,
    rows: ROWS,
    images: IMAGES,
    seed: 7,
    marker: MARKER,
    chunkBytes: SMALL_CHUNK,
  };
  const result = await writeSyntheticXlsx(options);
  maxWriteBytes = result.maxWriteBytes;
  bytes = readFileSync(path);
});
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** Записи центрального каталога разбором проекта (тот же, что у проверки исходящих). */
function entriesOf(zip: Buffer): ZipEntry[] {
  const eocd = findEndOfCentralDirectory(zip);
  const { total, offset } = readEndOfCentralDirectory(zip, eocd);
  return readCentralEntries(zip, offset, total);
}

/** Данные части: stored как есть, deflate - распакованные. */
function partData(zip: Buffer, entry: ZipEntry): Buffer {
  const start = localDataOffset(zip.subarray(entry.localOffset), entry.localOffset);
  const packed = zip.subarray(start, start + entry.compressedSize);
  return entry.method === ZIP_METHOD_STORED ? Buffer.from(packed) : inflateRawSync(packed);
}

/** CRC записей центрального каталога по порядку. */
function centralCrcs(zip: Buffer): number[] {
  const { total, offset } = readEndOfCentralDirectory(zip, findEndOfCentralDirectory(zip));
  const crcs: number[] = [];
  let pos = offset;
  for (let index = 0; index < total; index += 1) {
    crcs.push(zip.readUInt32LE(pos + CENTRAL_CRC_OFFSET));
    const lengths = [CENTRAL_NAME_LEN_OFFSET, CENTRAL_EXTRA_LEN_OFFSET, CENTRAL_COMMENT_LEN_OFFSET];
    pos += CENTRAL_HEADER_SIZE + lengths.reduce((sum, at) => sum + zip.readUInt16LE(pos + at), 0);
  }
  return crcs;
}

describe('синтетический xlsx: устройство файла', () => {
  test('размер ровно заданный, сигнатура xlsx принимается приёмом платформы', () => {
    expect(bytes.length).toBe(SIZE);
    expect(statSync(path).size).toBe(SIZE);
    expect(checkIntakeHead('Прайс.xlsx', bytes.length, bytes.subarray(0, 128)).safeName).toBe(
      'Прайс.xlsx',
    );
  });

  test('части пакета: книга, лист сжат, картинки без сжатия, рисунок и связи', () => {
    const entries = entriesOf(bytes);
    const names = entries.map((entry) => entry.name);
    expect(names).toEqual([
      '[Content_Types].xml',
      '_rels/.rels',
      'xl/workbook.xml',
      'xl/_rels/workbook.xml.rels',
      'xl/worksheets/sheet1.xml',
      'xl/worksheets/_rels/sheet1.xml.rels',
      'xl/drawings/drawing1.xml',
      'xl/drawings/_rels/drawing1.xml.rels',
      'xl/media/image1.png',
      'xl/media/image2.png',
      'xl/media/image3.png',
    ]);
    const media = entries.filter((entry) => entry.name.startsWith('xl/media/'));
    expect(media.every((entry) => entry.method === ZIP_METHOD_STORED)).toBe(true);
    const sheet = entries.find((entry) => entry.name === 'xl/worksheets/sheet1.xml');
    expect(sheet?.method).toBe(ZIP_METHOD_DEFLATE);
  });

  test('CRC и размеры в локальных заголовках дописаны и сходятся с данными', () => {
    const entries = entriesOf(bytes);
    const crcs = centralCrcs(bytes);
    entries.forEach((entry, index) => {
      const data = partData(bytes, entry);
      expect(data.length).toBe(entry.uncompressedSize);
      expect(crc32(data)).toBe(crcs[index] ?? -1);
      expect(bytes.readUInt32LE(entry.localOffset + LOCAL_CRC_OFFSET)).toBe(crcs[index] ?? -1);
    });
  });

  test('картинки привязаны к листу: связь листа, якоря рисунка, цели картинок', () => {
    const entries = entriesOf(bytes);
    const text = (name: string): string => {
      const entry = entries.find((item) => item.name === name);
      return entry === undefined ? '' : partData(bytes, entry).toString('utf8');
    };
    expect(text('xl/worksheets/sheet1.xml')).toContain('<drawing r:id="rId1"/>');
    expect(text('xl/worksheets/_rels/sheet1.xml.rels')).toContain('../drawings/drawing1.xml');
    expect(text('xl/drawings/drawing1.xml').match(/<xdr:twoCellAnchor /g)).toHaveLength(IMAGES);
    const rels = text('xl/drawings/_rels/drawing1.xml.rels');
    for (let index = 1; index <= IMAGES; index += 1) {
      expect(rels).toContain(`Id="rId${index}"`);
      expect(rels).toContain(`Target="../media/image${index}.png"`);
    }
    for (const entry of entries.filter((item) => item.name.startsWith('xl/media/'))) {
      expect([...partData(bytes, entry).subarray(0, PNG_HEAD.length)]).toEqual(PNG_HEAD);
    }
  });

  test('картинки случайные: gzip файл почти не сжимает', () => {
    expect(gzipSync(bytes).length).toBeGreaterThan(bytes.length * MIN_GZIP_SHARE);
  });

  test('запись порциями: ни одна запись не длиннее порции, картинка длиннее её', () => {
    expect(maxWriteBytes).toBeLessThanOrEqual(SMALL_CHUNK);
    const image = entriesOf(bytes).find((entry) => entry.name === 'xl/media/image1.png');
    expect(image?.uncompressedSize ?? 0).toBeGreaterThan(SMALL_CHUNK);
  });
});

describe('синтетический xlsx открывается разбором проекта', () => {
  test('текст листа: шапка прайса, все строки, метка в первой строке', async () => {
    const text = await extractFileText({ name: 'Прайс.xlsx', mimeType: 'x', content: bytes });
    for (const title of PRICE_HEADER) expect(text).toContain(title);
    expect(text).toContain('SKU-0000001');
    expect(text).toContain(`SKU-${String(ROWS).padStart(7, '0')}`);
    expect(text).toContain(`Товар 1 ${MARKER}`);
    expect(findUnresolvedTokens(text ?? '')).toEqual([MARKER]);
  });

  test('потоковая проверка исходящих с диска находит ту же метку', async () => {
    const disk = { path, size: bytes.length, dispose: async () => undefined };
    expect(await findDiskTableTokens(disk, 'Прайс.xlsx')).toEqual([MARKER]);
  });
});

describe('синтетический xlsx: параметры', () => {
  test('одинаковое зерно - одинаковый файл, другое зерно - другие картинки', async () => {
    const again = join(dir, 'again.xlsx');
    const other = join(dir, 'other.xlsx');
    const base = { sizeBytes: SIZE, rows: ROWS, images: IMAGES, marker: MARKER };
    await writeSyntheticXlsx({ ...base, out: again, seed: 7 });
    await writeSyntheticXlsx({ ...base, out: other, seed: 8 });
    const hash = (file: string): string =>
      createHash('sha256').update(readFileSync(file)).digest('hex');
    expect(hash(again)).toBe(hash(path));
    expect(hash(other)).not.toBe(hash(path));
  });

  test('размер меньше листа с картинками, неверные картинки и zip64 - ошибка', async () => {
    const out = join(dir, 'bad.xlsx');
    const base = { out, rows: ROWS, images: IMAGES };
    await expect(writeSyntheticXlsx({ ...base, sizeBytes: KIB })).rejects.toThrow('размер мал');
    await expect(writeSyntheticXlsx({ ...base, sizeBytes: SIZE, images: 0 })).rejects.toThrow(
      'картинок',
    );
    await expect(
      writeSyntheticXlsx({ ...base, sizeBytes: MAX_FILE_BYTES + 1 }),
    ).rejects.toThrow('zip64');
  });

  test('размер в байтах и двоичных кратных', () => {
    expect(parseSize('1048576')).toBe(KIB * KIB);
    expect(parseSize('500MiB')).toBe(500 * KIB * KIB);
    expect(parseSize('64M')).toBe(64 * KIB * KIB);
    expect(parseSize('2k')).toBe(2 * KIB);
    expect(parseSize('1GiB')).toBe(KIB * KIB * KIB);
    for (const bad of ['', 'много', '1.5M', '-3', '5TB']) expect(() => parseSize(bad)).toThrow();
  });

  test('командная строка: ключи, умолчания и ошибки', () => {
    expect(parseCliArgs(['--out', 'a.xlsx', '--size', '1M'])).toEqual({
      out: 'a.xlsx',
      sizeBytes: KIB * KIB,
      rows: 1000,
      images: 20,
      seed: 1,
      marker: undefined,
    });
    expect(() => parseCliArgs(['--size', '1M'])).toThrow('--out');
    expect(() => parseCliArgs(['--out', 'a', '--size', '1M', '--rows', 'x'])).toThrow('--rows');
    expect(() => parseCliArgs(['--out', 'a', '--size'])).toThrow('нет значения');
    expect(() => parseCliArgs(['--what', '1'])).toThrow('неизвестный ключ');
  });

  test('запуск из командной строки пишет файл и строку JSON', () => {
    const out = join(dir, 'cli.xlsx');
    const run = spawnSync(
      'bun',
      [SCRIPT, '--out', out, '--size', '128KiB', '--rows', '10', '--images', '2'],
      { encoding: 'utf8', timeout: CLI_TIMEOUT_MS },
    );
    expect(run.status).toBe(0);
    expect(JSON.parse(run.stdout)).toMatchObject({ bytes: 128 * KIB, rows: 10, images: 2 });
    expect(statSync(out).size).toBe(128 * KIB);
    const bad = spawnSync('bun', [SCRIPT, '--out', out], { encoding: 'utf8' });
    expect(bad.status).toBe(1);
    expect(bad.stderr).toContain('нужны --out и --size');
  });
});
