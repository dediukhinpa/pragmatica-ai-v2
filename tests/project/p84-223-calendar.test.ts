import { describe, expect, test } from 'bun:test';
import { buildShortlist } from '../../src/agents/order-calc/build-shortlist';
import { loadProposal, saveSourceResult } from '../../src/agents/order-calc/state';
import { searchKnowledgeSuppliers } from '../../src/agents/order-calc/search-sources';
import {
  comparedCountOf,
  shortlistHeaderLines,
} from '../../src/agents/order-calc/shortlist-message';
import { showMoreSuppliers } from '../../src/shortlist-paging';
import { shortlistReasonText } from '../../src/kit/domain/shortlist-reason';
import type { PurchaseRequest } from '../../src/kit/domain/models';
import type { SupplierCard } from '../../src/kit/domain/supplier-card';
import type {
  CandidateVerdictChecker,
  CandidateVerdictInput,
} from '../../src/kit/ports/candidate-verdict';
import { CTX } from '../agents/support';
import { ORDER_REQUEST, REQUEST_ID, buildOrderDeps } from '../agents/order-support';

/**
 * F27 (пакет 223): ход «квартальные настенные календари с объёмными шапками» на S2 (боевой ответ
 * .84c). Вердикты модели повторяют записанные: у большинства интернет-кандидатов признаки
 * «absent», у ТПТ подтверждены все; карточки базы названы моделью «тот же» по одной категории.
 */

const TRAITS = ['квартальные', 'настенные', 'с объёмными шапками'];
const REQUEST: PurchaseRequest = {
  ...ORDER_REQUEST,
  items: [
    { name: 'календари', unit: 'шт', requirements: TRAITS.join(', ') },
  ],
};
const DATE = '2026-01-01';
const SHOWN_LIMIT = 10;

const WEB_SAME = 'ТПТ';
const WEB_SIMILAR = ['Календарики', 'Sunprint', 'Coral', 'Копирка', 'Pr home'];
const BASE_CARDS = ['ПОНИ', 'Артеспринт', 'Астер', 'Текс Принт', 'Астарта'];

/** ТПТ подтверждён по всем признакам; прочим интернет-кандидатам - только «квартальные». */
const stateOf = (text: string, trait: string): 'confirmed' | 'absent' => {
  if (text.includes(WEB_SAME)) return 'confirmed';
  return text.includes('квартальные календари на заказ') && trait === TRAITS[0]
    ? 'confirmed'
    : 'absent';
};

/** Модель: «тот же» всем; признаки подтверждены только у ТПТ (как в записи хода). */
class CalendarChecker implements CandidateVerdictChecker {
  async check(input: CandidateVerdictInput): Promise<unknown> {
    return {
      results: input.positions.flatMap((position) =>
        position.candidates.map((candidate) => ({
          key: candidate.key,
          verdict: 'same',
          quote: candidate.text.split(/\s+/u).slice(0, 2).join(' '),
          traits: position.traits.map((trait) => ({
            trait,
            state: stateOf(candidate.text, trait),
          })),
        })),
      ),
    };
  }
}

const card = (id: string, name: string): SupplierCard => ({
  id,
  name,
  status: 'active',
  contacts: [],
  supplies: { categories: ['календари'], brands: [], regions: [] },
  terms: {},
  notes: [],
});

async function runCalendars() {
  const deps = await buildOrderDeps({ request: REQUEST });
  deps.candidateVerdict = new CalendarChecker();
  for (const name of BASE_CARDS) await deps.suppliers.saveCard(card(name, name));
  await searchKnowledgeSuppliers.execute({ requestId: REQUEST_ID }, deps, CTX);
  await saveSourceResult(deps, REQUEST_ID, {
    source: 'web',
    status: 'ok',
    candidates: [WEB_SAME, ...WEB_SIMILAR].map((name) => ({
      name,
      reference: `https://${name.toLowerCase().replace(/\s+/gu, '-')}.test/kalendari`,
      score: 1,
      offerText: `${name}: квартальные календари на заказ, цена от ${DATE.length} руб`,
      webPrices: [
        {
          item: 'календари',
          amount: 100,
          currency: 'RUB',
          offer: `${name}: квартальные календари на заказ`,
        },
      ],
    })),
  } as never);
  await buildShortlist.execute({ requestId: REQUEST_ID }, deps, CTX);
  await showMoreSuppliers.execute({ requestId: REQUEST_ID, count: SHOWN_LIMIT }, deps, CTX);
  const proposal = await loadProposal(deps, REQUEST_ID);
  return proposal;
}

describe('F27: ход календарей', () => {
  test('тот же - только у ТПТ, остальные похожие, база выше интернет-похожих', async () => {
    const proposal = await runCalendars();
    const entries = proposal?.entries ?? [];
    const verdictOf = (name: string) => entries.find((e) => e.name === name)?.verdict?.verdict;
    expect(verdictOf(WEB_SAME)).toBe('same');
    for (const name of WEB_SIMILAR) expect(verdictOf(name)).toBe('similar');
    for (const name of BASE_CARDS) expect(verdictOf(name)).toBe('similar');
    const at = (name: string) => entries.findIndex((e) => e.name === name);
    expect(at(WEB_SAME)).toBeLessThan(at(BASE_CARDS[0] ?? ''));
    const lastBase = Math.max(...BASE_CARDS.map(at));
    const firstWebSimilar = Math.min(...WEB_SIMILAR.map(at));
    expect(lastBase).toBeLessThan(firstWebSimilar);
  });

  test('«Есть тот же товар» - только у строки с вердиктом same', async () => {
    const proposal = await runCalendars();
    const entries = proposal?.entries ?? [];
    const textOf = (name: string): string => {
      const entry = entries.find((e) => e.name === name);
      return entry === undefined ? '' : shortlistReasonText(entry, true);
    };
    expect(textOf(WEB_SAME).toLowerCase()).toContain('есть тот же товар');
    for (const name of WEB_SIMILAR) {
      expect(textOf(name).toLowerCase()).not.toContain('есть тот же товар');
    }
  });

  test('«Сравнено N из M» считает строки с вердиктом модели', async () => {
    const proposal = await runCalendars();
    expect(proposal).not.toBeNull();
    if (proposal === null) return;
    expect(comparedCountOf(proposal)).toBe(proposal.entries.length);
    expect(shortlistHeaderLines(proposal).join('\n')).not.toContain('без сравнения');
  });
});
