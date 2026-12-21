import { describe, expect, test } from 'bun:test';

import { createShortlistWebDetails } from '../../src/shortlist-web-details';
import type { ShortlistEntry } from '../../src/kit/domain/shortlist';
import { buildDiscoveryWorld, employeeContext, hit } from './supplier-discovery-support';

/**
 * R23 (.82): поиск по сайту поставщика уходил без `site:<домен>`, платформа отклоняла его
 * («не запрос к одному сайту»), и карточка товара с сайта не находилась. Данные выдуманные.
 */

function row(id: string): ShortlistEntry {
  return {
    supplierId: id,
    name: `ООО «Фабрика ${id}»`,
    sources: ['knowledge'],
    score: 1,
    references: [],
    leadTime: '5 дней',
    kinds: ['stock'],
    website: `${id}.test`,
  };
}

/** Главная достаточной длины: короткая считается заглушкой, и сайт не читается дальше. */
const HOME = Array.from({ length: 12 }, (_, i) =>
  `Раздел ${i + 1}. Производство сувенирной продукции для компаний, брендирование и упаковка.`,
).join('\n');

/** Три разные позиции: запрос к сайту строится по названию, а не по одной фразе. */
const POSITIONS = ['Кружка керамическая', 'Брелок металлический', 'Блокнот в твёрдой обложке'];

describe('R23: поиск по домену поставщика', () => {
  for (const position of POSITIONS) {
    test(`позиция «${position}»: запрос с префиксом сайта, отказа платформы нет`, async () => {
      const world = await buildDiscoveryWorld({
        hitsBySearch: [[hit('alpha.test', 'Товар', '', '/p/1')]],
        pages: { 'alpha.test': [{ url: 'https://alpha.test/', text: HOME }] },
      });
      const failures: string[] = [];
      world.deps.log = (name: string, data?: Record<string, unknown>) => {
        if (name === 'shortlist_web_details_failed') failures.push(JSON.stringify(data ?? {}));
      };
      const details = createShortlistWebDetails(world.deps, {});
      await details.add(employeeContext(), [row('alpha')], {
        products: [position],
        technology: '',
      });
      expect(world.searches.length).toBeGreaterThan(0);
      for (const query of world.searches) expect(query.startsWith('site:alpha.test ')).toBe(true);
      expect(failures.filter((item) => item.includes('одному сайту'))).toEqual([]);
    });
  }
});

describe('R14: «сайт не читается» и «товара на сайте нет» различаются в журнале', () => {
  async function outcomeOf(homeText: string): Promise<string[]> {
    const world = await buildDiscoveryWorld({
      hitsBySearch: [],
      pages: { 'alpha.test': [{ url: 'https://alpha.test/', text: homeText }] },
    });
    const outcomes: string[] = [];
    world.deps.log = (name: string, data?: Record<string, unknown>) => {
      if (name === 'shortlist_site_fact') outcomes.push(String(data?.outcome));
    };
    const details = createShortlistWebDetails(world.deps, {});
    await details.add(employeeContext(), [row('alpha')], {
      products: ['Кружка керамическая'],
      technology: '',
    });
    return outcomes;
  }

  test('сайт читается, товара нет', async () => {
    expect(await outcomeOf(HOME)).toEqual(['product_not_on_site']);
  });

  test('сайт-заглушка не читается', async () => {
    expect(await outcomeOf('Скоро открытие')).toEqual(['site_unreadable']);
  });
});

describe('R13 (D22): адрес с «www.» и без него - один сайт', () => {
  async function outcomeFor(website: string, readable: string): Promise<string[]> {
    const world = await buildDiscoveryWorld({
      hitsBySearch: [],
      pages: { [readable]: [{ url: `https://${readable}/`, text: HOME }] },
    });
    const outcomes: string[] = [];
    const swaps: string[] = [];
    world.deps.log = (name: string, data?: Record<string, unknown>) => {
      if (name === 'shortlist_site_fact') outcomes.push(String(data?.outcome));
      if (name === 'shortlist_site_host_swapped') swaps.push(`${data?.from}>${data?.to}`);
    };
    const details = createShortlistWebDetails(world.deps, {});
    await details.add(employeeContext(), [{ ...row('alpha'), website }], {
      products: ['Кружка керамическая'],
      technology: '',
    });
    return [...outcomes, ...swaps];
  }

  test('в карточке www, открывается без www: сайт читается', async () => {
    expect(await outcomeFor('https://www.alpha.test', 'alpha.test')).toEqual([
      'product_not_on_site',
      'www.alpha.test>alpha.test',
    ]);
  });

  test('в карточке без www, открывается с www: сайт читается', async () => {
    // Это направление закрывает и чтение сроков (добавляет www само), и повтор хоста.
    const outcomes = await outcomeFor('https://alpha.test', 'www.alpha.test');
    expect(outcomes[0]).toBe('product_not_on_site');
  });

  test('не открывается ни так, ни так: сайт не читается', async () => {
    expect(await outcomeFor('https://www.alpha.test', 'other.test')).toEqual(['site_unreadable']);
  });
});
