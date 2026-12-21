import { describe, expect, test } from 'bun:test';
import {
  mergeCandidates,
  type ShortlistEntry,
  type SourceResult,
  type SupplierCandidate,
} from '../../src/kit/domain/shortlist';
import { accuracyKeyOf, precisionBandOf } from '../../src/kit/domain/shortlist-compare';
import { shortlistReasonText } from '../../src/kit/domain/shortlist-reason';
import {
  offerFitOf,
  titleProofOf,
  unconfirmedNoteOf,
  withConfirmedOffers,
  withTitleProofs,
} from '../../src/web-offer-fit';

/**
 * .82, D30: ответы живого S2 (обезличены: сайты названы site-N), «металлические термокружки
 * черного цвета емкостью 0,7л». Точный товар без цены и с ценой, «критерий не указан», конфликт.
 */
const NAME = 'Металлическая термокружка чёрная 0,7л';
const CRITERIA = { colors: ['чёрный'], volumesMl: [700] };
const ITEM = { name: NAME, quantity: 1, unit: 'шт', criteria: CRITERIA };
const ITEMS = [ITEM] as never[];
const SITE = 'https://site-1.test/c/';
const hit = (title: string, url: string, snippet = '') => ({ title, url, snippet });

const source = (name: SourceResult['source'], candidates: SupplierCandidate[]): SourceResult => ({
  source: name,
  status: 'ok',
  candidates,
});
const OPTIONS = { limit: 10, externalId: (name: string): string => `ext-${name}` };

describe('D30: заголовок выдачи как доказательство товара', () => {
  test('предмет, цвет и объём (700 у посуды = 700 мл): точный, металл - «проверьте»', () => {
    const proof = titleProofOf(
      ITEMS,
      hit('Термокружка Santorini 700, черная под нанесение логотипа', 'https://site-1.test/p'),
    );
    expect(proof).toBeDefined();
    expect(proof?.note).toContain('«металлическая»');
    expect(proof?.note).toContain('проверьте');
  });

  test('объём с единицей: «0,7 л» и «700 мл» подтверждают, «500 мл» нет', () => {
    const named = (title: string) => titleProofOf(ITEMS, hit(title, 'https://s/'));
    expect(named('Термокружки Santorini 700 мл черные для напитков')).toBeDefined();
    expect(named('Чёрная термокружка 0,7 л металл')).toBeDefined();
    expect(named('Термокружка Фолнер, сталь, 500 мл (черный)')).toBeUndefined();
  });

  test('цвет или объём не названы, цвет другой - доказательства нет', () => {
    for (const title of [
      'Термокружки с Логотипом | Термосы с Логотипом | Оптом',
      'Термокружка 0.7л серии 708 жёлтая с двумя крышками',
      'Термокружка Santorini черная',
      'Термокружка 700 шт черная',
    ]) {
      expect(titleProofOf(ITEMS, hit(title, 'https://s/'))).toBeUndefined();
    }
  });

  test('чужой предмет с цветом и объёмом не подтверждает', () => {
    expect(titleProofOf(ITEMS, hit('Чёрный термос 700 мл', 'https://s/'))).toBeUndefined();
  });

  test('позиция без цвета и объёма заголовком не подтверждается', () => {
    const plain = [{ name: 'Термокружка', quantity: 1, unit: 'шт' }] as never[];
    const proof = titleProofOf(plain, hit('Термокружка Santorini 700, черная', 'https://s/'));
    expect(proof).toBeUndefined();
  });

  test('бюджет в заявке и нет цены - не подтверждено', () => {
    const budgeted = [
      { name: NAME, quantity: 1, unit: 'шт', criteria: { colors: ['чёрный'], maxPrice: 900 } },
    ] as never[];
    expect(titleProofOf(budgeted, hit('Чёрная термокружка', 'https://s/'))).toBeUndefined();
  });

  test('подтверждена чёрная 0,7 л, а цена жёлтой: жёлтая не показывается рядом (живой S2)', () => {
    const yellow = {
      item: NAME,
      amount: 1631,
      currency: 'RUB',
      offer: 'Термокружка 0.7л серии 708 жёлтая с двумя крышками',
      approximate: true as const,
    };
    const unknown = {
      item: NAME,
      amount: 810,
      currency: 'RUB',
      offer: 'Термокружка нержавейка',
      approximate: true as const,
    };
    const [shown] = withTitleProofs(
      [
        { name: 'A', reference: SITE, score: 0.5, webPrices: [yellow, unknown] },
      ],
      [hit('Термокружка 0.7л серии 708 чёрная с двумя крышками', 'https://site-1.test/p/708')],
      ITEMS,
    );
    expect(shown?.siteProof).toBe('exact');
    expect(shown?.webPrices).toEqual([unknown]);
    const [only] = withTitleProofs(
      [{ name: 'A', reference: 'https://site-1.test/c/', score: 0.5, webPrices: [yellow] }],
      [hit('Термокружка 0.7л серии 708 чёрная с двумя крышками', 'https://site-1.test/p/708')],
      ITEMS,
    );
    expect(only?.webPrices).toBeUndefined();
  });

  test('withTitleProofs: exact получает сайт с заголовком, не чужой и не сайт с ценой', () => {
    const candidates: SupplierCandidate[] = [
      { name: 'A', reference: 'https://site-1.test/catalog/', score: 0.5 },
      { name: 'B', reference: 'https://site-2.test/', score: 0.5 },
      {
        name: 'C',
        reference: 'https://site-3.test/',
        score: 0.5,
        webPrices: [{ item: NAME, amount: 100, currency: 'RUB' }],
      },
    ];
    const hits = [
      hit('Термокружка Santorini 700, черная', 'https://site-1.test/p/1'),
      hit('Термокружка Santorini 700, черная', 'https://site-3.test/p/1'),
    ];
    const [a, b, c] = withTitleProofs(candidates, hits, ITEMS);
    expect(a?.siteProof).toBe('exact');
    expect(a?.siteProofNote).toContain('https://site-1.test/p/1');
    expect(b?.siteProof).toBeUndefined();
    expect(c?.siteProof).toBeUndefined();
  });
});

describe('D30: цена со страницы, которую модель назвала неточной', () => {
  const price = (offer: string, extra: Record<string, unknown> = {}) => ({
    item: NAME,
    amount: 2610,
    currency: 'RUB',
    offer,
    approximate: true as const,
    ...extra,
  });
  const apply = (offer: string, extra: Record<string, unknown> = {}) =>
    withConfirmedOffers(
      [{ name: 'X', score: 0.5, webPrices: [price(offer, extra)] } as SupplierCandidate],
      ITEMS,
    )[0]?.webPrices?.[0];

  test('предмет, цвет и объём названы: приблизительно снимается, металл - в заметке', () => {
    const result = apply('Термокружка «Арктика 700» со спортивной крышкой, черная');
    expect(result?.approximate).toBeUndefined();
    expect(result?.note).toContain('«металлическая»');
  });

  test('цвет другой, объём другой или не назван - остаётся приблизительной', () => {
    for (const offer of [
      'Термокружка 0.7л серии 708 жёлтая с двумя крышками',
      'Термокружка с двойными стенками Фолнер, сталь, 500 мл (черный)',
      'Термокружка нержавейка',
      'Универсальная черная вакуумная термокружка Waterline Noble с круговой крышкой',
    ]) {
      expect(apply(offer)?.approximate).toBe(true);
    }
  });

  test('цена с подписью кода (предмет не назван) не меняется', () => {
    const result = apply('Арктика 700 черная', {
      similar: true,
      gradeReason: 'предмет заявки в названии не назван',
    });
    expect(result?.approximate).toBe(true);
  });

  test('offerFitOf: конфликт назван', () => {
    expect(offerFitOf(CRITERIA, 'Термокружка 0.7л жёлтая').note).toBe('другой цвет');
    expect(offerFitOf(CRITERIA, 'Термокружка чёрная 500 мл').note).toBe('другой объём');
    expect(unconfirmedNoteOf(NAME, 'Металлическая термокружка')).toBeUndefined();
  });
});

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
    const same = { verdict: 'same', source: 'site', traits: [{ trait: 'цвет', state: 'confirmed' }] } as const;
    const contradicts = {
      verdict: 'same',
      source: 'site',
      traits: [{ trait: 'цвет', state: 'contradicts' }],
    } as const;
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
