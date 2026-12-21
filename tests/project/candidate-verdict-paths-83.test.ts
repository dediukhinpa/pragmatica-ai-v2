import { describe, expect, test } from 'bun:test';
import { FixedClock, MemoryWorkflowStateStore } from '@business-ai/adapters';
import { buildShortlist } from '../../src/agents/order-calc/build-shortlist';
import { loadProposal } from '../../src/agents/order-calc/state';
import { searchKnowledgeSuppliers } from '../../src/agents/order-calc/search-sources';
import { judgeSiteProducts } from '../../src/candidate-verdict-apply';
import { VERDICT_MAX_CALLS } from '../../src/candidate-verdict';
import { MAIN_STOCK_KEY, MAIN_STOCK_NAMESPACE } from '../../src/main-warehouses';
import type { PurchaseRequest } from '../../src/kit/domain/models';
import type { ShortlistEntry } from '../../src/kit/domain/shortlist';
import type { SupplierCard } from '../../src/kit/domain/supplier-card';
import { CTX } from '../agents/support';
import { ORDER_REQUEST, REQUEST_ID, buildOrderDeps } from '../agents/order-support';
import { StubCandidateVerdictChecker } from './candidate-verdict-stub';

/** Пути в список, которые раньше шли мимо оценки (REVIEW п.2). Данные вымышленные. */
const DATE = '2026-01-01';

const card = (id: string, name: string, categories: string[]): SupplierCard => ({
  id,
  name,
  status: 'active',
  contacts: [],
  supplies: { categories, brands: [], regions: [] },
  terms: {},
  notes: [],
});

describe('R14: главные склады получают вердикт до показа', () => {
  test('главный склад с чужим товаром не показан, со своим - показан с вердиктом', async () => {
    const request: PurchaseRequest = {
      ...ORDER_REQUEST,
      items: [{ name: 'лампа настольная', unit: 'не указана' }],
    };
    const deps = await buildOrderDeps({ request });
    const checker = new StubCandidateVerdictChecker((text) =>
      text.includes('Склад Чужой') ? 'foreign' : 'same');
    deps.candidateVerdict = checker;
    await deps.state.put(MAIN_STOCK_NAMESPACE, MAIN_STOCK_KEY, ['main-own', 'main-alien'] as never);
    await deps.suppliers.saveCard(card('plain', 'Свет', ['лампы настольные']));
    await deps.suppliers.saveCard(card('main-own', 'Склад Свой', ['посуда', 'канцелярия']));
    await deps.suppliers.saveCard(card('main-alien', 'Склад Чужой', ['мебель']));
    await deps.prices.saveImport(
      'plain',
      [{ supplierId: 'plain', productName: 'Лампа настольная белая', price: 900 }]
        .map((row) => ({ ...row, currency: 'RUB', date: DATE })) as never,
      'seed-plain',
    );
    await searchKnowledgeSuppliers.execute({ requestId: REQUEST_ID }, deps, CTX);
    await buildShortlist.execute({ requestId: REQUEST_ID }, deps, CTX);
    const entries = (await loadProposal(deps, REQUEST_ID))?.entries ?? [];
    const ids = entries.map((entry) => entry.supplierId);
    expect(ids).toContain('main-own');
    expect(ids).not.toContain('main-alien');
    // F23: карточка склада без строки прайса товар не подтверждает - вердикт unknown, не same.
    expect(entries.find((entry) => entry.supplierId === 'main-own')?.verdict?.verdict)
      .toBe('unknown');
    expect(checker.texts.some((text) => text.includes('Склад Свой'))).toBe(true);
  });
});

const entryWith = (
  id: string,
  quote: string,
  verdict?: ShortlistEntry['verdict'],
): ShortlistEntry => ({
  supplierId: id,
  name: id,
  sources: ['knowledge'],
  score: 1,
  references: [],
  webDetails: [{ kind: 'product', quote, url: 'https://x.test/p', checkedAt: `${DATE}T00:00:00Z` }],
  ...(verdict === undefined ? {} : { verdict }),
});

describe('карточка товара с сайта идёт в оценку', () => {
  const request: PurchaseRequest = {
    ...ORDER_REQUEST,
    items: [{ name: 'лампа настольная', unit: 'не указана' }],
  };
  const deps = (checker: StubCandidateVerdictChecker, budget?: { used: number }) => ({
    checker,
    state: new MemoryWorkflowStateStore(),
    clock: new FixedClock(new Date('2026-12-21T10:00:00Z')),
    budget,
  });

  test('чужая карточка убирается, своя поднимает вердикт строки', async () => {
    const checker = new StubCandidateVerdictChecker((text) =>
      text.includes('Штатив') ? 'foreign' : 'same');
    const out = await judgeSiteProducts(deps(checker), request, [
      entryWith('a', 'Лампа настольная светодиодная 5 Вт'),
      entryWith('b', 'Штатив для лампы настольной'),
    ]);
    expect(out[0]?.verdict?.verdict).toBe('same');
    expect(out[0]?.webDetails?.length).toBe(1);
    expect(out[1]?.webDetails?.length).toBe(0);
    expect(out[1]?.verdict).toBeUndefined();
    expect(checker.inputs.length).toBe(1);
  });

  test('вызовы исчерпаны: второй пачки нет, строка остаётся как была', async () => {
    const checker = new StubCandidateVerdictChecker();
    const budget = { used: VERDICT_MAX_CALLS };
    const out = await judgeSiteProducts(deps(checker, budget), request, [
      entryWith('a', 'Лампа настольная светодиодная 5 Вт'),
    ]);
    expect(checker.inputs.length).toBe(0);
    expect(out[0]?.verdict).toBeUndefined();
    expect(out[0]?.webDetails?.length).toBe(1);
  });
});

describe('E23: поиск по базе берёт больше поставщиков, чем показ', () => {
  test('15 подходящих, 3 из первых 10 - чужие: показано 10, среди них 11-13-й', async () => {
    const request: PurchaseRequest = {
      ...ORDER_REQUEST,
      items: [{ name: 'лампа настольная', unit: 'не указана' }],
    };
    const deps = await buildOrderDeps({ request });
    // Чужие: самые дешёвые (первые в выдаче по цене) - номера 1-3.
    const alien = new Set(['s01', 's02', 's03']);
    const checker = new StubCandidateVerdictChecker((text) =>
      /чужая/iu.test(text) ? 'foreign' : 'same');
    deps.candidateVerdict = checker;
    for (let at = 1; at <= 15; at += 1) {
      const id = `s${String(at).padStart(2, '0')}`;
      await deps.suppliers.saveCard(card(id, `Поставщик ${id}`, ['лампы настольные']));
      await deps.prices.saveImport(
        id,
        [{
          supplierId: id,
          productName: alien.has(id) ? 'Лампа настольная чужая' : 'Лампа настольная белая',
          price: 100 + at,
          currency: 'RUB',
          date: DATE,
        }] as never,
        `seed-${id}`,
      );
    }
    await searchKnowledgeSuppliers.execute({ requestId: REQUEST_ID }, deps, CTX);
    await buildShortlist.execute({ requestId: REQUEST_ID }, deps, CTX);
    const ids = ((await loadProposal(deps, REQUEST_ID))?.entries ?? []).map((e) => e.supplierId);
    expect(ids.length).toBe(10);
    for (const id of alien) expect(ids).not.toContain(id);
    for (const id of ['s11', 's12', 's13']) expect(ids).toContain(id);
    expect(checker.inputs.length).toBe(1);
  });
});
