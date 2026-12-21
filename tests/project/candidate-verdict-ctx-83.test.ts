import { describe, expect, test } from 'bun:test';
import { buildShortlist } from '../../src/agents/order-calc/build-shortlist';
import { searchKnowledgeSuppliers } from '../../src/agents/order-calc/search-sources';
import type { PurchaseRequest } from '../../src/kit/domain/models';
import type { SupplierCard } from '../../src/kit/domain/supplier-card';
import { CTX } from '../agents/support';
import { ORDER_REQUEST, REQUEST_ID, buildOrderDeps } from '../agents/order-support';
import { StubCandidateVerdictChecker } from './candidate-verdict-stub';

/** Вход оценки из buildShortlist: контекст строки прайса и карточки (E16, E17). */
const DATE = '2026-01-01';
const CTX_MAX = 200;

const card = (id: string, categories: string[]): SupplierCard => ({
  id,
  name: id,
  status: 'new',
  contacts: [{ fullName: 'Иван', email: `${id}@example.test`, isPrimary: true }],
  supplies: { categories, brands: [], regions: [] },
  terms: {},
  notes: [],
} as SupplierCard);

describe('вход оценки содержит контекст кандидата', () => {
  test('строка прайса: источник, файл, категории, соседи, цена; карточка: источник', async () => {
    const request: PurchaseRequest = {
      ...ORDER_REQUEST,
      items: [{ name: 'лампа настольная', unit: 'не указана' }],
    };
    const deps = await buildOrderDeps({ request });
    const checker = new StubCandidateVerdictChecker();
    deps.candidateVerdict = checker;
    await deps.suppliers.saveCard(card('priced', ['лампы настольные', 'светильники', 'торшеры']));
    await deps.suppliers.saveCard(card('bare', ['лампы настольные']));
    await deps.prices.saveImport(
      'priced',
      [
        { supplierId: 'priced', productName: 'Лампа настольная белая', price: 900 },
        { supplierId: 'priced', productName: 'Лампа настольная чёрная', price: 950 },
      ].map((row) => ({ ...row, currency: 'RUB', date: DATE })) as never,
      'seed-priced',
      { sourceFile: '/диск/Прайсы/Свет_2026.xlsx' },
    );
    await searchKnowledgeSuppliers.execute({ requestId: REQUEST_ID }, deps, CTX);
    await buildShortlist.execute({ requestId: REQUEST_ID }, deps, CTX);
    const sent = checker.inputs.flatMap((input) =>
      input.positions.flatMap((position) => position.candidates),
    );
    const row = sent.find((item) => item.text.includes('Лампа настольная белая'));
    expect(row?.ctx).toContain('источник: прайс');
    expect(row?.ctx).toContain('прайс: Свет_2026');
    expect(row?.ctx).toContain('категории: лампы настольные; светильники; торшеры');
    expect(row?.ctx).toContain('цена: 900 RUB');
    const bare = sent.find((item) => item.ctx?.includes('источник: карточка') === true);
    expect(bare).toBeDefined();
    for (const item of sent) expect((item.ctx ?? '').length).toBeLessThanOrEqual(CTX_MAX);
  });
});
