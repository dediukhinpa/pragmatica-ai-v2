import { afterAll, describe, expect, test } from 'bun:test';
import { existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { removeTempDirs, tempDir } from '@business-ai/testing';
import { chatAttachmentsConfigOf, parseChatAttachmentsConfig } from '../../src/chat-attachments';
import { pragmatikaConfigSchema } from '../../src/config';
import { TABLE_FILE_BYTES_LIMIT } from '../../src/table-files';
import {
  BASE_TIME,
  MS_PER_DAY,
  diskInput,
  listArchivedFiles,
  makeHarness,
  memoryInput,
} from './chat-attachments-support';

/**
 * П.10 от 07.12: таблица (xlsx, xls, csv), которую принял канал, хранится в архиве файлов чатов
 * до предела таблиц канала (`BITRIX24_MAX_TABLE_FILE_BYTES`, до 500 МиБ); прочие файлы - с
 * прежним пределом. Пределы в тестах маленькие: сотни байт вместо сотен МиБ.
 */

afterAll(removeTempDirs);

const MIB = 1024 * 1024;
/** Общий предел файла архива в тестах и предел таблиц (больше общего). */
const GENERAL = 100;
const TABLE = 400;
/** Размер «большой таблицы»: больше общего предела, в пределах табличного. */
const BIG = 300;
const RETENTION_DAYS = 30;

/** Текст ровно `size` байт в UTF-8 с уникальной меткой (метка может быть кириллицей). */
function payload(label: string, size: number): string {
  const head = `${label}:`;
  return head + '#'.repeat(size - Buffer.byteLength(head));
}

describe('настройка предела таблиц', () => {
  test('из окружения (CLI): задан - берётся, выше 500 МиБ - потолок, мусор - как общий', () => {
    const table = (env: Record<string, string>): number =>
      parseChatAttachmentsConfig(env).maxTableFileBytes;
    expect(table({ BITRIX24_MAX_TABLE_FILE_BYTES: String(500 * MIB) })).toBe(500 * MIB);
    expect(table({ BITRIX24_MAX_TABLE_FILE_BYTES: String(64 * MIB) })).toBe(64 * MIB);
    expect(table({ BITRIX24_MAX_TABLE_FILE_BYTES: String(900 * MIB) })).toBe(
      TABLE_FILE_BYTES_LIMIT,
    );
    for (const garbage of ['', '0', '-1', 'abc', '1.5']) {
      expect(table({ BITRIX24_MAX_TABLE_FILE_BYTES: garbage })).toBe(20 * MIB);
    }
    // Без переменной - общий предел архива, каким бы он ни был.
    expect(table({ B24_ATTACHMENT_MAX_BYTES: String(5 * MIB) })).toBe(5 * MIB);
    // Общий предел переменная таблиц не трогает.
    const both = parseChatAttachmentsConfig({ BITRIX24_MAX_TABLE_FILE_BYTES: String(500 * MIB) });
    expect(both.maxFileBytes).toBe(20 * MIB);
  });

  test('из проверенных значений (служба): без переменной - как общий', () => {
    const base = { enabled: true, retentionDays: RETENTION_DAYS, maxBytes: MIB };
    expect(chatAttachmentsConfigOf(base).maxTableFileBytes).toBe(20 * MIB);
    const small = chatAttachmentsConfigOf({ ...base, attachmentMaxBytes: 7 * MIB });
    expect(small.maxTableFileBytes).toBe(7 * MIB);
    const set = chatAttachmentsConfigOf({ ...base, tableMaxBytes: 500 * MIB });
    expect(set).toMatchObject({ maxFileBytes: 20 * MIB, maxTableFileBytes: 500 * MIB });
  });

  test('схема проекта: число до 500 МиБ, пусто - не задана, больше - ошибка', () => {
    const field = pragmatikaConfigSchema.shape.BITRIX24_MAX_TABLE_FILE_BYTES;
    const parse = (value: string | undefined) => field.safeParse(value);
    expect(parse('524288000')).toEqual({ success: true, data: 524_288_000 });
    expect(parse('')).toEqual({ success: true, data: undefined });
    expect(parse(undefined)).toEqual({ success: true, data: undefined });
    expect(parse(String(TABLE_FILE_BYTES_LIMIT + 1)).success).toBe(false);
    expect(parse('-5').success).toBe(false);
  });
});

describe('предел файла по виду', () => {
  test('таблица больше общего предела хранится (из памяти и с диска), pdf - нет', async () => {
    const h = makeHarness({ maxFileBytes: GENERAL, maxTableFileBytes: TABLE });
    for (const name of ['Прайс.xlsx', 'Прайс.XLS', 'выгрузка.csv']) {
      const saved = await h.archive.save(memoryInput(payload(name, BIG), {}, name));
      expect(saved).toMatchObject({ kind: 'saved', size: BIG });
    }
    const fromDisk = await h.archive.save(
      diskInput(tempDir(), payload('диск', BIG), {}, 'Прайс.xlsx'),
    );
    expect(fromDisk).toMatchObject({ kind: 'saved', size: BIG });
    for (const name of ['Договор.pdf', 'Прайс.xlsx.pdf', 'Прайс.docx']) {
      const outcome = await h.archive.save(memoryInput(payload(name, BIG), {}, name));
      expect(outcome).toEqual({ kind: 'skipped', reason: 'too_large' });
    }
    expect(listArchivedFiles(h.archiveRoot)).toHaveLength(4);
  });

  test('таблица больше своего предела: пропуск с размером, пределом таблиц и ботом', async () => {
    const h = makeHarness({ maxFileBytes: GENERAL, maxTableFileBytes: TABLE });
    const outcome = await h.archive.save(memoryInput(payload('t', TABLE + 1), {}, 'Прайс.csv'));
    expect(outcome).toEqual({ kind: 'skipped', reason: 'too_large' });
    const pdf = await h.archive.save(
      memoryInput(payload('p', GENERAL + 1), { botId: undefined }, 'a.pdf'),
    );
    expect(pdf).toEqual({ kind: 'skipped', reason: 'too_large' });
    expect(h.events).toEqual([
      {
        event: 'chat_attachment_skipped',
        fields: { reason: 'too_large', size: TABLE + 1, limit: TABLE, bot: 'bot-7' },
      },
      {
        event: 'chat_attachment_skipped',
        fields: { reason: 'too_large', size: GENERAL + 1, limit: GENERAL, bot: '' },
      },
    ]);
  });

  test('заявленный размер меньше настоящего: в событии настоящий размер', async () => {
    const h = makeHarness({ maxFileBytes: GENERAL, maxTableFileBytes: TABLE });
    const input = diskInput(tempDir(), payload('ложь', TABLE + 10), {}, 'Прайс.xlsx');
    const path = input.file.disk?.path ?? '';
    const lying = { ...input, file: { ...input.file, disk: { path, size: 10 } } };
    expect(await h.archive.save(lying)).toEqual({ kind: 'skipped', reason: 'too_large' });
    expect(h.events.at(-1)?.fields).toEqual({
      reason: 'too_large',
      size: TABLE + 10,
      limit: TABLE,
      bot: '',
    });
  });

  test('без предела таблиц поведение прежнее: таблица больше общего - пропуск', async () => {
    const h = makeHarness({ maxFileBytes: GENERAL });
    const outcome = await h.archive.save(memoryInput(payload('t', BIG), {}, 'Прайс.xlsx'));
    expect(outcome).toEqual({ kind: 'skipped', reason: 'too_large' });
    expect(h.events.at(-1)?.fields).toMatchObject({ limit: GENERAL });
  });
});

describe('большие таблицы проходят через вытеснение и срок хранения', () => {
  /** Архив на 700 байт: две большие таблицы помещаются, третья вытесняет самую старую. */
  const CAP = 700;

  test('запись большой таблицы вытесняет самые старые файлы, событие с числами', async () => {
    const h = makeHarness({ maxBytes: CAP, maxFileBytes: GENERAL, maxTableFileBytes: TABLE });
    const first = await h.archive.save(memoryInput(payload('1', BIG), {}, 'a.xlsx'));
    h.clock.now = new Date(BASE_TIME.getTime() + MS_PER_DAY);
    const second = await h.archive.save(memoryInput(payload('2', BIG), {}, 'b.xlsx'));
    h.clock.now = new Date(BASE_TIME.getTime() + 2 * MS_PER_DAY);
    const third = await h.archive.save(memoryInput(payload('3', BIG), {}, 'c.xlsx'));
    if (first.kind !== 'saved' || second.kind !== 'saved' || third.kind !== 'saved') {
      throw new Error('ожидалось saved');
    }
    expect(existsSync(join(h.archiveRoot, first.path))).toBe(false);
    expect(existsSync(join(h.archiveRoot, third.path))).toBe(true);
    const evicted = h.events.find((item) => item.event === 'chat_attachments_evicted');
    expect(evicted?.fields).toEqual({ files: 1, bytes: BIG });
  });

  test('таблица больше всего архива: no_space, остальное цело', async () => {
    const h = makeHarness({ maxBytes: BIG - 1, maxFileBytes: GENERAL, maxTableFileBytes: TABLE });
    await h.archive.save(memoryInput('мало', {}, 'a.pdf'));
    const outcome = await h.archive.save(memoryInput(payload('t', BIG), {}, 'b.csv'));
    expect(outcome).toEqual({ kind: 'skipped', reason: 'no_space' });
    expect(h.events.at(-1)?.fields).toEqual({
      reason: 'no_space',
      size: BIG,
      limit: TABLE,
      bot: 'bot-7',
    });
    expect(listArchivedFiles(h.archiveRoot)).toHaveLength(1);
  });

  test('enforceCap и очистка по сроку убирают большие таблицы', async () => {
    const h = makeHarness({ maxBytes: CAP, maxFileBytes: GENERAL, maxTableFileBytes: TABLE });
    const old = await h.archive.save(memoryInput(payload('старая', BIG), {}, 'old.xlsx'));
    h.clock.now = new Date(BASE_TIME.getTime() + 20 * MS_PER_DAY);
    const fresh = await h.archive.save(memoryInput(payload('свежая', BIG), {}, 'fresh.xlsx'));
    if (old.kind !== 'saved' || fresh.kind !== 'saved') throw new Error('ожидалось saved');
    expect(await h.archive.enforceCap()).toEqual({ evicted: 0, bytes: 0 });
    const after = new Date(BASE_TIME.getTime() + (RETENTION_DAYS + 1) * MS_PER_DAY);
    const purged = await h.archive.purge(after);
    expect(purged).toMatchObject({ files: 1, records: 1, bytes: BIG });
    expect(existsSync(join(h.archiveRoot, old.path))).toBe(false);
    expect(statSync(join(h.archiveRoot, fresh.path)).size).toBe(BIG);
    // Объём урезали: enforceCap вытесняет большую таблицу, как любой файл.
    const tight = makeHarness(
      { maxBytes: BIG - 1, maxFileBytes: GENERAL, maxTableFileBytes: TABLE },
      h.intakeRoot,
      h.clock,
    );
    expect(await tight.archive.enforceCap()).toEqual({ evicted: 1, bytes: BIG });
    expect(listArchivedFiles(h.archiveRoot)).toEqual([]);
  });
});
