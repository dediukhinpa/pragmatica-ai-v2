import { describe, expect, test } from 'bun:test';

import { articleText } from '../../src/agents/order-calc/shortlist-message';
import { marketPriceSampleSchema, type MarketPriceSample } from '../../src/kit/domain/market-price';
import type { ShortlistEntry } from '../../src/kit/domain/shortlist';
import {
  createShortlistWebDetails,
  siteStockLine,
  siteStockOf,
} from '../../src/shortlist-web-details';
import { buildDiscoveryWorld, employeeContext } from './supplier-discovery-support';

const AT = '2026-12-14T09:00:00.000Z';
const SITE = 'https://supplier.example';

const article = (over: Partial<MarketPriceSample> = {}): MarketPriceSample => ({
  amount: 100,
  currency: 'RUB',
  sku: 'KR-101',
  ...over,
});

const text = (price: MarketPriceSample): string =>
  articleText(price, '₽', { description: false });

describe('строка остатка на сайте', () => {
  test('число и отметка наличия в разных формулировках', () => {
    expect(siteStockLine('Крепёж М8.\nОстаток: 120 шт.')).toBe('Остаток: 120 шт.');
    expect(siteStockLine('Доступно к заказу 45')).toBe('Доступно к заказу 45');
    expect(siteStockLine('Цена 10 руб.\n300 шт на складе')).toBe('300 шт на складе');
    expect(siteStockLine('Фонарь\nНет в наличии')).toBe('Нет в наличии');
  });

  test('ассортимент, адрес склада и тираж остатком не считаются', () => {
    expect(siteStockLine('В наличии на складе более 1000 наименований')).toBeUndefined();
    expect(siteStockLine('Склад в Москве, ул. Ленина, 5')).toBeUndefined();
    expect(siteStockLine('Минимальный тираж от 100 шт')).toBeUndefined();
    expect(siteStockLine('Всегда в наличии широкий выбор')).toBeUndefined();
  });
});

describe('остаток по карточке артикула', () => {
  const page = { url: `${SITE}/catalog/KR-101`, text: 'Кружка KR-101\nОстаток: 7 шт' };
  const entry = { website: SITE, articles: [article(), article({ sku: 'KR-202' })] };

  test('своя карточка даёт строку, без карточки - «не найден»', () => {
    const found = siteStockOf([page], entry, true, AT);
    expect(found.get(0)).toEqual({ quote: 'Остаток: 7 шт', url: page.url, checkedAt: AT });
    expect(found.get(1)).toBeNull();
  });

  test('непрочитанный сайт и непрочитанная карточка прайса ничего не утверждают', () => {
    expect(siteStockOf([], entry, false, AT).size).toBe(0);
    const linked = { website: SITE, articles: [article({ link: `${SITE}/p/9` })] };
    expect(siteStockOf([], linked, true, AT).size).toBe(0);
  });
});

describe('показ остатка', () => {
  test('прайс с датой остатка или датой прайса, ноль - это ноль', () => {
    expect(text(article({ stockQuantity: 0, stockDate: '2026-03-01' }))).toContain(
      'остаток по прайсу от 01.03.2026: 0;',
    );
    expect(text(article({ stockQuantity: 5, priceDate: '2026-02-10T00:00:00.000Z' }))).toContain(
      'остаток по прайсу от 10.02.2026: 5;',
    );
    expect(text(article())).toContain('остаток: нет данных;');
    expect(text(article())).not.toContain('на сайте');
  });

  test('оба остатка: прайс и сайт с пометкой интернета, либо «не найден»', () => {
    const found = article({
      stockQuantity: 5,
      stockDate: '2026-03-01',
      siteStock: { quote: 'Остаток: 7 шт', url: `${SITE}/p/1`, checkedAt: AT },
    });
    expect(text(found)).toContain(
      'остаток по прайсу от 01.03.2026: 5; на сайте сейчас: «Остаток: 7 шт» (ИЗ ИНТЕРНЕТА: ' +
        'supplier.example, просмотрено 14.12.2026)',
    );
    expect(text(article({ siteStock: null }))).toContain('на сайте остаток не найден');
    expect(marketPriceSampleSchema.parse(found)).toMatchObject({ siteStock: found.siteStock });
  });
});

describe('проверка остатка в ходе', () => {
  const row: ShortlistEntry = {
    supplierId: 'alpha',
    name: 'ООО «Альфа»',
    sources: ['knowledge'],
    score: 1,
    references: [],
    leadTime: '5 дней',
    kinds: ['stock'],
    website: 'alpha.test',
    articles: [article({ stockQuantity: 5, description: 'Белая', link: undefined })],
  };
  const check = async (body: string) => {
    const url = 'https://alpha.test/catalog/KR-101';
    const world = await buildDiscoveryWorld({
      hitsBySearch: [],
      pages: { 'alpha.test': [{ url, title: 'Кружка', text: body }] },
    });
    const details = createShortlistWebDetails(world.deps, {});
    const [result] = await details.add(employeeContext(), [row], {
      products: ['Кружка керамическая'],
      technology: '',
    });
    return { sample: result?.articles?.[0], calls: world.reader.calls.length };
  };
  const page =
    'Кружка керамическая KR-101. Прочная посуда для офиса и дома, цвет белый, объём 300 мл. ' +
    'Производим и поставляем со своего склада, работаем с юридическими лицами.';

  test('сайт читается и тогда, когда остаток в прайсе есть; остаток прайса цел', async () => {
    const { sample, calls } = await check(`${page}\nОстаток: 42 шт`);
    expect(calls).toBeGreaterThan(0);
    expect(sample?.stockQuantity).toBe(5);
    expect(sample?.siteStock?.quote).toBe('Остаток: 42 шт');
  });

  test('на карточке остатка нет - так и сказано', async () => {
    const { sample } = await check(page);
    expect(sample?.siteStock).toBeNull();
  });
});
