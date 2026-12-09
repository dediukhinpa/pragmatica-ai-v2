import { describe, expect, test } from 'bun:test';
import type { MarketPriceSample } from '../../../src/kit/domain/market-price';
import type { ShortlistEntry } from '../../../src/kit/domain/shortlist';
import {
  UNCHECKED_GOODS_TEXT,
  shortlistReasonText,
  withShortlistReasons,
} from '../../../src/kit/domain/shortlist-reason';

const rub = (amount: number, extra: Partial<MarketPriceSample> = {}): MarketPriceSample => ({
  amount,
  currency: 'RUB',
  ...extra,
});

const entry = (extra: Partial<ShortlistEntry> = {}): ShortlistEntry => ({
  supplierId: 's1',
  name: 'Поставщик',
  sources: ['knowledge'],
  score: 1,
  references: [],
  contacts: 'Иванов, +7 900 000-00-00',
  ...extra,
});

describe('«Почему в списке»: критерий считает код', () => {
  test('несколько позиций: тот же и похожий по числу позиций', () => {
    const prices = [
      rub(10, { item: 'A' }),
      rub(20, { item: 'B' }),
      rub(30, { item: 'C' }),
      rub(40, { item: 'D', similar: true }),
    ];
    const text = shortlistReasonText(entry({ prices }), false);
    expect(text).toBe('тот же товар по 3 позициям, похожий — по 1 позиции; нет данных: срок, сайт');
  });

  test('только приблизительные цены: «только похожий товар»', () => {
    const text = shortlistReasonText(
      entry({ prices: [rub(10, { item: 'A', approximate: true })] }),
      true,
    );
    expect(text).toBe('только похожий товар; нет данных: срок, сайт');
  });

  test('со средней не сравнивает ни цены базы, ни сайта, ни канала', () => {
    for (const extra of [
      { prices: [rub(100, { item: 'A' }), rub(300, { item: 'B' })] },
      { sources: ['web' as const], webPrices: [rub(100, { item: 'A' })] },
      { prices: [rub(100, { item: 'A', fromTelegram: true })] },
    ]) {
      expect(shortlistReasonText(entry(extra), true)).not.toMatch(/средн|дешевле|дороже/iu);
    }
  });

  test('цен нет: где найден; про контакты не пишет (решение владельца 28.10)', () => {
    const base = shortlistReasonText(entry({ contacts: undefined }), true);
    expect(base).toBe('найден в базе по товару заявки, цен в прайсах нет; нет данных: срок, сайт');
    const web = shortlistReasonText(entry({ sources: ['web'], contacts: undefined }), true);
    expect(web).toBe(
      'найден поиском по товару заявки, цен на странице нет (ИЗ ИНТЕРНЕТА)' +
        '; нет данных: срок, сайт',
    );
    const channel = shortlistReasonText(entry({ sources: ['telegram'] }), true);
    expect(channel).toBe(
      'найден в канале по товару заявки, цен нет (из Telegram-канала)' +
        '; нет данных: срок, сайт',
    );
  });

  test('названный сотрудником без цен: поиск по товару ему не приписывается', () => {
    for (const sources of [['knowledge' as const], ['knowledge' as const, 'web' as const]]) {
      const named = entry({ sources, namedByManager: true });
      expect(shortlistReasonText(named, true)).toBe(
        'добавлен по вашему указанию, цен по заявке нет; нет данных: срок, сайт',
      );
    }
    // С ценами причина прежняя: совпадение по товару есть.
    const priced = entry({ prices: [rub(10, { item: 'A' })], namedByManager: true });
    expect(shortlistReasonText(priced, true)).toStartWith('тот же товар, что в заявке');
  });

  test('совпадение по ценам одного внешнего источника помечено, вместе с базой - нет', () => {
    const page = { webPrices: [rub(100, { item: 'A' })] };
    expect(shortlistReasonText(entry({ sources: ['web'], ...page }), true)).toStartWith(
      'тот же товар, что в заявке (ИЗ ИНТЕРНЕТА)',
    );
    const channel = [rub(100, { item: 'A', fromTelegram: true })];
    expect(shortlistReasonText(entry({ prices: channel }), true)).toStartWith(
      'тот же товар, что в заявке (из Telegram-канала)',
    );
    expect(
      shortlistReasonText(entry({ prices: [rub(90, { item: 'A' })], ...page }), true),
    ).toStartWith('тот же товар, что в заявке; ');
  });

  test('по видам: что подошло и чего нет; вида нет - о нём не пишет', () => {
    const text = shortlistReasonText(
      entry({
        kinds: ['stock', 'contract', 'branding'],
        articles: [rub(10, { sku: 'K-1' }), rub(20, { sku: 'K-2' })],
        offerings: [{ kind: 'contract', name: 'Кружки' }],
        leadTime: '3 дня',
        website: 'shop.example',
      }),
      true,
    );
    expect(text).toContain('подходящих артикулов: 2');
    expect(text).toContain('есть контрактная продукция по запросу');
    expect(text).toContain('нужной технологии нанесения в карточке нет');
    expect(text).toContain('есть срок, сайт');
    expect(text).not.toContain('нет данных');
    const missing = shortlistReasonText(
      entry({ kinds: ['branding', 'stock'], technologyMissing: true }),
      true,
    );
    expect(missing).toContain('технология нанесения в заявке не названа');
    expect(missing).toContain('подходящих артикулов в прайсе не найдено');
    expect(shortlistReasonText(entry({ kinds: [] }), true)).not.toMatch(/артикул|нанесени|вид/u);
  });

  test('внутренних оценок нет: рейтинг и его обоснование в причину не идут', () => {
    const text = shortlistReasonText(
      entry({ rating: 5, ratingRationale: 'надёжный', rankReason: 'лучший', kinds: ['stock'] }),
      true,
    );
    expect(text).not.toMatch(/надёжн|лучш|рейтинг|оценк/iu);
  });

  test('не открывшийся сайт сайтом не считается', () => {
    const siteCheck = {
      url: 'https://shop.example',
      status: 'broken' as const,
      origin: 'card' as const,
      checkedAt: '2026-12-01T00:00:00.000Z',
    };
    expect(shortlistReasonText(entry({ website: 'shop.example', siteCheck }), true)).toContain(
      'нет данных: срок, сайт',
    );
  });

  test('withShortlistReasons: причина у каждой строки, число позиций - из заявки', () => {
    const rows = withShortlistReasons(
      [entry({ prices: [rub(10, { item: 'A' })] }), entry({ supplierId: 's2' })],
      2,
    );
    expect(rows[0]?.reason?.startsWith('тот же товар по 1 позиции')).toBe(true);
    expect(rows[1]?.reason).toBe(
      'найден в базе по товару заявки, цен в прайсах нет; нет данных: срок, сайт',
    );
  });
});

describe('поставщик с непроверенными товарами (patch-142)', () => {
  test('строка говорит «товары не проверены» и не говорит «тот же товар»', () => {
    const text = shortlistReasonText(entry({ goodsUnchecked: true }), true);
    expect(text).toContain(UNCHECKED_GOODS_TEXT);
    expect(text).not.toContain('тот же товар');
  });
});
