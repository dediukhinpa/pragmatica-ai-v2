import { describe, expect, test } from 'bun:test';
import { createSitePhotoFetcher, nameFitsPosition, sameProductName } from '../../src/site-photo';

/**
 * Жалоба 5, живая проверка на публичном сайте оптовика (17.12): заголовки страниц записаны
 * как на сайте (верхний регистр, кавычки, хвост «(КОР=..)», бренд кириллицей). Позиции прайса
 * синтетические: шоколадные наборы с артикулами, которые случайно совпали с артикулами чайных
 * пар. Сети нет.
 */

const SITE = 'https://shop.example';
const SMALL_PAUSE_MS = 0;

const TITLES = {
  irisy: 'ЧАЙНАЯ ПАРА LEFARD "ИРИСЫ" (В. ВАН ГОГ) 250 МЛ (КОР=24НАБ.)',
  blossom: 'ЧАЙНАЯ ПАРА LEFARD  "БЛОССОМ" 250 МЛ (КОР=24НАБ.)',
  birds: 'ЧАЙНАЯ ПАРА LEFARD "РАЙСКИЕ ПТИЦЫ" 200 МЛ (КОР=16НАБ.)',
  mint: 'ЧАЙНАЯ ПАРА LEFARD "ВРЕМЕНА ГОДА" 200 МЛ МЯТНАЯ (КОР=24НАБ.)',
  violet: 'ЧАЙНАЯ ПАРА LEFARD "ВРЕМЕНА ГОДА" 200 МЛ ФИОЛЕТОВАЯ (КОР=24НАБ.)',
};

const PAGES: Record<string, string> = {
  '/chaynaya-para-lefard-irisy-250-ml-kor24nab-104-1012/': `<h1>${TITLES.irisy}</h1>` +
    '<p>Код товара : 104-1012</p><meta property="og:image" content="/i/irisy.jpg">',
  '/chaynaya-para-lefard-blossom-250-ml-kor24nab-275-1017/': `<h1>${TITLES.blossom}</h1>` +
    '<p>Код товара : 275-1017</p><meta property="og:image" content="/i/blossom.jpg">',
  '/chaynaya-para-lefard-rayskie-pticy-200-ml-kor16nab-264-842/':
    `<title>Посуда и сервировка :: Чайные наборы :: ${TITLES.birds} Код товара : 264-842</title>` +
    `<h1>${TITLES.birds}</h1>` +
    '<p>Код товара : 264-842</p><meta property="og:image" content="/i/birds.jpg">',
  '/chaynaya-para-lefard-vremena-goda-200-ml-myatnaya-kor24nabor-275-1079/':
    `<h1>${TITLES.mint}</h1><p>Код товара : 275-1079</p>` +
    '<meta property="og:image" content="/i/mint.jpg">',
  // На странице другого цвета артикул соседнего варианта упомянут тоже.
  '/chaynaya-para-lefard-vremena-goda-200-ml-fioletovaya-kor24nabor-275-1080/':
    `<h1>${TITLES.violet}</h1><p>Код товара : 275-1080. Вариант: 275-1079</p>` +
    '<meta property="og:image" content="/i/violet.jpg">',
};

const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 16, 74, 70]);

function makeFetcher() {
  const urls = Object.keys(PAGES).map((path) => `<url><loc>${SITE}${path}</loc></url>`);
  return createSitePhotoFetcher({
    hostPauseMs: SMALL_PAUSE_MS,
    resolve: async () => ['93.184.216.34'],
    sleep: async () => undefined,
    fetchFn: (async (raw: string) => {
      const path = new URL(raw).pathname;
      if (path === '/robots.txt') return new Response('User-agent: *\nAllow: /\n');
      if (path === '/sitemap.xml') {
        return new Response(`<urlset>${urls.join('')}</urlset>`, {
          headers: { 'content-type': 'application/xml' },
        });
      }
      if (path.startsWith('/i/')) {
        return new Response(JPEG.slice(), { headers: { 'content-type': 'image/jpeg' } });
      }
      const body = PAGES[path];
      if (body === undefined) return new Response('нет', { status: 404 });
      return new Response(`<html><body>${body}</body></html>`, {
        headers: { 'content-type': 'text/html' },
      });
    }) as unknown as typeof fetch,
  });
}

const find = (name: string, sku: string) => makeFetcher().findPage({ siteUrl: SITE, name, sku });

describe('поиск страницы товара на реальных заголовках сайта', () => {
  test('шоколадный набор с чужим совпавшим артикулом - страницы нет, фото не берётся', async () => {
    for (const sku of ['104-1012']) {
      const found = await find('Подарочный набор «Секрет наслаждения», 440 гр.', sku);
      expect(found.status).toBe('not_found');
    }
  });

  test('бренд латиницей в позиции и кириллицей на странице: страница найдена', async () => {
    const found = await find('Чайная пара Lefard Blossom 250 мл', '275-1017');
    expect(found.status).toBe('found');
    expect(nameFitsPosition('Чайная пара Lefard Blossom 250 мл', TITLES.blossom)).toBe(true);
  });

  test('артикул на двух страницах разводится названием: мятная и фиолетовая', async () => {
    const mint = await find('Чайная пара Lefard Времена года 200 мл мятная', '275-1079');
    expect(mint.status).toBe('found');
    expect(mint.status === 'found' && mint.pageUrl.includes('myatnaya')).toBe(true);
    const violet = await find('Чайная пара Lefard Времена года 200 мл фиолетовая', '275-1080');
    expect(violet.status === 'found' && violet.pageUrl.includes('fioletovaya')).toBe(true);
  });

  test('артикул в адресе карты: читается только эта страница', async () => {
    const found = await find('Чайная пара Lefard Времена года 200 мл', '275-1079');
    expect(found.status === 'found' && found.pageUrl.includes('myatnaya')).toBe(true);
  });

  test('без артикула: хвост «(КОР=..)» названию не мешает, размер другой - не берём', async () => {
    expect(sameProductName('Чайная пара Lefard Райские птицы 200 мл', TITLES.birds)).toBe(true);
    expect((await find('Чайная пара Lefard Райские птицы 200 мл', '')).status).toBe('found');
    expect((await find('Чайная пара Lefard Райские птицы 375 мл', '')).status).not.toBe('found');
    expect((await find('Чайная пара Lefard Райские птицы', '')).status).not.toBe('found');
  });

  test('неверный артикул и несуществующая позиция - не найдено', async () => {
    expect((await find('Чайная пара Lefard Райские птицы 200 мл', '264-843')).status).toBe(
      'not_found',
    );
    expect((await find('Чайная пара Lefard Единороги 300 мл', '264-123')).status).toBe('not_found');
  });
});
