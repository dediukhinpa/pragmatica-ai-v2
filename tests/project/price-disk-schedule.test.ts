import { afterEach, describe, expect, test } from 'bun:test';
import { MemoryFileSource, MemoryScheduler } from '@business-ai/adapters';
import type { IdGenerator, ScheduledTask } from '@business-ai/core';
import type { DefaultJobsOptions } from '@business-ai/core/compose';
import { PRICES_AGENT_ID, type PricesDeps } from '../../src/agents/prices';
import { PRICE_DISK_SYNC_RUN_TASK } from '../../src/agents/prices/price-disk-sync';
import { pragmatikaConfigSchema } from '../../src/config';
import {
  PRICE_DISK_SYNC_DEFAULT_AT,
  PRICE_DISK_SYNC_TIME_ZONE,
  parsePriceDiskSyncAt,
  priceDiskSyncAt,
} from '../../src/price-disk-schedule';
import { clearPragmatikaRuntime, setPragmatikaRuntime } from '../../src/runtime';
import {
  PRICE_DISK_SYNC_CONTINUE_DELAY_MS,
  PRICE_DISK_SYNC_JOB,
  PROJECT_SCHEDULES,
  priceDiskSyncPassId,
} from '../../src/schedules';
import { buildFullPricesDeps, encode } from '../agents/prices-support';
import { buildPragmatika } from './support';

/**
 * П.5 доработок 07.12 (решение владельца 08.12): проверка диска два раза в сутки в 06:00 и
 * 22:00 МСК, часы - настройкой; проходы не накладываются, не уложившийся проход доделывает
 * продолжение. П.4: сверка имени файла моделью подключается флагом (по умолчанию включена).
 */

const REQUIRED_ENV = {
  PRICES_FILES_ROOT: '/files/prices',
  TEMPLATES_FILES_ROOT: '/files/templates',
  OWN_COMPANY_NAMES: 'Тестовая компания',
};
const MTIME = 1_000;
const FAR_FUTURE = new Date('2100-01-01T00:00:00Z');
const SLOT = '2026-12-09T03:00:00.000Z';
const NOW = new Date(SLOT);

let counter = 0;
const ids: IdGenerator = { next: (prefix = 'id') => `${prefix}-${(counter += 1)}` };

afterEach(() => {
  clearPragmatikaRuntime();
});

function scheduleOf(name: string) {
  const found = PROJECT_SCHEDULES.find((schedule) => schedule.name === name);
  if (found === undefined) throw new Error(`нет задачи ${name}`);
  return found;
}

/** Плановая задача среза расписания. */
function slotTask(slotAt = SLOT): ScheduledTask {
  return { payload: '', slotAt } as unknown as ScheduledTask;
}

describe('часы проверки диска', () => {
  test('по умолчанию 06:00 и 22:00 по Москве, в часы дня, а не каждые 10 минут', () => {
    const { repeat } = scheduleOf(PRICE_DISK_SYNC_JOB);
    expect(repeat).toEqual({ dailyAt: ['06:00', '22:00'], timeZone: 'Europe/Moscow' });
    expect(PRICE_DISK_SYNC_TIME_ZONE).toBe('Europe/Moscow');
  });

  test('настройка: HH:MM через запятую, пробелы и порядок не важны, пусто - умолчание', () => {
    expect(parsePriceDiskSyncAt(undefined)).toEqual(PRICE_DISK_SYNC_DEFAULT_AT);
    expect(parsePriceDiskSyncAt('  ')).toEqual(PRICE_DISK_SYNC_DEFAULT_AT);
    expect(parsePriceDiskSyncAt('22:30, 05:00')).toEqual(['05:00', '22:30']);
    expect(parsePriceDiskSyncAt('07:15')).toEqual(['07:15']);
    expect(priceDiskSyncAt({ PRICE_DISK_SYNC_AT: '04:00,20:00' })).toEqual(['04:00', '20:00']);
  });

  test('ошибка формата: схема останавливает запуск, постановка берёт умолчание', () => {
    for (const bad of ['25:00', '6:00', '06:00,06:00', '06-00', 'утро', '06:00,']) {
      expect(parsePriceDiskSyncAt(bad)).toBeNull();
      const parse = () =>
        pragmatikaConfigSchema.parse({ ...REQUIRED_ENV, PRICE_DISK_SYNC_AT: bad });
      expect(parse).toThrow(/HH:MM/);
      expect(priceDiskSyncAt({ PRICE_DISK_SYNC_AT: bad })).toEqual(PRICE_DISK_SYNC_DEFAULT_AT);
    }
    const parsed = pragmatikaConfigSchema.parse({ ...REQUIRED_ENV, PRICE_DISK_SYNC_AT: '' });
    expect(parsed.PRICE_DISK_SYNC_AT).toBeUndefined();
  });

  test('метка прохода: срез расписания, у продолжения - из payload', () => {
    expect(priceDiskSyncPassId(slotTask(), new Date(0))).toBe(SLOT);
    const continued = { payload: JSON.stringify({ pass: SLOT }) } as ScheduledTask;
    expect(priceDiskSyncPassId(continued, new Date(0))).toBe(SLOT);
    const bare = { payload: 'не json' } as ScheduledTask;
    expect(priceDiskSyncPassId(bare, new Date(0))).toBe(new Date(0).toISOString());
  });
});

describe('сверка имени файла моделью в сборке (п.4)', () => {
  function pricesOf(envExtra: Record<string, string>): PricesDeps {
    const { app } = buildPragmatika(envExtra);
    return app.agentDeps?.[PRICES_AGENT_ID] as PricesDeps;
  }

  test('по умолчанию включена с пределом 30 за проход; false выключает', () => {
    const on = pricesOf({});
    expect(on.supplierNameJudge).toBeDefined();
    expect(on.supplierNameJudgeMaxCalls).toBe(30);
    const seven = pricesOf({ PRICE_DISK_SUPPLIER_MODEL_MAX_CALLS: '7' });
    expect(seven.supplierNameJudgeMaxCalls).toBe(7);
    const off = pricesOf({ PRICE_DISK_SUPPLIER_MODEL_ENABLED: 'false' });
    expect(off.supplierNameJudge).toBeUndefined();
    expect(off.supplierNameJudgeMaxCalls).toBeUndefined();
  });

  test('предел - целое больше нуля', () => {
    for (const bad of ['0', '-1', '1.5', 'много']) {
      expect(() =>
        pragmatikaConfigSchema.parse({ ...REQUIRED_ENV, PRICE_DISK_SUPPLIER_MODEL_MAX_CALLS: bad }),
      ).toThrow();
    }
  });
});

describe('проход по диску: неналожение и продолжение', () => {
  async function stand() {
    const prices = await buildFullPricesDeps();
    const scheduler = new MemoryScheduler(ids);
    const files = prices.files as MemoryFileSource;
    files.put('Старый/прайс старый.csv', encode('Наименование,Цена\nБолт,10'), MTIME);
    setPragmatikaRuntime({
      clock: prices.clock,
      state: prices.state!,
      prices,
      priceDiskSyncEnabled: true,
      priceDiskInitialImportEnabled: false,
      monitoringEnabled: false,
      timezone: 'UTC',
      orderDigestOpenMaxDays: 1,
    } as unknown as Parameters<typeof setPragmatikaRuntime>[0]);
    const events: { event: string; fields: Record<string, unknown> }[] = [];
    const log = (event: string, fields: Record<string, unknown> = {}) => {
      events.push({ event, fields });
    };
    const options = { app: { scheduler }, log } as unknown as DefaultJobsOptions;
    const tick = scheduleOf(PRICE_DISK_SYNC_JOB).handler(options);
    // Первый проход запоминает диск.
    await tick(slotTask(), NOW);
    return { scheduler, files, tick, events };
  }

  test('второй проход, пока идёт первый, пропускается; повторно не ставит файлы', async () => {
    const { scheduler, files, tick, events } = await stand();
    files.put('Новый/прайс новый.csv', encode('Наименование,Цена\nГайка,5'), MTIME);
    await Promise.all([tick(slotTask(), NOW), tick(slotTask(), NOW)]);
    expect(events.filter((item) => item.event === 'price_disk_pass_busy')).toHaveLength(1);
    const runs = (await scheduler.claimDue(FAR_FUTURE)).filter(
      (task) => task.name === PRICE_DISK_SYNC_RUN_TASK,
    );
    expect(runs).toHaveLength(1);
    // После прохода флаг снят: следующий срез работает как обычно.
    await tick(slotTask(), NOW);
    expect(events.filter((item) => item.event === 'price_disk_pass_busy')).toHaveLength(1);
  });

  test('время вышло: продолжение того же прохода через минуту доделывает остаток', async () => {
    const { scheduler, files, tick, events } = await stand();
    files.put('Альфа/прайс.csv', encode('Наименование,Цена\nГайка,5'), MTIME);
    files.put('Бета/прайс.csv', encode('Наименование,Цена\nШайба,6'), MTIME);
    // Таймаут обработчика (отмена): один файл берётся, остаток - продолжению.
    await tick(slotTask(), NOW, AbortSignal.abort());
    const due = await scheduler.claimDue(FAR_FUTURE);
    const continuation = due.find((task) => task.name === PRICE_DISK_SYNC_JOB);
    expect(continuation).toBeDefined();
    expect(Date.parse(continuation?.runAt ?? '')).toBe(
      NOW.getTime() + PRICE_DISK_SYNC_CONTINUE_DELAY_MS,
    );
    expect(JSON.parse(continuation?.payload ?? '{}')).toEqual({ pass: SLOT });
    expect(due.filter((task) => task.name === PRICE_DISK_SYNC_RUN_TASK)).toHaveLength(1);
    const later = new Date(NOW.getTime() + PRICE_DISK_SYNC_CONTINUE_DELAY_MS);
    await tick(continuation as ScheduledTask, later);
    const rest = await scheduler.claimDue(FAR_FUTURE);
    expect(rest.map((task) => task.name)).toEqual([PRICE_DISK_SYNC_RUN_TASK]);
    const logged = events
      .filter((item) => item.event === 'price_disk_sync')
      .map((item) => item.fields);
    expect(logged.at(-2)).toMatchObject({ enqueued: 1, deferred: 1, continued: true });
    expect(logged.at(-1)).toMatchObject({ enqueued: 1, deferred: 0, continued: false });
    // В журнале только числа и коды.
    for (const fields of logged) {
      for (const value of Object.values(fields)) expect(typeof value).not.toBe('object');
    }
  });
});
