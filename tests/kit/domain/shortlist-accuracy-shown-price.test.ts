import { describe, expect, test } from 'bun:test';
import {
  mergeCandidates,
  type SourceResult,
  type SupplierCandidate,
} from '../../../src/kit/domain/shortlist';

/** Ревью .78, п.2: точность группы относится к показанным ценам. Данные синтетические. */

const OPTIONS = { limit: 10, externalId: (name: string): string => `ext-${name}` };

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
const base = (...c: SupplierCandidate[]): SourceResult => ({ source: 'knowledge', status: 'ok', candidates: c });
const web = (...c: SupplierCandidate[]): SourceResult => ({ source: 'web', status: 'ok', candidates: c });

const INEXACT = card({
  accuracy: 2,
  accuracyGap: 0.3,
  prices: [{ item: 'кружка', offer: 'Кружка 450 мл', amount: 900, currency: 'RUB' }],
});
const EXACT = found({
  accuracy: 0,
  webPrices: [{ item: 'кружка', offer: 'Кружка 700 мл', amount: 300, currency: 'RUB' }],
});

describe('точность группы и показанная цена', () => {
  test('неточная цена базы рядом с точной ценой сайта: строка неточная', () => {
    const { entries } = mergeCandidates([base(INEXACT), web(EXACT)], OPTIONS);
    expect(entries).toHaveLength(1);
    expect(entries[0]?.accuracy).toBe(2);
  });

  test('порядок источников и кандидатов на результат не влияет', () => {
    const one = mergeCandidates([web(EXACT), base(INEXACT)], OPTIONS).entries[0];
    const two = mergeCandidates([base(INEXACT), web(EXACT)], OPTIONS).entries[0];
    expect(one?.accuracy).toBe(two?.accuracy);
    expect(one?.accuracyGap).toBe(two?.accuracyGap);
  });

  test('карточка без цены и точная страница сайта: точность страницы', () => {
    const bare = card({ accuracy: 1 });
    const { entries } = mergeCandidates([base(bare), web(EXACT)], OPTIONS);
    expect(entries[0]?.accuracy).toBe(0);
  });

  test('обе цены точные: строка точная; без оценок поле не появляется', () => {
    const good = card({ accuracy: 0, prices: INEXACT.prices ?? [] });
    expect(mergeCandidates([base(good), web(EXACT)], OPTIONS).entries[0]?.accuracy).toBe(0);
    const none = card({ prices: INEXACT.prices ?? [] });
    expect(mergeCandidates([base(none), web(found({}))], OPTIONS).entries[0]?.accuracy).toBeUndefined();
  });
});
