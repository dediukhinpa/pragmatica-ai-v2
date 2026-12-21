import { describe, expect, test } from 'bun:test';
import { rowCriteriaVerdict, sampleAccuracy } from '../../src/request-criteria';

/**
 * Пакет .82, S3 («не дороже 550»): цена «от N» бюджет не подтверждает - итог может быть выше.
 * Нижняя граница выше бюджета - «дороже бюджета».
 */
const BUDGET = { maxPrice: 550 };
const row = (price: number, qualified?: boolean) => ({
  productName: 'Блокнот',
  price,
  currency: 'RUB',
  ...(qualified === undefined ? {} : { qualified }),
});

describe('rowCriteriaVerdict: «от N» и бюджет', () => {
  test('«от 500» при бюджете 550 - не проверить', () => {
    const verdict = rowCriteriaVerdict(BUDGET, row(500, true));
    expect(verdict.fit).toBe('unknown');
    expect(verdict.overBudget).toBe(false);
    expect(verdict.note).toContain('не проверить, цена от 500');
  });

  test('«от 900» при бюджете 550 - дороже бюджета', () => {
    const verdict = rowCriteriaVerdict(BUDGET, row(900, true));
    expect(verdict.overBudget).toBe(true);
  });

  test('«500 ₽/шт» без признака - подтверждено', () => {
    expect(rowCriteriaVerdict(BUDGET, row(500))).toEqual({ fit: 'confirmed', overBudget: false });
    expect(rowCriteriaVerdict(BUDGET, row(500, false)).fit).toBe('confirmed');
  });

  test('бюджета нет - «от» ничего не меняет', () => {
    expect(rowCriteriaVerdict({}, row(500, true)).fit).toBe('confirmed');
  });
});

describe('sampleAccuracy: «от N» при бюджете - неизвестно', () => {
  const sample = (amount: number, qualified: boolean) => ({
    offer: 'Блокнот',
    amount,
    currency: 'RUB',
    inexact: false,
    qualified,
  });
  test('ранги', () => {
    expect(sampleAccuracy(BUDGET, sample(500, true)).rank).toBe(1);
    expect(sampleAccuracy(BUDGET, sample(900, true)).rank).toBe(2);
    expect(sampleAccuracy(BUDGET, sample(500, false)).rank).toBe(0);
  });
});
