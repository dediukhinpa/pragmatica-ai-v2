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
 * S3 (.83): цена интернета дороже бюджета заявки снимается, как строка прайса базы; поставщик,
 * у которого сняты все цены, не показывается. Числовое условие, модель не участвует.
 * Данные выдуманные.
 */
const POSITION = 'блокнот с логотипом';
const BUDGET = 800;
const TEXT = 'Магазин. Блокнот А5 с логотипом. Москва, +7 495 1112233';
const AMOUNTS: Record<string, number> = { dear: 845, cheap: 683 };

const answer = (amount: number) => ({
  prices: [{
    item: POSITION, offer: 'Блокнот А5 с логотипом', amount, currency: 'RUB', unit: 'шт',
  }],
  verdicts: [{
    item: POSITION, verdict: 'same', traits: [], quote: 'Блокнот А5 с логотипом',
  }],
});

async function found(maxPrice: number | undefined) {
  const request: PurchaseRequest = {
    ...ORDER_REQUEST,
    items: [{
      name: POSITION, quantity: 100, unit: 'шт',
      ...(maxPrice === undefined ? {} : { criteria: { maxPrice } }),
    }],
  };
  const names = Object.keys(AMOUNTS);
  const world = await buildDiscoveryWorld({
    hitsBySearch: [names.map((name) => hit(`${name}.test`, `Сайт ${name}`, 'Товары оптом'))],
    pages: sitePages(Object.fromEntries(names.map((name) => [`${name}.test`, TEXT]))),
  });
  await world.deps.requests.save(request);
  world.deps.webEnricher = new MemoryWebCandidateEnricher((page) => {
    const name = new URL(page.url).hostname.split('.')[0] ?? '';
    return { city: 'Москва', phone: '+7 495 1112233', ...answer(AMOUNTS[name] ?? 0) };
  });
  await searchWeb.execute({ requestId: REQUEST_ID }, world.deps, employeeContext());
  const saved = await loadSourceResult(world.deps, REQUEST_ID, 'web');
  return (saved?.candidates ?? []).map((candidate) => ({
    host: new URL(candidate.reference ?? 'https://x.test').hostname.split('.')[0],
    prices: (candidate.webPrices ?? []).map((price) => price.amount),
  }));
}

describe('бюджет заявки и цены из интернета', () => {
  test('845 при бюджете 800 снята вместе с поставщиком, 683 остаётся', async () => {
    const result = await found(BUDGET);
    expect(result.map((item) => item.host)).toEqual(['cheap']);
    expect(result[0]?.prices).toEqual([683]);
  });

  test('без бюджета остаются обе цены', async () => {
    const result = await found(undefined);
    expect(result.map((item) => item.host).sort()).toEqual(['cheap', 'dear']);
  });
});
