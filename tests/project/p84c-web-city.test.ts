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
 * .84 (F15): у кандидата из интернета город определяется из того, что есть: ответ извлечения,
 * иначе адрес в заголовке и сниппете выдачи. Нет города - поля нет (честное «не подтверждён»).
 * Данные выдуманные.
 */
const POSITION = 'блокнот с логотипом';
const PAGE = 'Магазин. Каталог блокнотов.';

const SNIPPETS: Record<string, string> = {
  first: 'Блокноты с логотипом. Офис: г. Екатеринбург, ул. Мира 1.',
  second: 'Блокноты оптом. Адрес: город Пермь, ул. Ленина 2.',
  third: 'Блокноты с логотипом оптом, доставка по России.',
};

async function cities(
  enricher: (url: string) => unknown,
  maxCandidates: number,
): Promise<Record<string, string | undefined>> {
  const request: PurchaseRequest = {
    ...ORDER_REQUEST,
    items: [{ name: POSITION, quantity: 100, unit: 'шт' }],
  };
  const names = Object.keys(SNIPPETS);
  const world = await buildDiscoveryWorld({
    hitsBySearch: [names.map((name) => hit(`${name}.test`, `Сайт ${name}`, SNIPPETS[name] ?? ''))],
    pages: sitePages(Object.fromEntries(names.map((name) => [`${name}.test`, PAGE]))),
  });
  await world.deps.requests.save(request);
  world.deps.webEnrichBudget = { maxCandidates, maxQueries: 0, concurrency: 1 };
  world.deps.webEnricher = new MemoryWebCandidateEnricher((page) => enricher(page.url));
  await searchWeb.execute({ requestId: REQUEST_ID }, world.deps, employeeContext());
  const saved = await loadSourceResult(world.deps, REQUEST_ID, 'web');
  return Object.fromEntries(
    (saved?.candidates ?? []).map((candidate) => [
      new URL(candidate.reference ?? 'https://x.test').hostname.split('.')[0] ?? '',
      candidate.city,
    ]),
  );
}

describe('F15: город кандидата из интернета', () => {
  test('извлечение упало: город из адреса в сниппете, где адреса нет - города нет', async () => {
    const found = await cities(() => {
      throw new Error('extract failed');
    }, 10);
    expect(found['first']).toBe('Екатеринбург');
    expect(found['second']).toBe('Пермь');
    expect(found['third']).toBeUndefined();
  });

  test('кандидат вне бюджета обогащения: город из сниппета', async () => {
    const found = await cities(() => ({ city: 'Москва' }), 1);
    const named = Object.values(found).filter((city) => city !== undefined);
    expect(named.length).toBeGreaterThanOrEqual(2);
    expect(Object.values(found)).toContain('Москва');
    // Один сайт обогащён (город модели), у остальных город взят из адреса в сниппете.
    expect(['Москва', undefined]).toContain(found['third']);
  });
});
