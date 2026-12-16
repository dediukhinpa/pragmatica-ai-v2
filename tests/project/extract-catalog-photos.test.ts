import { describe, expect, test } from 'bun:test';
import {
  extractCatalogPhotos,
  type CatalogImageReader,
  type SitePhotoFetcher,
} from '../../src/agents/site-export/extract-catalog-photos';
import { createSitePhotoFetcher } from '../../src/site-photo';
import { sniffImage } from '../../src/agents/site-export/photo-image';
import {
  buildZip,
  safeEntryName,
  splitForZip,
  uniqueEntryNames,
  ZIP_NAME_MAX_CHARS,
} from '../../src/agents/site-export/photo-zip';
import {
  findEndOfCentralDirectory,
  readCentralEntries,
  readEndOfCentralDirectory,
} from '../../src/outgoing-guard-common';
import { buildTemplateWorld } from '../agents/site-template-support';

/** Фото из PDF-каталога отдельными файлами (срочное исправление 204, этап а+в+г). */

const SIDE = 200;
const PNG_HEAD = [
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52,
];

/** Минимальный PNG-заголовок заданной стороны: sniff читает только его. */
function png(side: number, tail = 8): Uint8Array {
  const out = new Uint8Array(PNG_HEAD.length + 8 + tail);
  out.set(PNG_HEAD);
  new DataView(out.buffer).setUint32(PNG_HEAD.length, side);
  new DataView(out.buffer).setUint32(PNG_HEAD.length + 4, side);
  return out;
}

function jpeg(side: number): Uint8Array {
  const out = new Uint8Array(40);
  out.set([0xff, 0xd8, 0xff, 0xc0, 0, 17, 8, side >> 8, side & 0xff, side >> 8, side & 0xff]);
  return out;
}

interface FakeImage {
  bytes: Uint8Array;
  rendered?: boolean;
}

/** Читатель: текст каталога с маркерами и картинки в порядке маркеров. */
function reader(text: string, images: FakeImage[]): CatalogImageReader {
  return {
    async read() {
      return {
        text,
        images: images.map((image, index) => ({
          index: index + 1,
          placeholder: `[[IMAGE:${index + 1}]]`,
          mime: 'image/png',
          bytes: image.bytes,
          rendered: image.rendered ?? false,
        })),
      };
    },
  };
}

async function run(text: string, images: FakeImage[], skus: string[], fileName = 'Каталог.pdf') {
  const world = await buildTemplateWorld();
  world.deps.catalogImages = reader(text, images);
  world.setChatFile(fileName, new Uint8Array([1, 2, 3]));
  const out = await extractCatalogPhotos.execute(
    { items: skus.map((sku) => ({ sku })) },
    world.deps,
    world.ctx,
  );
  const files = world.deps.chat.outbox.flatMap((record) => ('file' in record ? [record.file] : []));
  return { out, files, world };
}

function zipEntries(bytes: Uint8Array) {
  const buf = Buffer.from(bytes);
  const info = readEndOfCentralDirectory(buf, findEndOfCentralDirectory(buf));
  return readCentralEntries(buf, info.offset, info.total);
}

function zipNames(bytes: Uint8Array): string[] {
  return zipEntries(bytes).map((entry) => entry.name);
}

describe('sniffImage', () => {
  test('формат по содержимому, а не по имени; размеры из заголовка', () => {
    expect(sniffImage(png(SIDE))).toMatchObject({ ext: 'png', width: SIDE, height: SIDE });
    expect(sniffImage(jpeg(SIDE))).toMatchObject({ ext: 'jpg', width: SIDE, height: SIDE });
  });
  test('исполняемое, html и svg не принимаются', () => {
    const enc = new TextEncoder();
    expect(sniffImage(enc.encode('<svg xmlns="http://www.w3.org/2000/svg"></svg>'))).toBeNull();
    expect(sniffImage(enc.encode('<html><script>alert(1)</script></html>'))).toBeNull();
    const exe = new Uint8Array([0x4d, 0x5a, 0x90, 0, 3, 0, 0, 0, 4, 0, 0, 0, 0xff]);
    expect(sniffImage(exe)).toBeNull();
  });
});

describe('имена и ZIP', () => {
  test('путь, нули, точки, зарезервированное и длина вычищаются', () => {
    expect(safeEntryName('../../etc/passwd.jpg')).toBe('etc_passwd.jpg');
    expect(safeEntryName('a\\b/c\u0000d.png')).not.toMatch(/[\\/\u0000]/);
    expect(safeEntryName('..jpg')).not.toMatch(/^\./);
    expect(safeEntryName('.hidden.jpg')).toBe('hidden.jpg');
    expect(safeEntryName('CON.jpg')).toBe('CON_.jpg');
    const long = safeEntryName(`${'я'.repeat(300)}.jpg`);
    expect(long.length).toBeLessThanOrEqual(ZIP_NAME_MAX_CHARS + 4);
    expect(safeEntryName('....')).toBe('photo');
  });
  test('дубли получают суффикс без учёта регистра', () => {
    expect(uniqueEntryNames(['A1.jpg', 'a1.JPG', 'A1.jpg'])).toEqual([
      'A1.jpg',
      'a1_2.jpg',
      'A1_3.jpg',
    ]);
  });
  test('архив читается обратно, без каталогов, содержимое цело', () => {
    const body = png(SIDE, 100);
    const zip = buildZip([{ name: 'A1.png', bytes: body }]);
    const buf = Buffer.from(zip);
    const [entry] = zipEntries(zip);
    expect(entry?.name).toBe('A1.png');
    expect(entry?.name).not.toContain('/');
    expect(Buffer.from(body).equals(buf.subarray(30 + 6, 30 + 6 + body.length))).toBe(true);
  });
  test('большой набор делится на несколько архивов', () => {
    const entries = [1, 2, 3].map((n) => ({ name: `${n}.png`, bytes: new Uint8Array(600) }));
    expect(splitForZip(entries, 1000).length).toBe(3);
    expect(splitForZip(entries, 100_000).length).toBe(1);
  });
});

describe('extractCatalogPhotos', () => {
  const text =
    'Чайник AB-100 цена [[IMAGE:1]]\n\nКружка CD-200 [[IMAGE:2]]\n\nБлюдце EF-300 [[IMAGE:3]]';

  test('фото по артикулу рядом, имена, ZIP в чат, честный счёт найдено/нет', async () => {
    const { out, files } = await run(
      text,
      [{ bytes: png(SIDE) }, { bytes: jpeg(SIDE) }, { bytes: png(SIDE) }],
      ['AB-100', 'CD-200', 'ZZ-999'],
    );
    expect(out.status).toBe('ok');
    expect(out.photosCount).toBe(2);
    expect(out.found.map((f) => f.photos[0]?.fileName)).toEqual(['AB-100.png', 'CD-200.jpg']);
    expect(out.found[0]?.photos[0]?.slot).toBe('Основное фото');
    expect(out.notFound.map((n) => n.sku)).toEqual(['ZZ-999']);
    expect(out.delivered).toBe(true);
    expect(files).toHaveLength(1);
    expect(zipNames(files[0]?.content ?? new Uint8Array())).toEqual(['AB-100.png', 'CD-200.jpg']);
  });

  test('допфото получают суффиксы -1, -2, а слоты совпадают с колонками', async () => {
    const t = 'AB-100 [[IMAGE:1]] [[IMAGE:2]] [[IMAGE:3]]';
    const images = [png(SIDE), png(SIDE + 1), png(SIDE + 2)].map((bytes) => ({ bytes }));
    const { out } = await run(t, images, ['AB-100']);
    expect(out.found[0]?.photos.map((p) => `${p.slot}:${p.fileName}`)).toEqual([
      'Основное фото:AB-100.png',
      'Допфото 1:AB-100-1.png',
      'Допфото 2:AB-100-2.png',
    ]);
  });

  test('два артикула рядом с одной картинкой: не угадываем', async () => {
    const t = 'AB-100 и CD-200 [[IMAGE:1]]';
    const { out, files } = await run(t, [{ bytes: png(SIDE) }], ['AB-100', 'CD-200']);
    expect(out.photosCount).toBe(0);
    expect(out.delivered).toBe(false);
    expect(files).toHaveLength(0);
    expect(out.notFound).toHaveLength(2);
  });

  test('логотип, отрисованная страница и не-картинка отбрасываются', async () => {
    const t = 'AB-100 [[IMAGE:1]] CD-200 [[IMAGE:2]] EF-300 [[IMAGE:3]]';
    const html = new TextEncoder().encode('<html><script>x</script></html>');
    const { out } = await run(
      t,
      [{ bytes: png(40) }, { bytes: png(SIDE), rendered: true }, { bytes: html }],
      ['AB-100', 'CD-200', 'EF-300'],
    );
    expect(out.photosCount).toBe(0);
  });

  test('артикул-часть другого артикула не совпадает', async () => {
    const { out } = await run('AB-1000 [[IMAGE:1]]', [{ bytes: png(SIDE) }], ['AB-100']);
    expect(out.photosCount).toBe(0);
  });

  test('не PDF и нет читателя: честный отказ', async () => {
    const xlsx = await run(text, [{ bytes: png(SIDE) }], ['AB-100'], 'прайс.xlsx');
    expect(xlsx.out.status).toBe('refused');
    const world = await buildTemplateWorld();
    world.setChatFile('Каталог.pdf', new Uint8Array([1]));
    const items = [{ sku: 'AB-100' }];
    const none = await extractCatalogPhotos.execute({ items }, world.deps, world.ctx);
    expect(none.status).toBe('refused');
  });

  test('артикул с вредными знаками не даёт путь в архиве', async () => {
    const { out, files } = await run('../xyz [[IMAGE:1]]', [{ bytes: png(SIDE) }], ['../xyz']);
    expect(out.found[0]?.photos[0]?.fileName).not.toMatch(/[\\/]|\.\./);
    for (const name of zipNames(files[0]?.content ?? new Uint8Array())) {
      expect(name).not.toMatch(/[\\/]|\.\./);
    }
  });
});

describe('extractCatalogPhotos: фото с сайта по ссылке из прайса', () => {
  const pageUrl = 'https://shop.example/p/1';

  async function withSite(fetcher: SitePhotoFetcher | undefined) {
    const world = await buildTemplateWorld();
    world.deps.catalogImages = reader('нет артикулов', []);
    if (fetcher !== undefined) world.deps.sitePhotos = () => fetcher;
    world.setChatFile('Каталог.pdf', new Uint8Array([1]));
    return extractCatalogPhotos.execute(
      { items: [{ sku: 'AB-100', pageUrl }, { sku: 'CD-200' }] },
      world.deps,
      world.ctx,
    );
  }

  test('ссылка из прайса: фото берётся, без ссылки позиция не ищется', async () => {
    const calls: string[] = [];
    const out = await withSite({
      async fetch(input) {
        calls.push(`${input.pageUrl}:${String(input.confirmedByLink)}`);
        return { status: 'ok', bytes: png(SIDE), ext: 'png' };
      },
    });
    expect(calls).toEqual([`${pageUrl}:true`]);
    expect(out.found.map((f) => f.photos[0]?.fileName)).toEqual(['AB-100.png']);
    expect(out.notFound.map((n) => n.sku)).toEqual(['CD-200']);
  });

  test('неподтверждено, заблокировано или не картинка: честно «не найдено»', async () => {
    const blocked = await withSite({
      async fetch() {
        return { status: 'blocked', reason: 'robots.txt запрещает' };
      },
    });
    expect(blocked.photosCount).toBe(0);
    expect(blocked.notFound[0]?.reason).toContain('robots');
    const fake = await withSite({
      async fetch() {
        return { status: 'ok', bytes: new TextEncoder().encode('<html>x</html>'), ext: 'jpg' };
      },
    });
    expect(fake.photosCount).toBe(0);
  });

  test('загрузчик не подключён: так и сказано', async () => {
    const out = await withSite(undefined);
    expect(out.notFound[0]?.reason).toContain('не подключена');
  });
});

describe('extractCatalogPhotos: настоящий загрузчик сайта на синтетическом сайте', () => {
  const html = '<meta property="og:image" content="/img/a.png"><h1>Чайник</h1>';
  const pages: Record<string, { type: string; body: string | Uint8Array }> = {
    'https://shop.example/robots.txt': { type: 'text/plain', body: 'User-agent: *\nAllow: /\n' },
    'https://shop.example/p/1': { type: 'text/html', body: html },
    'https://shop.example/img/a.png': { type: 'image/png', body: png(SIDE) },
  };

  function fetcher() {
    let clock = 0;
    return createSitePhotoFetcher({
      fetchFn: (async (url: string) => {
        const page = pages[url];
        if (page === undefined) return new Response('нет', { status: 404 });
        const body = typeof page.body === 'string' ? page.body : page.body.slice();
        return new Response(body, { status: 200, headers: { 'content-type': page.type } });
      }) as unknown as typeof fetch,
      resolve: async () => ['93.184.216.34'],
      sleep: async (ms) => {
        clock += ms;
      },
      now: () => clock,
    });
  }

  async function run(urlOfSecond: string) {
    const world = await buildTemplateWorld();
    world.deps.catalogImages = reader('нет артикулов', []);
    world.deps.sitePhotos = fetcher;
    world.setChatFile('Каталог.pdf', new Uint8Array([1]));
    const out = await extractCatalogPhotos.execute(
      {
        items: [
          { sku: 'AB-100', pageUrl: 'https://shop.example/p/1' },
          { sku: 'CD-200', pageUrl: urlOfSecond },
        ],
      },
      world.deps,
      world.ctx,
    );
    const files = world.deps.chat.outbox.flatMap((r) => ('file' in r ? [r.file] : []));
    return { out, files };
  }

  test('страница по ссылке даёт фото в ZIP, битая ссылка - notFound с причиной', async () => {
    const { out, files } = await run('https://shop.example/none');
    expect(out.found.map((f) => f.photos[0]?.fileName)).toEqual(['AB-100.png']);
    expect(zipNames(files[0]?.content ?? new Uint8Array())).toEqual(['AB-100.png']);
    expect(out.notFound[0]?.sku).toBe('CD-200');
    expect(out.notFound[0]?.reason).toContain('сайт');
  });

  test('закрытый адрес не запрашивается', async () => {
    const { out } = await run('http://127.0.0.1/p');
    expect(out.notFound[0]?.reason).toContain('сайт');
  });
});

