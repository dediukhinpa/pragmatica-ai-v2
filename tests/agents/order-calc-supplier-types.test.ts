import { beforeEach, describe, expect, test } from 'bun:test';
import { buildShortlist } from '../../src/agents/order-calc/build-shortlist';
import { searchKnowledgeSuppliers } from '../../src/agents/order-calc/search-sources';
import { loadProposal } from '../../src/agents/order-calc/state';
import {
  mergeCandidates,
  type SourceResult,
  type SupplierCandidate,
} from '../../src/kit/domain/shortlist';
import { normalizeSupplierCard, type SupplierStatus } from '../../src/kit/domain/supplier-card';
import { CTX } from './support';
import { ORDER_REQUEST, REQUEST_ID, buildOrderDeps, type OrderTestDeps } from './order-support';

/**
 * Тип поставщика при отборе (решение владельца 01.12.2026, ответ 6): типов может быть несколько.
 * Карточка скрывается, только если её единственный тип - «не работаем». Данные выдуманные.
 */

const PRODUCT = 'Кружка керамическая';
let deps: OrderTestDeps;

beforeEach(async () => {
  deps = await buildOrderDeps({
    request: { ...ORDER_REQUEST, items: [{ name: PRODUCT, quantity: 10, unit: 'шт' }] },
  });
});

/** Карточка с типами и ценой; цена одинаковая, чтобы порядок зависел только от типа. */
async function seed(id: string, statuses: readonly SupplierStatus[], name = id): Promise<void> {
  const [first = 'new'] = statuses;
  await deps.suppliers.saveCard(
    normalizeSupplierCard({
      id,
      name,
      status: first,
      statuses: [...statuses],
      contacts: [],
      supplies: { categories: [], brands: [], regions: [] },
      terms: {},
      notes: [],
    }),
  );
  await deps.prices.saveImport(
    id,
    [{ supplierId: id, productName: PRODUCT, price: 100, currency: 'RUB', date: '2026-01-01' }],
    `seed-${id}`,
  );
}

async function shown(): Promise<string[]> {
  await searchKnowledgeSuppliers.execute({ requestId: REQUEST_ID }, deps, CTX);
  await buildShortlist.execute({ requestId: REQUEST_ID, limit: 10 }, deps, CTX);
  const proposal = await loadProposal(deps, REQUEST_ID);
  return proposal?.entries.map((entry) => entry.supplierId) ?? [];
}

describe('несколько типов у одной карточки', () => {
  test('скрыта только карточка с единственным типом «не работаем»', async () => {
    await seed('only-inactive', ['inactive']);
    await seed('active-inactive', ['inactive', 'active']);
    await seed('new-inactive', ['inactive', 'new']);
    await seed('all-types', ['inactive', 'new', 'active']);
    const search = await searchKnowledgeSuppliers.execute({ requestId: REQUEST_ID }, deps, CTX);
    expect([search.found, search.excludedInactive]).toEqual([3, 1]);
    expect((await shown()).sort()).toEqual(['active-inactive', 'all-types', 'new-inactive']);
  });

  test('«действующий» среди типов даёт прежний приоритет', async () => {
    await seed('a-new', ['new']);
    await seed('b-new-inactive', ['new', 'inactive']);
    await seed('z-active-inactive', ['inactive', 'active']);
    expect((await shown())[0]).toBe('z-active-inactive');
  });
});

describe('дубли: разные карточки одной компании', () => {
  test('явное «не работаем» в одной из карточек сильнее «действующий» в другой', async () => {
    await seed('copy-1', ['active'], 'ООО «Ромашка»');
    await seed('copy-2', ['inactive'], 'Ромашка');
    await seed('other', ['new']);
    expect(await shown()).toEqual(['other']);
  });

  test('«не работаем» рядом с другим типом явным не считается', async () => {
    await seed('copy-1', ['active'], 'ООО «Ромашка»');
    await seed('copy-2', ['inactive', 'new'], 'Ромашка');
    expect(await shown()).toHaveLength(1);
  });

  test('то же правило при слиянии источников: порядок не важен, интернет не обходит', () => {
    const card = (status: SupplierStatus): SupplierCandidate => ({
      supplierId: 's1',
      name: 'Ромашка',
      score: 1,
      status,
    });
    const merge = (candidates: SupplierCandidate[]): string[] => {
      const results = candidates.map((candidate): SourceResult => ({
        source: candidate.supplierId === undefined ? 'web' : 'knowledge',
        status: 'ok',
        candidates: [candidate],
      }));
      const options = { limit: 10, externalId: (name: string) => `ext-${name}` };
      return mergeCandidates(results, options).entries.map((entry) => entry.supplierId);
    };
    expect(merge([card('active'), card('inactive')])).toEqual([]);
    expect(merge([card('inactive'), card('active')])).toEqual([]);
    expect(merge([card('new'), card('active')])).toEqual(['s1']);
    // Та же компания из интернета скрытую карточку в список не возвращает.
    const fromWeb: SupplierCandidate = { name: 'ООО «Ромашка»', score: 1 };
    expect(merge([fromWeb, card('inactive')])).toEqual([]);
  });
});
