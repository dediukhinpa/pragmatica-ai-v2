import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import * as fsPromises from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ChatChannel, ChatFile, DiskFileHandle, TempDiskFile } from '@business-ai/core';
import {
  MAX_CHECKED_FILE_BYTES,
  MAX_CHECKED_TABLE_FILE_BYTES,
  OutgoingFileCheckError,
  UnresolvedTokensInFileError,
  extractFileText,
  findFileTokens,
  findUnresolvedTokens,
  guardOutgoingFiles,
  type OutgoingRefusal,
} from '../../src/outgoing-guard';
import { EOCD_SEARCH_BYTES } from '../../src/outgoing-guard-common';
import {
  DEFAULT_TABLE_CHECK_LIMITS,
  findDiskTableTokens,
  openLocalReader,
  scanTableTokens,
  type RandomReader,
  type TableCheckLimits,
} from '../../src/outgoing-guard-stream';
import {
  buildTestZip,
  noiseBytes,
  seededRandom,
  sheetWithCells,
  testWorkbook,
  type TestZipPart,
} from './outgoing-zip-support';

/**
 * П.8: потоковая проверка исходящих таблиц (xlsx, xls, csv) на диске. Главное свойство -
 * находит то же, что проверка в памяти (`extractFileText` + `findUnresolvedTokens`), в том же
 * порядке, при любой нарезке на порции; файл целиком в память не читается.
 */

const MIB = 1024 * 1024;
const KIB = 1024;
const THREAD = 'thread-1';
const KEY = 'key-1';
const MIME_XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
/** Нарезки на порции: от побайтовой до боевой. */
const CHUNK_SIZES = [1, 2, 3, 5, 7, 13, 64, MIB];
const OLE2_HEAD = Uint8Array.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
const ENCODER = new TextEncoder();
/** Число случайных текстов для сверки. */
const FUZZ_ROUNDS = 250;
/** Наибольшее число кусков случайного текста. */
const FUZZ_MAX_SEGMENTS = 12;
/** Наибольшая порция чтения в сверке. */
const FUZZ_MAX_CHUNK = 17;
const FUZZ_SEED = 20261208;
/** Доля кусков-знаков, доля записанных иначе скобок, доля вставок после символа. */
const FUZZ_TOKEN_SHARE = 0.4;
const FUZZ_ENCODE_SHARE = 0.4;
const FUZZ_INSERT_SHARE = 0.15;
const FUZZ_TOKENS = [
  '[PERSON_1]',
  '[PHONE_42|datv]',
  '[OGRNIP_7]',
  '[EMAIL_123456]',
  '[ORG_3|loct]',
  '[INN_9999999]',
];
/** Иные записи скобок: сущности (с нулями и в любом регистре) и проценты. */
const FUZZ_ENCODINGS: Readonly<Record<string, readonly string[]>> = {
  '[': ['&#91;', '&#x5B;', '%5B', '&#0091;', '&#X5b;'],
  ']': ['&#93;', '%5d', '&#x5D;'],
};
/** Что вставляется внутрь знака: теги (склеиваются во взгляде без тегов) и сущность. */
const FUZZ_INSERTS = ['<r>', '</c>', '<b x="1">', '</w:p>', '&amp;'];
/** Шум между знаками: незакрытые теги и сущности, проценты, кириллица, скобки. */
const FUZZ_NOISE = [
  '<t>', '</t>', '</c>', '</w:p>', '</text:p>', '<b x="1">', '<', '>', '&', '&amp;', '&lt;',
  '&#', '&#x', '%', '%5', ';', 'Я', 'ё', ' ', '\n', '_', '1', ']', '[', '|',
];

let dir = '';
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'outgoing-stream-'));
});
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

let fileNumber = 0;
/** Записать байты во временный файл и вернуть описание файла на диске. */
function diskOf(bytes: Uint8Array): TempDiskFile {
  fileNumber += 1;
  const path = join(dir, `f${fileNumber}`);
  writeFileSync(path, bytes);
  return { path, size: bytes.length, dispose: async () => rmSync(path, { force: true }) };
}

/** Пределы теста: боевые, кроме заданных. */
function limitsWith(overrides: Partial<TableCheckLimits>): TableCheckLimits {
  return { ...DEFAULT_TABLE_CHECK_LIMITS, ...overrides };
}

/** Что находит проверка в памяти (прежняя): тот же файл, содержимое целиком. */
async function oldTokens(name: string, bytes: Uint8Array): Promise<string[]> {
  const text = await extractFileText({ name, mimeType: 'x', content: bytes });
  return text === null ? [] : findUnresolvedTokens(text);
}

/** Дескриптор шары над байтами: читает порциями не длиннее `step`, считает открытия. */
function shareOf(bytes: Uint8Array, step: number, stats: { opens: number; maxRead: number }) {
  return async (): Promise<DiskFileHandle> => {
    stats.opens += 1;
    let position = 0;
    return {
      read: async (buffer: Uint8Array): Promise<number> => {
        stats.maxRead = Math.max(stats.maxRead, buffer.length);
        const piece = bytes.subarray(position, position + Math.min(step, buffer.length));
        buffer.set(piece);
        position += piece.length;
        return piece.length;
      },
      close: async () => undefined,
    };
  };
}

/** Сверка старой и потоковой проверки при всех нарезках, с локальным файлом и с шарой. */
async function expectSameAsOld(name: string, bytes: Uint8Array): Promise<string[]> {
  const expected = await oldTokens(name, bytes);
  const disk = diskOf(bytes);
  for (const chunkBytes of CHUNK_SIZES) {
    const limits = limitsWith({ chunkBytes });
    expect(await findDiskTableTokens(disk, name, limits)).toEqual(expected);
  }
  const stats = { opens: 0, maxRead: 0 };
  const share: TempDiskFile = { ...disk, open: shareOf(bytes, 3, stats) };
  expect(await findDiskTableTokens(share, name, limitsWith({ chunkBytes: 5 }))).toEqual(expected);
  return expected;
}

/** Обе формы части: без сжатия (порции текста = порции чтения) и deflate. */
function bothForms(parts: TestZipPart[]): Buffer[] {
  return [
    buildTestZip(parts.map((part) => ({ ...part, stored: true }))),
    buildTestZip(parts.map((part) => ({ ...part, stored: false }))),
  ];
}

describe('потоковая проверка находит то же, что проверка в памяти', () => {
  const xmlCases: Array<[string, string]> = [
    ['знак в ячейке', sheetWithCells('Звонить [PHONE_3]')],
    ['знак из нескольких фрагментов', '<si><r><t>[EMAIL_</t></r><r><t>2]</t></r></si>'],
    ['сущности', '<t>&#91;PHONE_7&#93; и &#x5B;EMAIL_1&#x5D; и &#X5b;ORG_2&#x5d;</t>'],
    ['нули в числовой сущности', '<t>&#x000005B;INN_4&#0000093;</t>'],
    ['скобки процентами', '<Relationship Target="http://x/%5BPERSON_8%5d"/>'],
    ['атрибут', '<xdr:cNvPr id="2" descr="Фото [PERSON_2]"/>'],
    ['кириллица рядом', '<t>Ёлка [ADDRESS_11|loct] ёж [CONTACT_5|datv]</t>'],
    ['маркер и артикул не знак', '<t>[ЗАПОЛНИТЬ: дата] [XL_2] [PHONE_] [PERSON_1234567]</t>'],
    ['незакрытый тег до конца', '<t>[ORG_1]</t><broken [PERSON_9] без конца'],
    ['блок внутри незакрытого тега', '[PER<x </c>junk>SON_1] и <a [CARD_3]'],
    ['сущность через тег', '<t>&#9<b>1;PERSON_44]</t>'],
    ['пустая сущность', '<t>[PERSON_&#x110000;1] &am&amp;p; &#;</t>'],
    ['много знаков', sheetWithCells('[PHONE_1]', '[EMAIL_2]', '[PHONE_1]', '[ORG_3]', '[INN_9]')],
    ['чистый лист', sheetWithCells('Артикул', 'Название', '1 250,00', 'в наличии')],
  ];

  for (const [title, xml] of xmlCases) {
    test(`xlsx: ${title}`, async () => {
      for (const zip of bothForms(testWorkbook(xml))) await expectSameAsOld('Прайс.xlsx', zip);
    });
  }

  test('xlsx: знаки в разных частях - порядок по каталогу, имя части тоже смотрится', async () => {
    const parts = testWorkbook(sheetWithCells('[ORG_1]'), [
      { name: 'xl/sharedStrings.xml', data: '<sst><si><t>[PHONE_2]</t></si></sst>' },
      { name: 'docProps/core.xml', data: '<dc:title>[PERSON_3] и [ORG_1]</dc:title>' },
      { name: 'xl/drawings/_rels/drawing1.xml.rels', data: '<Relationship Target="[EMAIL_4]"/>' },
      { name: 'xl/[CARD_5].xml', data: '<x/>' },
      { name: 'xl/drawings/vmlDrawing1.vml', data: '<v:textbox>[INN_6]</v:textbox>' },
    ]);
    for (const zip of bothForms(parts)) {
      const tokens = await expectSameAsOld('Прайс.xlsx', zip);
      const order = ['[ORG_1]', '[PHONE_2]', '[PERSON_3]', '[EMAIL_4]', '[CARD_5]', '[INN_6]'];
      expect(tokens).toEqual(order);
    }
  });

  test('xlsx: картинки xl/media не читаются как текст', async () => {
    const media = ENCODER.encode('[PHONE_1] в картинке');
    const parts = testWorkbook(sheetWithCells('чисто'), [
      { name: 'xl/media/image1.png', data: media, stored: true },
    ]);
    expect(await expectSameAsOld('Прайс.xlsx', buildTestZip(parts))).toEqual([]);
  });

  test('csv: UTF-8, BOM, windows-1251, UTF-16LE и UTF-16BE с BOM', async () => {
    const text = 'Артикул;Название\nA-1;Иван [PERSON_1];[PHONE_22|gent]\n';
    const utf16le = Buffer.from(`﻿${text}`, 'utf16le');
    const utf16be = Buffer.from(utf16le);
    utf16be.swap16();
    const cp1251 = Uint8Array.from([0xc8, 0xe2, 0xe0, 0xed, 0x20, ...ENCODER.encode('[ORG_5]')]);
    const oddBe = Buffer.concat([utf16be, Buffer.from([0x5b])]);
    const samples: Uint8Array[] = [
      ENCODER.encode(text),
      Uint8Array.from([0xef, 0xbb, 0xbf, ...ENCODER.encode(text)]),
      cp1251,
      utf16le,
      utf16be,
      oddBe,
    ];
    for (const sample of samples) {
      expect((await expectSameAsOld('Прайс.csv', sample)).length).toBeGreaterThan(0);
    }
    expect(await expectSameAsOld('Прайс.csv', ENCODER.encode('a;b\n1;2'))).toEqual([]);
  });

  test('xls (сырые байты): latin1, UTF-8 и UTF-16 в обоих выравниваниях', async () => {
    const even = Buffer.from('Менеджер [PERSON_7]', 'utf16le');
    const samples: Uint8Array[] = [
      Buffer.concat([OLE2_HEAD, even]),
      Buffer.concat([OLE2_HEAD, Buffer.from([1]), even]),
      Buffer.concat([OLE2_HEAD, Buffer.from('compressed [EMAIL_3] text', 'latin1')]),
      Buffer.concat([OLE2_HEAD, ENCODER.encode('utf8 Ёж [ORG_8]')]),
    ];
    for (const sample of samples) {
      expect((await expectSameAsOld('Прайс.xls', sample)).length).toBe(1);
    }
  });

  test('случайные тексты: знаки через сущности, теги и скобки на любых стыках порций', async () => {
    const random = seededRandom(FUZZ_SEED);
    const pickOf = <T>(list: readonly T[]): T => list[Math.floor(random() * list.length)] as T;
    /** Знак, у которого скобки иногда записаны сущностью или процентами, а между знаками - теги. */
    const mangled = (token: string): string => {
      let out = '';
      for (const char of token) {
        const encoded = FUZZ_ENCODINGS[char];
        out += encoded !== undefined && random() < FUZZ_ENCODE_SHARE ? pickOf(encoded) : char;
        if (random() < FUZZ_INSERT_SHARE) out += pickOf(FUZZ_INSERTS);
      }
      return out;
    };
    let withTokens = 0;
    for (let round = 0; round < FUZZ_ROUNDS; round += 1) {
      const segments = 1 + Math.floor(random() * FUZZ_MAX_SEGMENTS);
      let text = '';
      for (let index = 0; index < segments; index += 1) {
        text += random() < FUZZ_TOKEN_SHARE ? mangled(pickOf(FUZZ_TOKENS)) : pickOf(FUZZ_NOISE);
      }
      const chunkBytes = 1 + Math.floor(random() * FUZZ_MAX_CHUNK);
      const zip = buildTestZip([{ name: 'xl/worksheets/sheet1.xml', data: text, stored: true }]);
      const samples: Array<[string, Uint8Array]> = [
        ['Прайс.xlsx', zip],
        ['Прайс.csv', ENCODER.encode(text)],
        ['Прайс.xls', ENCODER.encode(text)],
      ];
      for (const [name, bytes] of samples) {
        const expected = await oldTokens(name, bytes);
        if (expected.length > 0) withTokens += 1;
        const disk = diskOf(bytes);
        const found = await findDiskTableTokens(disk, name, limitsWith({ chunkBytes }));
        const context = { name, text, chunkBytes };
        expect({ ...context, found }).toEqual({ ...context, found: expected });
        await disk.dispose();
      }
    }
    // Сверка не пустая: знаки находятся заметной долей случаев.
    expect(withTokens).toBeGreaterThan(FUZZ_ROUNDS / 2);
  });
});

describe('потоковая проверка: в память не читается, картинки не трогаются', () => {
  /** Чтение с подсчётом: сколько байт прочитано и самая длинная порция. */
  function counting(reader: RandomReader) {
    const stats = { bytes: 0, maxRead: 0, ranges: [] as Array<[number, number]> };
    const wrapped: RandomReader = {
      size: reader.size,
      read: async (position, length) => {
        const data = await reader.read(position, length);
        stats.bytes += data.length;
        stats.maxRead = Math.max(stats.maxRead, length);
        stats.ranges.push([position, position + data.length]);
        return data;
      },
      close: () => reader.close(),
    };
    return { wrapped, stats };
  }

  test('xlsx с картинками на 8 МиБ: прочитаны хвост, каталог и лист, картинки - нет', async () => {
    const image = randomBytes(4 * MIB);
    const parts = testWorkbook(sheetWithCells('Артикул', '[PHONE_5]'), [
      { name: 'xl/media/image1.png', data: image, stored: true },
      { name: 'xl/media/image2.png', data: randomBytes(4 * MIB), stored: true },
      { name: 'xl/drawings/drawing1.xml', data: '<xdr:wsDr/>' },
    ]);
    const zip = buildTestZip(parts);
    const disk = diskOf(zip);
    const { wrapped, stats } = counting(await openLocalReader(disk.path));
    const limits = limitsWith({ chunkBytes: 64 * KIB });
    expect(await scanTableTokens(wrapped, 'Прайс.xlsx', limits)).toEqual(['[PHONE_5]']);
    await wrapped.close();
    expect(stats.bytes).toBeLessThan(128 * KIB);
    // Самое длинное чтение - поиск конца каталога в хвосте файла (64 КиБ комментария + запись).
    expect(stats.maxRead).toBeLessThanOrEqual(EOCD_SEARCH_BYTES);
    const imageStart = zip.indexOf(image.subarray(0, 64));
    const imageEnd = imageStart + image.length;
    const touched = stats.ranges.some(([from, to]) => from < imageEnd && to > imageStart);
    expect(touched).toBe(false);
  });

  test('таблица на диске не читается целиком (нет readFile), в отличие от docx', async () => {
    const zip = buildTestZip(testWorkbook(sheetWithCells('[ORG_2]')));
    const spy = spyOn(fsPromises, 'readFile');
    try {
      const table: ChatFile = {
        name: 'Прайс.xlsx',
        mimeType: MIME_XLSX,
        content: new Uint8Array(),
        disk: diskOf(zip),
      };
      expect(await findFileTokens(table)).toEqual(['[ORG_2]']);
      expect(spy).toHaveBeenCalledTimes(0);
      const other: ChatFile = { ...table, name: 'Договор.docx', disk: diskOf(zip) };
      expect(await findFileTokens(other)).toEqual(['[ORG_2]']);
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
    }
  });

  test('csv порциями: ни одно чтение не длиннее порции', async () => {
    const csv = ENCODER.encode(`${'a;b;c\n'.repeat(20_000)}x;[EMAIL_9]\n`);
    const disk = diskOf(csv);
    const { wrapped, stats } = counting(await openLocalReader(disk.path));
    const limits = limitsWith({ chunkBytes: 4 * KIB });
    expect(await scanTableTokens(wrapped, 'a.csv', limits)).toEqual(['[EMAIL_9]']);
    await wrapped.close();
    expect(stats.maxRead).toBeLessThanOrEqual(4 * KIB);
    expect(stats.bytes).toBe(csv.length + OLE2_HEAD.length);
  });

  test('шара: части в начале - одно открытие, за картинкой - второе', async () => {
    const media = { name: 'xl/media/image1.png', data: noiseBytes(256 * KIB, 7), stored: true };
    const limits = limitsWith({ chunkBytes: 16 * KIB, maxCentralDirectoryBytes: 8 * KIB });
    const book = testWorkbook(sheetWithCells('[INN_1]'));
    const layouts: Array<[TestZipPart[], number]> = [
      [[...book, media], 1],
      [[media, ...book, { ...media, name: 'xl/media/image2.png' }], 2],
    ];
    for (const [parts, opens] of layouts) {
      const zip = buildTestZip(parts);
      const stats = { opens: 0, maxRead: 0 };
      const disk: TempDiskFile = { ...diskOf(zip), open: shareOf(zip, 4 * KIB, stats) };
      expect(await findDiskTableTokens(disk, 'Прайс.xlsx', limits)).toEqual(['[INN_1]']);
      expect(stats.opens).toBe(opens);
      expect(stats.maxRead).toBeLessThanOrEqual(16 * KIB);
    }
  });
});

describe('потоковая проверка: пределы и отказы (fail closed)', () => {
  const reasonOf = async (name: string, bytes: Uint8Array, limits: TableCheckLimits) =>
    findDiskTableTokens(diskOf(bytes), name, limits).then(
      () => 'ok',
      (error: unknown) => (error instanceof OutgoingFileCheckError ? error.reason : 'other'),
    );

  test('табличный потолок - именованная константа не меньше 500 МиБ с запасом', () => {
    expect(MAX_CHECKED_TABLE_FILE_BYTES).toBeGreaterThan(500 * MIB);
    expect(MAX_CHECKED_TABLE_FILE_BYTES).toBeGreaterThan(MAX_CHECKED_FILE_BYTES);
    expect(DEFAULT_TABLE_CHECK_LIMITS.maxFileBytes).toBe(MAX_CHECKED_TABLE_FILE_BYTES);
  });

  test('таблица больше общего потолка проверяется, если содержимое совпадает с видом', async () => {
    const zip = buildTestZip(testWorkbook(sheetWithCells('[PHONE_1]'), [
      { name: 'xl/media/image1.png', data: noiseBytes(4 * KIB, 3), stored: true },
    ]));
    const limits = limitsWith({ generalMaxFileBytes: KIB });
    expect(await findDiskTableTokens(diskOf(zip), 'Прайс.xlsx', limits)).toEqual(['[PHONE_1]']);
    const cell = Buffer.from('[ORG_1]', 'utf16le');
    const xls = Buffer.concat([OLE2_HEAD, Buffer.alloc(2 * KIB), cell]);
    expect(await findDiskTableTokens(diskOf(xls), 'Прайс.xls', limits)).toEqual(['[ORG_1]']);
    const csv = ENCODER.encode(`${'1;2\n'.repeat(KIB)}[EMAIL_1]`);
    expect(await findDiskTableTokens(diskOf(csv), 'Прайс.csv', limits)).toEqual(['[EMAIL_1]']);
  });

  test('таблица больше общего потолка, но содержимое другое: прежний отказ', async () => {
    const limits = limitsWith({ generalMaxFileBytes: KIB });
    const pdf = ENCODER.encode(`%PDF-1.4\n${'x'.repeat(2 * KIB)}`);
    expect(await reasonOf('Прайс.xlsx', pdf, limits)).toBe('file_too_large');
    const noBook = buildTestZip([
      { name: 'word/document.xml', data: 'x'.repeat(2 * KIB), stored: true },
    ]);
    expect(await reasonOf('Прайс.xlsx', noBook, limits)).toBe('file_too_large');
    expect(await reasonOf('Прайс.csv', noBook, limits)).toBe('file_too_large');
    expect(await reasonOf('Прайс.xls', pdf, limits)).toBe('file_too_large');
    const ole = Buffer.concat([OLE2_HEAD, Buffer.alloc(2 * KIB)]);
    expect(await reasonOf('Прайс.csv', ole, limits)).toBe('file_too_large');
  });

  test('больше табличного потолка: отказ по заявленному и по настоящему размеру', async () => {
    const csv = ENCODER.encode('1;2\n'.repeat(KIB));
    const limits = limitsWith({ maxFileBytes: KIB });
    expect(await reasonOf('a.csv', csv, limits)).toBe('file_too_large');
    const declared = { ...diskOf(ENCODER.encode('1;2')), size: 2 * KIB };
    await expect(findDiskTableTokens(declared, 'a.csv', limits)).rejects.toMatchObject({
      reason: 'file_too_large',
    });
    const stats = { opens: 0, maxRead: 0 };
    const share = { ...diskOf(csv), size: 1, open: shareOf(csv, KIB, stats) };
    await expect(findDiskTableTokens(share, 'a.csv', limits)).rejects.toMatchObject({
      reason: 'file_too_large',
    });
  });

  test('предел одной части: по заявленному размеру и по самому потоку', async () => {
    const limits = limitsWith({ maxPartUnpackedBytes: 8 * KIB });
    const big = sheetWithCells('x'.repeat(16 * KIB));
    expect(await reasonOf('a.xlsx', buildTestZip(testWorkbook(big)), limits)).toBe(
      'archive_too_large',
    );
    const lying = testWorkbook(big).map((part) => ({ ...part, declaredSize: 10 }));
    expect(await reasonOf('a.xlsx', buildTestZip(lying), limits)).toBe('archive_too_large');
    const storedLying = lying.map((part) => ({ ...part, stored: true }));
    expect(await reasonOf('a.xlsx', buildTestZip(storedLying), limits)).toBe('archive_too_large');
  });

  test('предел суммы частей: много частей под пределом части, вместе больше', async () => {
    const limits = limitsWith({ maxPartUnpackedBytes: 8 * KIB, maxTotalUnpackedBytes: 16 * KIB });
    const part = 'y'.repeat(6 * KIB);
    const parts = [1, 2, 3, 4].map((n) => ({ name: `xl/part${n}.xml`, data: part }));
    expect(await reasonOf('a.xlsx', buildTestZip(parts), limits)).toBe('archive_too_large');
  });

  test('зип-бомба: нули сжаты в сотни раз, поток останавливается на пределе', async () => {
    const zeros = new Uint8Array(8 * MIB);
    const bomb = buildTestZip([{ name: 'xl/sharedStrings.xml', data: zeros, declaredSize: 1 }]);
    const limits = limitsWith({ maxPartUnpackedBytes: MIB });
    expect(await reasonOf('a.xlsx', bomb, limits)).toBe('archive_too_large');
  });

  test('каталог больше предела, слишком много записей, zip64', async () => {
    const many = Array.from({ length: 300 }, (_, n) => ({ name: `xl/media/i${n}.png`, data: 'x' }));
    const limits = limitsWith({ maxCentralDirectoryBytes: 4 * KIB });
    expect(await reasonOf('a.xlsx', buildTestZip(many), limits)).toBe('archive_too_large');
    const tooMany = Array.from({ length: 5000 }, (_, n) => ({ name: `a/${n}.bin`, data: 'x' }));
    expect(await reasonOf('a.xlsx', buildTestZip(tooMany), DEFAULT_TABLE_CHECK_LIMITS)).toBe(
      'archive_too_large',
    );
    const zip64 = buildTestZip(testWorkbook('<x/>'), { zip64Offset: true });
    expect(await reasonOf('a.xlsx', zip64, DEFAULT_TABLE_CHECK_LIMITS)).toBe('archive_unsupported');
  });

  test('битый архив: нет каталога, обрезан, испорчен deflate, неверное смещение', async () => {
    const limits = DEFAULT_TABLE_CHECK_LIMITS;
    const noDirectory = Uint8Array.from([0x50, 0x4b, 0x03, 0x04, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    expect(await reasonOf('a.xlsx', noDirectory, limits)).toBe('broken_archive');
    const whole = buildTestZip(testWorkbook(sheetWithCells('чисто')));
    expect(await reasonOf('a.xlsx', whole.subarray(0, whole.length - 30), limits)).toBe(
      'broken_archive',
    );
    const damaged = Buffer.from(buildTestZip([{ name: 'xl/workbook.xml', data: '<w>чисто</w>' }]));
    damaged.fill(0xff, 30 + 'xl/workbook.xml'.length, 30 + 'xl/workbook.xml'.length + 8);
    expect(await reasonOf('a.xlsx', damaged, limits)).toBe('broken_archive');
    const shifted = Buffer.from(whole);
    shifted.writeUInt32LE(whole.length + 10, whole.length - 6);
    expect(await reasonOf('a.xlsx', shifted, limits)).toBe('broken_archive');
  });

  test('зашифрованная часть и неизвестный метод: не поддерживается', async () => {
    const limits = DEFAULT_TABLE_CHECK_LIMITS;
    const encrypted = buildTestZip(testWorkbook('<x/>').map((part) => ({ ...part, flags: 1 })));
    expect(await reasonOf('a.xlsx', encrypted, limits)).toBe('archive_unsupported');
    const method = buildTestZip(testWorkbook('<x/>').map((part) => ({ ...part, method: 12 })));
    expect(await reasonOf('a.xlsx', method, limits)).toBe('archive_unsupported');
  });

  test('незакрытый тег длиннее мебибайта: отказ, а не рост памяти', async () => {
    const xml = `<t>[ORG_1]</t><${'a'.repeat(MIB + KIB)}`;
    const zip = buildTestZip(testWorkbook(xml).map((part) => ({ ...part, stored: true })));
    expect(await reasonOf('a.xlsx', zip, limitsWith({ chunkBytes: 64 * KIB }))).toBe(
      'archive_unsupported',
    );
  });

  test('пустой файл: проверять нечего', async () => {
    expect(await findDiskTableTokens(diskOf(new Uint8Array()), 'a.csv')).toEqual([]);
  });

  test('UTF-16 в xls больше 16 МиБ находится (в памяти не смотрелся) - намеренно', async () => {
    const filler = Buffer.alloc(16 * MIB + KIB);
    const xls = Buffer.concat([OLE2_HEAD, filler, Buffer.from('[PERSON_3]', 'utf16le')]);
    expect(await oldTokens('a.xls', xls)).toEqual([]);
    expect(await findDiskTableTokens(diskOf(xls), 'a.xls')).toEqual(['[PERSON_3]']);
  });
});

describe('проверка исходящих: таблица на диске через обёртку канала', () => {
  /** Канал, который запоминает отправленные файлы. */
  function recordingChat(sent: string[]): ChatChannel {
    return {
      onEvent: () => undefined,
      reply: async () => undefined,
      sendFile: async (_thread, file) => {
        sent.push(file.name);
      },
    };
  }

  const tableFile = (bytes: Uint8Array, name = 'Прайс.xlsx'): ChatFile => ({
    name,
    mimeType: MIME_XLSX,
    content: new Uint8Array(),
    disk: diskOf(bytes),
  });

  test('знак в большой таблице: тот же отказ, что у файла в памяти, ничего не ушло', async () => {
    const sent: string[] = [];
    const refused: OutgoingRefusal[] = [];
    const chat = guardOutgoingFiles(recordingChat(sent), (info) => refused.push(info), {
      tableLimits: { generalMaxFileBytes: KIB },
    });
    const zip = buildTestZip(testWorkbook(sheetWithCells('[PHONE_3]', '[EMAIL_2]'), [
      { name: 'xl/media/image1.png', data: noiseBytes(4 * KIB, 11), stored: true },
    ]));
    const error = await chat.sendFile(THREAD, tableFile(zip), KEY).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(UnresolvedTokensInFileError);
    expect((error as Error).message).toBe(
      'В файле остались неподставленные значения (телефон, e-mail), всего 2. Файл не отправлен.',
    );
    expect(sent).toEqual([]);
    expect(refused).toEqual([
      { fileName: 'Прайс.xlsx', kinds: ['PHONE', 'EMAIL'], reason: 'unresolved' },
    ]);
  });

  test('чистая таблица больше общего потолка уходит; docx того же размера - отказ', async () => {
    const sent: string[] = [];
    const refused: OutgoingRefusal[] = [];
    const options = { tableLimits: { generalMaxFileBytes: KIB } };
    const chat = guardOutgoingFiles(recordingChat(sent), (info) => refused.push(info), options);
    const zip = buildTestZip(testWorkbook(sheetWithCells('чисто'), [
      { name: 'xl/media/image1.png', data: noiseBytes(4 * KIB, 5), stored: true },
    ]));
    await chat.sendFile(THREAD, tableFile(zip), KEY);
    expect(sent).toEqual(['Прайс.xlsx']);
    const tooLarge = { ...tableFile(zip, 'big.csv'), mimeType: 'text/csv' };
    const strict = guardOutgoingFiles(recordingChat(sent), (info) => refused.push(info), {
      tableLimits: { maxFileBytes: KIB },
    });
    await expect(strict.sendFile(THREAD, tooLarge, KEY)).rejects.toBeInstanceOf(
      OutgoingFileCheckError,
    );
    expect(refused).toEqual([{ fileName: 'big.csv', kinds: [], reason: 'unchecked' }]);
    expect(sent).toEqual(['Прайс.xlsx']);
  });

  test('нет файла на диске: отказ unreadable', async () => {
    const file = tableFile(buildTestZip(testWorkbook('<x/>')));
    const gone = { path: join(dir, 'нет.xlsx'), size: 10, dispose: async () => undefined };
    const missing: ChatFile = { ...file, disk: gone };
    await expect(findFileTokens(missing)).rejects.toMatchObject({ reason: 'unreadable' });
  });
});
