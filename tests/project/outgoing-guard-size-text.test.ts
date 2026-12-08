import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ChatFile, TempDiskFile } from '@business-ai/core';
import { extractFileText, findFileTokens } from '../../src/outgoing-guard';
import {
  MAX_CHECKED_FILE_BYTES,
  OutgoingFileCheckError,
  fileTooLargeText,
} from '../../src/outgoing-guard-common';
import {
  DEFAULT_TABLE_CHECK_LIMITS,
  MAX_CHECKED_TABLE_FILE_BYTES,
  findDiskTableTokens,
  type TableCheckLimits,
} from '../../src/outgoing-guard-stream';
import { buildTestZip } from './outgoing-zip-support';

/**
 * Текст отказа проверки исходящего файла по размеру (п.12 от 08.12) называет предел, в который
 * упёрся файл: у таблиц (xlsx, xls, csv с диска) он свой, у остальных файлов - общий. Прочие
 * отказы проверки - прежним текстом. Пределы маленькие, файлы синтетические.
 */

const KIB = 1024;
const MIB = 1024 * KIB;
const ENCODER = new TextEncoder();
const dir = mkdtempSync(join(tmpdir(), 'guard-size-text-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

let fileNumber = 0;
function diskOf(bytes: Uint8Array, size = bytes.length): TempDiskFile {
  fileNumber += 1;
  const path = join(dir, `f${fileNumber}`);
  writeFileSync(path, bytes);
  return { path, size, dispose: async () => rmSync(path, { force: true }) };
}

const limitsWith = (overrides: Partial<TableCheckLimits>): TableCheckLimits => ({
  ...DEFAULT_TABLE_CHECK_LIMITS,
  ...overrides,
});

/** Отказ проверки: причина и текст; другой исход - ошибка теста. */
async function refusalOf(work: Promise<unknown>): Promise<OutgoingFileCheckError> {
  try {
    await work;
  } catch (error) {
    if (error instanceof OutgoingFileCheckError) return error;
    throw error;
  }
  throw new Error('ожидался отказ проверки');
}

describe('fileTooLargeText', () => {
  test('таблица: предел таблиц и их виды, файл не отправлен', () => {
    const text = fileTooLargeText({ kind: 'table', bytes: MAX_CHECKED_TABLE_FILE_BYTES });
    expect(text).toContain('Таблица');
    expect(text).toContain('600 МиБ');
    expect(text).toContain('xlsx, xls, csv');
    expect(text).toContain('Файл не отправлен.');
  });

  test('прочий файл: общий предел, и что больше бывают только таблицы', () => {
    const text = fileTooLargeText({ kind: 'other', bytes: MAX_CHECKED_FILE_BYTES });
    expect(text).toContain('256 МиБ');
    expect(text).toContain('только таблицы');
    expect(text).toContain('Файл не отправлен.');
  });

  test('предел меньше МиБ и дробный - понятными числами', () => {
    expect(fileTooLargeText({ kind: 'table', bytes: 2 * KIB })).toContain('2048 байт');
    expect(fileTooLargeText({ kind: 'other', bytes: 1.5 * MIB })).toContain('1,5 МиБ');
  });

  test('в тексте нет служебных слов', () => {
    for (const kind of ['table', 'other'] as const) {
      expect(fileTooLargeText({ kind, bytes: MIB })).not.toMatch(/токен|метк/i);
    }
  });
});

describe('таблица с диска (потоковая проверка)', () => {
  test('больше табличного предела: текст называет предел таблиц', async () => {
    const csv = ENCODER.encode('1;2\n'.repeat(KIB));
    const limits = limitsWith({ maxFileBytes: KIB });
    const error = await refusalOf(findDiskTableTokens(diskOf(csv), 'Прайс.csv', limits));
    expect(error.reason).toBe('file_too_large');
    expect(error.message).toBe(fileTooLargeText({ kind: 'table', bytes: KIB }));
  });

  test('по заявленному размеру - тот же текст', async () => {
    const declared = diskOf(ENCODER.encode('1;2'), 2 * KIB);
    const limits = limitsWith({ maxFileBytes: KIB });
    const error = await refusalOf(findDiskTableTokens(declared, 'a.csv', limits));
    expect(error.message).toBe(fileTooLargeText({ kind: 'table', bytes: KIB }));
  });

  test('имя таблицы, а содержимое другое: общий предел прочих файлов', async () => {
    const limits = limitsWith({ generalMaxFileBytes: KIB });
    const pdf = ENCODER.encode(`%PDF-1.4\n${'x'.repeat(2 * KIB)}`);
    const error = await refusalOf(findDiskTableTokens(diskOf(pdf), 'Прайс.xlsx', limits));
    expect(error.message).toBe(fileTooLargeText({ kind: 'other', bytes: KIB }));
  });

  test('zip без книги под именем xlsx: общий предел прочих файлов', async () => {
    const limits = limitsWith({ generalMaxFileBytes: KIB });
    const noBook = buildTestZip([
      { name: 'word/document.xml', data: 'x'.repeat(2 * KIB), stored: true },
    ]);
    const error = await refusalOf(findDiskTableTokens(diskOf(noBook), 'Прайс.xlsx', limits));
    expect(error.message).toBe(fileTooLargeText({ kind: 'other', bytes: KIB }));
  });

  test('через findFileTokens (как при отправке) - тот же текст', async () => {
    const csv = ENCODER.encode('1;2\n'.repeat(KIB));
    const file: ChatFile = {
      name: 'a.csv',
      mimeType: 'text/csv',
      content: new Uint8Array(),
      disk: diskOf(csv),
    };
    const work = findFileTokens(file, { tableLimits: { maxFileBytes: KIB } });
    const error = await refusalOf(work);
    expect(error.message).toBe(fileTooLargeText({ kind: 'table', bytes: KIB }));
  });
});

describe('прочие файлы и файлы в памяти (прежняя проверка)', () => {
  test('файл с диска больше общего предела: общий предел прочих файлов', async () => {
    const pdf: ChatFile = {
      name: 'Договор.pdf',
      mimeType: 'application/pdf',
      content: new Uint8Array(),
      disk: diskOf(ENCODER.encode('%PDF-1.4'), MAX_CHECKED_FILE_BYTES + 1),
    };
    const error = await refusalOf(extractFileText(pdf));
    expect(error.reason).toBe('file_too_large');
    expect(error.message).toBe(fileTooLargeText({ kind: 'other', bytes: MAX_CHECKED_FILE_BYTES }));
  });

  test('таблица в памяти больше общего предела: для неё он и действует', async () => {
    // Длина подменена: в памяти не держим 256 МиБ, проверка смотрит только на длину.
    const content = ENCODER.encode('1;2');
    Object.defineProperty(content, 'length', { get: () => MAX_CHECKED_FILE_BYTES + 1 });
    const error = await refusalOf(extractFileText({ name: 'a.xlsx', mimeType: 'x', content }));
    expect(error.message).toBe(fileTooLargeText({ kind: 'table', bytes: MAX_CHECKED_FILE_BYTES }));
  });

  test('прочие отказы проверки - прежним текстом', () => {
    const error = new OutgoingFileCheckError('broken_archive');
    expect(error.message).toBe('Не удалось проверить файл перед отправкой. Файл не отправлен.');
    expect(error.limit).toBeUndefined();
  });
});
