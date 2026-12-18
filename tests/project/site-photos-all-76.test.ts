import { describe, expect, test } from 'bun:test';
import { extractCatalogPhotos } from '../../src/agents/site-export/extract-catalog-photos';
import { WHOLE_BOOK_SESSION, createSitePhotoFetcher } from '../../src/site-photo';
import { buildTemplateWorld } from '../agents/site-template-support';

/**
 * Жалоба 5 (site/2508, .75): прайс 214 позиций, фото с сайта клиента нашлись у 16 из 30
 * проверенных, остальные не успели (сессия 90 с, 40 страниц, 40 фото). Синтетический сайт той же
 * формы: артикул в конце адреса товара, карта сайта на хосте с www, просьба с хостом без www.
 */

const SITE = 'https://shop.example';
const WWW = 'https://www.shop.example';
const SIDE = 200;
const BOOK_ITEMS = 120;
const PNG_HEAD = [
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52,
];

function png(): Uint8Array {
  const out = new Uint8Array(PNG_HEAD.length + 16);
  out.set(PNG_HEAD);
  new DataView(out.buffer).setUint32(PNG_HEAD.length, SIDE);
  new DataView(out.buffer).setUint32(PNG_HEAD.length + 4, SIDE);
  return out;
}

type Page = { type: string; body: string | Uint8Array };
const names = Array.from({ length: BOOK_ITEMS }, (_, i) => `Чайная пара Серия${i}`);
const skus = names.map((_, i) => `104-${1000 + i}`);

function buildSite(host: string): Record<string, Page> {
  const pages: Record<string, Page> = {
    [`${host}/robots.txt`]: {
      type: 'text/plain',
      body: `User-agent: *\nDisallow: /app/\nSitemap: ${WWW}/sitemap.xml\n`,
    },
  };
  const locs: string[] = [];
  names.forEach((name, i) => {
    const url = `${host}/chaynaya-para-seriya${i}-kor24nab-${skus[i]}/`;
    locs.push(`<url><loc>${url}</loc></url>`);
    pages[url] = {
      type: 'text/html',
      body:
        `<html><head><meta property="og:image" content="${host}/img/${i}.png"></head>` +
        `<body><h1>${name}</h1><p>Артикул: ${skus[i]}</p></body></html>`,
    };
    pages[`${host}/img/${i}.png`] = { type: 'image/png', body: png() };
  });
  const body = `<urlset>${locs.join('')}</urlset>`;
  pages[`${host}/sitemap.xml`] = { type: 'application/xml', body };
  return pages;
}

async function run(siteUrl: string, session: object) {
  const pages = buildSite(WWW);
  let clock = 0;
  const world = await buildTemplateWorld();
  world.deps.sitePhotos = () =>
    createSitePhotoFetcher({
      fetchFn: (async (url: string) => {
        const target = url.startsWith(SITE) ? url.replace(SITE, WWW) : url;
        const page = pages[target];
        if (page === undefined) return new Response('нет', { status: 404 });
        const body = typeof page.body === 'string' ? page.body : page.body.slice();
        return new Response(body, { status: 200, headers: { 'content-type': page.type } });
      }) as unknown as typeof fetch,
      ...session,
      resolve: async () => ['93.184.216.34'],
      sleep: async (ms) => {
        clock += ms;
      },
      now: () => clock,
    });
  world.setChatFile('Прайс.csv', new TextEncoder().encode('a,b\n1,2'));
  const out = await extractCatalogPhotos.execute(
    { items: names.map((name, i) => ({ name, sku: skus[i] ?? '' })), siteUrl },
    world.deps,
    world.ctx,
  );
  const zips = world.deps.chat.outbox.flatMap((r) => ('file' in r ? [r.file] : []));
  return { out, zips };
}

describe('фото с сайта на весь прайс за один вызов', () => {
  test('старые пределы (90 с, 40 страниц): часть позиций не успевает', async () => {
    const { out } = await run(`${WWW}/`, {});
    expect(out.found.length).toBeLessThan(BOOK_ITEMS);
    expect(out.remaining?.length ?? 0).toBeGreaterThan(0);
  });

  test('сессия на весь прайс: проверены все позиции, фото больше 40, остатка нет', async () => {
    const { out, zips } = await run(`${WWW}/`, WHOLE_BOOK_SESSION);
    expect(out.found).toHaveLength(BOOK_ITEMS);
    expect(out.notFound).toEqual([]);
    expect(out.remaining).toBeUndefined();
    expect(out.photosCount).toBe(BOOK_ITEMS);
    expect(zips.length).toBeGreaterThan(0);
  });

  test('адрес сайта без www: карта сайта на www читается, фото находятся', async () => {
    const { out } = await run(`${SITE}/`, WHOLE_BOOK_SESSION);
    expect(out.found).toHaveLength(BOOK_ITEMS);
  });
});
