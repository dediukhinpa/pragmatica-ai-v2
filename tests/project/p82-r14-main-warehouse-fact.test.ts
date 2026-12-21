import { describe, expect, test } from 'bun:test';

import { createShortlistWebDetails } from '../../src/shortlist-web-details';
import {
  MAIN_STOCK_KEY,
  MAIN_STOCK_NAMESPACE,
  loadMainWarehouseIds,
  mainWarehouseIdsOf,
  missingMainWarehouseIds,
} from '../../src/main-warehouses';
import type { ShortlistEntry } from '../../src/kit/domain/shortlist';
import { buildDiscoveryWorld, employeeContext } from './supplier-discovery-support';

/** R14 (.82/.83, E7): факт строки главного склада; список id - настройка состояния. */

const MAIN_ID = 'sup-synthetic-main-1';
const OTHER_MAIN_ID = 'sup-synthetic-main-2';

function row(id: string): ShortlistEntry {
  return {
    supplierId: id,
    name: 'ООО «Склад»',
    sources: ['knowledge'],
    score: 1,
    references: [],
    leadTime: '5 дней',
    kinds: ['stock'],
    website: 'alpha.test',
  };
}

const HOME = Array.from({ length: 12 }, (_, i) =>
  `Раздел ${i + 1}. Производство сувенирной продукции для компаний, брендирование и упаковка.`,
).join('\n');

async function checked(
  id: string,
  homeText: string,
  setting: unknown = [MAIN_ID],
): Promise<ShortlistEntry | undefined> {
  const world = await buildDiscoveryWorld({
    hitsBySearch: [],
    pages: { 'alpha.test': [{ url: 'https://alpha.test/', text: homeText }] },
  });
  if (setting !== null) {
    await world.deps.state.put(MAIN_STOCK_NAMESPACE, MAIN_STOCK_KEY, setting as never);
  }
  const details = createShortlistWebDetails(world.deps, {});
  const [entry] = await details.add(employeeContext(), [row(id)], {
    products: ['Кружка керамическая'],
    technology: '',
  });
  return entry;
}

describe('R14: факт строки главного склада', () => {
  test('сайт читается, товара нет: siteProductMissing', async () => {
    const entry = await checked(MAIN_ID, HOME);
    expect(entry?.siteProductMissing).toBe(true);
    expect(entry?.siteBlocked).toBeUndefined();
  });

  test('сайт-заглушка: siteBlocked unread', async () => {
    const entry = await checked(MAIN_ID, 'Скоро открытие');
    expect(entry?.siteBlocked).toBe('unread');
    expect(entry?.siteProductMissing).toBeUndefined();
  });

  test('обычный склад факта не получает', async () => {
    const entry = await checked('sup-other', HOME);
    expect(entry?.siteProductMissing).toBeUndefined();
  });

  test('настройки нет: главных нет, факта нет ни у кого', async () => {
    const entry = await checked(MAIN_ID, HOME, null);
    expect(entry?.siteProductMissing).toBeUndefined();
  });

  test('настройка читается массивом и объектом; мусор - пусто', () => {
    expect([...mainWarehouseIdsOf([MAIN_ID, 5, ''])]).toEqual([MAIN_ID]);
    expect([...mainWarehouseIdsOf({ ids: [OTHER_MAIN_ID] })]).toEqual([OTHER_MAIN_ID]);
    expect(mainWarehouseIdsOf('x').size).toBe(0);
    expect(mainWarehouseIdsOf(null).size).toBe(0);
  });

  test('сбой чтения настройки - пусто, подбор идёт как прежде', async () => {
    const broken = {
      get: async (): Promise<unknown> => {
        throw new Error('state down');
      },
    };
    expect((await loadMainWarehouseIds(broken)).size).toBe(0);
    expect((await loadMainWarehouseIds(undefined)).size).toBe(0);
  });

  test('E7: нет настройки или она пуста - одно событие; есть список или сбой - нет', async () => {
    const events: string[] = [];
    const log = (event: string): void => {
      events.push(event);
    };
    const storeOf = (value: unknown) => ({ get: async (): Promise<unknown> => value });
    await loadMainWarehouseIds(storeOf(undefined), log);
    await loadMainWarehouseIds(storeOf({ ids: [] }), log);
    expect(events).toEqual(['main_stock_suppliers_missing', 'main_stock_suppliers_missing']);
    events.length = 0;
    await loadMainWarehouseIds(storeOf({ ids: [MAIN_ID] }), log);
    await loadMainWarehouseIds(undefined, log);
    await loadMainWarehouseIds(
      {
        get: async (): Promise<unknown> => {
          throw new Error('state down');
        },
      },
      log,
    );
    expect(events).toEqual([]);
  });

  test('недостающие главные: показанные и отклонённые не добавляются', () => {
    const main = new Set([MAIN_ID, OTHER_MAIN_ID, 'sup-synthetic-main-3']);
    const missing = missingMainWarehouseIds(main, new Set([MAIN_ID]), new Set([OTHER_MAIN_ID]));
    expect(missing).toEqual(['sup-synthetic-main-3']);
  });
});
