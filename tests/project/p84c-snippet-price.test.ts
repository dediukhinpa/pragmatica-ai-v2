import { describe, expect, test } from 'bun:test';

import { searchWeb } from '../../src/agents/order-calc/search-sources';
import { loadSourceResult } from '../../src/agents/order-calc/state';
import { MemoryWebCandidateEnricher } from '../../src/kit/adapters/memory/web-candidate-model';
import type { PurchaseRequest } from '../../src/kit/domain/models';
import { ORDER_REQUEST, REQUEST_ID } from '../agents/order-support';
import {
  buildDiscoveryWorld,
  employeeContext,
  hit,
  sitePages,
} from './supplier-discovery-support';

/**
 * .84 Q4d: цена товара из сниппета выдачи, если страница цен не дала; проходит бюджет заявки.
 * Данные выдуманные.
 */
const POSITION = 'блокнот с логотипом';
const BUDGET = 800;
const PAGE = 'Магазин. Москва, +7 495 1112233';

/** Сниппеты по сайтам: цена товара в разных формулировках и сторонняя цена. */
const SNIPPETS: Record<string, string> = {
  cheap: 'Блокнот А5 с логотипом - 683 руб. за штуку. Доставка по России.',
  dear: 'Купить блокноты с логотипом от 1 845 ₽. Быстрое производство.',
  shirts: 'Блокноты с логотипом: 2 рубашки в комплекте, подарок к заказу.',
  tail: 'Блокноты с логотипом от 120 р Доставка по России',
  service: 'Блокноты с логотипом, тираж от 100 шт, 5 рублей нанесение',
  two: 'Подвес ёлочный стекло 90 руб, Подвес автомобильный 500 ₽',
};

async function found(maxPrice: number | undefined) {
  const request: PurchaseRequest = {
    ...ORDER_REQUEST,
    items: [{
      name: POSITION, quantity: 100, unit: 'шт',
      ...(maxPrice === undefined ? {} : { criteria: { maxPrice } }),
    }],
  };
  const names = Object.keys(SNIPPETS);
  const world = await buildDiscoveryWorld({
    hitsBySearch: [names.map((name) => hit(`${name}.test`, `Сайт ${name}`, SNIPPETS[name] ?? ''))],
    pages: sitePages(Object.fromEntries(names.map((name) => [`${name}.test`, PAGE]))),
  });
  await world.deps.requests.save(request);
  // Страница цен не дала: модель вернула только город и телефон.
  world.deps.webEnricher = new MemoryWebCandidateEnricher(() => ({
    city: 'Москва',
    phone: '+7 495 1112233',
  }));
  await searchWeb.execute({ requestId: REQUEST_ID }, world.deps, employeeContext());
  const saved = await loadSourceResult(world.deps, REQUEST_ID, 'web');
  return (saved?.candidates ?? []).map((candidate) => ({
    host: new URL(candidate.reference ?? 'https://x.test').hostname.split('.')[0],
    prices: (candidate.webPrices ?? []).map((price) => price.amount),
  }));
}

describe('Q4d: цена из сниппета выдачи', () => {
  test('цена товара берётся, чужие суммы и неоднозначный сниппет - нет', async () => {
    const result = await found(undefined);
    const byHost = Object.fromEntries(result.map((item) => [item.host, item.prices]));
    expect(byHost['cheap']).toEqual([683]);
    expect(byHost['dear']).toEqual([1845]);
    // «руб» внутри слова не цена; «р» перед заглавной фразой - цена; нанесение и две суммы - нет.
    expect(byHost['shirts'] ?? []).toEqual([]);
    expect(byHost['tail']).toEqual([120]);
    expect(byHost['service'] ?? []).toEqual([]);
    expect(byHost['two'] ?? []).toEqual([]);
  });

  test('бюджет 800 снимает 1845, 683 остаётся', async () => {
    const result = await found(BUDGET);
    expect(result.find((item) => item.host === 'dear')).toBeUndefined();
    expect(result.find((item) => item.host === 'cheap')?.prices).toEqual([683]);
  });
});
