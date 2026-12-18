import { describe, expect, test } from 'bun:test';
import { type CatalogImageReader } from '../../src/agents/site-export/extract-catalog-photos';
import { fillTemplateRows } from '../../src/agents/site-export/fill-template-rows';
import { prepareCleanTemplate } from '../../src/agents/site-export/prepare-clean-template';
import { sendTemplateFile } from '../../src/agents/site-export/send-template-file';
import {
  COLUMNS,
  THREAD_ID,
  buildBook,
  buildTemplateWorld,
} from '../agents/site-template-support';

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

/** Один файл шаблона за ход: без фото первым файл не уходит (бой site/2508, 18.12). */

const catalog =
  '[[IMAGE:1]]\n\nАрт. SKU-100 Чайный набор\n\n[[IMAGE:2]]\n\nКружка керамическая синяя\n\n';
const EMPTY_CATALOG = 'Просто текст без картинок';
const NEXT_TURN = 2;

async function prepare(options: { columns?: typeof COLUMNS; pdf?: boolean; found?: boolean } = {}) {
  const world = await buildTemplateWorld(
    options.columns === undefined ? {} : { diskBytes: buildBook({ columns: options.columns }) },
  );
  const none = options.found === false;
  world.deps.catalogImages = readerOf(none ? EMPTY_CATALOG : catalog, none ? 0 : 2);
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


function xlsxCount(world: Awaited<ReturnType<typeof prepare>>['world']): number {
  return world.deps.chat
    .outboxOf(THREAD_ID)
    .filter((record) => record.file?.name.endsWith('.xlsx')).length;
}

async function fillMore(world: Awaited<ReturnType<typeof prepare>>['world'], id: string) {
  await fillTemplateRows.execute(
    {
      ...flags,
      workbookId: id,
      items: [{ cells: [{ column: 'Название', value: 'Блюдце фарфоровое' }] }],
    },
    world.deps,
    world.ctxOf('op-fill-more'),
  );
}

describe('один файл шаблона за ход', () => {
  test('фото не найдены, книгу дополнили, отправили снова: файл ровно один', async () => {
    const { world, workbookId } = await prepare({ found: false });
    const first = await sendTemplateFile.execute({ workbookId }, world.deps, world.ctxOf('s1'));
    expect(first.delivered).toBe(false);
    expect(first.message).toContain('НЕ отправлен');
    expect(xlsxCount(world)).toBe(0);
    await fillMore(world, workbookId);
    const second = await sendTemplateFile.execute({ workbookId }, world.deps, world.ctxOf('s2'));
    expect(second.delivered).toBe(true);
    expect(xlsxCount(world)).toBe(1);
  });

  test('фото не нужны (повтор без изменений): файл уходит со второго вызова, один', async () => {
    const { world, workbookId } = await prepare({ found: false });
    await sendTemplateFile.execute({ workbookId }, world.deps, world.ctxOf('s1'));
    const second = await sendTemplateFile.execute({ workbookId }, world.deps, world.ctxOf('s2'));
    expect(second.delivered).toBe(true);
    const third = await sendTemplateFile.execute({ workbookId }, world.deps, world.ctxOf('s3'));
    expect(third.alreadySent).toBe(true);
    expect(xlsxCount(world)).toBe(1);
  });

  test('ход оборван после отказа: следующий ход отправляет файл, один раз', async () => {
    const { world, workbookId } = await prepare({ found: false });
    const held = await sendTemplateFile.execute({ workbookId }, world.deps, world.ctxOf('s1'));
    expect(held.delivered).toBe(false);
    expect(held.message).toBeTruthy();
    const nextTurn = { ...world.ctxOf('s2'), turnNumber: NEXT_TURN };
    world.deps.catalogImages = readerOf(catalog, 2);
    const out = await sendTemplateFile.execute({ workbookId }, world.deps, nextTurn);
    expect(out.delivered).toBe(true);
    expect(xlsxCount(world)).toBe(1);
  });

  test('фото найдены с первого раза: один файл сразу, с фото', async () => {
    const { world, workbookId } = await prepare();
    const out = await sendTemplateFile.execute({ workbookId }, world.deps, world.ctxOf('s1'));
    expect(out.delivered).toBe(true);
    expect(out.photos).toMatchObject({ status: 'sent', found: 2 });
    expect(xlsxCount(world)).toBe(1);
  });

  test('нет каталога в чате: файл уходит сразу, без задержки', async () => {
    const { world, workbookId } = await prepare({ pdf: false });
    const out = await sendTemplateFile.execute({ workbookId }, world.deps, world.ctxOf('s1'));
    expect(out.delivered).toBe(true);
    expect(xlsxCount(world)).toBe(1);
  });
});
