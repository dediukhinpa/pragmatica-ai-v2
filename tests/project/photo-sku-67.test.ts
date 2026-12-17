import { describe, expect, test } from 'bun:test';
import { extractCatalogPhotos } from '../../src/agents/site-export/extract-catalog-photos';
import type { DocumentParser } from '@business-ai/core';
import { prepareCleanTemplate } from '../../src/agents/site-export/prepare-clean-template';
import { sendTemplateFile } from '../../src/agents/site-export/send-template-file';
import { transferTemplateRows } from '../../src/agents/site-export/transfer-template-rows';
import { loadWorkbook } from '../../src/agents/site-export/template-store';
import { SHEET_MAIN, buildTemplateWorld } from '../agents/site-template-support';
import {
  findEndOfCentralDirectory,
  readCentralEntries,
  readEndOfCentralDirectory,
} from '../../src/outgoing-guard-common';
import { splitDuplicateSkus } from '../../src/agents/site-export/extract-catalog-photos';
import { articleBaseOf, namePhotos } from '../../src/agents/site-export/site-photo-names';
import {
  CROP_PHOTO_MAX_BYTES,
  cropByCaptionsOf,
  cropCatalogPhotos,
} from '../../src/assembly/catalog-photo-cropper';
import type { PdfLayoutPage, PdfLayoutPort } from '../../src/assembly/pdf-layout-client';

/** Имена фото по артикулу на пути вырезки (задача .67): чайные пары, данные выдуманы. */

const FILE = { name: 'Каталог.pdf', bytes: new Uint8Array([1]) };
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
const TITLES = ['ЛИЛИЯ', 'ОРХИДЕЯ', 'ПИОН'];

function page(): PdfLayoutPage {
  return {
    number: 1,
    width: 842,
    height: 595,
    lines: TITLES.map((title, i) => ({
      text: `Чайная пара «${title}»`,
      x0: 50 + i * 200,
      top: 300,
      x1: 220 + i * 200,
      bottom: 311,
    })),
    images: TITLES.map((_, i) => ({
      x0: 60 + i * 200, top: 120, x1: 200 + i * 200, bottom: 290, width_px: 400, height_px: 480,
    })),
  };
}

function portOf(bytes: Uint8Array = JPEG): PdfLayoutPort {
  return {
    layout: async () => ({ ok: true, pageCount: 1, pages: [page()], truncated: false }),
    crop: async (_file, regions) => ({
      ok: true,
      crops: regions.map((r) => ({
        id: r.id, status: 'ok' as const, bytes, width: 300, height: 200, dpi: 144,
      })),
    }),
  };
}

const run = (items: { key: string; name: string; sku?: string }[], bytes?: Uint8Array) =>
  cropCatalogPhotos(portOf(bytes), FILE, items);

describe('имя фото по артикулу на пути вырезки', () => {
  test('есть артикул - <артикул>.jpg', async () => {
    const out = await run([{ key: '104-1010', name: 'Чайная пара «Лилия»', sku: '104-1010' }]);
    expect(out.status === 'ok' && out.photos.map((p) => p.fileName)).toEqual(['104-1010.jpg']);
  });

  test('нет артикула - по названию из ячейки', async () => {
    const out = await run([{ key: 'Чайная пара «Лилия»', name: 'Чайная пара «Лилия»' }]);
    expect(out.status === 'ok' && out.photos[0]?.fileName).toBe('Чайная пара «Лилия».jpg');
  });

  test('смешанный прайс: часть с артикулом, часть без', async () => {
    const out = await run([
      { key: '104-1010', name: 'Чайная пара «Лилия»', sku: '104-1010' },
      { key: 'Чайная пара «Орхидея»', name: 'Чайная пара «Орхидея»' },
      { key: '104-1012', name: 'Чайная пара «Пион»', sku: '104-1012' },
    ]);
    expect(out.status === 'ok' && out.photos.map((p) => p.fileName)).toEqual([
      '104-1010.jpg', 'Чайная пара «Орхидея».jpg', '104-1012.jpg',
    ]);
  });

  test('штрихкод артикулом не считается: имя по названию', async () => {
    const out = await run([
      { key: '4610093055793', name: 'Чайная пара «Лилия»', sku: '4610093055793' },
    ]);
    expect(out.status === 'ok' && out.photos[0]?.fileName).toBe('Чайная пара «Лилия».jpg');
    expect(articleBaseOf('4610093055793')).toBeUndefined();
    expect(articleBaseOf('104-1010')).toBe('104-1010');
    expect(articleBaseOf('104-10100')).toBe('104-10100');
    expect(articleBaseOf('127824')).toBe('127824');
    expect(articleBaseOf('123456789')).toBe('123456789');
    // 8 цифр с неверной контрольной цифрой - артикул, с верной (EAN-8) - штрихкод.
    expect(articleBaseOf('12345678')).toBe('12345678');
    expect(articleBaseOf('96385074')).toBeUndefined();
    expect(articleBaseOf('4 610 093 055 793')).toBeUndefined();
    expect(articleBaseOf('4610-0930-55793')).toBe('4610-0930-55793');
    expect(articleBaseOf('  ')).toBeUndefined();
  });

  test('один артикул у двух товаров: второй не перезаписывает, есть предупреждение', async () => {
    const out = await run([
      { key: 'a', name: 'Чайная пара «Лилия»', sku: '104-1010' },
      { key: 'b', name: 'Чайная пара «Орхидея»', sku: '104-1010' },
    ]);
    if (out.status !== 'ok') throw new Error('нет ответа');
    expect(out.photos.map((p) => [p.key, p.fileName])).toEqual([['a', '104-1010.jpg']]);
    expect(out.notFound).toEqual([
      { key: 'b', reason: 'артикул совпадает с другим товаром: файл не перезаписан' },
    ]);
    expect(out.warnings.join('\n')).toContain('артикул совпадает с другим товаром');
  });

  test('фото больше 2 МБ не теряется молча: причина и предупреждение', async () => {
    const big = new Uint8Array(CROP_PHOTO_MAX_BYTES + 1);
    big.set(JPEG);
    const out = await run([{ key: 'a', name: 'Чайная пара «Лилия»', sku: '104-1010' }], big);
    if (out.status !== 'ok') throw new Error('нет ответа');
    expect(out.photos).toHaveLength(0);
    expect(out.notFound[0]?.reason).toContain('больше 2 МБ');
    expect(out.warnings.join('\n')).toContain('больше 2 МБ');
    expect(CROP_PHOTO_MAX_BYTES).toBe(2 * 1024 * 1024);
  });

  test('общая основа с site-photo-names: основное и допфото через тире', () => {
    const [named] = namePhotos([{ sku: '104-1010', photoCount: 3 }]);
    expect(named?.photos.map((p) => p.fileName)).toEqual([
      '104-1010.jpg', '104-1010-1.jpg', '104-1010-2.jpg',
    ]);
  });
});

describe('артикул доходит до ZIP и колонки фото', () => {
  test('имя в ответе и в архиве одно: артикул, штрихкод - по названию', async () => {
    const world = await buildTemplateWorld();
    world.deps.catalogImages = {
      read: async () => ({ text: '', images: [] }),
      cropByCaptions: cropByCaptionsOf(portOf()),
    };
    world.setChatFile('Каталог.pdf', new Uint8Array([1, 2, 3]));
    const out = await extractCatalogPhotos.execute(
      {
        items: [
          { sku: '104-1010', name: 'Чайная пара «Лилия»' },
          { sku: '4610093055793', name: 'Чайная пара «Орхидея»' },
          { name: 'Чайная пара «Пион»' },
        ],
      },
      world.deps,
      world.ctx,
    );
    const columns = out.found.flatMap((entry) => entry.photos.map((p) => p.fileName));
    const zip = world.deps.chat.outbox.flatMap((r) => ('file' in r ? [r.file] : []))[0];
    const buf = Buffer.from(zip?.content ?? new Uint8Array());
    const info = readEndOfCentralDirectory(buf, findEndOfCentralDirectory(buf));
    const names = readCentralEntries(buf, info.offset, info.total).map((e) => e.name);
    expect([...columns].sort()).toEqual([
      '104-1010.jpg', 'Чайная пара «Орхидея».jpg', 'Чайная пара «Пион».jpg',
    ].sort());
    expect([...names].sort()).toEqual([...columns].sort());
  });
});

describe('дубль артикула на пути инструмента', () => {
  async function run(items: { sku?: string; name: string }[]) {
    const world = await buildTemplateWorld();
    world.deps.catalogImages = {
      read: async () => ({ text: '', images: [] }),
      cropByCaptions: cropByCaptionsOf(portOf()),
    };
    world.setChatFile('Каталог.pdf', new Uint8Array([1, 2, 3]));
    return extractCatalogPhotos.execute({ items }, world.deps, world.ctx);
  }

  test('два товара с одним артикулом: вторая в «не найдено» с причиной, не молча', async () => {
    const out = await run([
      { sku: '104-1010', name: 'Чайная пара «Лилия»' },
      { sku: '104-1010', name: 'Чайная пара «Орхидея»' },
    ]);
    expect(out.found.map((f) => f.photos[0]?.fileName)).toEqual(['104-1010.jpg']);
    expect(out.notFound).toHaveLength(1);
    expect(out.notFound[0]?.sku).toContain('Орхидея');
    expect(out.notFound[0]?.reason).toContain('артикул совпадает с другим товаром');
    expect(out.message).toContain('артикул совпадает с другим товаром');
  });

  test('тот же товар дважды под одним артикулом - не дубль', async () => {
    const out = await run([
      { sku: '104-1010', name: 'Чайная пара «Лилия»' },
      { sku: '104-1010', name: 'Чайная пара «Лилия»' },
    ]);
    expect(out.found).toHaveLength(1);
    expect(out.notFound).toHaveLength(0);
  });
});

async function autoRun(table: string[][]) {
  const parser = {
    async parse() {
      return {
        text: '', tables: [table], needsOcr: false, hasHiddenContent: false,
        hiddenSheets: [], truncated: false, warnings: [],
      };
    },
  } as unknown as DocumentParser;
  const world = await buildTemplateWorld();
  world.deps.parser = parser;
  world.deps.catalogImages = {
    read: async () => ({ text: '', images: [] }),
    cropByCaptions: cropByCaptionsOf(portOf()),
  };
  world.setChatFile('прайс.csv', new Uint8Array([1]));
  const { workbookId = '' } = await prepareCleanTemplate.execute({}, world.deps, world.ctx);
  await transferTemplateRows.execute(
    {
      workbookId, file: 'прайс.csv', tableIndex: 0, headerRows: 1, overwrite: false,
      requestedByEmployee: false, stampManager: true,
      mapping: [{ from: 'Наименование', to: 'Название' }, { from: 'Артикул', to: 'Артикул' }],
    },
    world.deps,
    world.ctx,
  );
  world.setChatFile('Каталог.pdf', new Uint8Array([1]));
  const sent = await sendTemplateFile.execute({ workbookId }, world.deps, world.ctxOf('op-send'));
  const loaded = await loadWorkbook(world.deps, workbookId);
  const model = JSON.parse(new TextDecoder().decode(loaded.bytes)) as {
    cells: Record<string, Record<string, string>>;
  };
  const sheet = model.cells[SHEET_MAIN] ?? {};
  return { sent, photoCells: [12, 13, 14, 15].map((row) => sheet[`J${row}`]) };
}

describe('дубль артикула: общая проверка на оба пути', () => {
  const HEAD = ['Наименование', 'Артикул'];

  test('одинаковый штрихкод у двух вариантов: оба по названию, ничего не теряется', async () => {
    const { sent, photoCells } = await autoRun([
      HEAD,
      ['Чайная пара «Лилия»', '4610093055793'],
      ['Чайная пара «Орхидея»', '4610093055793'],
    ]);
    expect(sent.photos).toMatchObject({ requested: 2, found: 2, notFound: [] });
    expect(photoCells.slice(0, 2)).toEqual([
      'Чайная пара «Лилия».jpg',
      'Чайная пара «Орхидея».jpg',
    ]);
  });

  test('первая строка без названия не замораживает проверку: B первая, C дубль', async () => {
    const { sent, photoCells } = await autoRun([
      HEAD,
      ['', '104-1010'],
      ['Чайная пара «Лилия»', '104-1010'],
      ['Чайная пара «Орхидея»', '104-1010'],
    ]);
    expect(sent.photos?.notFound.join('\n')).toContain('Орхидея');
    expect(sent.photos?.message).toContain('артикул совпадает с другим товаром');
    expect(photoCells[2]).toBeUndefined();
  });

  test('регистр, nbsp, кавычки - не дубль; чужая дважды - одна запись', async () => {
    const { sent } = await autoRun([
      HEAD,
      ['Чайная пара «Лилия»', '104-1010a'],
      ['чайная\u00A0пара "лилия"', '104-1010A'],
      ['Чайная пара «Орхидея»', '104-1010A'],
      ['Чайная пара «Орхидея»', '104-1010a'],
    ]);
    expect(sent.photos?.notFound).toHaveLength(1);
    expect(sent.photos).toMatchObject({ requested: 2, found: 1 });
  });

  test('сравнение названий: ё/е и виды кавычек', () => {
    const rows = [
      { sku: 'A-1', name: 'Мёд «Липа»' },
      { sku: 'a-1', name: 'мед "липа"' },
      { sku: 'A-1', name: 'Мёд «Гречка»' },
    ];
    const out = splitDuplicateSkus(rows);
    expect(out.items).toHaveLength(2);
    expect(out.duplicates.map((d) => d.label)).toEqual(['A-1 (Мёд «Гречка»)']);
  });
});

describe('дубль артикула на пути авто-фото', () => {
  test('вторая строка с тем же артикулом и другим названием не берёт чужое фото', async () => {
    const table = [
      ['Наименование', 'Артикул'],
      ['Чайная пара «Лилия»', '104-1010'],
      ['Чайная пара «Орхидея»', '104-1010'],
      ['Чайная пара «Лилия»', '104-1010'],
    ];
    const parser = {
      async parse() {
        return {
          text: '', tables: [table], needsOcr: false, hasHiddenContent: false,
          hiddenSheets: [], truncated: false, warnings: [],
        };
      },
    } as unknown as DocumentParser;
    const world = await buildTemplateWorld();
    world.deps.parser = parser;
    world.deps.catalogImages = {
      read: async () => ({ text: '', images: [] }),
      cropByCaptions: cropByCaptionsOf(portOf()),
    };
    world.setChatFile('прайс.csv', new Uint8Array([1]));
    const { workbookId = '' } = await prepareCleanTemplate.execute({}, world.deps, world.ctx);
    await transferTemplateRows.execute(
      {
        workbookId, file: 'прайс.csv', tableIndex: 0, headerRows: 1, overwrite: false,
        requestedByEmployee: false, stampManager: true,
        mapping: [{ from: 'Наименование', to: 'Название' }, { from: 'Артикул', to: 'Артикул' }],
      },
      world.deps,
      world.ctx,
    );
    world.setChatFile('Каталог.pdf', new Uint8Array([1]));
    const sent = await sendTemplateFile.execute({ workbookId }, world.deps, world.ctxOf('op-send'));
    expect(sent.photos).toMatchObject({ requested: 2, found: 1 });
    expect(sent.photos?.notFound.join('\n')).toContain('Орхидея');
    expect(sent.photos?.message).toContain('артикул совпадает с другим товаром');
    const loaded = await loadWorkbook(world.deps, workbookId);
    const model = JSON.parse(new TextDecoder().decode(loaded.bytes)) as {
      cells: Record<string, Record<string, string>>;
    };
    const sheet = model.cells[SHEET_MAIN] ?? {};
    const photoCells = [sheet['J12'], sheet['J13'], sheet['J14']];
    expect(photoCells).toEqual(['104-1010.jpg', undefined, '104-1010.jpg']);
  });
});
