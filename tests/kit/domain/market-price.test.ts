import { describe, expect, test } from 'bun:test';
import {
  dropPriceOutliers,
  formatPrice,
  formatPriceAmount,
  type MarketPriceSample,
} from '../../../src/kit/domain/market-price';

const rub = (amount: number, extra: Partial<MarketPriceSample> = {}): MarketPriceSample => ({
  amount,
  currency: 'RUB',
  ...extra,
});

describe('dropPriceOutliers: группа цен', () => {
  test('упаковка из N штук сравнивается за штуку, банки одной фасовки - одной группой', () => {
    const pack = rub(1600, { item: 'мёд', unit: 'упаковка 16 шт' });
    const pieces = [90, 110, 5000].map((amount) => rub(amount, { item: 'мёд', unit: 'шт' }));
    expect(dropPriceOutliers([pack, ...pieces])).toEqual([pack, ...pieces.slice(0, 2)]);
    const jars = [
      rub(600, { item: 'мёд', unit: '250 г' }),
      rub(650, { item: 'мёд', unit: 'банка 250 г' }),
      rub(9, { item: 'мёд', unit: 'банка 250 г' }),
    ];
    expect(dropPriceOutliers(jars)).toEqual(jars.slice(0, 2));
  });

  test('разные позиции, валюты и единицы не смешиваются', () => {
    const prices = [
      rub(10, { item: 'Болт' }),
      rub(11, { item: 'Болт' }),
      rub(1000, { item: 'Гайка' }),
      { amount: 1000, currency: 'USD', item: 'Болт' },
      rub(1000, { item: 'Болт', unit: 'кг' }),
    ];
    expect(dropPriceOutliers(prices)).toEqual(prices);
  });
});

describe('форматирование цены', () => {
  test('тысячи пробелом, запятая, копейки только если есть', () => {
    expect(formatPriceAmount(1250)).toBe('1 250');
    expect(formatPriceAmount(1234567.5)).toBe('1 234 567,50');
    expect(formatPriceAmount(0.5)).toBe('0,50');
    expect(formatPrice({ amount: 12, currency: 'RUB', unit: 'шт' })).toBe('12 RUB/шт');
  });
});
