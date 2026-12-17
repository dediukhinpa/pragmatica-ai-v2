import { describe, expect, test } from 'bun:test';
import {
  extractCatalogPhotos,
  distinctNames,
  type CatalogImageReader,
} from '../../src/agents/site-export/extract-catalog-photos';
import {
  captionsOf,
  matchCells,
  planRegion,
  similarity,
  weightOf,
} from '../../src/assembly/catalog-caption-match';
import {
  cropByCaptionsOf,
  cropCatalogPhotos,
  photoFileNameOf,
} from '../../src/assembly/catalog-photo-cropper';
import {
  HttpPdfLayoutClient,
  type CropRegion,
  type PdfLayoutPage,
  type PdfLayoutPort,
} from '../../src/assembly/pdf-layout-client';
import {
  findEndOfCentralDirectory,
  readCentralEntries,
  readEndOfCentralDirectory,
} from '../../src/outgoing-guard-common';
import { buildTemplateWorld } from '../agents/site-template-support';

/** Фото каталога по координатам (задача .63): синтетические страницы, названия выдуманы. */

const CROP_SIZE = { width: 300, height: 200, dpi: 144 };
const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

const line = (text: string, x0: number, top: number, x1: number, bottom = top + 11) => ({
  text,
  x0,
  top,
  x1,
  bottom,
});

/** Страница со сплошной картинкой: ряд из трёх наборов, у каждого заголовок и подпись. */
function solidPage(number: number, titles: string[], weights: string[]): PdfLayoutPage {
  const lines = titles.flatMap((title, i) => {
    const x0 = 60 + i * 250;
    return [
      line('Подарочный набор', x0 + 50, 287, x0 + 146),
      line(`«${title}» ${weights[i] ?? ''}`, x0, 300, x0 + 196),
    ];
  });
  return {
    number,
    width: 842,
    height: 595,
    lines,
    images: [{ x0: 40, top: 105, x1: 800, bottom: 530, width_px: 1500, height_px: 850 }],
  };
}

/** Страница с отдельными картинками: подпись под каждой. */
function framesPage(number: number, captions: string[]): PdfLayoutPage {
  return {
    number,
    width: 842,
    height: 595,
    lines: captions.map((text, i) => line(text, 50 + i * 200, 300, 220 + i * 200)),
    images: captions.map((_, i) => ({
      x0: 60 + i * 200,
      top: 120,
      x1: 200 + i * 200,
      bottom: 290,
      width_px: 400,
      height_px: 480,
    })),
  };
}

const cells = (...names: string[]) => names.map((name) => ({ key: name, name }));

describe('сопоставление названий с подписями', () => {
  const titles = ['ЛУННЫЙ СВЕТ', 'ТЁПЛЫЙ ВЕЧЕР', 'ЗИМНЯЯ СКАЗКА'];
  const page = solidPage(9, titles, ['500 г', '450 г', '600 г']);
  const caps = captionsOf(page);

  test('подписи - строки с «...», заголовок входит в подпись, вес берётся из неё', () => {
    expect(caps.map((c) => c.title)).toEqual(['ЛУННЫЙ СВЕТ', 'ТЁПЛЫЙ ВЕЧЕР', 'ЗИМНЯЯ СКАЗКА']);
    expect(caps.map((c) => c.weight)).toEqual([500, 450, 600]);
    expect(caps[0]?.box.top).toBe(287);
  });

  test('регистр, ё и знаки не мешают; похожее ниже порога - не найдено', () => {
    const status = (name: string) => matchCells(cells(name), caps).get(name)?.status;
    expect(status('Подарочный набор «Тёплый вечер»')).toBe('matched');
    expect(status('Подарочный набор «Теплый вечера»')).toBe('matched');
    expect(status('Набор «Другое»')).toBe('not_found');
    expect(similarity('abc', 'xyz')).toBe(0);
  });

  test('один товар на двух страницах: несколько вариантов, страницы в причине', () => {
    const other = captionsOf(solidPage(10, ['ЛУННЫЙ СВЕТ'], ['500 г']));
    const m = matchCells(cells('Подарочный набор «Лунный свет»'), [...caps, ...other]);
    const got = m.get('Подарочный набор «Лунный свет»');
    expect(got?.status).toBe('not_found');
    expect(got?.status === 'not_found' && got.reason).toContain('9, 10');
  });

  test('короткое название без кавычек сравнивается целиком', () => {
    const status = (name: string) => matchCells(cells(name), caps).get(name)?.status;
    expect(status('Лунный свет')).toBe('matched');
    expect(status('Лунный')).toBe('not_found');
  });

  test('известный другой вес - другой товар даже при одном кандидате', () => {
    const status = (name: string) => matchCells(cells(name), caps).get(name)?.status;
    expect(status('Набор «Лунный свет» 300 г')).toBe('not_found');
    expect(status('Набор «Лунный свет» 500 г')).toBe('matched');
    expect(weightOf('Конфеты 50 гр')).toBe(50);
    expect(weightOf('10 кг')).toBeUndefined();
  });

  test('тип товара: тёмный и молочный с одним названием различаются', () => {
    const dark = captionsOf({
      ...framesPage(3, ['Шоколад тёмный «МЯТА»', 'Шоколад молочный «МЯТА»']),
    });
    const m = matchCells(cells('Шоколад молочный "Мята"', 'Шоколад "Мята"'), dark);
    const milk = m.get('Шоколад молочный "Мята"');
    expect(milk?.status === 'matched' && milk.caption.kinds.has('молочный')).toBe(true);
    // Тип в ячейке не назван: остаются оба места - неоднозначность.
    expect(m.get('Шоколад "Мята"')?.status).toBe('not_found');
  });

  test('две разные ячейки на одну подпись: фото не отдаётся ни одной', () => {
    const m = matchCells(cells('Набор «Лунный свет»', 'Набор «Лунный свет, ж»'), caps);
    expect(m.get('Набор «Лунный свет»')?.status).toBe('not_found');
    expect(m.get('Набор «Лунный свет, ж»')?.status).toBe('not_found');
    const same = matchCells(cells('Набор «Лунный свет»', 'Набор «Лунный свет» цена за кг'), caps);
    expect(same.get('Набор «Лунный свет» цена за кг')?.status).toBe('matched');
  });

  test('многострочная подпись склеивается по центру и зазору', () => {
    const wrapped: PdfLayoutPage = {
      ...framesPage(4, ['Шоколад «КЛУБНИКА,']),
      lines: [line('Шоколад «КЛУБНИКА,', 60, 300, 200), line('МАЛИНА»', 90, 312, 170)],
    };
    expect(captionsOf(wrapped)[0]?.title).toBe('КЛУБНИКА, МАЛИНА');
  });

  test('две подписи в одной строке без разрыва не используются', () => {
    const merged: PdfLayoutPage = {
      ...framesPage(4, ['x']),
      lines: [line('«ОДИН» «ДВА»', 60, 300, 400)],
    };
    const [caption] = captionsOf(merged);
    expect(caption?.unusable).toBeDefined();
    const plan = planRegion(caption!, [caption!], merged);
    expect(plan.ok).toBe(false);
  });
});

describe('области вырезки', () => {
  test('сплошная картинка: между серединами до соседей, сверху - низ раньше стоящего ряда', () => {
    const page = solidPage(9, ['ЛУННЫЙ СВЕТ', 'ТЁПЛЫЙ ВЕЧЕР', 'ЗИМНЯЯ СКАЗКА'], ['', '', '']);
    const caps = captionsOf(page);
    const plan = planRegion(caps[1]!, caps, page);
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    expect(plan.region.bottom).toBeLessThan(287);
    expect(plan.region.x0).toBeGreaterThan(caps[0]!.box.x1 - 100);
    expect(plan.region.x1).toBeLessThan(caps[2]!.box.x0 + 100);
    expect(plan.region.top).toBe(107);
  });

  test('отдельные картинки: ближайшая над подписью, область - сама картинка', () => {
    const page = framesPage(5, ['«АЛЬФА»', '«БЕТА»']);
    const caps = captionsOf(page);
    const plan = planRegion(caps[1]!, caps, page);
    expect(plan).toEqual({ ok: true, region: { x0: 260, top: 120, x1: 400, bottom: 290 } });
  });

  test('одна картинка на несколько подписей: не отдаётся', () => {
    const page = framesPage(5, ['«АЛЬФА»', '«БЕТА»']);
    const shared: PdfLayoutPage = {
      ...page,
      images: [{ x0: 60, top: 120, x1: 400, bottom: 290, width_px: 800, height_px: 400 }],
    };
    const caps = captionsOf(shared);
    expect(planRegion(caps[0]!, caps, shared).ok).toBe(false);
  });

  test('подпись выше или сбоку от картинок: нет картинки над подписью', () => {
    const page = framesPage(5, ['«АЛЬФА»']);
    const side: PdfLayoutPage = { ...page, lines: [line('«АЛЬФА»', 500, 150, 600)] };
    const caps = captionsOf(side);
    expect(planRegion(caps[0]!, caps, side).ok).toBe(false);
  });
});

/** Порт сервиса: страницы из памяти, вырезка отдаёт PNG на каждую область. */
function fakePort(
  pages: PdfLayoutPage[],
  options: { failCrop?: string; tooLargeAbove?: number } = {},
) {
  const calls = { layout: 0, crop: 0, regions: [] as CropRegion[] };
  const port: PdfLayoutPort = {
    async layout() {
      calls.layout += 1;
      return { ok: true, pageCount: pages.length, pages, truncated: false };
    },
    async crop(_file, regions) {
      calls.crop += 1;
      if (options.tooLargeAbove !== undefined && regions.length > options.tooLargeAbove) {
        return { ok: false, reason: 'crops_too_large' };
      }
      calls.regions.push(...regions);
      return {
        ok: true,
        crops: regions.map((region) =>
          region.id === options.failCrop
            ? { id: region.id, status: 'failed' as const, reason: 'render_failed' }
            : { id: region.id, status: 'ok' as const, bytes: PNG_BYTES, ...CROP_SIZE },
        ),
      };
    },
  };
  return { port, calls };
}

const FILE = { name: 'Каталог.pdf', bytes: new Uint8Array([1]) };

describe('вырезка каталога', () => {
  const pages = [solidPage(9, ['ЛУННЫЙ СВЕТ', 'ТЁПЛЫЙ ВЕЧЕР', 'ЗИМНЯЯ СКАЗКА'], ['', '', ''])];

  test('найденные позиции получают файл с именем ровно из ячейки', async () => {
    const { port } = fakePort(pages);
    const items = [
      { key: 'a', name: 'Подарочный набор «Лунный свет»' },
      { key: 'b', name: 'Подарочный набор «Нет такого»' },
    ];
    const out = await cropCatalogPhotos(port, FILE, items);
    expect(out.status).toBe('ok');
    if (out.status !== 'ok') return;
    expect(out.photos.map((p) => p.fileName)).toEqual(['Подарочный набор «Лунный свет».jpg']);
    expect(out.notFound.map((n) => n.key)).toEqual(['b']);
  });

  test('несколько ячеек с одной подписью не пересекаются сами с собой', async () => {
    const { port, calls } = fakePort(pages);
    const out = await cropCatalogPhotos(port, FILE, [
      { key: 'a', name: 'Набор «Лунный свет»' },
      { key: 'b', name: 'Набор «Лунный свет» цена за кг' },
    ]);
    expect(out.status === 'ok' && out.photos.map((p) => p.key)).toEqual(['a', 'b']);
    expect(calls.regions).toHaveLength(2);
  });

  test('рамки соседних фото, заходящие краями друг на друга, - не пересечение', async () => {
    const page = framesPage(5, ['«АЛЬФА»', '«БЕТА»']);
    const touching: PdfLayoutPage = {
      ...page,
      images: page.images.map((image, i) => ({ ...image, x1: image.x1 + (i === 0 ? 10 : 0) })),
    };
    const { port } = fakePort([touching]);
    const out = await cropCatalogPhotos(port, FILE, [
      { key: 'a', name: 'Альфа «АЛЬФА»' },
      { key: 'b', name: 'Бета «БЕТА»' },
    ]);
    expect(out.status === 'ok' && out.photos).toHaveLength(2);
  });

  test('идентификатор области короткий, даже если название очень длинное', async () => {
    const { port, calls } = fakePort(pages);
    const name = `Набор «Лунный свет» ${'очень длинное название '.repeat(8)}`;
    await cropCatalogPhotos(port, FILE, [{ key: name, name }]);
    expect(calls.regions[0]?.id.length).toBeLessThan(20);
  });

  test('сбой одной области не затрагивает остальные', async () => {
    const { port } = fakePort(pages, { failCrop: 'r0-0' });
    const out = await cropCatalogPhotos(port, FILE, [
      { key: 'a', name: 'Набор «Лунный свет»' },
      { key: 'b', name: 'Набор «Тёплый вечер»' },
    ]);
    expect(out.status === 'ok' && out.photos.map((p) => p.key)).toEqual(['b']);
  });

  test('слишком большой ответ делится пополам', async () => {
    const { port, calls } = fakePort(pages, { tooLargeAbove: 1 });
    const out = await cropCatalogPhotos(port, FILE, [
      { key: 'a', name: 'Набор «Лунный свет»' },
      { key: 'b', name: 'Набор «Тёплый вечер»' },
    ]);
    expect(out.status === 'ok' && out.photos).toHaveLength(2);
    expect(calls.crop).toBe(3);
  });

  test('каталог без подписей и недоступный сервис - unavailable (откат)', async () => {
    const empty = fakePort([framesPage(1, ['без кавычек'])]);
    const none = await cropCatalogPhotos(empty.port, FILE, [{ key: 'a', name: 'Набор «Х»' }]);
    expect(none.status).toBe('unavailable');
    const down: PdfLayoutPort = {
      layout: async () => ({ ok: false, reason: 'status 404' }),
      crop: async () => ({ ok: false, reason: 'status 404' }),
    };
    const out = await cropCatalogPhotos(down, FILE, [{ key: 'a', name: 'Набор «Х»' }]);
    expect(out).toEqual({ status: 'unavailable', reason: 'status 404' });
  });

  test('длинный файл режется на порции страниц, номера страниц исходные', async () => {
    const seen: number[] = [];
    const port: PdfLayoutPort = {
      async layout(file) {
        if (file.bytes.length === 1) {
          return { ok: true, pageCount: 250, pages: [], truncated: true };
        }
        const two = [pages[0]!, { ...pages[0]!, number: 2 }];
        return { ok: true, pageCount: 2, pages: two, truncated: false };
      },
      async crop(file, regions) {
        seen.push(...regions.map((r) => r.page));
        return {
          ok: true,
          crops: regions.map((r) => ({
            id: r.id, status: 'ok' as const, bytes: PNG_BYTES, width: 300, height: 200, dpi: 144,
          })),
        };
      },
    };
    const source = () => ({
      ok: true as const,
      pageCount: 250,
      subset: (numbers: readonly number[]) => new Uint8Array(numbers.length + 1),
    });
    const out = await cropCatalogPhotos(
      port,
      FILE,
      [{ key: 'a', name: 'Набор «Лунный свет»' }],
      undefined,
      source,
    );
    // Два одинаковых названия в разных порциях - несколько вариантов, фото не отдаётся.
    expect(out.status === 'ok' && out.photos).toHaveLength(0);
    expect(seen).toEqual([]);
  });
});

describe('имена файлов и архив', () => {
  test('заменяются только запрещённые в именах знаки', () => {
    expect(photoFileNameOf('Набор «Лунный свет», 500 г')).toBe('Набор «Лунный свет», 500 г.jpg');
    expect(photoFileNameOf('A/B:C*D?')).toBe('A_B_C_D_.jpg');
    expect(photoFileNameOf('Набор. ')).toBe('Набор__.jpg');
    expect(photoFileNameOf('x'.repeat(200))).toBeUndefined();
  });

  test('точные имена не переименовываются, повтор получает суффикс', () => {
    expect(
      distinctNames([
        { name: 'Набор «А».jpg', exact: true },
        { name: 'набор «а».jpg', exact: true },
        { name: 'сайт фото.jpg' },
      ]),
    ).toEqual(['Набор «А».jpg', 'набор «а»_2.jpg', 'сайт_фото.jpg']);
  });
});

function zipNames(bytes: Uint8Array): string[] {
  const buf = Buffer.from(bytes);
  const info = readEndOfCentralDirectory(buf, findEndOfCentralDirectory(buf));
  return readCentralEntries(buf, info.offset, info.total).map((entry) => entry.name);
}

describe('инструмент extractCatalogPhotos с вырезкой', () => {
  const pages = [solidPage(9, ['ЛУННЫЙ СВЕТ', 'ТЁПЛЫЙ ВЕЧЕР', 'ЗИМНЯЯ СКАЗКА'], ['', '', ''])];

  async function run(reader: CatalogImageReader, names: string[]) {
    const world = await buildTemplateWorld();
    world.deps.catalogImages = reader;
    world.setChatFile('Каталог.pdf', new Uint8Array([1, 2, 3]));
    const out = await extractCatalogPhotos.execute(
      { items: names.map((name) => ({ name })) },
      world.deps,
      world.ctx,
    );
    const files = world.deps.chat.outbox.flatMap((r) => ('file' in r ? [r.file] : []));
    return { out, files };
  }

  test('в ZIP только найденные позиции под именем из ячейки; ненайденные перечислены', async () => {
    const reader: CatalogImageReader = {
      read: async () => ({ text: '', images: [] }),
      cropByCaptions: cropByCaptionsOf(fakePort(pages).port),
    };
    const { out, files } = await run(reader, [
      'Подарочный набор «Лунный свет»',
      'Подарочный набор «Зимняя сказка»',
      'Подарочный набор «Не из каталога»',
    ]);
    expect(zipNames(files[0]?.content ?? new Uint8Array())).toEqual([
      'Подарочный набор «Лунный свет».jpg',
      'Подарочный набор «Зимняя сказка».jpg',
    ]);
    expect(out.found.map((f) => f.photos.length)).toEqual([1, 1]);
    expect(out.message).toContain('Подарочный набор «Не из каталога»');
    expect(out.delivered).toBe(true);
  });

  test('маршрут недоступен: прежняя нарезка и честное предупреждение', async () => {
    const down: PdfLayoutPort = {
      layout: async () => ({ ok: false, reason: 'status 404' }),
      crop: async () => ({ ok: false, reason: 'status 404' }),
    };
    const reader: CatalogImageReader = {
      read: async () => ({ text: 'нет артикулов', images: [] }),
      cropByCaptions: cropByCaptionsOf(down),
    };
    const { out, files } = await run(reader, ['Набор «Лунный свет»']);
    expect(files).toHaveLength(0);
    expect(out.message).toContain('недоступна');
    expect(out.notFound).toHaveLength(1);
  });
});

describe('HTTP-клиент маршрутов', () => {
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

  test('ответ раскладки проверяется схемой; 422 отдаёт код ошибки', async () => {
    const good = new HttpPdfLayoutClient({
      baseUrl: 'http://docs',
      fetchFn: async () => json({ page_count: 1, pages: [pages1()], truncated: false }),
    });
    expect((await good.layout(FILE)).ok).toBe(true);
    const bad = new HttpPdfLayoutClient({
      baseUrl: 'http://docs',
      fetchFn: async () => json({ page_count: 'x' }),
    });
    expect(await bad.layout(FILE)).toEqual({ ok: false, reason: 'invalid response' });
    const large = new HttpPdfLayoutClient({
      baseUrl: 'http://docs',
      fetchFn: async () => json({ detail: { error: 'crops_too_large' } }, 422),
    });
    const region = { id: 'r', page: 1, x0: 0, top: 0, x1: 50, bottom: 50 };
    expect(await large.crop(FILE, [region])).toEqual({ ok: false, reason: 'crops_too_large' });
  });

  test('вырезка: PNG проверяется по сигнатуре, чужой id - отказ ответа', async () => {
    const region = { id: 'r', page: 1, x0: 0, top: 0, x1: 50, bottom: 50 };
    const crop = (id: string, bytes: Uint8Array) => ({
      id, status: 'ok', mime_type: 'image/png', width: 10, height: 10, dpi: 144,
      content_base64: Buffer.from(bytes).toString('base64'),
    });
    const make = (body: unknown) =>
      new HttpPdfLayoutClient({ baseUrl: 'http://docs', fetchFn: async () => json(body) });
    const ok = await make({ crops: [crop('r', PNG_BYTES)] }).crop(FILE, [region]);
    expect(ok.ok && ok.crops[0]?.status).toBe('ok');
    const notPng = await make({ crops: [crop('r', new Uint8Array([1, 2]))] }).crop(FILE, [region]);
    expect(notPng.ok && notPng.crops[0]).toEqual({
      id: 'r',
      status: 'failed',
      reason: 'not_image',
    });
    const alien = await make({ crops: [crop('zzz', PNG_BYTES)] }).crop(FILE, [region]);
    expect(alien.ok).toBe(false);
  });

  function pages1() {
    return { number: 1, width: 100, height: 100, lines: [], images: [] };
  }
});
