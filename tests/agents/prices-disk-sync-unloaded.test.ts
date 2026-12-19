import { createHash } from 'node:crypto';
import { beforeEach, describe, expect, test } from 'bun:test';
import { FixedClock, MemoryFileSource, MemoryScheduler } from '@business-ai/adapters';
import { writeState, type IdGenerator } from '@business-ai/core';
import {
  PRICE_DISK_SYNC_MAX_ATTEMPTS,
  PRICE_DISK_SYNC_RETRY_MS,
  PRICE_DISK_SYNC_RUN_TASK,
  PRICE_DISK_SYNC_UNLOADED_PER_PASS,
  runPriceDiskSync,
} from '../../src/agents/prices/price-disk-sync';
import { fileRefOf } from '../../src/agents/prices/file-ref';
import type { PriceItem } from '../../src/kit/domain/models';
import { encode, buildFullPricesDeps, type FullPricesDeps } from './prices-support';
import { FILE_REF_SECRET } from './support';

/**
 * Известный проходу файл без строк в базе считается не загруженным (D9, 20.12): ставится заново,
 * но не каждый проход. Данные синтетические.
 */

let counter = 0;
const ids: IdGenerator = { next: (prefix = 'id') => `${prefix}-${(counter += 1)}` };
const MTIME = 1_000;
const DATE = '2026-10-01T00:00:00.000Z';
const ROOT = 'produkciya';
const MOVE_FROM = `${ROOT}/Дельта/Прайс дельта 06_12.csv`;
const MOVE_TO = `${ROOT}/Дельта/Прайс дельта_06.12.2026.csv`;
const shaOf = (text: string): string => createHash('sha256').update(text).digest('hex');

describe('известный файл без строк в базе', () => {
  let deps: FullPricesDeps;
  let scheduler: MemoryScheduler;
  let files: MemoryFileSource;
  const put = (path: string, text: string): void => files.put(path, encode(text), MTIME);
  const queuedPaths = async (): Promise<string[]> => {
    const payloads = (await scheduler.claimDue(new Date('2100-01-01T00:00:00Z')))
      .filter((task) => task.name === PRICE_DISK_SYNC_RUN_TASK)
      .map((task) => task.payload);
    return payloads;
  };
  const refOf = (path: string): string => fileRefOf(path, FILE_REF_SECRET);
  const row = (supplierId: string, path: string): PriceItem => ({
    supplierId,
    productName: 'Болт',
    price: 10,
    currency: 'RUB',
    date: DATE,
    sourceFile: path,
  });

  beforeEach(async () => {
    deps = await buildFullPricesDeps();
    files = deps.files as MemoryFileSource;
    scheduler = new MemoryScheduler(ids);
    await deps.suppliers.upsert({ id: 's-Дельта', name: 'Дельта' });
    await deps.suppliers.upsert({ id: 's-Эпсилон', name: 'Эпсилон' });
    put(`${ROOT}/Эпсилон/КП клиенту.csv`, 'Наименование,Цена\nГайка,5');
  });

  test('без строк: ставится заново, повторно не раньше срока и не больше предела попыток', async () => {
    put(`${ROOT}/Дельта/Прайс дельта.csv`, 'Наименование,Цена\nБолт,10');
    await runPriceDiskSync(deps, scheduler);
    const second = await runPriceDiskSync(deps, scheduler);
    expect(second).toMatchObject({ status: 'synced', enqueued: 1 });
    expect((await queuedPaths()).join('\n')).toContain(refOf(`${ROOT}/Дельта/Прайс дельта.csv`));
    // Сразу после постановки (задача ещё не отработала) повтора нет.
    expect(await runPriceDiskSync(deps, scheduler)).toMatchObject({ enqueued: 0 });
    // Через срок - одна повторная попытка, дальше файл не берётся никогда.
    for (let attempt = 1; attempt < PRICE_DISK_SYNC_MAX_ATTEMPTS; attempt += 1) {
      (deps.clock as FixedClock).advance(PRICE_DISK_SYNC_RETRY_MS);
      expect(await runPriceDiskSync(deps, scheduler)).toMatchObject({ enqueued: 1 });
    }
    for (let extra = 0; extra < 3; extra += 1) {
      (deps.clock as FixedClock).advance(PRICE_DISK_SYNC_RETRY_MS);
      expect(await runPriceDiskSync(deps, scheduler)).toMatchObject({ enqueued: 0 });
    }
  });

  test('со строками в базе (ключ импорта с sha256): не ставится', async () => {
    const text = 'Наименование,Цена\nБолт,10';
    const path = `${ROOT}/Дельта/Прайс дельта.csv`;
    put(path, text);
    await deps.prices.saveImport('s-Дельта', [row('s-Дельта', path)], `price-import:s-Дельта:${shaOf(text)}`, {
      sourceFile: path,
    });
    await runPriceDiskSync(deps, scheduler);
    expect(await runPriceDiskSync(deps, scheduler)).toMatchObject({ enqueued: 0 });
  });

  test('строки без хэша в ключе, файл в происхождении импорта: не ставится', async () => {
    const text = 'Наименование,Цена\nБолт,10';
    const path = `${ROOT}/Дельта/Прайс дельта.csv`;
    put(path, text);
    await deps.prices.saveImport('s-Дельта', [row('s-Дельта', path)], 'source-file-backfill:x', {
      sourceFile: path,
    });
    // Происхождение записано под другой картой: нужен только путь и наличие строк у поставщика.
    await writeState(deps.state, 'prices:import-meta', `s-Дельта:${shaOf(text)}`, {
      source: 'disk',
      fileName: path,
      notes: [],
    });
    await runPriceDiskSync(deps, scheduler);
    expect(await runPriceDiskSync(deps, scheduler)).toMatchObject({ enqueued: 0 });
  });

  test('за проход берётся не больше предела', async () => {
    const total = PRICE_DISK_SYNC_UNLOADED_PER_PASS + 2;
    for (let i = 0; i < total; i += 1) put(`${ROOT}/Дельта/Прайс ${i}.csv`, `Наименование,Цена\nБолт,${i + 1}`);
    await runPriceDiskSync(deps, scheduler);
    expect(await runPriceDiskSync(deps, scheduler)).toMatchObject({
      enqueued: PRICE_DISK_SYNC_UNLOADED_PER_PASS,
    });
    expect(await runPriceDiskSync(deps, scheduler)).toMatchObject({ enqueued: total - PRICE_DISK_SYNC_UNLOADED_PER_PASS });
  });

  test('файл, которого уже нет на диске, не ставится', async () => {
    put(`${ROOT}/Дельта/Прайс дельта.csv`, 'Наименование,Цена\nБолт,10');
    await runPriceDiskSync(deps, scheduler);
    files.remove(`${ROOT}/Дельта/Прайс дельта.csv`);
    expect(await runPriceDiskSync(deps, scheduler)).toMatchObject({ enqueued: 0 });
  });

  test('переименованный файл строк без хэша в ключе: путь строк переносится по происхождению импорта', async () => {
    const text = 'Наименование,Цена\nБолт,10';
    put(MOVE_FROM, text);
    await deps.prices.saveImport('s-Дельта', [row('s-Дельта', MOVE_FROM)], 'source-file-backfill:x', {
      sourceFile: MOVE_FROM,
    });
    // Происхождение - под карточкой другого поставщика: поставщик в ключе происхождения не важен.
    await writeState(deps.state, 'prices:import-meta', `s-Другой:${shaOf(text)}`, {
      source: 'disk',
      fileName: MOVE_FROM,
      notes: [],
    });
    await runPriceDiskSync(deps, scheduler);
    files.remove(MOVE_FROM);
    put(MOVE_TO, text);
    const result = await runPriceDiskSync(deps, scheduler);
    expect(result).toMatchObject({ movedRows: 1, enqueued: 0 });
    expect((await deps.prices.listBySupplier('s-Дельта'))[0]?.sourceFile).toBe(MOVE_TO);
  });

  test('поставщик неясен: сотруднику вопрос не уходит, карточка не заводится, запись в журнал', async () => {
    // Папка «Неизвестный» без карточки: для нового файла это был бы вопрос сотруднику.
    put('Неизвестный/Прайс неизвестный.csv', 'Наименование,Цена\nБолт,10');
    const logged: string[] = [];
    deps.log = (event: string): void => {
      logged.push(event);
    };
    await runPriceDiskSync(deps, scheduler);
    const before = deps.chat.outbox.length;
    const result = await runPriceDiskSync(deps, scheduler);
    expect(result).toMatchObject({ enqueued: 0, suppliersAsked: 0, suppliersCreated: 0 });
    expect(deps.chat.outbox.length).toBe(before);
    expect(logged).toContain('price_disk_unloaded_supplier_unclear');
    // Попытка учтена: следующий проход тот же файл не разбирает.
    logged.length = 0;
    await runPriceDiskSync(deps, scheduler);
    expect(logged).not.toContain('price_disk_unloaded_supplier_unclear');
  });

  test('файл без слова «прайс» в имени из известных без строк не берётся', async () => {
    put(`${ROOT}/Дельта/Цены поставщика.csv`, 'Наименование,Цена\nБолт,10');
    await runPriceDiskSync(deps, scheduler);
    expect(await runPriceDiskSync(deps, scheduler)).toMatchObject({ enqueued: 0 });
  });
});
