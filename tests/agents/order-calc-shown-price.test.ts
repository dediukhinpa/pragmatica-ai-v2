import { describe, expect, test } from 'bun:test';
import { shownArticles } from '../../src/agents/order-calc/shortlist-message';
import {
  mergeCandidates,
  type SourceResult,
  type SupplierCandidate,
} from '../../src/kit/domain/shortlist';

/** Точность группы и показанная цена (решение D5, поток 78). Данные синтетические. */

const OPTIONS = { limit: 10, externalId: (name: string): string => `ext-${name}` };

const sample = (amount: number, offer: string) => ({
  item: 'кружка',
  offer,
  amount,
  currency: 'RUB',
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
const base = (...c: SupplierCandidate[]): SourceResult => ({
  source: 'knowledge',
  status: 'ok',
  candidates: c,
});
const web = (...c: SupplierCandidate[]): SourceResult => ({
  source: 'web',
  status: 'ok',
  candidates: c,
});
const shown = (results: SourceResult[]) => {
  const [entry] = mergeCandidates(results, OPTIONS).entries;
  if (entry === undefined) throw new Error('нет строки');
  return { entry, prices: shownArticles(entry).map((a) => [a.price.amount, a.origin]) };
};

const EXACT_BASE = card({ accuracy: 0, prices: [sample(285, 'Кружка 700 мл')] });
const INEXACT_WEB = found({ accuracy: 2, accuracyGap: 0.2, webPrices: [sample(150, 'Кружка')] });
const INEXACT_BASE = card({ accuracy: 2, accuracyGap: 0.3, prices: [sample(900, 'Кружка')] });
const EXACT_WEB = found({ accuracy: 0, webPrices: [sample(300, 'Кружка 700 мл')] });

describe('точность группы: лучшая среди находок с ценой, главная цена - её', () => {
  test('точная 285 в базе и неточная 150 на сайте: точная, показана 285 первой', () => {
    const { entry, prices } = shown([base(EXACT_BASE), web(INEXACT_WEB)]);
    expect(entry.accuracy).toBe(0);
    expect(entry.webPriceLead).toBeUndefined();
    expect(prices[0]).toEqual([285, undefined]);
  });

  test('неточная 900 в базе и точная 300 на сайте: точная, показана 300 из интернета', () => {
    const { entry, prices } = shown([base(INEXACT_BASE), web(EXACT_WEB)]);
    expect(entry.accuracy).toBe(0);
    expect(entry.webPriceLead).toBe(true);
    expect(prices).toEqual([
      [300, 'web'],
      [900, undefined],
    ]);
  });

  test('порядок находок и источников на результат не влияет', () => {
    for (const [one, two] of [
      [EXACT_BASE, INEXACT_WEB],
      [INEXACT_BASE, EXACT_WEB],
    ] as const) {
      const a = shown([base(one), web(two)]);
      const b = shown([web(two), base(one)]);
      expect(b.prices).toEqual(a.prices);
      expect(b.entry.accuracy).toBe(a.entry.accuracy);
      expect(b.entry.webPriceLead).toBe(a.entry.webPriceLead);
    }
  });

  test('обе неточные: выбор прежний, цена базы первой, без пометки', () => {
    const weakWeb = found({ accuracy: 2, accuracyGap: 0.5, webPrices: [sample(150, 'Кружка')] });
    const { entry, prices } = shown([base(INEXACT_BASE), web(weakWeb)]);
    expect(entry.accuracy).toBe(2);
    expect(entry.accuracyGap).toBe(0.3);
    expect(entry.webPriceLead).toBeUndefined();
    expect(prices[0]).toEqual([900, undefined]);
  });

  test('находка без цены точность группы с ценами не повышает', () => {
    const bare = card({ accuracy: 0 });
    const { entry } = shown([base(INEXACT_BASE, bare)]);
    expect(entry.accuracy).toBe(2);
  });

  test('цен у группы нет: берётся лучшая точность', () => {
    const { entry } = shown([base(card({ accuracy: 1 })), web(found({ accuracy: 0 }))]);
    expect(entry.accuracy).toBe(0);
  });

  test('запрос без критериев: без точности и пометки, порядок цен прежний', () => {
    const plainBase = card({ prices: [sample(900, 'Кружка')] });
    const plainWeb = found({ webPrices: [sample(300, 'Кружка')] });
    const { entry, prices } = shown([base(plainBase), web(plainWeb)]);
    expect(entry.accuracy).toBeUndefined();
    expect(entry.webPriceLead).toBeUndefined();
    expect(prices).toEqual([[900, undefined]]);
  });
});
