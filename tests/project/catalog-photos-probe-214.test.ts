import { describe, expect, test } from 'bun:test';
import type { DocumentParser } from '@business-ai/core';
import {
  parseCatalogProbeArgs,
  probeItemsOf,
  runCatalogProbe,
} from '../../src/catalog-photos-probe';
import { BACKGROUND_COMMAND_NAMES, runBackgroundCommand } from '../../src/background-cli';
import type { BackgroundCommands } from '../../src/background-wiring';

/** Проба фото каталога (задача 214): только считает, ничего не пишет и не отправляет. */

const SIDE = 200;
const HEAD = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52];
function png(seed: number): Uint8Array {
  const out = new Uint8Array(HEAD.length + 16);
  out.set(HEAD);
  new DataView(out.buffer).setUint32(HEAD.length, SIDE);
  new DataView(out.buffer).setUint32(HEAD.length + 4, SIDE);
  out[out.length - 1] = seed;
  return out;
}

const CATALOG_TEXT =
  '[[IMAGE:1]]\n\nАрт. SKU-100 Чайный набор\n\n[[IMAGE:2]]\n\nКружка керамическая синяя\n\n';
const reader = {
  async read() {
    return {
      text: CATALOG_TEXT,
      images: [1, 2].map((n) => ({
        index: n,
        placeholder: `[[IMAGE:${n}]]`,
        mime: 'image/png',
        bytes: png(n),
        rendered: false,
      })),
    };
  },
};
const TABLE = [
  ['Прайс'],
  ['Артикул', 'Наименование', 'Цена'],
  ['SKU-100', 'Чайный набор', '500'],
  ['', 'Кружка керамическая синяя', '200'],
  ['NO-1', 'Свеча ароматическая', '100'],
];
const parser = {
  async parse() {
    return {
      text: '',
      tables: [TABLE],
      needsOcr: false,
      hasHiddenContent: false,
      hiddenSheets: [],
      truncated: false,
      warnings: [],
    };
  },
} as unknown as DocumentParser;

describe('catalog-photos-probe', () => {
  test('позиции прайса берутся по шапке с артикулом и названием', () => {
    expect(probeItemsOf([TABLE])).toEqual([
      { sku: 'SKU-100', name: 'Чайный набор' },
      { name: 'Кружка керамическая синяя' },
      { sku: 'NO-1', name: 'Свеча ароматическая' },
    ]);
  });

  test('разбор аргументов', () => {
    expect(parseCatalogProbeArgs(['a.pdf'])).toEqual({ catalog: 'a.pdf' });
    expect(parseCatalogProbeArgs(['a.pdf', 'p.xlsx'])).toEqual({
      catalog: 'a.pdf',
      price: 'p.xlsx',
    });
    expect('error' in parseCatalogProbeArgs([])).toBe(true);
    expect('error' in parseCatalogProbeArgs(['a.pdf', '--apply'])).toBe(true);
  });

  test('цифры найдено/нет по артикулу и названию; файлы только через readFile', async () => {
    const lines: string[] = [];
    const read: string[] = [];
    const code = await runCatalogProbe(
      { catalog: '/x/Каталог.pdf', price: '/x/Прайс.xlsx' },
      {
        reader,
        parser,
        readFile: async (path) => {
          read.push(path);
          return new Uint8Array([1]);
        },
      },
      (line) => lines.push(line),
    );
    expect(code).toBe(0);
    expect(read).toEqual(['/x/Прайс.xlsx', '/x/Каталог.pdf']);
    const text = lines.join('\n');
    expect(text).toContain('позиций в прайсе: 3 (с артикулом 2, только с названием 1)');
    expect(text).toContain('найдено фото: 2 из 3 (по артикулу 1, по названию 1)');
    expect(text).toContain('не найдено: 1');
    expect(text).toContain('без фото: NO-1');
  });

  test('без прайса считаются только картинки каталога', async () => {
    const lines: string[] = [];
    const code = await runCatalogProbe(
      { catalog: 'Каталог.pdf' },
      { reader, parser: undefined, readFile: async () => new Uint8Array([1]) },
      (line) => lines.push(line),
    );
    expect(code).toBe(0);
    expect(lines.join('\n')).toContain('картинок: 2');
    expect(lines.join('\n')).toContain('прайс не задан');
  });

  test('не PDF - отказ; команда зарегистрирована в диспетчере и ничего не пишет', async () => {
    const lines: string[] = [];
    expect(
      await runCatalogProbe(
        { catalog: 'Каталог.xlsx' },
        { reader, parser, readFile: async () => new Uint8Array() },
        (line) => lines.push(line),
      ),
    ).toBe(1);
    expect(BACKGROUND_COMMAND_NAMES).toContain('catalog-photos-probe');
    const commands = {
      mailBackfill: {},
      mailSurvey: () => undefined,
      catalogProbe: { reader, parser },
    } as unknown as BackgroundCommands;
    const out: string[] = [];
    const code = await runBackgroundCommand(
      'catalog-photos-probe',
      ['К.pdf'],
      commands,
      { bitrix24Configured: false, ownCompanyRequisitesConfigured: false },
      (line) => out.push(line),
      { readFile: async () => new Uint8Array([1]) },
    );
    expect(code).toBe(0);
    expect(out.join('\n')).toContain('картинок: 2');
  });
});


describe('проба: вырезка по координатам подписей (.63)', () => {
  const cropReader = {
    ...reader,
    async cropByCaptions(_name: string, _bytes: Uint8Array, items: readonly { key: string }[]) {
      const hit = items.filter((item) => item.key === 'Чайный набор');
      return {
        status: 'ok' as const,
        photos: hit.map((item) => ({ key: item.key, fileName: `${item.key}.jpg`, bytes: png(7) })),
        notFound: items
          .filter((item) => item.key !== 'Чайный набор')
          .map((item) => ({ key: item.key, reason: 'подпись с таким названием не найдена' })),
        warnings: [],
      };
    },
  };

  test('короткие названия из прайса уходят в вырезку, итог со счётом и причинами', async () => {
    const lines: string[] = [];
    const written: string[] = [];
    const code = await runCatalogProbe(
      { catalog: '/x/Каталог.pdf', price: '/x/прайс.xlsx', samplesDir: '/tmp/s' },
      {
        reader: cropReader,
        parser,
        readFile: async () => new Uint8Array([1]),
        writeFile: async (path) => void written.push(path),
      },
      (line) => lines.push(line),
    );
    expect(code).toBe(0);
    const text = lines.join('\n');
    expect(text).toContain('найдено фото: 1 из 3');
    expect(text).toContain('2: подпись с таким названием не найдена');
    expect(written).toEqual(['/tmp/s/Чайный набор.jpg']);
  });

  test('вырезка недоступна - причина и прежняя привязка', async () => {
    const lines: string[] = [];
    await runCatalogProbe(
      { catalog: '/x/Каталог.pdf', price: '/x/прайс.xlsx' },
      {
        reader: {
          ...reader,
          cropByCaptions: async () => ({ status: 'unavailable' as const, reason: 'status 404' }),
        },
        parser,
        readFile: async () => new Uint8Array([1]),
      },
      (line) => lines.push(line),
    );
    expect(lines.join('\n')).toContain('вырезка по координатам недоступна: status 404');
    expect(lines.join('\n')).toContain('найдено фото:');
  });
});
