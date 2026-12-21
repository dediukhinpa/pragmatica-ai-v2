import { describe, expect, test } from 'bun:test';
import { MemoryWebPageReader } from '@business-ai/adapters';
import type { WebPage } from '@business-ai/core';
import { foundOnSites } from '../../src/agents/order-calc/shortlist-message';
import type { ShortlistEntry } from '../../src/kit/domain/shortlist';
import { createShortlistWebDetails } from '../../src/shortlist-web-details';
import { buildDiscoveryWorld, employeeContext } from './supplier-discovery-support';

/** .84 Q4a: цитата сайта не подаётся как цена предложения. Разметка выдуманная. */

const HOST = 'shop.test';
const CARD = 'https://shop.test/catalog/tproduct/1-2-sumka-hlopok';
const SITE_PRICE = '731';
const XML_HEAD = '<?xml version="1.0"?>';

const text = (html: string): string => html.replace(/<[^>]+>/gu, ' ').replace(/\s+/gu, ' ');
const page = (url: string, html: string): WebPage => ({ url, text: text(html), html });

function pages(): Record<string, WebPage> {
  const bodies: Record<string, string> = {
    'https://shop.test/robots.txt': 'User-agent: *\nSitemap: https://shop.test/sitemap.xml',
    'https://shop.test/sitemap.xml':
      `${XML_HEAD}<urlset><url><loc>${CARD}</loc></url></urlset>`,
    [CARD]:
      '<html><head><meta property="og:title" content="Сумка серая">' +
      `<meta itemprop="price" content="${SITE_PRICE}">` +
      '<meta itemprop="priceCurrency" content="RUB"></head><body>' +
      '<p>Материал:</p><p>хлопок</p><a>В корзину</a></body></html>',
    'https://shop.test/': `<html><body><p>${'Мастерская подарков. '.repeat(40)}</p></body></html>`,
  };
  return Object.fromEntries(Object.entries(bodies).map(([url, html]) => [url, page(url, html)]));
}

describe('Q4a: цитата сайта без цены предложения', () => {
  test('карточка без цены: «товар на сайте» не несёт рублей', async () => {
    const world = await buildDiscoveryWorld({ hitsBySearch: [] });
    const urls = pages();
    const reader = new MemoryWebPageReader({ [HOST]: [urls['https://shop.test/']!] }, urls);
    world.deps.webPageReader = reader;
    const details = createShortlistWebDetails(world.deps, { sitemapReader: reader });
    const entry: ShortlistEntry = {
      supplierId: 'shop',
      name: 'ООО «Мастерская»',
      sources: ['knowledge'],
      score: 1,
      references: [],
      kinds: ['stock'],
      website: HOST,
    };
    const [row] = await details.add(employeeContext(), [entry], {
      products: ['Сумка хлопковая'],
      technology: '',
    });
    if (row === undefined) throw new Error('строка пропала');
    const shown = foundOnSites(row).join('\n');
    expect(shown).toContain('товар на сайте');
    expect(shown).not.toContain(SITE_PRICE);
    expect(shown).not.toContain('₽');
    expect(row.prices ?? []).toHaveLength(0);
  });
});
