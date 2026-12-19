import { beforeEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { MemoryFileSource, MemoryScheduler } from '@business-ai/adapters';
import type { IdGenerator } from '@business-ai/core';
import {
  PRICE_DISK_SYNC_RUN_TASK,
  runPriceDiskSync,
} from '../../src/agents/prices/price-disk-sync';
import { buildFullPricesDeps, encode, type FullPricesDeps } from '../agents/prices-support';
import { SUPPLIER_ID } from '../agents/support';

/**
 * Файл прайса переименован или перенесён без изменения содержимого: строки переезжают на новый
 * путь (поток 78-B, 19.12). Синтетические данные.
 */

let counter = 0;
const ids: IdGenerator = { next: (prefix = 'id') => `${prefix}-${(counter += 1)}` };
const OLD = 'produkciya/Поставщик/Прайс_старый.csv';
const NEW = 'produkciya/Поставщик/Прайс_новый.csv';
const COPY = 'produkciya/Другая папка/Прайс_копия.csv';
const BODY = 'Наименование,Цена\nБолт,10\n';

let deps: FullPricesDeps;
let scheduler: MemoryScheduler;
const files = (): MemoryFileSource => deps.files as MemoryFileSource;
const hashOf = (text: string): string => createHash('sha256').update(encode(text)).digest('hex');
const sources = async (): Promise<string[]> =>
  (await deps.prices.listBySupplier(SUPPLIER_ID)).map((item) => item.sourceFile ?? '');
const queued = async (): Promise<number> =>
  (await scheduler.claimDue(new Date('2100-01-01T00:00:00Z'))).filter(
    (task) => task.name === PRICE_DISK_SYNC_RUN_TASK,
  ).length;

/** Строки уже загружены из файла `path` с содержимым `text`. */
async function importedFrom(path: string, text: string, keySuffix = ''): Promise<void> {
  files().put(path, encode(text), 1);
  await deps.prices.saveImport(
    SUPPLIER_ID,
    [
      {
        supplierId: SUPPLIER_ID,
        productName: 'Болт',
        price: 10,
        currency: 'RUB',
        date: '2026-01-01T00:00:00.000Z',
        sourceFile: path,
      },
    ],
    `price-import:${SUPPLIER_ID}:${hashOf(text)}${keySuffix}` as never,
    { sourceFile: path },
  );
}

beforeEach(async () => {
  deps = await buildFullPricesDeps();
  scheduler = new MemoryScheduler(ids);
  await runPriceDiskSync(deps, scheduler);
});

describe('перенос source_file после переименования', () => {
  test('переименование: строки на новом пути, повторной загрузки нет', async () => {
    await importedFrom(OLD, BODY);
    await runPriceDiskSync(deps, scheduler);
    files().remove(OLD);
    files().put(NEW, encode(BODY), 1);
    const result = await runPriceDiskSync(deps, scheduler);
    expect(result).toMatchObject({ enqueued: 0, movedRows: 1 });
    expect(await sources()).toEqual([NEW]);
    expect(await queued()).toBe(0);
    // Повторный проход: ничего не двигается и не дублируется.
    expect(await runPriceDiskSync(deps, scheduler)).toMatchObject({ movedRows: 0 });
    expect(await sources()).toEqual([NEW]);
  });

  test('перенос в другую папку: то же', async () => {
    await importedFrom(OLD, BODY);
    await runPriceDiskSync(deps, scheduler);
    files().remove(OLD);
    files().put(COPY, encode(BODY), 1);
    await runPriceDiskSync(deps, scheduler);
    expect(await sources()).toEqual([COPY]);
  });

  test('старый файл на месте и рядом копия: строки не двигаются, загрузки нет', async () => {
    await importedFrom(OLD, BODY);
    await runPriceDiskSync(deps, scheduler);
    files().put(COPY, encode(BODY), 1);
    const result = await runPriceDiskSync(deps, scheduler);
    expect(result).toMatchObject({ enqueued: 0, movedRows: 0 });
    expect(await sources()).toEqual([OLD]);
    expect(await queued()).toBe(0);
  });

  test('пустой список диска (сбой сети): ничего не переносится', async () => {
    await importedFrom(OLD, BODY);
    files().remove(OLD);
    const result = await runPriceDiskSync(deps, scheduler);
    expect(result).toMatchObject({ movedRows: 0 });
    expect(await sources()).toEqual([OLD]);
  });

  test('содержимое изменено под новым именем: перенос не нужен, обычная загрузка', async () => {
    await importedFrom(OLD, BODY);
    await runPriceDiskSync(deps, scheduler);
    files().remove(OLD);
    files().put(NEW, encode(`${BODY}Гайка,5\n`), 1);
    const result = await runPriceDiskSync(deps, scheduler);
    expect(result).toMatchObject({ movedRows: 0 });
    expect(await sources()).toEqual([OLD]);
    const handled = result.enqueued + (result.deferred ?? 0) + (result.suppliersAsked ?? 0);
    expect(handled).toBeGreaterThan(0);
  });

  test('у нового пути уже есть строки: переноса нет, строки не задваиваются', async () => {
    await importedFrom(OLD, BODY);
    await importedFrom(NEW, BODY, ':x');
    expect((await sources()).sort()).toEqual([NEW, OLD].sort());
    files().remove(OLD);
    await runPriceDiskSync(deps, scheduler);
    expect((await sources()).sort()).toEqual([NEW, OLD].sort());
  });
});
