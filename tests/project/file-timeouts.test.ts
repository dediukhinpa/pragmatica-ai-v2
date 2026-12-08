import { describe, expect, test } from 'bun:test';
import {
  FILE_TIMEOUT_FREE_BYTES,
  FILE_TIMEOUT_MAX_MS,
  FILE_TIMEOUT_PER_MIB_MS,
  fileTimeoutMs,
} from '../../src/file-timeouts';
import { BYTES_PER_MIB } from '../../src/table-files';

/**
 * Срок операции с файлом по размеру (п.11 от 08.12): до 100 МиБ - ровно прежний срок, сверх -
 * надбавка за объём, с потолком. Файлов не создаётся: проверяется только расчёт.
 */

/** Прежний срок чтения вложений, мс. */
const READ_BASE_MS = 60_000;
/** Прежний срок правки прайса (`DOCUMENTS_RENDER_TIMEOUT_MS` на бою), мс. */
const EDIT_BASE_MS = 420_000;
/** Таблица в 500 МиБ - предел таблиц канала. */
const TABLE_500_MIB = 500 * BYTES_PER_MIB;
/** Надбавка за 400 МиБ сверх порога, мс. */
const EXTRA_FOR_400_MIB = 400 * FILE_TIMEOUT_PER_MIB_MS;

describe('fileTimeoutMs: до 100 МиБ прежний срок', () => {
  test('порог - 100 МиБ, надбавка - 2 с на МиБ, потолок - 30 мин', () => {
    expect(FILE_TIMEOUT_FREE_BYTES).toBe(100 * BYTES_PER_MIB);
    expect(FILE_TIMEOUT_PER_MIB_MS).toBe(2_000);
    expect(FILE_TIMEOUT_MAX_MS).toBe(30 * 60_000);
  });

  test('ноль, малый файл, 20 МиБ и ровно 100 МиБ - срок не меняется', () => {
    for (const size of [0, 1, 20 * BYTES_PER_MIB, FILE_TIMEOUT_FREE_BYTES]) {
      expect(fileTimeoutMs(READ_BASE_MS, size)).toBe(READ_BASE_MS);
      expect(fileTimeoutMs(EDIT_BASE_MS, size)).toBe(EDIT_BASE_MS);
    }
  });

  test('неизвестный или неверный размер считается нулём', () => {
    for (const size of [Number.NaN, -1, Number.NEGATIVE_INFINITY, Number.POSITIVE_INFINITY]) {
      expect(fileTimeoutMs(READ_BASE_MS, size)).toBe(READ_BASE_MS);
    }
  });
});

describe('fileTimeoutMs: сверх 100 МиБ срок растёт', () => {
  test('байт сверх порога уже даёт надбавку (округление вверх)', () => {
    expect(fileTimeoutMs(READ_BASE_MS, FILE_TIMEOUT_FREE_BYTES + 1)).toBe(READ_BASE_MS + 1);
  });

  test('150 МиБ: +100 с к прежнему сроку', () => {
    const size = 150 * BYTES_PER_MIB;
    expect(fileTimeoutMs(READ_BASE_MS, size)).toBe(READ_BASE_MS + 100_000);
    expect(fileTimeoutMs(EDIT_BASE_MS, size)).toBe(EDIT_BASE_MS + 100_000);
  });

  test('500 МиБ: чтение 860 с, правка 1220 с - ниже потолка', () => {
    expect(fileTimeoutMs(READ_BASE_MS, TABLE_500_MIB)).toBe(READ_BASE_MS + EXTRA_FOR_400_MIB);
    expect(fileTimeoutMs(EDIT_BASE_MS, TABLE_500_MIB)).toBe(EDIT_BASE_MS + EXTRA_FOR_400_MIB);
    expect(fileTimeoutMs(EDIT_BASE_MS, TABLE_500_MIB)).toBeLessThan(FILE_TIMEOUT_MAX_MS);
  });

  test('огромный файл упирается в потолок', () => {
    expect(fileTimeoutMs(EDIT_BASE_MS, 4096 * BYTES_PER_MIB)).toBe(FILE_TIMEOUT_MAX_MS);
  });

  test('прежний срок больше потолка не урезается', () => {
    const base = FILE_TIMEOUT_MAX_MS + 1;
    expect(fileTimeoutMs(base, 0)).toBe(base);
    expect(fileTimeoutMs(base, TABLE_500_MIB)).toBe(base);
  });
});
