import { createHash } from 'node:crypto';
import { beforeEach, describe, expect, test } from 'bun:test';
import { MemoryFileSource, MemoryScheduler } from '@business-ai/adapters';
import { writeState, type IdGenerator } from '@business-ai/core';
import {
  PRICE_DISK_UNLOADED_COUNT_EVENT,
  PRICE_DISK_UNLOADED_LIST_EVENT,
  PRICE_DISK_SYNC_RUN_TASK,
  runPriceDiskSync,
} from '../../src/agents/prices/price-disk-sync';
import { fileRefOf } from '../../src/agents/prices/file-ref';
import type { PriceItem } from '../../src/kit/domain/models';
import { encode, buildFullPricesDeps, type FullPricesDeps } from './prices-support';
import { FILE_REF_SECRET } from './support';

/**
 * Известный проходу прайс без строк в базе (D9, 20.12): проход только пишет в журнал число и пути,
 * ничего не загружает, не спрашивает и не заводит карточек. Данные синтетические.
 */

let counter = 0;
const ids: IdGenerator = { next: (prefix = 'id') => `${prefix}-${(counter += 1)}` };
const MTIME = 1_000;
const DATE = '2026-10-01T00:00:00.000Z';
const ROOT = 'produkciya';
const MOVE_FROM = `${ROOT}/Дельта/Прайс дельта 06_12.csv`;
const MOVE_TO = `${ROOT}/Дельта/Прайс дельта_06.12.2026.csv`;
const shaOf = (text: string): string => createHash('sha256').update(text).digest('hex');

describe('известный прайс без строк в базе', () => {
  let deps: FullPricesDeps;
  let scheduler: MemoryScheduler;
  let files: MemoryFileSource;
  let events: Array<{ event: string; data: Record<string, unknown> }>;
  const put = (path: string, text: string): void => files.put(path, encode(text), MTIME);
  const queued = async (): Promise<number> =>
    (await scheduler.claimDue(new Date('2100-01-01T00:00:00Z'))).filter(
      (task) => task.name === PRICE_DISK_SYNC_RUN_TASK,
    ).length;
  const eventsOf = (name: string): Array<Record<string, unknown>> =>
    events.filter((item) => item.event === name).map((item) => item.data);
  const row = (supplierId: string, path: string): PriceItem => ({
    supplierId,
    productName: 'Болт',
    price: 10,
    currency: 'RUB',
    date: DATE,
    sourceFile: path,
  });
  const TEXT = 'Наименование,Цена\nБолт,10';
  const PATH = `${ROOT}/Дельта/Прайс дельта.csv`;

  beforeEach(async () => {
    deps = await buildFullPricesDeps();
    files = deps.files as MemoryFileSource;
    scheduler = new MemoryScheduler(ids);
    events = [];
    deps.log = (event: string, data?: Record<string, unknown>): void => {
      events.push({ event, data: data ?? {} });
    };
    await deps.suppliers.upsert({ id: 's-Дельта', name: 'Дельта' });
    put(`${ROOT}/Эпсилон/КП клиенту.csv`, 'Наименование,Цена\nГайка,5');
  });

  test('без строк: число - каждый проход после первого, пути - один раз; загрузок, вопросов, карточек нет', async () => {
    put(PATH, TEXT);
    await runPriceDiskSync(deps, scheduler);
    const outbox = deps.chat.outbox.length;
    expect(await runPriceDiskSync(deps, scheduler)).toMatchObject({
      enqueued: 0,
      suppliersAsked: 0,
      suppliersCreated: 0,
    });
    await runPriceDiskSync(deps, scheduler);
    expect(eventsOf(PRICE_DISK_UNLOADED_COUNT_EVENT).map((data) => data['count'])).toEqual([
      1, 1,
    ]);
    expect(eventsOf(PRICE_DISK_UNLOADED_LIST_EVENT)).toEqual([{ count: 1, paths: PATH }]);
    expect(await queued()).toBe(0);
    expect(deps.chat.outbox.length).toBe(outbox);
  });

  test('список изменился: пути пишутся снова', async () => {
    put(PATH, TEXT);
    await runPriceDiskSync(deps, scheduler);
    await runPriceDiskSync(deps, scheduler);
    put(`${ROOT}/Дельта/Прайс второй.csv`, 'Наименование,Цена\nГайка,7');
    await runPriceDiskSync(deps, scheduler);
    await runPriceDiskSync(deps, scheduler);
    const lists = eventsOf(PRICE_DISK_UNLOADED_LIST_EVENT);
    expect(lists).toHaveLength(2);
    expect(lists[1]?.['count']).toBe(2);
  });

  test('со строками в базе (ключ импорта с sha256): не считается', async () => {
    put(PATH, TEXT);
    await deps.prices.saveImport('s-Дельта', [row('s-Дельта', PATH)], `price-import:s-Дельта:${shaOf(TEXT)}`, {
      sourceFile: PATH,
    });
    await runPriceDiskSync(deps, scheduler);
    await runPriceDiskSync(deps, scheduler);
    expect(eventsOf(PRICE_DISK_UNLOADED_COUNT_EVENT).every((data) => data['count'] === 0)).toBe(true);
    expect(eventsOf(PRICE_DISK_UNLOADED_LIST_EVENT)).toEqual([]);
  });

  test('строки без хэша в ключе, файл в происхождении импорта: не считается', async () => {
    put(PATH, TEXT);
    await deps.prices.saveImport('s-Дельта', [row('s-Дельта', `${ROOT}/Дельта/Старое имя.csv`)], 'source-file-backfill:x', {
      sourceFile: `${ROOT}/Дельта/Старое имя.csv`,
    });
    await writeState(deps.state, 'prices:import-meta', `s-Дельта:${shaOf(TEXT)}`, {
      source: 'disk',
      fileName: `${ROOT}/Дельта/Старое имя.csv`,
      notes: [],
    });
    await runPriceDiskSync(deps, scheduler);
    await runPriceDiskSync(deps, scheduler);
    expect(eventsOf(PRICE_DISK_UNLOADED_COUNT_EVENT).every((data) => data['count'] === 0)).toBe(true);
  });

  test('файл без слова «прайс» в имени не считается', async () => {
    put(`${ROOT}/Дельта/Цены поставщика.csv`, TEXT);
    await runPriceDiskSync(deps, scheduler);
    await runPriceDiskSync(deps, scheduler);
    expect(eventsOf(PRICE_DISK_UNLOADED_COUNT_EVENT).every((data) => data['count'] === 0)).toBe(true);
  });

  test('переименованный файл строк без хэша в ключе: путь строк переносится по происхождению импорта', async () => {
    put(MOVE_FROM, TEXT);
    await deps.prices.saveImport('s-Дельта', [row('s-Дельта', MOVE_FROM)], 'source-file-backfill:x', {
      sourceFile: MOVE_FROM,
    });
    // Происхождение - под карточкой другого поставщика: поставщик в ключе происхождения не важен.
    await writeState(deps.state, 'prices:import-meta', `s-Другой:${shaOf(TEXT)}`, {
      source: 'disk',
      fileName: MOVE_FROM,
      notes: [],
    });
    await runPriceDiskSync(deps, scheduler);
    files.remove(MOVE_FROM);
    put(MOVE_TO, TEXT);
    const result = await runPriceDiskSync(deps, scheduler);
    expect(result).toMatchObject({ movedRows: 1, enqueued: 0 });
    expect((await deps.prices.listBySupplier('s-Дельта'))[0]?.sourceFile).toBe(MOVE_TO);
  });
});
