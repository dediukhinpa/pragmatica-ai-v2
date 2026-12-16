import { describe, expect, test } from 'bun:test';
import { createToolContext } from '@business-ai/core';
import {
  matchCatalogImages,
  type CatalogImageReader,
} from '../../src/agents/site-export/extract-catalog-photos';
import { fillTemplateRows } from '../../src/agents/site-export/fill-template-rows';
import { prepareCleanTemplate } from '../../src/agents/site-export/prepare-clean-template';
import { sendTemplateFile } from '../../src/agents/site-export/send-template-file';
import { SITE_EXPORT_PROMPT } from '../../src/agents/site-export/prompt';
import {
  findEndOfCentralDirectory,
  readCentralEntries,
  readEndOfCentralDirectory,
} from '../../src/outgoing-guard-common';
import {
  COLUMNS,
  THREAD_ID,
  USER_ID,
  buildBook,
  buildTemplateWorld,
} from '../agents/site-template-support';

/** Фото каталога по умолчанию и привязка по названию (срочное исправление 214). */

const SIDE = 200;
const PNG_HEAD = [
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52,
];

function png(seed: number): Uint8Array {
  const out = new Uint8Array(PNG_HEAD.length + 8 + 8);
  out.set(PNG_HEAD);
  new DataView(out.buffer).setUint32(PNG_HEAD.length, SIDE);
  new DataView(out.buffer).setUint32(PNG_HEAD.length + 4, SIDE);
  out[out.length - 1] = seed;
  return out;
}

const flags = {
  requestedByEmployee: false,
  confirmedByEmployee: false,
  overwrite: false,
  stampManager: true,
} as const;

function images(count: number) {
  return Array.from({ length: count }, (_, index) => ({
    placeholder: `[[IMAGE:${index + 1}]]`,
    bytes: png(index + 1),
    rendered: false,
  }));
}

function readerOf(text: string, count: number): CatalogImageReader {
  return {
    async read() {
      return {
        text,
        images: images(count).map((image, index) => ({
          ...image,
          index: index + 1,
          mime: 'image/png',
        })),
      };
    },
  };
}

interface ChatWorld {
  deps: { chat: { outboxOf(id: string): { file?: { name: string } }[] } };
}

function zipSent(world: ChatWorld) {
  return world.deps.chat.outboxOf(THREAD_ID).some((r) => r.file?.name.endsWith('.zip'));
}

function zipNames(bytes: Uint8Array): string[] {
  const buf = Buffer.from(bytes);
  const info = readEndOfCentralDirectory(buf, findEndOfCentralDirectory(buf));
  return readCentralEntries(buf, info.offset, info.total).map((entry) => entry.name);
}

describe('привязка по названию', () => {
  const catalog =
    '[[IMAGE:1]]\n\nКонфеты Ассорти шоколадные, коробка 200 г\n\n' +
    '[[IMAGE:2]]\n\nТрюфели классические, 12 шт\n\n' +
    '[[IMAGE:3]]\n\nАрт. ZX-77 Мармелад фруктовый\n\n';
  const picture = (n: number) => ({
    placeholder: `[[IMAGE:${n}]]`,
    bytes: png(n),
    rendered: false,
  });

  test('нет артикула рядом - фото берётся по названию позиции', () => {
    const { candidates } = matchCatalogImages(catalog, [picture(1), picture(2)], [
      { name: 'Конфеты ассорти шоколадные 200г' },
      { name: 'Трюфели классические' },
    ]);
    expect(candidates.map((c) => [c.sku, c.via])).toEqual([
      ['Конфеты ассорти шоколадные 200г', 'name'],
      ['Трюфели классические', 'name'],
    ]);
  });

  test('артикул приоритетнее названия', () => {
    const { candidates } = matchCatalogImages(catalog, [picture(3)], [
      { sku: 'ZX-77', name: 'Трюфели классические' },
      { name: 'Мармелад фруктовый' },
    ]);
    expect(candidates).toHaveLength(1);
    expect(candidates[0]).toMatchObject({ sku: 'ZX-77', via: 'sku' });
  });

  test('одно общее слово не привязывает: нужны почти все слова названия', () => {
    const { candidates } = matchCatalogImages(catalog, [picture(1)], [
      { name: 'Конфеты клубничные в глазури' },
    ]);
    expect(candidates).toHaveLength(0);
  });

  test('два одинаково подходящих названия - картинка не привязывается', () => {
    const { candidates, skipped } = matchCatalogImages(
      '[[IMAGE:1]]\n\nТрюфели классические и трюфели классические\n\n',
      [picture(1)],
      [{ name: 'Трюфели классические' }, { name: 'Классические трюфели' }],
    );
    expect(candidates).toHaveLength(0);
    expect(skipped.ambiguous).toBe(1);
  });
});

describe('sendTemplateFile: фото каталога по умолчанию', () => {
  const catalog =
    '[[IMAGE:1]]\n\nАрт. SKU-100 Чайный набор\n\n[[IMAGE:2]]\n\nКружка керамическая синяя\n\n';

  async function prepare(options: { columns?: typeof COLUMNS; pdf?: boolean } = {}) {
    const world = await buildTemplateWorld(
      options.columns === undefined ? {} : { diskBytes: buildBook({ columns: options.columns }) },
    );
    world.deps.catalogImages = readerOf(catalog, 2);
    world.setChatFile(options.pdf === false ? 'Прайс.xlsx' : 'Каталог.pdf', new Uint8Array([1]));
    const { workbookId = '' } = await prepareCleanTemplate.execute({}, world.deps, world.ctx);
    await fillTemplateRows.execute(
      {
        ...flags,
        workbookId,
        items: [
          {
            cells: [
              { column: 'Название', value: 'Чайный набор' },
              { column: 'Артикул', value: 'SKU-100' },
            ],
          },
          { cells: [{ column: 'Название', value: 'Кружка керамическая синяя' }] },
          {
            cells: [
              { column: 'Название', value: 'Свеча ароматическая' },
              { column: 'Артикул', value: 'NO-1' },
            ],
          },
        ],
      },
      world.deps,
      world.ctxOf('op-fill'),
    );
    return { world, workbookId };
  }

  test('есть колонки фото и PDF в чате: ZIP уходит вместе с файлом, счёт в ответе', async () => {
    const { world, workbookId } = await prepare();
    const out = await sendTemplateFile.execute({ workbookId }, world.deps, world.ctxOf('op-send'));
    expect(out.delivered).toBe(true);
    expect(out.photos).toMatchObject({ status: 'sent', requested: 3, found: 2 });
    expect(out.photos?.notFound).toEqual(['NO-1']);
    expect(out.warnings?.join(' ')).toContain('найдено для 2 из 3 позиций');
    const files = world.deps.chat
      .outboxOf(THREAD_ID)
      .flatMap((record) => (record.file ? [record.file] : []));
    const zip = files.find((file) => file.name.endsWith('.zip'));
    expect(zip).toBeDefined();
    expect(zipNames(zip?.content ?? new Uint8Array()).sort()).toEqual([
      'Кружка_керамическая_синяя.png',
      'SKU-100.png',
    ].sort());
    // Файл шаблона ушёл новой версией: имена фото записаны в колонку.
    expect(files.some((file) => file.name.endsWith('.xlsx'))).toBe(true);
    expect(out.revision).toBeGreaterThan(1);
    // Те же имена стоят в колонке «Основное фото» (J): строки 12 и 13 - первые две позиции.
    const book = files.filter((file) => file.name.endsWith('.xlsx')).at(-1);
    const cells = JSON.parse(new TextDecoder().decode(book?.content)).cells as Record<
      string,
      Record<string, string>
    >;
    const main = Object.values(cells).find((sheet) => sheet['H12'] !== undefined) ?? {};
    expect(main['J12']).toBe('SKU-100.png');
    expect(main['J13']).toBe('Кружка_керамическая_синяя.png');
    expect(main['J14']).toBeUndefined();
  });

  test('повторная выдача в том же ходе: архив второй раз не уходит', async () => {
    const { world, workbookId } = await prepare();
    await sendTemplateFile.execute({ workbookId }, world.deps, world.ctxOf('op-send'));
    const again = await sendTemplateFile.execute(
      { workbookId },
      world.deps,
      world.ctxOf('op-again'),
    );
    expect(again.alreadySent).toBe(true);
    const zips = world.deps.chat
      .outboxOf(THREAD_ID)
      .filter((record) => record.file?.name.endsWith('.zip'));
    expect(zips).toHaveLength(1);
  });

  test('в чате нет PDF-каталога: фото не готовятся, файл уходит как раньше', async () => {
    const { world, workbookId } = await prepare({ pdf: false });
    const out = await sendTemplateFile.execute({ workbookId }, world.deps, world.ctxOf('op-send'));
    expect(out.delivered).toBe(true);
    expect(out.photos).toBeUndefined();
    expect(zipSent(world)).toBe(false);
  });

  test('в шаблоне нет колонок фото: ZIP не готовится', async () => {
    const columns = COLUMNS.filter((column) => !/фото/i.test(column.text));
    const { world, workbookId } = await prepare({ columns });
    const out = await sendTemplateFile.execute({ workbookId }, world.deps, world.ctxOf('op-send'));
    expect(out.delivered).toBe(true);
    expect(out.photos).toBeUndefined();
    expect(zipSent(world)).toBe(false);
  });

  test('сбой чтения каталога не мешает выдать шаблон', async () => {
    const { world, workbookId } = await prepare();
    world.deps.catalogImages = {
      async read() {
        throw new Error('сервис документов недоступен');
      },
    };
    const out = await sendTemplateFile.execute({ workbookId }, world.deps, world.ctxOf('op-send'));
    expect(out.delivered).toBe(true);
    expect(out.photos?.status).toBe('failed');
    expect(out.warnings?.join(' ')).toContain('Фото из каталога не подобраны');
  });

  test('каталог без картинок позиций: ничего не отправляется, итог честный', async () => {
    const { world, workbookId } = await prepare();
    world.deps.catalogImages = readerOf('Просто текст без картинок', 0);
    const out = await sendTemplateFile.execute({ workbookId }, world.deps, world.ctxOf('op-send'));
    expect(out.photos).toMatchObject({ status: 'none_found', found: 0, requested: 3 });
    expect(zipSent(world)).toBe(false);
  });
});

describe('промпт', () => {
  test('фото из каталога по умолчанию и привязка по названию описаны', () => {
    expect(SITE_EXPORT_PROMPT).toContain('Фото из каталога идут по умолчанию');
    expect(SITE_EXPORT_PROMPT).toContain('по названию позиции');
  });
});

void createToolContext;
void USER_ID;
