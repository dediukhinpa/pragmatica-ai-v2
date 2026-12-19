import { MemoryWebPageReader } from '@business-ai/adapters';
import { describe, expect, test } from 'bun:test';
import type { ToolContext } from '@business-ai/core';

import type { ShortlistEntry } from '../../src/kit/domain/shortlist';
import {
  SITE_SEARCHES_PER_SUPPLIER,
  createShortlistWebDetails,
} from '../../src/shortlist-web-details';
import { buildDiscoveryWorld, employeeContext } from './supplier-discovery-support';

/**
 * Склады по близкой категории без строк прайса (поток 78-C) проверяются на своём сайте тем же
 * кодом, что и остальные строки: число показанных строк прежнее, значит и обращений к сайтам и
 * поискам не больше прежнего предела. Данные выдуманные.
 */

const SHOWN = 10;
const RANKED_WITH_PRICE = 7;

const priced = (index: number): ShortlistEntry => ({
  supplierId: `p${index}`,
  name: `Склад с прайсом ${index}`,
  sources: ['knowledge'],
  score: 1,
  references: [],
  kinds: ['stock'],
  website: `p${index}.test`,
  prices: [
    { item: 'термокружки', amount: 500, currency: 'RUB', offer: 'Термокружка', source: 'price' },
  ] as unknown as NonNullable<ShortlistEntry['prices']>,
});
const rowless = (index: number, name: string): ShortlistEntry => ({
  supplierId: `r${index}`,
  name,
  sources: ['knowledge'],
  score: 0,
  references: [],
  kinds: ['stock'],
  website: `r${index}.test`,
  cardGroup: '«близкая категория»',
});

async function counters(entries: readonly ShortlistEntry[]) {
  const world = await buildDiscoveryWorld({ hitsBySearch: [] });
  const reader = new MemoryWebPageReader(
    {},
    Object.fromEntries(
      entries.map((entry) => [
        `https://${entry.website ?? ''}/`,
        { url: `https://${entry.website ?? ''}/`, text: 'Каталог сувениров' },
      ]),
    ),
  );
  world.deps.webPageReader = reader;
  const details = createShortlistWebDetails(world.deps, {});
  const context: ToolContext = employeeContext();
  const list = await details.add(context, [...entries], {
    products: ['термокружки'],
    technology: '',
  });
  return { list, searches: world.searches.length, reads: reader.urlCalls.length };
}

describe('склады по близкой категории: бюджет обращений', () => {
  const before = [
    ...Array.from({ length: RANKED_WITH_PRICE }, (_, i) => priced(i)),
    ...Array.from({ length: SHOWN - RANKED_WITH_PRICE }, (_, i) => rowless(i, `Без категории ${i}`)),
  ];
  const after = [
    ...Array.from({ length: RANKED_WITH_PRICE }, (_, i) => priced(i)),
    ...Array.from({ length: SHOWN - RANKED_WITH_PRICE }, (_, i) =>
      rowless(i + SHOWN, `Близкая категория ${i}`),
    ),
  ];

  test('те же десять строк: обращений столько же и не больше предела на строку', async () => {
    const one = await counters(before);
    const two = await counters(after);
    console.log('COUNTERS', JSON.stringify({ before: one.searches, after: two.searches, readsBefore: one.reads, readsAfter: two.reads }));
    expect(two.searches).toBe(one.searches);
    expect(two.searches).toBeLessThanOrEqual(SHOWN * SITE_SEARCHES_PER_SUPPLIER);
    expect(two.reads).toBe(one.reads);
  });
});
