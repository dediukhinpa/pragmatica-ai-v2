import { describe, expect, test } from 'bun:test';
import {
  betterAccuracy,
  extractRequestCriteria,
  rowCriteriaVerdict,
  sampleAccuracy,
  type AccuracySample,
} from '../../src/request-criteria';

/** Критерии из слов сотрудника (жалобы 1, 2, 3 от 18.12). Товары и города синтетические. */
describe('извлечение критериев', () => {
  test('цвет, объём и город из запроса про термокружки', () => {
    const found = extractRequestCriteria(
      'Найти металлические термокружки черного цвета емкостью 0,7л в Челябинске',
    );
    expect(found?.colors).toEqual(['чёрный']);
    expect(found?.volumesMl).toEqual([700]);
    expect(found?.city).toBe('Челябинск');
  });

  test('цвет и бюджет из запроса про ежедневник', () => {
    const found = extractRequestCriteria(
      'нужен ежедневник с обложкой синего цвета по цене не дороже 550руб\\шт',
    );
    expect(found?.colors).toEqual(['синий']);
    expect(found?.maxPrice).toBe(550);
  });

  test('другая формулировка: «до 1 200 ₽», 500 мл, красный', () => {
    const found = extractRequestCriteria('бутылка красная 500 мл до 1 200 ₽');
    expect(found).toEqual({ colors: ['красный'], volumesMl: [500], maxPrice: 1200 });
  });

  test('не критерии: серия, белок, «до 5 дней», «в срок»', () => {
    const text = 'серия блокнотов, белок, готово до 5 дней, в срок';
    expect(extractRequestCriteria(text)).toBeUndefined();
  });
});

describe('сверка строки с критериями', () => {
  const criteria = { colors: ['чёрный'], volumesMl: [700], maxPrice: 900 };
  const row = (productName: string, price = 500) => ({ productName, price, currency: 'RUB' });

  test('цвет и объём совпали - подтверждено', () => {
    expect(rowCriteriaVerdict(criteria, row('Термокружка 0,7 л, черный')).fit).toBe('confirmed');
  });
  test('другой цвет или объём - конфликт', () => {
    expect(rowCriteriaVerdict(criteria, row('Термокружка 700 мл синий')).fit).toBe('conflict');
    expect(rowCriteriaVerdict(criteria, row('Термокружка 600 мл черный')).fit).toBe('conflict');
  });
  test('признака нет - неизвестно, ниже подтверждённых', () => {
    expect(rowCriteriaVerdict(criteria, row('Термокружка')).fit).toBe('unknown');
  });
  test('дороже бюджета - отметка; в другой валюте бюджет не сравнивается', () => {
    expect(rowCriteriaVerdict(criteria, row('Термокружка', 901)).overBudget).toBe(true);
    expect(
      rowCriteriaVerdict(criteria, { productName: 'x', price: 5000, currency: 'USD' }).overBudget,
    ).toBe(false);
  });
});

/** D5 (19.12): точность находки и бюджет со ступенями тиража. Данные синтетические. */
describe('бюджет со ступенями тиража', () => {
  const criteria = { maxPrice: 500 };
  const tiered = {
    productName: 'Ежедневник',
    price: 620,
    currency: 'RUB',
    tiers: [
      { minQuantity: 10, price: 620 },
      { minQuantity: 100, price: 480 },
    ],
  };

  test('обычная цена выше бюджета, ступень проходит: строка остаётся с условием, не точная', () => {
    const verdict = rowCriteriaVerdict(criteria, tiered);
    expect(verdict.overBudget).toBe(false);
    expect(verdict.fit).toBe('unknown');
    expect(verdict.budgetCondition).toBe('в бюджет от 100 шт');
  });

  test('ступени по сумме заказа: условие называет сумму', () => {
    const verdict = rowCriteriaVerdict(criteria, {
      ...tiered,
      tierBasis: 'order_sum',
      tiers: [{ minQuantity: 65000, price: 480 }],
    });
    expect(verdict.budgetCondition).toBe('в бюджет от заказа на 65000 ₽');
  });

  test('обратный случай: обычная цена в бюджете - подтверждено, условия нет', () => {
    const verdict = rowCriteriaVerdict(criteria, { ...tiered, price: 450, tiers: undefined });
    expect(verdict).toEqual({ fit: 'confirmed', overBudget: false });
  });

  test('дороже бюджета даже по низшей ступени - не берётся', () => {
    const verdict = rowCriteriaVerdict(criteria, {
      ...tiered,
      tiers: [{ minQuantity: 100, price: 600 }],
    });
    expect(verdict.overBudget).toBe(true);
  });
});

describe('точность находки по критериям', () => {
  const criteria = { colors: ['чёрный'], volumesMl: [700], maxPrice: 900, city: 'Челябинск' };
  const sample = (offer: string | undefined, extra: Partial<AccuracySample> = {}) => ({
    offer,
    amount: 500,
    currency: 'RUB',
    inexact: false,
    qualified: false,
    ...extra,
  });

  test('все признаки подтверждены - точное', () => {
    expect(sampleAccuracy(criteria, sample('Термокружка 0,7 л чёрная')).rank).toBe(0);
  });
  test('неизвестный признак - не точное: цвет не назван, объём не назван', () => {
    expect(sampleAccuracy(criteria, sample('Термокружка 0,7 л')).rank).toBe(1);
    expect(sampleAccuracy(criteria, sample('Термокружка чёрная')).rank).toBe(1);
    expect(sampleAccuracy(criteria, sample(undefined)).rank).toBe(1);
  });
  test('конфликт ниже неизвестного; ближайший объём выше дальнего', () => {
    const near = sampleAccuracy(criteria, sample('Термокружка 600 мл чёрная'));
    const far = sampleAccuracy(criteria, sample('Термокружка 450 мл чёрная'));
    expect(near.rank).toBe(2);
    expect(far.rank).toBe(2);
    expect((near.gap ?? 0) < (far.gap ?? 0)).toBe(true);
    expect(betterAccuracy(far, near)).toBe(near);
  });
  test('похожий товар и цена словами «от» при бюджете - не точное', () => {
    const exactText = 'Термокружка 0,7 л чёрная';
    expect(sampleAccuracy(criteria, sample(exactText, { inexact: true })).rank).toBe(1);
    expect(sampleAccuracy(criteria, sample(exactText, { qualified: true })).rank).toBe(1);
  });
  test('бюджет не в рублях не проверить - не точное; без бюджета валюта не мешает', () => {
    const dollars = sample('Кружка 700 мл чёрная', { currency: 'USD' });
    expect(sampleAccuracy(criteria, dollars).rank).toBe(1);
    const noBudget = { colors: ['чёрный'] };
    expect(sampleAccuracy(noBudget, sample('Кружка чёрная', { currency: 'USD' })).rank).toBe(0);
  });
  test('другая категория: ежедневник синий не дороже 550 - тот же закон', () => {
    const planner = { colors: ['синий'], maxPrice: 550 };
    expect(sampleAccuracy(planner, sample('Ежедневник А5 синий', { amount: 400 })).rank).toBe(0);
    expect(sampleAccuracy(planner, sample('Ежедневник А5 красный', { amount: 400 })).rank).toBe(2);
    expect(sampleAccuracy(planner, sample('Ежедневник А5 синий', { amount: 700 })).rank).toBe(2);
  });
});
