import { describe, expect, test } from 'bun:test';
import type { ShortlistVerdict } from '../../src/kit/domain/shortlist';
import {
  mergeCandidates,
  type ShortlistEntry,
  type SourceResult,
  type SupplierCandidate,
} from '../../src/kit/domain/shortlist';
import { accuracyKeyOf, precisionBandOf } from '../../src/kit/domain/shortlist-compare';
import { shortlistReasonText } from '../../src/kit/domain/shortlist-reason';

/**
 * .82, D30: ответы живого S2 (обезличены: сайты названы site-N), «металлические термокружки
 * черного цвета емкостью 0,7л». Точный товар без цены и с ценой, «критерий не указан», конфликт.
 */
const NAME = 'Металлическая термокружка чёрная 0,7л';

const source = (name: SourceResult['source'], candidates: SupplierCandidate[]): SourceResult => ({
  source: name,
  status: 'ok',
  candidates,
});
const OPTIONS = { limit: 10, externalId: (name: string): string => `ext-${name}` };

describe('D30: порядок - точный, затем «критерий не указан», затем известное расхождение', () => {
  const web = (name: string, extra: Partial<SupplierCandidate>): SupplierCandidate => ({
    name,
    reference: `https://${name}.test/`,
    score: 0.5,
    categoryConfirmed: true,
    ...extra,
  });
  const entries = (list: SupplierCandidate[]): ShortlistEntry[] =>
    mergeCandidates([source('web', list)], OPTIONS).entries;

  test('точный без цены и точный с ценой выше «не указано»; жёлтый и 500 мл последние', () => {
    const exactOffer = {
      item: NAME,
      amount: 2610,
      currency: 'RUB',
      offer: 'Термокружка Арктика 700, черная',
    };
    const yellow = {
      item: NAME,
      amount: 1631,
      currency: 'RUB',
      offer: 'Термокружка 0.7л серии 708 жёлтая',
      approximate: true as const,
    };
    const small = {
      item: NAME,
      amount: 1058,
      currency: 'RUB',
      offer: 'Термокружка Фолнер, сталь, 500 мл (черный)',
      approximate: true as const,
    };
    // .83: порядок задаёт вердикт модели (записанный ответ), а не слова заголовка.
    const same: ShortlistVerdict = {
      verdict: 'same',
      source: 'site',
      traits: [{ trait: 'цвет', state: 'confirmed' }],
    };
    const contradicts: ShortlistVerdict = {
      verdict: 'same',
      source: 'site',
      traits: [{ trait: 'цвет', state: 'contradicts' }],
    };
    const list = entries([
      web('yellow', { webPrices: [yellow], verdict: contradicts }),
      web('small', { webPrices: [small], verdict: contradicts }),
      web('unknown', { verdict: { verdict: 'unknown', source: 'failure' } }),
      web('omni', { verdict: same, siteProofNote: 'в заголовке страницы' }),
      web('priced', { webPrices: [exactOffer], verdict: same }),
    ]);
    const names = list
      .slice()
      .sort((a, b) => accuracyKeyOf(a) - accuracyKeyOf(b))
      .map((entry) => entry.name);
    expect(names.slice(0, 2).sort()).toEqual(['omni', 'priced']);
    expect(names.slice(2, 4).sort()).toEqual(['small', 'yellow']);
    // «Не определено» - ниже даже известного противоречия признаку.
    expect(names[4]).toBe('unknown');
    const bands = Object.fromEntries(list.map((entry) => [entry.name, precisionBandOf(entry)]));
    expect(bands['omni']).toBe(0);
    expect(bands['yellow'] as number).toBeLessThan(bands['unknown'] as number);
  });

  test('siteProof веб-кандидата доходит до строки, сливаясь с карточкой базы', () => {
    const merged = mergeCandidates(
      [
        source('knowledge', [
          { name: 'Card', supplierId: 's1', website: 'https://card.test', score: 0.5 },
        ]),
        source('web', [
          {
            name: 'Card',
            supplierId: 's1',
            reference: 'https://card.test/p',
            score: 0.5,
            siteProof: 'exact',
            siteProofNote: 'в заголовке страницы',
          },
        ]),
      ],
      OPTIONS,
    ).entries;
    expect(merged[0]?.siteProof).toBe('exact');
    expect(merged[0]?.siteProofNote).toBe('в заголовке страницы');
  });

  test('причина: точный без цены - «цена на сайте не указана»; расхождение названо', () => {
    const [omni] = entries([
      web('omni', { accuracy: 1, siteProof: 'exact', siteProofNote: 'в заголовке страницы' }),
    ]);
    expect(shortlistReasonText(omni as ShortlistEntry, true)).toContain('цена на сайте не указана');
  });
});
