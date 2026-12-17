import { describe, expect, test } from 'bun:test';
import { DomainError } from '@business-ai/core';
import { codeOf } from '../../src/agents/order-calc/web-enrichment';
import { sameMaterialDetails } from '../../src/shortlist-web-details';
import type { WebDetail } from '../../src/kit/domain/shortlist-web-details';

/** Срочная правка 68: живой тест .66. Названия и тексты синтетические. */

const detail = (kind: WebDetail['kind'], quote: string): WebDetail => ({
  kind,
  quote,
  url: 'https://shop.example.test/p/1',
  checkedAt: '2026-12-17T10:00:00.000Z',
});

describe('код сбоя чтения сайтов в журнале', () => {
  test('доменная ошибка даёт свой код, а не имя класса', () => {
    expect(codeOf(new DomainError('conflict', 'нет связи'))).toBe('conflict');
    expect(codeOf(new Error('x'))).toBe('Error');
    expect(codeOf('строка')).toBe('unexpected');
  });
});

describe('цитаты с сайта сверяются по материалу позиции', () => {
  const products = ['кружки керамические'];

  test('цитата про пластиковые кружки к керамическим не идёт', () => {
    const kept = sameMaterialDetails(
      [
        detail('product', 'Кружка пластиковая 300 мл, цвет белый'),
        detail('product', 'Кружка керамическая 300 мл'),
        detail('stock', 'Кружка с логотипом в наличии'),
      ],
      products,
    );
    expect(kept.map((item) => item.quote)).toEqual([
      'Кружка керамическая 300 мл',
      'Кружка с логотипом в наличии',
    ]);
  });

  test('несколько материалов в цитате, позиция без материала, условия заказа - остаются', () => {
    const mixed = detail('product', 'Кружки керамические и пластиковые');
    expect(sameMaterialDetails([mixed], products)).toHaveLength(1);
    const plastic = detail('product', 'Кружка пластиковая');
    expect(sameMaterialDetails([plastic], ['кружки'])).toHaveLength(1);
    expect(sameMaterialDetails([plastic], [])).toHaveLength(1);
    const terms = detail('delivery', 'Доставка пластиковых кружек за 3 дня');
    expect(sameMaterialDetails([terms], products)).toHaveLength(1);
  });
});
