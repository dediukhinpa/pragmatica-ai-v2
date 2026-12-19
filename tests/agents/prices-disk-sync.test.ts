import { createHash } from 'node:crypto';
import { beforeEach, describe, expect, test } from 'bun:test';
import { MemoryFileSource, MemoryScheduler } from '@business-ai/adapters';
import {
  PRICE_DISK_SYNC_FILE_SPACING_MS,
  PRICE_DISK_SYNC_RUN_TASK,
  runPriceDiskSync,
} from '../../src/agents/prices/price-disk-sync';
import { fileRefOf } from '../../src/agents/prices/file-ref';
import type { IdGenerator } from '@business-ai/core';
import { encode, buildFullPricesDeps, type FullPricesDeps } from './prices-support';
import { FILE_REF_SECRET } from './support';

let counter = 0;
const ids: IdGenerator = { next: (prefix = 'id') => `${prefix}-${(counter += 1)}` };
const MTIME = 1_000;
const OLD_TEXT = 'Наименование,Цена\nБолт,10';
const OLD_DATE = '2026-10-01T00:00:00.000Z';

/** Синхронизация цен с диска ставит запуски агента только по изменённым прайсам. */
describe('runPriceDiskSync', () => {
  let deps: FullPricesDeps;
  let scheduler: MemoryScheduler;
  let files: MemoryFileSource;
  const put = (path: string, text: string, mtime = MTIME): void =>
    files.put(path, encode(text), mtime);
  const queued = async (): Promise<string[]> =>
    (await scheduler.claimDue(new Date('2100-01-01T00:00:00Z')))
      .filter((task) => task.name === PRICE_DISK_SYNC_RUN_TASK)
      .map((task) => task.payload);

  beforeEach(async () => {
    deps = await buildFullPricesDeps();
    files = deps.files as MemoryFileSource;
    scheduler = new MemoryScheduler(ids);
    // Папки первого уровня - поставщики с карточками: найденного по папке не спрашивают, а
    // не найденного после «нет» модели код больше не заводит (доп. 07.12 п.4).
    for (const name of ['Старый', 'Поставщик', 'Новый', 'Альфа', 'Бета', 'Ромашка']) {
      await deps.suppliers.upsert({ id: `s-${name}`, name });
    }
    put('Старый/прайс старый.csv', OLD_TEXT);
    // Файл уже загружен (строки в базе с sha256 в ключе): известный и загруженный не ставится.
    await deps.prices.saveImport(
      's-Старый',
      [{ supplierId: 's-Старый', productName: 'Болт', price: 10, currency: 'RUB', date: OLD_DATE }],
      `price-import:s-Старый:${createHash('sha256').update(OLD_TEXT).digest('hex')}`,
      { sourceFile: 'Старый/прайс старый.csv' },
    );
  });

  test('первый запуск только запоминает диск, дальше - только изменённые прайсы', async () => {
    expect(await runPriceDiskSync(deps, scheduler)).toMatchObject({ status: 'baseline' });
    expect(await queued()).toEqual([]);

    put('Новый/прайс новый.csv', 'Наименование,Цена\nГайка,5');
    put('Новый/КП клиенту.csv', 'Наименование,Цена\nГайка,5');
    const result = await runPriceDiskSync(deps, scheduler);
    expect(result).toMatchObject({ status: 'synced', enqueued: 1, deferred: 0 });
    const payloads = await queued();
    expect(payloads).toHaveLength(1);
    expect(payloads[0]).toContain(fileRefOf('Новый/прайс новый.csv', FILE_REF_SECRET));

    // Ничего не менялось: повторный тик ничего не ставит.
    expect(await runPriceDiskSync(deps, scheduler)).toMatchObject({ enqueued: 0 });
  });

  /** Прежний предел за тик (до 08.12): проход теперь берёт больше. */
  const OLD_LIMIT = 5;

  test('за проход ставятся все новые прайсы, запуски разнесены по полосе очереди', async () => {
    await runPriceDiskSync(deps, scheduler);
    const total = OLD_LIMIT + 2;
    for (let i = 0; i < total; i += 1) put(`Альфа/прайс ${i}.csv`, `Наименование,Цена\nБолт,${i + 1}`);
    expect(await runPriceDiskSync(deps, scheduler)).toMatchObject({
      enqueued: total,
      deferred: 0,
    });
    const tasks = (await scheduler.claimDue(new Date('2100-01-01T00:00:00Z')))
      .filter((task) => task.name === PRICE_DISK_SYNC_RUN_TASK)
      .map((task) => Date.parse(task.runAt))
      .sort((a, b) => a - b);
    expect(tasks).toHaveLength(total);
    const first = tasks[0] ?? 0;
    expect(first).toBe(deps.clock.now().getTime());
    // Сроки идут с интервалом полосы: пачки нет, второй исполнитель очереди свободен.
    tasks.forEach((at, index) => expect(at - first).toBe(index * PRICE_DISK_SYNC_FILE_SPACING_MS));
    // Следующий проход продолжает полосу после прежних файлов, а не с «сейчас».
    put('Бета/прайс новый.csv', 'Наименование,Цена\nГайка,7');
    await runPriceDiskSync(deps, scheduler);
    const [next] = (await scheduler.claimDue(new Date('2100-01-01T00:00:00Z'))).map((task) =>
      Date.parse(task.runAt),
    );
    expect(next).toBe(first + total * PRICE_DISK_SYNC_FILE_SPACING_MS);
  });

  test('время запуска вышло: остаток откладывается продолжению, хотя бы один файл берётся', async () => {
    await runPriceDiskSync(deps, scheduler);
    for (let i = 0; i < 3; i += 1) put(`Альфа/прайс ${i}.csv`, `Наименование,Цена\nБолт,${i + 1}`);
    const NO_TIME = { passBudgetMs: 0 } as const;
    expect(await runPriceDiskSync(deps, scheduler, NO_TIME)).toMatchObject({ enqueued: 1, deferred: 2 });
    expect(await runPriceDiskSync(deps, scheduler, NO_TIME)).toMatchObject({ enqueued: 1, deferred: 1 });
    // Отмена по таймауту обработчика действует так же.
    const aborted = AbortSignal.abort();
    put('Альфа/прайс 9.csv', 'Наименование,Цена\nБолт,99');
    expect(await runPriceDiskSync(deps, scheduler, { signal: aborted })).toMatchObject({
      enqueued: 1,
      deferred: 1,
    });
    expect(await runPriceDiskSync(deps, scheduler)).toMatchObject({ enqueued: 1, deferred: 0 });
    expect(await queued()).toHaveLength(4);
  });

  test('переименованный или перенесённый прайс с тем же содержимым заново не ставится', async () => {
    await runPriceDiskSync(deps, scheduler);
    files.remove('Старый/прайс старый.csv');
    put('Ромашка/Ромашка прайс 12.2026.csv', 'Наименование,Цена\nБолт,10');
    const result = await runPriceDiskSync(deps, scheduler);
    expect(result).toMatchObject({ enqueued: 0, renamed: 1, suppliersCreated: 0, suppliersAsked: 0 });
    expect(await queued()).toEqual([]);
    // Изменённое содержимое под новым именем - обычный новый прайс.
    put('Ромашка/Ромашка прайс 12.2026.csv', 'Наименование,Цена\nБолт,11', MTIME + 1);
    expect(await runPriceDiskSync(deps, scheduler)).toMatchObject({ enqueued: 1, renamed: 0 });
  });

  describe('первичный импорт', () => {
    const INITIAL = { initialImport: true } as const;

    test('без флага существующие прайсы не импортируются (прежнее поведение)', async () => {
      put('Поставщик/прайс 1.csv', 'Наименование,Цена\nБолт,1');
      expect(await runPriceDiskSync(deps, scheduler)).toEqual({
        status: 'baseline',
        enqueued: 0,
        deferred: 0,
      });
      expect(await queued()).toEqual([]);
    });

    test('с флагом ставятся все существующие прайсы, кроме архива и «не брать»', async () => {
      // Настройки области не заданы: архив всё равно не импортируется.
      put('Поставщик/прайс 1.csv', 'Наименование,Цена\nБолт,1');
      put('Архив_цены неактуальные/прайс 2.csv', 'Наименование,Цена\nБолт,2');
      put('Не брать/прайс 3.csv', 'Наименование,Цена\nБолт,3');
      put('Новый/КП клиенту.csv', 'Наименование,Цена\nГайка,5');
      const result = await runPriceDiskSync(deps, scheduler, INITIAL);
      expect(result).toMatchObject({ status: 'synced', enqueued: 2, initialImport: 'completed' });
      const payloads = (await queued()).join('\n');
      expect(payloads).toContain(fileRefOf('Старый/прайс старый.csv', FILE_REF_SECRET));
      expect(payloads).toContain(fileRefOf('Поставщик/прайс 1.csv', FILE_REF_SECRET));
      expect(payloads).not.toContain(fileRefOf('Архив_цены неактуальные/прайс 2.csv', FILE_REF_SECRET));
      expect(payloads).not.toContain(fileRefOf('Не брать/прайс 3.csv', FILE_REF_SECRET));
    });

    test('всё за один проход; не успевшее за время запуска доделывает продолжение', async () => {
      const total = OLD_LIMIT * 2;
      for (let i = 0; i < total; i += 1) put(`Альфа/прайс ${i}.csv`, `Наименование,Цена\nБолт,${i}`);
      // Всего прайсов total + 1 (старый из beforeEach); времени хватает только на один файл.
      const SHORT = { ...INITIAL, passBudgetMs: 0 } as const;
      expect(await runPriceDiskSync(deps, scheduler, SHORT)).toMatchObject({
        enqueued: 1,
        deferred: total,
        initialImport: 'running',
      });
      // Продолжение с обычным временем берёт весь остаток сразу (предела в 5 файлов нет).
      expect(await runPriceDiskSync(deps, scheduler, INITIAL)).toMatchObject({
        enqueued: total,
        deferred: 0,
        initialImport: 'completed',
      });
      // Дальше обычная синхронизация: ничего не изменилось - ничего не ставится.
      expect(await runPriceDiskSync(deps, scheduler, INITIAL)).toMatchObject({ enqueued: 0 });
      expect(await queued()).toHaveLength(total + 1);
    });

    test('включение после обычного baseline тоже импортирует существующие прайсы', async () => {
      await runPriceDiskSync(deps, scheduler);
      expect(await queued()).toEqual([]);
      const result = await runPriceDiskSync(deps, scheduler, INITIAL);
      expect(result).toMatchObject({ enqueued: 1, initialImport: 'completed' });
    });
  });

  test('архив исключается всегда, заданное исключение лишь добавляется к умолчанию', async () => {
    await runPriceDiskSync(deps, scheduler);
    // Пустое выражение и иное выражение не возвращают архив в импорт.
    for (const excludePattern of ['', 'временно']) {
      deps = { ...deps, staleScan: { prefixes: [], excludePattern } };
      put('Архив_цены неактуальные/прайс а.csv', 'Наименование,Цена\nБолт,1');
      put('Архив/прайс б.csv', 'Наименование,Цена\nБолт,2');
      expect(await runPriceDiskSync(deps, scheduler)).toMatchObject({ enqueued: 0 });
    }
    // Заданное выражение действует поверх умолчания.
    put('временно/прайс в.csv', 'Наименование,Цена\nБолт,3');
    put('Ромашка/прайс г.csv', 'Наименование,Цена\nБолт,4');
    expect(await runPriceDiskSync(deps, scheduler)).toMatchObject({ enqueued: 1 });
  });
});
