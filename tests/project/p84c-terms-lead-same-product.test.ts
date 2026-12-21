import { describe, expect, test } from 'bun:test';
import { siteTermsParts } from '../../src/agents/order-calc/shortlist-message';
import type { ShortlistEntry } from '../../src/kit/domain/shortlist';

/** .84 Q4b: срок в «Условиях на сайте» - только со страницы того же товара. Синтетика. */

const CHECKED = '2026-01-01T00:00:00Z';
const PRODUCT_URL = 'https://shop.test/item/own';
const OTHER_URL = 'https://shop.test/item/other';

const entry = (leadUrl: string): ShortlistEntry =>
  ({
    supplierId: 's',
    name: 'Магазин',
    sources: ['knowledge'],
    score: 1,
    references: [],
    kinds: ['stock'],
    leadTime: '5 дней',
    webDetails: [
      { kind: 'product', quote: 'Кружка; материал: металл', url: PRODUCT_URL, checkedAt: CHECKED },
      { kind: 'leadTime', quote: 'Срок 30 дней', url: leadUrl, checkedAt: CHECKED },
      { kind: 'delivery', quote: 'Доставка по России', url: OTHER_URL, checkedAt: CHECKED },
    ],
  }) as unknown as ShortlistEntry;

describe('Q4b: срок условий только с того же товара', () => {
  test('срок с другой страницы не показывается, доставка остаётся', () => {
    const text = siteTermsParts(entry(OTHER_URL)).map((part) => part.text).join('\n');
    expect(text).not.toContain('срок:');
    expect(text).toContain('доставка:');
  });

  test('срок со страницы найденного товара показывается', () => {
    const text = siteTermsParts(entry(PRODUCT_URL)).map((part) => part.text).join('\n');
    expect(text).toContain('срок:');
  });
});
