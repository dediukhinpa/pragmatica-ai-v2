import { describe, expect, test } from 'bun:test';

import {
  isContentUrl,
  queryStems,
  rankPagesByWords,
  siteUrl,
  type SiteMapEntry,
} from '../../src/supplier-site-map';

/*
 * Карта сайта и выбор страниц по словам (patch-140, схема v2): транслит запроса, раздел каталога
 * с товаром запроса под цены, служебные адреса не выбираются. Адреса синтетические.
 */

const ORIGIN = 'https://suvenir.test';
const entry = (path: string, title = '', from: SiteMapEntry['from'] = 'home'): SiteMapEntry => ({
  url: `${ORIGIN}${path}`,
  title,
  from,
});

describe('выбор страниц по словам', () => {
  test('слова запроса ищутся и в транслите адреса', () => {
    const stems = queryStems('Кружки с логотипом, 300 шт для базы');
    expect(stems).toContain('кружк');
    expect(stems).toContain('kruzhk');
    expect(stems).toContain('krujk');
    expect(stems).not.toContain('логот');
  });

  test('под цены - раздел каталога с товаром запроса, а не общий каталог', () => {
    const map = [
      entry('/catalog/', 'Каталог'),
      entry('/catalog/ruchki/', 'Ручки'),
      entry('/catalog/posuda/krujki/', '', 'sitemap'),
      entry('/akcii/', 'Акции'),
      entry('/o-kompanii/', 'О компании'),
      entry('/dostavka/', 'Доставка'),
      entry('/cart/', 'Корзина с ценами'),
      entry('/files/price.pdf', 'Прайс'),
    ];
    const picked = rankPagesByWords(map, {
      count: 4,
      sections: ['prices', 'discounts', 'activity', 'risks'],
      stems: queryStems('кружки'),
      exclude: new Set(),
    });
    expect(picked).toEqual([
      `${ORIGIN}/catalog/posuda/krujki/`,
      `${ORIGIN}/akcii/`,
      `${ORIGIN}/o-kompanii/`,
      `${ORIGIN}/dostavka/`,
    ]);
  });

  test('прочитанное не выбирается повторно; без признаков - ничего', () => {
    const map = [entry('/akcii/', 'Акции'), entry('/blog/', 'Блог')];
    const exclude = new Set([`${ORIGIN}/akcii/`]);
    expect(
      rankPagesByWords(map, { count: 3, sections: ['discounts'], stems: [], exclude }),
    ).toEqual([]);
  });

  test('служебные адреса и чужие сайты отсеиваются', () => {
    expect(isContentUrl(`${ORIGIN}/personal/cart/`)).toBe(false);
    expect(isContentUrl(`${ORIGIN}/catalog/?sort=price`)).toBe(false);
    expect(isContentUrl(`${ORIGIN}/catalog/krujki/`)).toBe(true);
    const base = new URL(`${ORIGIN}/`);
    expect(siteUrl('/akcii/#top', base)).toBe(`${ORIGIN}/akcii/`);
    expect(siteUrl('https://www.suvenir.test/a', base)).toBe('https://www.suvenir.test/a');
    expect(siteUrl('https://other.test/a', base)).toBeNull();
    expect(siteUrl('mailto:sales@suvenir.test', base)).toBeNull();
  });
});
