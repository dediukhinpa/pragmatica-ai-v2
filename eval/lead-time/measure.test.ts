import { describe, expect, test } from 'bun:test';
import { MemoryWebPageReader } from '@business-ai/adapters';
import { measureSite, sampleHost, summarize, type SiteOutcome } from './measure';

/** Замер срока (177): разбор выборки и сводка. Сайты выдуманные, в интернет тест не ходит. */

describe('замер срока', () => {
  test('хост из строки выборки', () => {
    expect(sampleHost('https://www.shop.test/catalog/')).toBe('www.shop.test');
    expect(sampleHost('shop.test')).toBe('shop.test');
    expect(sampleHost('# комментарий')).toBe('');
    expect(sampleHost('не адрес')).toBe('');
  });

  test('сайт читается тем же кодом, что бой; сводка считает исходы', async () => {
    const reader = new MemoryWebPageReader({}, {
      'https://shop.test/': {
        url: 'https://shop.test/',
        text: 'Отгрузка 2 дня',
        html: '<p>Отгрузка 2 дня</p>',
      },
    });
    const found = await measureSite(reader, 'shop.test', 1_000);
    expect(found.found.map((item) => item.quote)).toEqual(['Отгрузка 2 дня']);
    const gone: SiteOutcome = { host: 'x.test', status: 'broken', pages: 0, ms: 0, found: [] };
    expect(summarize([found, gone])).toMatchObject({ sites: 2, withNumber: 1, broken: 1 });
  });
});
