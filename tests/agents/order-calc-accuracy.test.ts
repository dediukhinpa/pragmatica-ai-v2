import { describe, expect, test } from 'bun:test';
import { withAccuracy } from '../../src/agents/order-calc/request-criteria-update';
import type { PurchaseRequest } from '../../src/kit/domain/models';
import type { SupplierCandidate } from '../../src/kit/domain/shortlist';

/** Точность кандидатов по критериям запроса (D5): база, интернет, город. Данные синтетические. */
const request = (criteria?: PurchaseRequest['items'][number]['criteria']): PurchaseRequest =>
  ({
    id: 'r1',
    items: [{ name: 'термокружка', unit: 'шт', ...(criteria === undefined ? {} : { criteria }) }],
  }) as unknown as PurchaseRequest;

const base = (offer: string, extra: Partial<SupplierCandidate> = {}): SupplierCandidate => ({
  name: offer,
  supplierId: `id-${offer}`,
  score: 0.5,
  prices: [{ item: 'термокружка', offer, amount: 500, currency: 'RUB' }],
  ...extra,
});

describe('withAccuracy', () => {
  const criteria = { colors: ['чёрный'], volumesMl: [700] };

  test('критериев нет - кандидаты без изменений', () => {
    const list = [base('Термокружка')];
    expect(withAccuracy(request(), list)).toEqual(list);
  });

  test('точное из базы, неизвестное, конфликт с расхождением объёма', () => {
    const [exact, unknown, conflict] = withAccuracy(request(criteria), [
      base('Термокружка 0,7 л чёрная'),
      base('Термокружка 0,7 л'),
      base('Термокружка 600 мл чёрная'),
    ]);
    expect(exact?.accuracy).toBe(0);
    expect(unknown?.accuracy).toBe(1);
    expect(conflict?.accuracy).toBe(2);
    expect(conflict?.accuracyGap).toBeGreaterThan(0.1);
  });

  test('веб-находка сверяется по своим данным; без цены - неизвестно', () => {
    const web: SupplierCandidate = {
      name: 'сайт',
      reference: 'https://site.test',
      score: 0.5,
      webPrices: [
        { item: 'термокружка', offer: 'Термокружка 700 мл чёрная', amount: 400, currency: 'RUB' },
      ],
    };
    const bare: SupplierCandidate = { name: 'пустой', reference: 'https://x.test', score: 0.5 };
    const [found, none] = withAccuracy(request(criteria), [web, bare]);
    expect(found?.accuracy).toBe(0);
    expect(none?.accuracy).toBe(1);
  });

  test('похожий товар - не точное даже при совпавших признаках', () => {
    const similar = base('Термокружка 0,7 л чёрная', {
      prices: [
        {
          item: 'термокружка',
          offer: 'Термокружка 0,7 л чёрная',
          amount: 500,
          currency: 'RUB',
          approximate: true,
          similar: true,
        },
      ],
    });
    expect(withAccuracy(request(criteria), [similar])[0]?.accuracy).toBe(1);
  });

  test('город: не подтверждён - неизвестно, другой - конфликт, свой - точное', () => {
    const withCity = request({ ...criteria, city: 'Челябинск' });
    const exactOffer = 'Термокружка 0,7 л чёрная';
    const [same, unknown, other] = withAccuracy(withCity, [
      base(exactOffer, { city: 'Челябинск' }),
      base(exactOffer),
      base(exactOffer, { city: 'Пермь' }),
    ]);
    expect(same?.accuracy).toBe(0);
    expect(unknown?.accuracy).toBe(1);
    expect(other?.accuracy).toBe(2);
  });

  test('обратный случай: у поставщика две цены - берётся более точная', () => {
    const two = base('Термокружка 600 мл чёрная', {
      prices: [
        { item: 'термокружка', offer: 'Термокружка 600 мл чёрная', amount: 500, currency: 'RUB' },
        { item: 'термокружка', offer: 'Термокружка 0,7 л чёрная', amount: 600, currency: 'RUB' },
      ],
    });
    expect(withAccuracy(request(criteria), [two])[0]?.accuracy).toBe(0);
  });
});

/** Ревью .78, п.1: цена без определимой позиции и позиция без критериев - не «точно». */
describe('withAccuracy: позиция находки неизвестна', () => {
  const two = (second: PurchaseRequest['items'][number]['criteria']): PurchaseRequest =>
    ({
      id: 'r2',
      items: [
        { name: 'термокружка', unit: 'шт', criteria: { colors: ['чёрный'], maxPrice: 300 } },
        { name: 'блокнот', unit: 'шт', ...(second === undefined ? {} : { criteria: second }) },
      ],
    }) as unknown as PurchaseRequest;
  const web = (amount: number, item?: string): SupplierCandidate => ({
    name: 'сайт',
    reference: 'https://site.test',
    score: 0.5,
    webPrices: [{ ...(item === undefined ? {} : { item }), amount, currency: 'RUB' }],
  });

  test('пустое название позиции при нескольких позициях - неизвестно, не точно', () => {
    const [found] = withAccuracy(two({ maxPrice: 300 }), [web(200)]);
    expect(found?.accuracy).toBe(1);
  });

  test('цена выше бюджета каждой позиции при неизвестной позиции - конфликт', () => {
    const [found] = withAccuracy(two({ maxPrice: 300 }), [web(5000)]);
    expect(found?.accuracy).toBe(2);
  });

  test('позиция без критериев в смешанной заявке - не точно', () => {
    const [found] = withAccuracy(two(undefined), [web(100, 'блокнот')]);
    expect(found?.accuracy).toBe(1);
  });

  test('позиция определена и критерии подтверждены - точно (прежнее поведение)', () => {
    const [found] = withAccuracy(two({ maxPrice: 300 }), [
      {
        ...web(200, 'блокнот'),
        webPrices: [{ item: 'блокнот', offer: 'Блокнот', amount: 200, currency: 'RUB' }],
      },
    ]);
    expect(found?.accuracy).toBe(0);
  });
});
