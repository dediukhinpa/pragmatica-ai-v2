import { describe, expect, test } from 'bun:test';

import { buildShortlist } from '../../src/agents/order-calc/build-shortlist';
import { loadProposal, saveSourceResult } from '../../src/agents/order-calc/state';
import { webSiteCards } from '../../src/channel-cards';
import type { SourceResult, SupplierCandidate } from '../../src/kit/domain/shortlist';
import { CTX } from '../agents/support';
import { REQUEST_ID, buildOrderDeps, type OrderTestDeps } from '../agents/order-support';

/** Находка из интернета на сайте карточки базы сливается с ней по домену. Данные синтетические. */

const SITE_PAGE = 'https://www.darim.test/catalog/cup-1';

async function depsWithCards(
  cards: ReadonlyArray<{ id: string; name: string; website: string; inactive?: true }>,
): Promise<OrderTestDeps> {
  const deps = await buildOrderDeps({
    request: {
      id: REQUEST_ID,
      dealRef: 'D-1',
      items: [{ name: 'Термокружка', quantity: 10, unit: 'шт' }],
      createdAt: '2026-11-01T00:00:00.000Z',
    },
  });
  for (const card of cards) {
    await deps.suppliers.upsert({ id: card.id, name: card.name });
    const saved = await deps.suppliers.getCard(card.id);
    if (saved === null) throw new Error('карточка не создана');
    await deps.suppliers.saveCard({
      ...saved,
      website: card.website,
      ...(card.inactive === true ? { status: 'inactive' as const } : {}),
    });
  }
  return deps;
}

const webResult = (candidates: SupplierCandidate[]): SourceResult => ({
  source: 'web',
  status: 'ok',
  candidates,
});
const FOUND: SupplierCandidate = {
  name: 'darim.test',
  reference: SITE_PAGE,
  contacts: 'тел. +70000000001',
  score: 0.8,
};

async function shownNames(deps: OrderTestDeps): Promise<string[]> {
  await buildShortlist.execute({ requestId: REQUEST_ID }, deps, CTX);
  return ((await loadProposal(deps, REQUEST_ID))?.entries ?? []).map((entry) => entry.name);
}

describe('webSiteCards: карточка вне результатов поиска по базе', () => {
  test('карточка с тем же сайтом найдена в базе и становится кандидатом', async () => {
    const deps = await depsWithCards([
      { id: 'c1', name: 'Дарим Радость', website: 'https://darim.test' },
    ]);
    const found = await webSiteCards(deps, [webResult([FOUND])], ['Термокружка']);
    expect(found.cards.map((card) => card.supplierId)).toEqual(['c1']);
    expect(found.owners.get('darim.test')).toBe('c1');
    // Карточка в базе не меняется.
    expect((await deps.suppliers.getCard('c1'))?.website).toBe('https://darim.test');
  });

  test('домен у двух карточек: не добавляется, помечен общим', async () => {
    const deps = await depsWithCards([
      { id: 'c1', name: 'Первая', website: 'darim.test' },
      { id: 'c2', name: 'Вторая', website: 'https://www.darim.test/' },
    ]);
    const found = await webSiteCards(deps, [webResult([FOUND])], []);
    expect(found.cards).toEqual([]);
    expect([...found.sharedDomains]).toEqual(['darim.test']);
  });

  test('нет веб-находок: база не обходится', async () => {
    const deps = await depsWithCards([{ id: 'c1', name: 'Дарим', website: 'darim.test' }]);
    let scanned = 0;
    deps.suppliers.listPage = () => {
      scanned += 1;
      return Promise.resolve([]);
    };
    await webSiteCards(deps, [], []);
    expect(scanned).toBe(0);
  });

  test('сбой базы: пусто, шорт-лист не падает', async () => {
    const deps = await depsWithCards([{ id: 'c1', name: 'Дарим', website: 'darim.test' }]);
    deps.suppliers.listPage = () => Promise.reject(new Error('down'));
    const found = await webSiteCards(deps, [webResult([FOUND])], []);
    expect(found.cards).toEqual([]);
  });
});

describe('шорт-лист: находка и карточка по домену', () => {
  test('карточка не вернулась поиском по базе: одна строка карточки, находка в ней', async () => {
    const deps = await depsWithCards([
      { id: 'c1', name: 'Дарим Радость', website: 'https://darim.test' },
    ]);
    await saveSourceResult(deps, REQUEST_ID, webResult([FOUND]));
    expect(await shownNames(deps)).toEqual(['Дарим Радость']);
    const [entry] = (await loadProposal(deps, REQUEST_ID))?.entries ?? [];
    expect(entry).toMatchObject({ supplierId: 'c1', website: 'https://darim.test' });
    expect(entry?.sources).toContain('web');
    expect(entry?.references).toEqual([SITE_PAGE]);
    expect(entry?.contacts).toContain('+70000000001');
    expect(entry?.webFields).toContain('contacts');
  });

  test('карточка «не работаем»: ни карточки, ни находки', async () => {
    const deps = await depsWithCards([
      { id: 'c1', name: 'Дарим Радость', website: 'darim.test', inactive: true },
    ]);
    await saveSourceResult(deps, REQUEST_ID, webResult([FOUND]));
    expect(await shownNames(deps)).toEqual([]);
  });

  test('домен у двух карточек: находка отдельной строкой, карточки не добавлены', async () => {
    const deps = await depsWithCards([
      { id: 'c1', name: 'Первая', website: 'darim.test' },
      { id: 'c2', name: 'Вторая', website: 'https://darim.test/' },
    ]);
    await saveSourceResult(deps, REQUEST_ID, webResult([FOUND]));
    expect(await shownNames(deps)).toEqual(['darim.test']);
  });

  test('другой домен находки: карточка не причастна', async () => {
    const deps = await depsWithCards([{ id: 'c1', name: 'Дарим', website: 'darim.test' }]);
    const other = { ...FOUND, reference: 'https://x.test/a' };
    await saveSourceResult(deps, REQUEST_ID, webResult([other]));
    expect(await shownNames(deps)).toEqual(['darim.test'].map(() => 'darim.test'));
  });
});
