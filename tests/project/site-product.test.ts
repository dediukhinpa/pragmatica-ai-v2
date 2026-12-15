import { describe, expect, test } from 'bun:test';
import { MemoryWebPageReader } from '@business-ai/adapters';
import type { WebPage } from '@business-ai/core';
import { foundOnSites, leadTimeText } from '../../src/agents/order-calc/shortlist-message';
import type { ShortlistEntry } from '../../src/kit/domain/shortlist';
import { createShortlistWebDetails } from '../../src/shortlist-web-details';
import { ProductSite, productOfPage, productSummary, termsFound } from '../../src/site-product';
import { buildDiscoveryWorld, employeeContext } from './supplier-discovery-support';

/**
 * Карточка товара на сайте поставщика, найденная в момент запроса: карта товаров объявлена
 * только в robots.txt, каталог рисуется скриптом. Разметка выдуманная, в интернет тесты не
 * ходят.
 */

const HOST = 'shop.test';
const CARD = 'https://shop.test/nalichie/tproduct/1-2-mini-vaza-iz-smoly';
const XML_HEAD = '<?xml version="1.0"?>';

const urlset = (...urls: string[]): string =>
  `${XML_HEAD}<urlset>${urls.map((url) => `<url><loc>${url}</loc></url>`).join('')}</urlset>`;

function card(title: string, material: string, price: string): string {
  return (
    `<html><head><meta property="og:title" content="${title}">` +
    `<meta itemprop="price" content="${price}">` +
    '<meta itemprop="priceCurrency" content="RUB"></head><body>' +
    `<p>Материал:</p><p>${material}</p><p>Срок изготовления:</p><p>7-30 календарных дней</p>` +
    '<a>В корзину</a></body></html>'
  );
}

const text = (html: string): string => html.replace(/<[^>]+>/gu, ' ').replace(/\s+/gu, ' ');
const page = (url: string, html: string): WebPage => ({ url, text: text(html), html });

/** Страницы сайта: robots.txt объявляет вторую карту, товары только в ней. */
function pages(robots = ''): Record<string, WebPage> {
  const bodies: Record<string, string> = {
    'https://shop.test/robots.txt':
      `User-agent: *\n${robots}\nSitemap: https://shop.test/sitemap.xml\n` +
      'Sitemap: https://shop.test/sitemap-store.xml',
    'https://shop.test/sitemap.xml': urlset('https://shop.test/', 'https://shop.test/about'),
    'https://shop.test/sitemap-store.xml': urlset(
      'https://shop.test/decor/tproduct/3-4-podsvechnik',
      CARD,
    ),
    [CARD]: card('Мини ваза из эпоксидной смолы', 'Эпоксидная смола', '4725.00'),
    'https://shop.test/': `<html><body><p>${'Мастерская подарков. '.repeat(40)}</p></body></html>`,
  };
  return Object.fromEntries(Object.entries(bodies).map(([url, html]) => [url, page(url, html)]));
}

function site(
  urls: Record<string, WebPage>,
  search?: (query: string, domain: string) => Promise<readonly string[]>,
  withMaps = true,
): ProductSite {
  const reader = new MemoryWebPageReader({}, urls);
  return new ProductSite({
    host: { webPageReader: reader },
    ...(withMaps ? { sitemapReader: reader } : {}),
    ...(search === undefined ? {} : { search }),
    context: employeeContext(),
    siteHost: HOST,
  });
}

describe('карточка товара', () => {
  test('карта из robots.txt: ссылка, цена, срок, наличие и другой материал', async () => {
    const found = await site(pages()).product('Ваза фарфоровая', '');
    expect(found?.url).toBe(CARD);
    expect(found?.lead?.quote).toContain('7-30 календарных дней');
    expect(found === undefined ? '' : productSummary(found)).toBe(
      'Мини ваза из эпоксидной смолы; другой материал: Эпоксидная смола (в запросе фарфор); ' +
        '4725 ₽; в разделе «В наличии», количество не указано',
    );
  });

  test('запрет robots.txt соблюдается', async () => {
    const shop = site(pages('Disallow: /nalichie/'));
    expect(await shop.product('Ваза фарфоровая', '')).toBeUndefined();
  });

  test('в картах и на главной пусто - поиск по домену, кандидат читается', async () => {
    const asked: string[] = [];
    const shop = site(
      pages(),
      async (query, domain) => {
        asked.push(`${domain} ${query}`);
        return ['https://other.test/vaza', CARD];
      },
      false,
    );
    expect((await shop.product('Ваза фарфоровая', ''))?.url).toBe(CARD);
    expect(asked).toEqual(['shop.test Ваза фарфоровая']);
    expect(shop.searches).toBe(1);
  });

  test('список товаров и страница без товара карточкой не служат', () => {
    const price = (_: unknown, i: number): string => `<meta itemprop="price" content="${i}0">`;
    const prices = Array.from({ length: 9 }, price);
    const list = `<h1>Вазы</h1>${prices.join('')}<a>В корзину</a>`;
    expect(productOfPage(page(CARD, list), ['ваз'], [])).toBeUndefined();
    expect(productOfPage(page(CARD, '<h1>О вазах</h1>'), ['ваз'], [])).toBeUndefined();
  });

  test('доставка и оплата берутся дословно с адресом', () => {
    const url = 'https://shop.test/dostavka';
    const found = termsFound([
      page(url, '<p>Доставка по всей России транспортной компанией.</p>'),
    ]);
    expect(found.terms).toEqual([
      { kind: 'delivery', quote: 'Доставка по всей России транспортной компанией.', url },
    ]);
  });
});

describe('строка шорт-листа', () => {
  test('без цены и ссылки получает товар с сайта и его срок', async () => {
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
      products: ['Ваза фарфоровая'],
      technology: '',
    });
    if (row === undefined) throw new Error('строка пропала');
    expect(leadTimeText(row)).toContain('7-30');
    const shown = foundOnSites(row).join('\n');
    expect(shown).toContain('товар на сайте');
    expect(shown).toContain(CARD);
    expect(shown).toContain('другой материал');
  });
});
