import { describe, expect, test } from 'bun:test';
import { FixedClock, MemoryWorkflowStateStore } from '@business-ai/adapters';
import { applyCandidateVerdicts } from '../../src/candidate-verdict-apply';
import type { PurchaseRequest } from '../../src/kit/domain/models';
import type { ShortlistEntry } from '../../src/kit/domain/shortlist';
import { StubCandidateVerdictChecker } from './candidate-verdict-stub';

/** .84 Q4b: вердикт по самому товару первичен над пометками вердикта страницы. Данные вымышленные. */

const REQUEST: PurchaseRequest = {
  id: 'r1',
  items: [{ name: 'Кружка термо', unit: 'шт' }],
} as unknown as PurchaseRequest;

const pageMarked = (verdict: string): ShortlistEntry =>
  ({
    supplierId: 'web-1',
    name: 'Сайт',
    sources: ['web'],
    score: 1,
    references: [],
    kinds: ['stock'],
    webPrices: [
      {
        item: 'Кружка термо',
        offer: 'Кружка термо Модель 700 черная',
        amount: 2690,
        currency: 'RUB',
        approximate: true,
        similar: true,
        gradeReason: `страница: ${verdict}`,
      },
    ],
  }) as unknown as ShortlistEntry;

async function run(verdict: string): Promise<ShortlistEntry | undefined> {
  const checker = new StubCandidateVerdictChecker(() => verdict);
  const result = await applyCandidateVerdicts(
    {
      checker,
      state: new MemoryWorkflowStateStore(),
      clock: new FixedClock(new Date('2026-01-01T00:00:00Z')),
    } as never,
    REQUEST,
    [pageMarked(verdict)],
  );
  return result.entries[0];
}

describe('Q4b: вердикт строки первичен над вердиктом страницы', () => {
  test('строка same: пометки страницы «похожий» сняты', async () => {
    const entry = await run('same');
    const price = entry?.webPrices?.[0];
    expect(entry?.verdict?.verdict).toBe('same');
    expect(price?.similar).toBeUndefined();
    expect(price?.approximate).toBeUndefined();
    expect(price?.gradeReason).toBeUndefined();
  });

  test('строка similar: пометка остаётся', async () => {
    const price = (await run('similar'))?.webPrices?.[0];
    expect(price?.similar).toBe(true);
  });
});
