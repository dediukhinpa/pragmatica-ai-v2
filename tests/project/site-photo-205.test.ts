import { describe, expect, it } from 'bun:test';
import {
  createSitePhotoFetcher,
  isPrivateAddress,
  MAX_PHOTO_BYTES,
  sniffImage,
  type SitePhotoOptions,
} from '../../src/site-photo';

// Синтетический сайт: карта «адрес -> ответ». Настоящих сетевых вызовов нет.
const JPEG = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]);
const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const WEBP = new TextEncoder().encode('RIFF\0\0\0\0WEBPVP8 ');
const SVG = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"></svg>');

type Reply = { status?: number; type?: string; body?: Uint8Array | string; location?: string };

interface Site {
  options: SitePhotoOptions;
  log: string[];
  slept: number[];
}

function site(map: Record<string, Reply>): Site {
  const log: string[] = [];
  const slept: number[] = [];
  let clock = 0;
  const fetchFn = (async (url: string): Promise<Response> => {
    log.push(url);
    const reply = map[url];
    if (reply === undefined) return new Response('нет', { status: 404 });
    const headers: Record<string, string> = { 'content-type': reply.type ?? 'text/html' };
    if (reply.location !== undefined) headers['location'] = reply.location;
    const body = reply.body ?? '';
    return new Response(typeof body === 'string' ? body : body.slice(), {
      status: reply.status ?? 200,
      headers,
    });
  }) as unknown as typeof fetch;
  const options: SitePhotoOptions = {
    fetchFn,
    resolve: async (host) => (host.startsWith('priv') ? ['10.0.0.5'] : ['93.184.216.34']),
    sleep: async (ms) => {
      slept.push(ms);
      clock += ms;
    },
    now: () => clock,
  };
  return { options, log, slept };
}

const PAGE = (extra = ''): string =>
  `<html><head><title>Ручка «Атлас» синяя 0.7 мм арт. AB-123</title>
  <meta property="og:image" content="/img/main.jpg">${extra}</head>
  <body><h1>Ручка «Атлас» синяя 0.7 мм</h1><p>Артикул: AB-123</p></body></html>`;

const base = (): Record<string, Reply> => ({
  'https://shop.example/robots.txt': { type: 'text/plain', body: 'User-agent: *\nDisallow: /x/\n' },
  'https://shop.example/p/1': { body: PAGE() },
  'https://shop.example/img/main.jpg': { type: 'image/jpeg', body: JPEG },
});

const robots = (path: string): string => `User-agent: *\nDisallow: ${path}\n`;

const input = {
  pageUrl: 'https://shop.example/p/1',
  sku: 'AB-123',
  name: 'Ручка Атлас синяя 0.7 мм',
};

describe('site-photo (205)', () => {
  it('подтверждённая страница: байты, расширение по содержимому, исходный адрес', async () => {
    const { options } = site(base());
    const result = await createSitePhotoFetcher(options).fetch(input);
    expect(result).toMatchObject({
      status: 'ok',
      ext: 'jpg',
      sourceUrl: 'https://shop.example/img/main.jpg',
      pageUrl: 'https://shop.example/p/1',
    });
    if (result.status === 'ok') expect([...result.bytes]).toEqual([...JPEG]);
  });

  it('расширение берётся из содержимого, а не из имени', async () => {
    const map = base();
    map['https://shop.example/img/main.jpg'] = { type: 'image/jpeg', body: PNG };
    const result = await createSitePhotoFetcher(site(map).options).fetch(input);
    expect(result).toMatchObject({ status: 'ok', ext: 'png' });
    expect(sniffImage(WEBP)).toBe('webp');
  });

  it('ссылка из прайса подтверждает страницу без артикула', async () => {
    const map = base();
    const meta = '<meta property="og:image" content="/img/main.jpg">';
    map['https://shop.example/p/1'] = { body: meta };
    const s = site(map);
    const fetcher = createSitePhotoFetcher(s.options);
    expect((await fetcher.fetch({ pageUrl: input.pageUrl })).status).toBe('unconfirmed');
    const ok = await fetcher.fetch({ pageUrl: input.pageUrl, confirmedByLink: true });
    expect(ok.status).toBe('ok');
  });

  it('страница без артикула: unconfirmed и картинка не запрашивается', async () => {
    const map = base();
    map['https://shop.example/p/1'] = { body: PAGE().replaceAll('AB-123', 'ZZ-999') };
    const s = site(map);
    const result = await createSitePhotoFetcher(s.options).fetch(input);
    expect(result.status).toBe('unconfirmed');
    expect(s.log.some((u) => u.includes('/img/'))).toBe(false);
  });

  it('артикул есть, а название другое: unconfirmed', async () => {
    const map = base();
    map['https://shop.example/p/1'] = {
      body: PAGE().replace(/Ручка «Атлас» синяя 0.7 мм/gu, 'Степлер 24/6'),
    };
    const result = await createSitePhotoFetcher(site(map).options).fetch(input);
    expect(result.status).toBe('unconfirmed');
  });

  it('артикул как часть другого кода не считается', async () => {
    const map = base();
    map['https://shop.example/p/1'] = { body: PAGE().replaceAll('AB-123', 'XAB-1234') };
    const result = await createSitePhotoFetcher(site(map).options).fetch(input);
    expect(result.status).toBe('unconfirmed');
  });

  it('robots.txt запрещает страницу: blocked, страница не читается', async () => {
    const map = base();
    map['https://shop.example/p/1'] = { body: PAGE() };
    map['https://shop.example/robots.txt'] = { type: 'text/plain', body: robots('/p/') };
    const s = site(map);
    const result = await createSitePhotoFetcher(s.options).fetch(input);
    expect(result.status).toBe('blocked');
    expect(s.log).toEqual(['https://shop.example/robots.txt']);
  });

  it('robots.txt запрещает картинку: фото не берётся', async () => {
    const map = base();
    map['https://shop.example/robots.txt'] = { type: 'text/plain', body: robots('/img/') };
    const result = await createSitePhotoFetcher(site(map).options).fetch(input);
    expect(result.status).toBe('not_found');
  });

  it('robots.txt отвечает 500: не ходим', async () => {
    const map = base();
    map['https://shop.example/robots.txt'] = { status: 500 };
    expect((await createSitePhotoFetcher(site(map).options).fetch(input)).status).toBe('blocked');
  });

  it('закрытые адреса: литералы, localhost, имя с закрытым адресом, схема, порт', async () => {
    const s = site(base());
    const fetcher = createSitePhotoFetcher(s.options);
    for (const pageUrl of [
      'http://127.0.0.1/p',
      'http://169.254.169.254/latest/meta-data',
      'http://[::1]/p',
      'http://[::ffff:7f00:1]/p',
      'http://localhost/p',
      'http://priv.example/p',
      'ftp://shop.example/p',
      'file:///etc/passwd',
      'https://shop.example:8443/p',
      'https://user:pw@shop.example/p',
    ]) {
      expect((await fetcher.fetch({ pageUrl, confirmedByLink: true })).status).toBe('blocked');
    }
    expect(s.log).toEqual([]);
    expect(isPrivateAddress('172.16.0.1')).toBe(true);
    expect(isPrivateAddress('fe80::1')).toBe(true);
    expect(isPrivateAddress('93.184.216.34')).toBe(false);
  });

  it('перенаправление на закрытый адрес блокируется после перехода', async () => {
    const map = base();
    map['https://shop.example/p/1'] = { status: 302, location: 'http://10.0.0.1/admin' };
    const s = site(map);
    const result = await createSitePhotoFetcher(s.options).fetch(input);
    expect(result.status).toBe('blocked');
    expect(s.log).not.toContain('http://10.0.0.1/admin');
  });

  it('до трёх перенаправлений проходит, четвёртое - blocked', async () => {
    const map = base();
    map['https://shop.example/a'] = { status: 301, location: '/b' };
    map['https://shop.example/b'] = { status: 301, location: '/c' };
    map['https://shop.example/c'] = { status: 301, location: '/p/1' };
    const fetcher = createSitePhotoFetcher(site(map).options);
    const at = (path: string) => ({ ...input, pageUrl: `https://shop.example/${path}` });
    expect((await fetcher.fetch(at('c'))).status).toBe('ok');
    expect((await fetcher.fetch(at('a'))).status).toBe('ok');
    map['https://shop.example/c'] = { status: 301, location: '/d' };
    map['https://shop.example/d'] = { status: 301, location: '/p/1' };
    const long = await createSitePhotoFetcher(site(map).options).fetch({
      ...input,
      pageUrl: 'https://shop.example/a',
    });
    expect(long).toMatchObject({ status: 'blocked', reason: 'больше трёх перенаправлений' });
  });

  it('слишком большая картинка отклоняется', async () => {
    const map = base();
    map['https://shop.example/img/main.jpg'] = {
      type: 'image/jpeg',
      body: new Uint8Array(MAX_PHOTO_BYTES + 1).fill(0xff),
    };
    const result = await createSitePhotoFetcher(site(map).options).fetch(input);
    expect(result.status).not.toBe('ok');
  });

  it('не картинка под видом jpg и SVG не принимаются', async () => {
    for (const body of [new TextEncoder().encode('<html>нет</html>'), SVG]) {
      const map = base();
      map['https://shop.example/img/main.jpg'] = { type: 'image/jpeg', body };
      const result = await createSitePhotoFetcher(site(map).options).fetch(input);
      expect(result.status).toBe('not_found');
    }
  });

  it('следующий кандидат берётся, если первый не картинка', async () => {
    const map = base();
    map['https://shop.example/p/1'] = {
      body: PAGE().replace('<meta property="og:image" content="/img/main.jpg">', '') +
        '<meta property="og:image" content="/bad">' +
        '<meta name="twitter:image" content="/img/main.jpg">',
    };
    map['https://shop.example/bad'] = { type: 'image/svg+xml', body: SVG };
    expect((await createSitePhotoFetcher(site(map).options).fetch(input)).status).toBe('ok');
  });

  it('пауза не меньше секунды между запросами к одному хосту', async () => {
    const s = site(base());
    await createSitePhotoFetcher(s.options).fetch(input);
    // robots, страница, robots не повторяется, картинка: три запроса - две паузы.
    expect(s.slept.length).toBe(2);
    expect(s.slept.every((ms) => ms >= 1000)).toBe(true);
  });

  it('лимиты сессии: страницы и картинки', async () => {
    const s = site(base());
    const pages = createSitePhotoFetcher({ ...s.options, maxPages: 1 });
    expect((await pages.fetch(input)).status).toBe('ok');
    // Та же страница берётся из кэша сессии и предела не тратит; другая - упирается в предел.
    expect((await pages.fetch(input)).status).toBe('ok');
    const second = await pages.fetch({ ...input, pageUrl: 'https://shop.example/p/2' });
    expect(second).toMatchObject({ status: 'blocked', reason: 'лимит страниц сессии' });
    const images = createSitePhotoFetcher({ ...site(base()).options, maxImages: 0 });
    expect(await images.fetch(input)).toMatchObject({ status: 'blocked' });
  });

  it('страница 404: not_found', async () => {
    const result = await createSitePhotoFetcher(site(base()).options).fetch({
      ...input,
      pageUrl: 'https://shop.example/none',
    });
    expect(result.status).toBe('not_found');
  });
});
