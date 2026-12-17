import { describe, expect, test } from 'bun:test';
import { extractCatalogPhotos } from '../../src/agents/site-export/extract-catalog-photos';
import { createSitePhotoFetcher } from '../../src/site-photo';
import { buildTemplateWorld } from '../agents/site-template-support';

/**
 * Скорость живого поиска фото на сайте: порядок позиций (сначала с артикулом в адресах карты),
 * страница не качается второй раз, кэш страниц на сессию. Сайт синтетический, сети нет.
 */

const SITE = 'https://shop.example';
const PNG = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0,
  200, 0, 0, 0, 200, 0, 0, 0, 0,
]);
const TWO_PAGES = 2;
type Page = { type: string; body: string | Uint8Array };

function card(title: string, article: string | undefined, image: string): string {
  const art = article === undefined ? '' : `<p>Артикул: ${article}</p>`;
  return `<html><head><meta property="og:image" content="${image}"></head>` +
    `<body><h1>${title}</h1>${art}</body></html>`;
}

function makeSite(): Record<string, Page> {
  const pages: Record<string, Page> = {
    [`${SITE}/robots.txt`]: { type: 'text/plain', body: `Sitemap: ${SITE}/sitemap.xml\n` },
    [`${SITE}/sitemap.xml`]: {
      type: 'application/xml',
      body:
        '<urlset>' +
        `<url><loc>${SITE}/catalog/ruchka-alfa</loc></url>` +
        `<url><loc>${SITE}/catalog/ruchka-beta</loc></url>` +
        `<url><loc>${SITE}/catalog/kv-100-mug</loc></url>` +
        `<url><loc>${SITE}/catalog/kv-200-mug</loc></url>` +
        `<url><loc>${SITE}/catalog/kv-300-mug</loc></url>` +
        '</urlset>',
    },
    [`${SITE}/catalog/ruchka-alfa`]: {
      type: 'text/html',
      body: card('Ручка альфа', undefined, '/i/a.png'),
    },
    [`${SITE}/catalog/ruchka-beta`]: {
      type: 'text/html',
      body: card('Ручка бета', undefined, '/i/b.png'),
    },
    [`${SITE}/catalog/kv-100-mug`]: {
      type: 'text/html',
      body: card('Кружка зелёная', 'KV-100', '/i/1.png'),
    },
    [`${SITE}/catalog/kv-200-mug`]: {
      type: 'text/html',
      body: card('Кружка синяя', 'KV-200', '/i/2.png'),
    },
    // Артикул в адресе совпал, а страница о другом товаре: фото брать нельзя.
    [`${SITE}/catalog/kv-300-mug`]: {
      type: 'text/html',
      body: card('Лопата штыковая', 'KV-300', '/i/3.png'),
    },
  };
  for (const id of ['a', 'b', '1', '2', '3']) {
    pages[`${SITE}/i/${id}.png`] = { type: 'image/png', body: PNG };
  }
  return pages;
}

function makeFetcher(log: string[], maxPages?: number) {
  const pages = makeSite();
  let clock = 0;
  return createSitePhotoFetcher({
    fetchFn: (async (url: string) => {
      log.push(url);
      const page = pages[url];
      if (page === undefined) return new Response('нет', { status: 404 });
      const body = typeof page.body === 'string' ? page.body : page.body.slice();
      return new Response(body, { status: 200, headers: { 'content-type': page.type } });
    }) as unknown as typeof fetch,
    ...(maxPages === undefined ? {} : { maxPages }),
    resolve: async () => ['93.184.216.34'],
    sleep: async (ms) => {
      clock += ms;
    },
    now: () => clock,
  });
}

async function run(items: Array<{ sku?: string; name?: string }>, maxPages?: number) {
  const log: string[] = [];
  const world = await buildTemplateWorld();
  world.deps.sitePhotos = () => makeFetcher(log, maxPages);
  world.setChatFile('Прайс.csv', new TextEncoder().encode('a,b\n1,2'));
  const out = await extractCatalogPhotos.execute(
    { items, siteUrl: `${SITE}/` },
    world.deps,
    world.ctx,
  );
  return { out, log };
}

describe('скорость поиска фото на сайте (жалоба 73)', () => {
  test('найденная страница не скачивается второй раз', async () => {
    const { out, log } = await run([{ sku: 'KV-100', name: 'Кружка зелёная' }]);
    expect(out.found.map((entry) => entry.sku)).toEqual(['KV-100']);
    expect(log.filter((url) => url === `${SITE}/catalog/kv-100-mug`).length).toBe(1);
  });

  test('кэш страниц общий на сессию: повторный поиск не ходит на сайт', async () => {
    const log: string[] = [];
    const fetcher = makeFetcher(log);
    const input = { siteUrl: `${SITE}/`, sku: 'KV-200', name: 'Кружка синяя' };
    const first = await fetcher.findPage(input);
    const after = log.length;
    const second = await fetcher.findPage(input);
    expect(first).toEqual(second);
    expect(log.length).toBe(after);
    expect(fetcher.pages).toBe(1);
    const photo = await fetcher.fetch({
      pageUrl: `${SITE}/catalog/kv-200-mug`,
      confirmedByLink: true,
    });
    expect(photo.status).toBe('ok');
    expect(fetcher.pages).toBe(1);
  });

  test('сначала позиции с артикулом в карте сайта, остальные после них', async () => {
    const log: string[] = [];
    const fetcher = makeFetcher(log);
    const items = [
      { name: 'Ручка альфа' },
      { sku: 'KV-100' },
      { sku: 'NO-SUCH' },
      { sku: 'KV-200' },
    ];
    expect(await fetcher.mappedBySku?.(`${SITE}/`, items)).toEqual([1, 3]);
    // Предел в две страницы: позиции с артикулом успевают первыми, хотя в прайсе стоят позже.
    const got = await run(
      [
        { name: 'Ручка альфа' },
        { name: 'Ручка бета' },
        { sku: 'KV-100', name: 'Кружка зелёная' },
        { sku: 'KV-200', name: 'Кружка синяя' },
      ],
      TWO_PAGES,
    );
    expect(got.out.found.map((entry) => entry.sku)).toEqual(['KV-100', 'KV-200']);
    expect(got.out.remaining?.length).toBe(TWO_PAGES);
  });

  test('чужих фото нет: артикул в адресе при другой странице - отказ', async () => {
    const { out } = await run([
      { sku: 'KV-300', name: 'Кружка зелёная' },
      { sku: 'KV-100', name: 'Лопата' },
    ]);
    expect(out.found).toEqual([]);
    expect(out.photosCount).toBe(0);
  });
});
