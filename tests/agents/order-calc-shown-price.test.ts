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

const TWO_ARTICLES = [sample(612, { sku: 'A-1' }), sample(926, { sku: 'A-2' })];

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
  noArticlesInReason?: true;
  articlesRange?: string;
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
  {
    name: 'артикулы базы 612 и 926, сайт 321 точный ведёт: причина про 321 из интернета',
    base: card({ accuracy: 1, articles: TWO_ARTICLES }),
    web: found({ accuracy: 0, webPrices: [sample(321)] }),
    chat: 321,
    chatOrigin: 'web',
    reason: 321,
    compare: 321,
    exact: true,
    lead: true,
    noArticlesInReason: true,
  },
  {
    name: 'артикулы базы ведут (сайт неточный): причина про артикулы без пометки',
    base: card({ accuracy: 0, articles: TWO_ARTICLES }),
    web: found({ accuracy: 2, webPrices: [sample(321)] }),
    chat: 612,
    chatOrigin: undefined,
    reason: undefined,
    compare: undefined,
    articlesRange: 'база',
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
        if (item.noArticlesInReason === true) expect(reason).not.toContain('артикул');
        // Ведёт база с одними артикулами: текст прежний, цена сайта в нём не называется.
        if (item.articlesRange !== undefined) {
          // .83: без вердикта модели строка «не определено» (E10); цена сайта в тексте не названа.
          expect(reason).toStartWith('Найден в базе, цены нет - уточните цену.');
          expect(reason).not.toContain('₽');
        }
        // Источник в причине: пометка «из интернета» только когда главная цена с сайта.
        expect(reason.toLowerCase().includes('из интернета')).toBe(item.chatOrigin === 'web');
        // Факты сравнения: цена позиции и exact относятся к главной цене.
        const [candidate] = buildCompareFacts([entry]).facts.candidates;
        const price = candidate?.prices[0];
        expect(price?.amount).toBe(item.compare);
        if (item.exact !== undefined) expect(price?.exact).toBe(item.exact);
      });
    }
  }
});

/** Перебор строк С АРТИКУЛАМИ: первая цена чата = цена в причине, источник верный. */
describe('перебор строк с артикулами', () => {
  const ACCURACIES = [undefined, 0, 1, 2];
  const SUMS = [150, 321, 612, 926];
  const rated = (accuracy: number | undefined): { accuracy?: number } =>
    accuracy === undefined ? {} : { accuracy };
  test('первая цена чата называется в причине, источник верный', () => {
    for (const baseAcc of ACCURACIES) {
      for (const webAcc of ACCURACIES) {
        // Критериев нет совсем: порядок и текст как на cb0984aa, перебор их не меняет.
        if (baseAcc === undefined && webAcc === undefined) continue;
        for (const articleCount of [1, 2]) {
          for (const webFirst of [false, true]) {
            const articles = SUMS.slice(1, 1 + articleCount).map((amount, index) =>
              sample(amount, { sku: `A-${index}` }),
            );
            const results = [
              {
                source: 'knowledge' as const,
                status: 'ok' as const,
                candidates: [card({ ...rated(baseAcc), articles })],
              },
              {
                source: 'web' as const,
                status: 'ok' as const,
                candidates: [
                  found({ ...rated(webAcc), webPrices: [sample(150)] }),
                ],
              },
            ];
            if (webFirst) results.reverse();
            const [entry] = mergeCandidates(results, OPTIONS).entries;
            if (entry === undefined) throw new Error('нет строки');
            const [first] = shownArticles(entry);
            const reason = shortlistReasonText(entry, true);
            const label = JSON.stringify({ baseAcc, webAcc, articleCount, webFirst });
            const amount = String(first?.price.amount);
            const named = new RegExp(`(^|[^0-9])${amount}([^0-9]|$)`).test(reason);
            // Цена в причине есть, только когда первая цена чата - цена сайта.
            expect(`${label} ${named}`).toBe(`${label} ${first?.origin === 'web'}`);
            if (first?.origin === 'web') expect(reason).not.toMatch(/артикул|612|926/);
            expect(`${label} ${reason.toLowerCase().includes('из интернета')}`).toBe(
              `${label} ${first?.origin === 'web'}`,
            );
          }
        }
      }
    }
  });
});
