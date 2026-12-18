import { describe, expect, test } from 'bun:test';
import { extractCatalogPhotos } from '../../src/agents/site-export/extract-catalog-photos';
import { createSitePhotoFetcher } from '../../src/site-photo';
import { buildTemplateWorld } from '../agents/site-template-support';

/**
 * Жалоба 5 (site/2508): проверено не всё - по «Продолжить» бот берёт ОСТАВШИЕСЯ позиции (с
 * артикулом и названием, без повторов найденных) и присылает новый архив. Синтетический сайт.
 */

const SITE = 'https://shop.example';
const SIDE = 200;
const TOTAL = 8;
/** Предел страниц за один вызов: меньше числа позиций. */
const PORTION_PAGES = 3;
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
const words = ['альфа', 'бета', 'гамма', 'дельта', 'сигма', 'омега', 'тау', 'лямбда'];
const slugs = ['alfa', 'beta', 'gamma', 'delta', 'sigma', 'omega', 'tau', 'lyambda'];
const items = words.slice(0, TOTAL).map((word, i) => ({
  sku: `AB-${100 + i}`,
  name: `Чайная пара ${word}`,
}));

function buildPages(): Record<string, Page> {
  const pages: Record<string, Page> = {
    [`${SITE}/robots.txt`]: { type: 'text/plain', body: 'User-agent: *\nDisallow: /app/\n' },
  };
  const locs = items.map((item, i) => `${SITE}/catalog/para-${slugs[i]}-${item.sku}`);
  pages[`${SITE}/sitemap.xml`] = {
    type: 'application/xml',
    body: `<urlset>${locs.map((u) => `<url><loc>${u}</loc></url>`).join('')}</urlset>`,
  };
  locs.forEach((url, i) => {
    pages[url] = {
      type: 'text/html',
      body:
        `<html><head><meta property="og:image" content="/img/${i}.png"></head><body>` +
        `<h1>${items[i]?.name}</h1><p>Артикул: ${items[i]?.sku}</p></body></html>`,
    };
    pages[`${SITE}/img/${i}.png`] = { type: 'image/png', body: png() };
  });
  return pages;
}

async function setup() {
  const pages = buildPages();
  let clock = 0;
  const world = await buildTemplateWorld();
  world.deps.sitePhotos = () =>
    createSitePhotoFetcher({
      fetchFn: (async (url: string) => {
        const page = pages[url];
        if (page === undefined) return new Response('нет', { status: 404 });
        const body = typeof page.body === 'string' ? page.body : page.body.slice();
        return new Response(body, { status: 200, headers: { 'content-type': page.type } });
      }) as unknown as typeof fetch,
      maxPages: PORTION_PAGES,
      resolve: async () => ['93.184.216.34'],
      sleep: async (ms) => {
        clock += ms;
      },
      now: () => clock,
    });
  world.setChatFile('Прайс.csv', new TextEncoder().encode('a,b\n1,2'));
  let turn = 0;
  // Каждое «Продолжить» - новая реплика сотрудника, то есть новый ход (ключ отправки другой).
  const call = (list: Array<{ sku?: string | undefined; name?: string | undefined }>) => {
    turn += 1;
    return extractCatalogPhotos.execute(
      { items: list, siteUrl: `${SITE}/` },
      world.deps,
      { ...world.ctx, turnNumber: turn },
    );
  };
  const zips = () =>
    world.deps.chat.outbox.flatMap((r) => ('file' in r ? [r.file] : [])).filter((f) =>
      f.name.endsWith('.zip'),
    );
  return { call, zips };
}

describe('«Продолжить» берёт остаток', () => {
  test('остаток приходит целиком (артикул и название), второй вызов дособирает', async () => {
    const { call, zips } = await setup();
    const first = await call(items);
    const done = first.found.map((entry) => entry.sku);
    expect(done.length).toBeGreaterThan(0);
    expect(done.length).toBeLessThan(TOTAL);
    expect(first.remainingItems?.length).toBe(TOTAL - done.length);
    expect(first.remainingItems?.every((item) => item.sku && item.name)).toBe(true);
    expect(zips()).toHaveLength(1);
    const second = await call(first.remainingItems ?? []);
    const next = second.found.map((entry) => entry.sku);
    expect(next.length).toBeGreaterThan(0);
    expect(next.filter((sku) => done.includes(sku))).toEqual([]);
    // Артикулом и названием вместе: страница находится, а не «название не подходит».
    const reached = second.notFound.filter((e) => !(second.remaining ?? []).includes(e.sku));
    expect(reached).toEqual([]);
    expect(zips().length).toBeGreaterThanOrEqual(2);
  });

  test('сколько проходов ни понадобилось, все позиции получают фото ровно один раз', async () => {
    const { call } = await setup();
    const got: string[] = [];
    let list: Array<{ sku?: string | undefined; name?: string | undefined }> = items;
    for (let pass = 0; pass < TOTAL && list.length > 0; pass += 1) {
      const out = await call(list);
      got.push(...out.found.map((entry) => entry.sku));
      list = out.remainingItems ?? [];
    }
    expect([...got].sort()).toEqual(items.map((item) => item.sku).sort());
  });
});
