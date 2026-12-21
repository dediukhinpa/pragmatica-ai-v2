import { describe, expect, test } from 'bun:test';

import { createShortlistWebDetails } from '../../src/shortlist-web-details';
import { MAIN_WAREHOUSE_IDS, missingMainWarehouseIds } from '../../src/main-warehouses';
import type { ShortlistEntry } from '../../src/kit/domain/shortlist';
import { buildDiscoveryWorld, employeeContext } from './supplier-discovery-support';

/** R14 (.82/.83): факт строки главного склада - «сайт не читается» или «точного не нашли». */

const [MAIN_ID = ''] = [...MAIN_WAREHOUSE_IDS];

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

async function checked(id: string, homeText: string): Promise<ShortlistEntry | undefined> {
  const world = await buildDiscoveryWorld({
    hitsBySearch: [],
    pages: { 'alpha.test': [{ url: 'https://alpha.test/', text: homeText }] },
  });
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

  test('недостающие главные: показанные и отклонённые не добавляются', () => {
    const [first = '', second = ''] = [...MAIN_WAREHOUSE_IDS];
    const missing = missingMainWarehouseIds(new Set([first]), new Set([second]));
    expect(missing).not.toContain(first);
    expect(missing).not.toContain(second);
    expect(missing.length).toBe(MAIN_WAREHOUSE_IDS.size - 2);
  });
});
