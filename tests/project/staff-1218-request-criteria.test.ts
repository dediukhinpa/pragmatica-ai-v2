import { describe, expect, test } from 'bun:test';
import { extractRequestCriteria, rowCriteriaVerdict } from '../../src/request-criteria';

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
