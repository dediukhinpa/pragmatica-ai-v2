import { describe, expect, test } from 'bun:test';
import { extractCatalogPhotos } from '../../src/agents/site-export/extract-catalog-photos';
import { createSitePhotoFetcher } from '../../src/site-photo';
import { buildTemplateWorld } from '../agents/site-template-support';

/**
 * Жалоба 5 (site/1952, 16.12 06:22): «заполни шаблон данными из файла, с сайта возьми фото и
 * оформи фото отдельными файлами» и корень сайта клиента; в чате только прайс, без PDF-каталога
 * и без ссылок на страницы товаров. Сайт синтетический (страницы записаны в тесте), сети нет.
 */

const SITE = 'https://shop.example';
const SIDE = 200;
/** Предел страниц для проверки порций: хватает на часть позиций, не на все. */
const PORTION_PAGES = 4;
const PNG_HEAD = [
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52,
];

/** Минимальный PNG-заголовок заданной стороны: проверка картинки читает только его. */
function png(side: number): Uint8Array {
  const out = new Uint8Array(PNG_HEAD.length + 16);
  out.set(PNG_HEAD);
  new DataView(out.buffer).setUint32(PNG_HEAD.length, side);
  new DataView(out.buffer).setUint32(PNG_HEAD.length + 4, side);
  return out;
}

const PNG_BYTES = png(SIDE);
type Page = { type: string; body: string | Uint8Array };

function card(title: string, article: string | undefined, image: string): string {
  const art = article === undefined ? '' : `<p>Артикул: ${article}</p>`;
  return `<html><head><meta property="og:image" content="${image}"></head>` +
    `<body><h1>${title}</h1>${art}</body></html>`;
}

const PAGES: Record<string, Page> = {
  [`${SITE}/robots.txt`]: {
    type: 'text/plain',
    body: `User-agent: *\nDisallow: /search\nDisallow: /*?q=\nSitemap: ${SITE}/sitemap.xml\n`,
  },
  [`${SITE}/sitemap.xml`]: {
    type: 'application/xml',
    body:
      '<urlset>' +
      `<url><loc>${SITE}/catalog/tp-101-romashka</loc></url>` +
      `<url><loc>${SITE}/catalog/cup-sinyaya</loc></url>` +
      `<url><loc>${SITE}/about</loc></url>` +
      '</urlset>',
  },
  [`${SITE}/catalog/tp-101-romashka`]: {
    type: 'text/html',
    body: card('Чайная пара «Ромашка»', 'TP-101', '/img/romashka.png'),
  },
  [`${SITE}/catalog/cup-sinyaya`]: {
    type: 'text/html',
    body: card('Чашка синяя', undefined, '/img/cup.png'),
  },
  [`${SITE}/about`]: { type: 'text/html', body: '<h1>О компании</h1>' },
  [`${SITE}/img/romashka.png`]: { type: 'image/png', body: PNG_BYTES },
  [`${SITE}/img/cup.png`]: { type: 'image/png', body: PNG_BYTES },
};

async function run(
  items: Array<{ sku?: string; name?: string }>,
  siteUrl: string | undefined,
  maxPages?: number,
  pages: Record<string, Page> = PAGES,
) {
  const log: string[] = [];
  let clock = 0;
  const world = await buildTemplateWorld();
  world.deps.sitePhotos = () =>
    createSitePhotoFetcher({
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
  world.setChatFile('Копия прайс чайные пары.csv', new TextEncoder().encode('a,b\n1,2'));
  const out = await extractCatalogPhotos.execute(
    { items, ...(siteUrl === undefined ? {} : { siteUrl }) },
    world.deps,
    world.ctx,
  );
  const files = world.deps.chat.outbox.flatMap((r) => ('file' in r ? [r.file] : []));
  return { out, files, log };
}

describe('фото с названного сайта без PDF-каталога и без ссылок на страницы', () => {
  const items = [
    { sku: 'TP-101', name: 'Чайная пара «Ромашка»' },
    { name: 'Чашка синяя' },
    { sku: 'TP-10', name: 'Чайная пара «Ромашка»' },
    { sku: 'TP-303', name: 'Чайная пара «Астра»' },
  ];

  test('страницы ищутся по карте сайта, фото берутся только при строгом совпадении', async () => {
    const { out, files, log } = await run(items, `${SITE}/`);
    expect(out.status).toBe('ok');
    expect(out.found.map((entry) => entry.sku)).toEqual(['TP-101', 'Чашка синяя']);
    expect(out.photosCount).toBe(2);
    expect(files.length).toBe(1);
    // Похожий артикул (TP-10 против TP-101) и позиция без страницы не получают чужого фото.
    const missed = out.notFound.map((entry) => entry.sku);
    expect(missed).toContain('TP-10');
    expect(missed).toContain('TP-303');
    expect(out.message).toContain('TP-303');
    // Поиск сайта запрещён robots.txt и не используется: только карта.
    expect(log.some((url) => /search|[?]q=/u.test(url))).toBe(false);
    expect(log).toContain(`${SITE}/sitemap.xml`);
  });

  test('сайт назван, а искать страницы нечем: причина названа, а не молчание', async () => {
    const world = await buildTemplateWorld();
    world.deps.catalogImages = {
      async read() {
        return { text: 'нет артикулов', images: [] };
      },
    };
    world.deps.sitePhotos = () => ({
      async fetch() {
        return { status: 'not_found', reason: 'не должен вызываться' };
      },
    });
    world.setChatFile('Каталог.pdf', new Uint8Array([1]));
    const out = await extractCatalogPhotos.execute(
      { items: [{ sku: 'TP-101', name: 'Чайная пара «Ромашка»' }], siteUrl: `${SITE}/` },
      world.deps,
      world.ctx,
    );
    expect(out.photosCount).toBe(0);
    expect(JSON.stringify(out.notFound)).toContain('страницы товара на сайте не указаны');
  });

  test('прайс больше порции: остаток назван, «продолжай» берёт остальных', async () => {
    const total = 6;
    const words = ['альфа', 'бета', 'гамма', 'дельта', 'сигма', 'омега'];
    const slugs = ['alfa', 'beta', 'gamma', 'delta', 'sigma', 'omega'];
    const names = words.slice(0, total).map((word) => `Ручка ${word}`);
    const pages: Record<string, Page> = { ...PAGES };
    const urls = names.map((_, i) => `${SITE}/catalog/ruchka-${slugs[i]}`);
    pages[`${SITE}/sitemap.xml`] = {
      type: 'application/xml',
      body: `<urlset>${urls.map((u) => `<url><loc>${u}</loc></url>`).join('')}</urlset>`,
    };
    urls.forEach((u, i) => {
      pages[u] = { type: 'text/html', body: card(names[i] ?? '', undefined, `/img/i${i}.png`) };
      pages[`${SITE}/img/i${i}.png`] = { type: 'image/png', body: PNG_BYTES };
    });
    const all = names.map((name) => ({ name }));
    const first = await run(all, `${SITE}/`, PORTION_PAGES, pages);
    const done = first.out.found.map((entry) => entry.sku);
    expect(done.length).toBeGreaterThan(0);
    expect(done.length).toBeLessThan(total);
    expect(first.out.remaining?.length).toBe(total - done.length);
    expect(first.out.message).toContain(`Осталось позиций: ${total - done.length}`);
    const second = await run(
      (first.out.remaining ?? []).map((name) => ({ name })),
      `${SITE}/`,
      undefined,
      pages,
    );
    const next = second.out.found.map((entry) => entry.sku);
    expect(next.filter((name) => done.includes(name))).toEqual([]);
    expect([...done, ...next].sort()).toEqual([...names].sort());
    expect(second.out.remaining).toBeUndefined();
    // Фото только с правильной страницы: у каждой позиции своё имя файла.
    expect(second.out.notFound).toEqual([]);
  });
});
