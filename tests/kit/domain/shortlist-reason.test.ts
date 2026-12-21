import { describe, expect, test } from 'bun:test';
import type { MarketPriceSample } from '../../../src/kit/domain/market-price';
import type { ShortlistEntry } from '../../../src/kit/domain/shortlist';
import {
  REASON_VERDICT_UNKNOWN,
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
  // .83: вердикт модели «тот же»; без вердикта строка - «не определено» (E10).
  verdict: { verdict: 'same', source: 'batch', traits: [] },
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
    expect(text).toBe('Есть тот же товар по 3 позициям, похожий — по 1 позиции.');
  });

  test('только приблизительные цены: «только похожий товар»', () => {
    const text = shortlistReasonText(
      entry({ prices: [rub(10, { item: 'A', approximate: true })] }),
      true,
    );
    expect(text).toBe('Есть похожий (не тот же) товар: цена 10 ₽.');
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
    expect(base).toBe('Найден в базе, цены нет - уточните цену.');
    const web = shortlistReasonText(entry({ sources: ['web'], contacts: undefined }), true);
    expect(web).toBe('Найден поиском (ИЗ ИНТЕРНЕТА).');
    const channel = shortlistReasonText(entry({ sources: ['telegram'] }), true);
    expect(channel).toBe('Найден в канале (из Telegram-канала).');
  });

  test('названный сотрудником без цен: поиск по товару ему не приписывается', () => {
    for (const sources of [['knowledge' as const], ['knowledge' as const, 'web' as const]]) {
      const named = entry({ sources, namedByManager: true });
      expect(shortlistReasonText(named, true)).toBe('Добавлен по вашему указанию.');
    }
    // С ценами причина прежняя: совпадение по товару есть.
    const priced = entry({ prices: [rub(10, { item: 'A' })], namedByManager: true });
    expect(shortlistReasonText(priced, true)).toStartWith('Есть тот же товар, что в заявке');
  });

  test('совпадение по ценам одного внешнего источника помечено, вместе с базой - нет', () => {
    const page = { webPrices: [rub(100, { item: 'A' })] };
    expect(shortlistReasonText(entry({ sources: ['web'], ...page }), true)).toBe(
      'Есть тот же товар, что в заявке: цена 100 ₽ (ИЗ ИНТЕРНЕТА).',
    );
    const channel = [rub(100, { item: 'A', fromTelegram: true })];
    expect(shortlistReasonText(entry({ prices: channel }), true)).toBe(
      'Есть тот же товар, что в заявке: цена 100 ₽ (из Telegram-канала).',
    );
    expect(shortlistReasonText(entry({ prices: [rub(90, { item: 'A' })], ...page }), true)).toBe(
      'Есть тот же товар, что в заявке: цена 90 ₽.',
    );
  });

  test('по видам: только то, что есть; чего нет - не упоминается', () => {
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
    expect(text).toBe(
      'Найден в базе, цены нет - уточните цену. Может изготовить под заказ, срок поставки 3 дня.',
    );
    const empty = shortlistReasonText(
      entry({ kinds: ['branding', 'stock'], technologyMissing: true }),
      true,
    );
    expect(empty).toBe('Найден в базе, цены нет - уточните цену.');
  });

  test('внутренних оценок нет: рейтинг и его обоснование в причину не идут', () => {
    const text = shortlistReasonText(
      entry({ rating: 5, ratingRationale: 'надёжный', rankReason: 'лучший', kinds: ['stock'] }),
      true,
    );
    expect(text).not.toMatch(/надёжн|лучш|рейтинг|оценк/iu);
  });

  test('withShortlistReasons: причина у каждой строки, число позиций - из заявки', () => {
    const rows = withShortlistReasons(
      [entry({ prices: [rub(10, { item: 'A' })] }), entry({ supplierId: 's2' })],
      2,
    );
    expect(rows[0]?.reason).toBe('Есть тот же товар по 1 позиции: цена 10 ₽.');
    expect(rows[1]?.reason).toBe('Найден в базе, цены нет - уточните цену.');
  });
});

describe('поставщик без определённого вердикта (.83, E9)', () => {
  test('строка говорит «модель не смогла определить» и не говорит «тот же товар»', () => {
    const text = shortlistReasonText(entry({ verdict: undefined, goodsUnchecked: true }), true);
    expect(text.toLowerCase()).toContain(REASON_VERDICT_UNKNOWN);
    expect(text).not.toContain('тот же товар');
  });
});
