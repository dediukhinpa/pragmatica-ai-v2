import { beforeEach, describe, expect, test } from 'bun:test';
import { MemoryFileSource, MemoryScheduler } from '@business-ai/adapters';
import type { IdGenerator } from '@business-ai/core';
import {
  PRICE_DISK_SYNC_RUN_TASK,
  runPriceDiskSync,
} from '../../src/agents/prices/price-disk-sync';
import { buildFullPricesDeps, encode, type FullPricesDeps } from '../agents/prices-support';

/**
 * Карточка с названием папки-раздела («2_Общая продукция») не становится поставщиком файла,
 * даже если она есть в базе; поставщик ищется по имени файла и ближайшей папке. Синтетика.
 */

let counter = 0;
const ids: IdGenerator = { next: (prefix = 'id') => `${prefix}-${(counter += 1)}` };
let deps: FullPricesDeps;
let scheduler: MemoryScheduler;
let sequence = 0;
const put = (path: string): void => {
  sequence += 1;
  (deps.files as MemoryFileSource).put(path, encode(`Наименование,Цена\nБолт,${sequence}`), 1_000);
};
const queued = async (): Promise<string[]> =>
  (await scheduler.claimDue(new Date('2100-01-01T00:00:00Z')))
    .filter((task) => task.name === PRICE_DISK_SYNC_RUN_TASK)
    .map((task) => task.payload);
const SECTION = 'produkciya/2_Общая продукция';

beforeEach(async () => {
  deps = await buildFullPricesDeps();
  scheduler = new MemoryScheduler(ids);
  await runPriceDiskSync(deps, scheduler);
  await deps.suppliers.upsert({ id: 's-section', name: 'Общая продукция' });
  await deps.suppliers.upsert({ id: 's-honey', name: 'мед Серебро' });
  await deps.suppliers.upsert({ id: 's-lyutik', name: 'Лютик' });
});

describe('папка-раздел не поставщик', () => {
  test('карточка раздела есть, файл назван поставщиком: прайс идёт на поставщика', async () => {
    put(`${SECTION}/6 Продукты/Мёд/Серебро/Прайс_мед_Серебро_17.08.2026.csv`);
    const result = await runPriceDiskSync(deps, scheduler);
    expect(result).toMatchObject({ enqueued: 1, suppliersCreated: 0, suppliersAsked: 0 });
    const [task] = await queued();
    expect(task).toContain('supplierId=s-honey');
    expect(task).not.toContain('s-section');
  });

  test('поставщика нет ни в имени файла, ни в папке: вопрос, а не запись на раздел', async () => {
    put(`${SECTION}/Наборы/Прайс_.csv`);
    const before = (await deps.suppliers.listPage(null, 100)).length;
    const result = await runPriceDiskSync(deps, scheduler);
    expect(result).toMatchObject({ enqueued: 0, suppliersCreated: 0, suppliersAsked: 1 });
    expect(await queued()).toEqual([]);
    expect(await deps.suppliers.listPage(null, 100)).toHaveLength(before);
  });

  test('новая карточка по названию раздела не создаётся', async () => {
    const { suppliers } = deps;
    await suppliers.upsert({ id: 'tmp', name: 'Заглушка' });
    put('produkciya/1_Готовая продукция/Прайс_.csv');
    const result = await runPriceDiskSync(deps, scheduler);
    expect(result.suppliersCreated).toBe(0);
    const all = await suppliers.listPage(null, 100);
    expect(all.some((item) => /готовая/iu.test(item.name))).toBe(false);
  });

  test('обратный случай: папка одного поставщика по-прежнему определяет его', async () => {
    put(`${SECTION}/Орехи/Лютик/Прайс_.csv`);
    const result = await runPriceDiskSync(deps, scheduler);
    expect(result).toMatchObject({ enqueued: 1, suppliersAsked: 0 });
    expect((await queued())[0]).toContain('supplierId=s-lyutik');
  });
});
