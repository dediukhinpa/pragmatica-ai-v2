import { describe, expect, test } from 'bun:test';
import { buildShortlist } from '../../src/agents/order-calc/build-shortlist';
import {
  bestPageVerdict,
  pageVerdictsOf,
  webPricesFields,
} from '../../src/agents/order-calc/web-enrichment';
import {
  loadProposal,
  loadSourceResult,
  saveSourceResult,
} from '../../src/agents/order-calc/state';
import { searchKnowledgeSuppliers } from '../../src/agents/order-calc/search-sources';
import { VERDICT_DIFFERS_MAX_CHARS, checkVerdictItem } from '../../src/candidate-verdict';
import type { PurchaseRequest } from '../../src/kit/domain/models';
import { CTX } from '../agents/support';
import { ORDER_REQUEST, REQUEST_ID, buildOrderDeps } from '../agents/order-support';
import { StubCandidateVerdictChecker } from './candidate-verdict-stub';

/** S2 (21.12): длинный `differs` не должен ломать чтение сохранённого результата поиска. */
const LONG_DIFFERS = 'Страница предлагает несколько моделей, среди них есть нужная. '.repeat(6);
const PAGE_TEXT = 'Термокружка Ideus Santorini 700, черная Артикул : IL-598914';
const ITEM = 'металлическая термокружка';

describe('differs вердикта и предел gradeReason цены', () => {
  test('differs длиннее предела режется до 200 знаков', () => {
    expect(LONG_DIFFERS.length).toBeGreaterThan(VERDICT_DIFFERS_MAX_CHARS);
    const verdict = checkVerdictItem(
      { key: 'c1', verdict: 'similar', differs: LONG_DIFFERS, traits: [],
        quote: 'Термокружка Ideus Santorini 700, черная' } as never,
      PAGE_TEXT,
      [],
    );
    expect(verdict.verdict).toBe('similar');
    expect(verdict.differs?.length).toBeLessThanOrEqual(VERDICT_DIFFERS_MAX_CHARS);
  });

  test('сквозной: кандидат из интернета с длинным differs читается и показывается', async () => {
    const request: PurchaseRequest = {
      ...ORDER_REQUEST,
      items: [{ name: ITEM, unit: 'не указана' }],
    };
    const deps = await buildOrderDeps({ request });
    deps.candidateVerdict = new StubCandidateVerdictChecker(() => 'similar');
    await searchKnowledgeSuppliers.execute({ requestId: REQUEST_ID }, deps, CTX);
    const facts = {
      prices: [{ item: ITEM, amount: 2690, currency: 'RUB', unit: 'шт',
        offer: 'Термокружка Ideus Santorini 700, черная' }],
      verdicts: [{ item: ITEM, verdict: 'similar', differs: LONG_DIFFERS, traits: [],
        quote: 'Термокружка Ideus Santorini 700, черная' }],
    };
    const verdicts = pageVerdictsOf(facts as never, [ITEM], [PAGE_TEXT]);
    const siteVerdict = bestPageVerdict(verdicts ?? new Map());
    await saveSourceResult(deps, REQUEST_ID, {
      source: 'web',
      status: 'ok',
      candidates: [{
        name: 'Иллан Гифтс',
        reference: 'https://illan-gifts.ru/catalog/',
        score: 0.9,
        ...webPricesFields(facts as never, [ITEM], verdicts, [PAGE_TEXT]),
        ...(siteVerdict === undefined ? {} : { siteVerdict }),
      }],
    });
    // Раньше здесь «Состояние ... повреждено»: gradeReason длиннее 200 знаков.
    const loaded = await loadSourceResult(deps, REQUEST_ID, 'web');
    expect(loaded?.candidates).toHaveLength(1);
    await buildShortlist.execute({ requestId: REQUEST_ID }, deps, CTX);
    const names = ((await loadProposal(deps, REQUEST_ID))?.entries ?? []).map((e) => e.name);
    expect(names).toContain('Иллан Гифтс');
  });
});
