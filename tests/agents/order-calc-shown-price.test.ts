import { describe, expect, test } from 'bun:test';
import { shownArticles } from '../../src/agents/order-calc/shortlist-message';
import { mergeCandidates, type SupplierCandidate } from '../../src/kit/domain/shortlist';
import { buildCompareFacts } from '../../src/kit/domain/shortlist-compare';
import { shortlistReasonText } from '../../src/kit/domain/shortlist-reason';

/**
 * Главная цена строки одна на все места (чат и xlsx - `shownArticles`, «почему в списке», факты
 * сравнения): одна таблица случаев проверяет их все разом. Данные синтетические.
 */

const OPTIONS = { limit: 10, externalId: (name: string): string => `ext-${name}` };

const sample = (amount: number, over: Record<string, unknown> = {}) => ({
  item: 'кружка',
  offer: 'Кружка',
  amount,
  currency: 'RUB',
  ...over,
});
const card = (over: Partial<SupplierCandidate>): SupplierCandidate => ({
  name: 'Дарим',
  supplierId: 's1',
  website: 'https://darim.test',
  score: 0.5,
  ...over,
});
const found = (over: Partial<SupplierCandidate>): SupplierCandidate => ({
  name: 'darim.test',
  reference: 'https://darim.test/p/1',
  score: 0.5,
  ...over,
});

interface Case {
  name: string;
  base: SupplierCandidate;
  web: SupplierCandidate;
  chat: number;
  chatOrigin: 'web' | 'telegram' | undefined;
  reason: number | undefined;
  /** Цена в фактах сравнения; нет - цен в фактах нет. */
  compare: number | undefined;
  exact?: boolean;
  lead?: true;
}

const CASES: Case[] = [
  {
    name: 'база 900 неточная, сайт 300 точный: везде 300',
    base: card({ accuracy: 2, accuracyGap: 0.3, prices: [sample(900)] }),
    web: found({ accuracy: 0, webPrices: [sample(300)] }),
    chat: 300,
    chatOrigin: 'web',
    reason: 300,
    compare: 300,
    exact: true,
    lead: true,
  },
  {
    name: 'база 285 точная, сайт 150 неточный: везде 285, exact про 285',
    base: card({ accuracy: 0, prices: [sample(285)] }),
    web: found({ accuracy: 2, accuracyGap: 0.2, webPrices: [sample(150)] }),
    chat: 285,
    chatOrigin: undefined,
    reason: 285,
    compare: 285,
    exact: true,
  },
  {
    name: 'база: артикул без суммы (цена по запросу), сайт 150 неточный: 150 не главная',
    base: card({ accuracy: 0, articles: [sample(0, { sku: 'A-1' })] }),
    web: found({ accuracy: 2, webPrices: [sample(150)] }),
    chat: 0,
    chatOrigin: undefined,
    reason: undefined,
    compare: undefined,
  },
  {
    name: 'названный поставщик без оценки точности: место за базой, не за сайтом',
    base: card({ prices: [sample(900)] }),
    web: found({ accuracy: 2, webPrices: [sample(150)] }),
    chat: 900,
    chatOrigin: undefined,
    reason: 900,
    compare: 900,
    exact: true,
  },
  {
    name: 'критериев нет: как раньше (база первой; в сравнении лучшая по сумме)',
    base: card({ prices: [sample(900)] }),
    web: found({ webPrices: [sample(300)] }),
    chat: 900,
    chatOrigin: undefined,
    reason: 900,
    compare: 300,
    exact: true,
  },
];

describe('главная цена строки во всех местах', () => {
  for (const item of CASES) {
    for (const order of ['база, сайт', 'сайт, база'] as const) {
      test(`${item.name} (${order})`, () => {
        const results = [
          { source: 'knowledge' as const, status: 'ok' as const, candidates: [item.base] },
          { source: 'web' as const, status: 'ok' as const, candidates: [item.web] },
        ];
        if (order === 'сайт, база') results.reverse();
        const [entry] = mergeCandidates(results, OPTIONS).entries;
        if (entry === undefined) throw new Error('нет строки');
        expect(entry.webPriceLead).toBe(item.lead);
        // Чат и xlsx берут одну функцию.
        const [first] = shownArticles(entry);
        expect(first?.price.amount).toBe(item.chat);
        expect(first?.origin).toBe(item.chatOrigin);
        // Причина называет только главную цену.
        const reason = shortlistReasonText(entry, true);
        if (item.reason === undefined) expect(reason).not.toContain('150');
        else {
          expect(reason).toContain(`${item.reason} ₽`);
          for (const other of [900, 300, 285, 150].filter((v) => v !== item.reason)) {
            expect(reason).not.toContain(`${other} ₽`);
          }
        }
        // Факты сравнения: цена позиции и exact относятся к главной цене.
        const [candidate] = buildCompareFacts([entry]).facts.candidates;
        const price = candidate?.prices[0];
        expect(price?.amount).toBe(item.compare);
        if (item.exact !== undefined) expect(price?.exact).toBe(item.exact);
      });
    }
  }
});
