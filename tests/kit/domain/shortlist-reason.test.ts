import { describe, expect, test } from 'bun:test';
import type { MarketPriceSample } from '../../../src/kit/domain/market-price';
import type { ShortlistEntry } from '../../../src/kit/domain/shortlist';
import {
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
    expect(text).toBe('тот же товар по 3 позициям, похожий — по 1 позиции');
  });

  test('только приблизительные цены: «только похожий товар»', () => {
    const text = shortlistReasonText(
      entry({ prices: [rub(10, { item: 'A', approximate: true })] }),
      true,
    );
    expect(text).toBe('только похожий товар');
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
    expect(base).toBe('найден в базе по товару заявки, цен в прайсах нет');
    const web = shortlistReasonText(entry({ sources: ['web'], contacts: undefined }), true);
    expect(web).toBe('найден поиском по товару заявки, цен на странице нет (ИЗ ИНТЕРНЕТА)');
    const channel = shortlistReasonText(entry({ sources: ['telegram'] }), true);
    expect(channel).toBe('найден в канале по товару заявки, цен нет (из Telegram-канала)');
  });

  test('withShortlistReasons: причина у каждой строки, число позиций - из заявки', () => {
    const rows = withShortlistReasons(
      [entry({ prices: [rub(10, { item: 'A' })] }), entry({ supplierId: 's2' })],
      2,
    );
    expect(rows[0]?.reason?.startsWith('тот же товар по 1 позиции')).toBe(true);
    expect(rows[1]?.reason).toBe('найден в базе по товару заявки, цен в прайсах нет');
  });
});
