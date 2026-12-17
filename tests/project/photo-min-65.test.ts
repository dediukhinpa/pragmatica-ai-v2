import { describe, expect, test } from 'bun:test';
import type { DocumentParser } from '@business-ai/core';
import { prepareCleanTemplate } from '../../src/agents/site-export/prepare-clean-template';
import { sendTemplateFile } from '../../src/agents/site-export/send-template-file';
import { isServiceRow, splitItemName } from '../../src/agents/site-export/cell-text';
import { loadWorkbook } from '../../src/agents/site-export/template-store';
import { transferTemplateRows } from '../../src/agents/site-export/transfer-template-rows';
import { captionsOf, matchCells } from '../../src/assembly/catalog-caption-match';
import { cropByCaptionsOf, photoFileNameOf } from '../../src/assembly/catalog-photo-cropper';
import type { PdfLayoutPage, PdfLayoutPort } from '../../src/assembly/pdf-layout-client';
import {
  findEndOfCentralDirectory,
  readCentralEntries,
  readEndOfCentralDirectory,
} from '../../src/outgoing-guard-common';
import { SHEET_MAIN, THREAD_ID, buildTemplateWorld } from '../agents/site-template-support';

/**
 * Минимум .65: ячейка прайса с составом, служебные строки, имя файла, вес набора, причины и
 * повторная отправка каталога. Данные синтетические, формат ячеек как в боевой книге.
 */

const PNG_OLD = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const PNG_NEW = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9, 9, 9]);
const COMPOSITION = [
  '1. Десерт «Мармелад Малина», ТМ ЛАБОРАТОРИЯ, 120гр, в банке',
  '2. Драже "ФУНДУК", 120 гр',
  '5. Шоколад молочный "Кофейный", 25 гр Размер 24,5х17х6,5см',
].join('\n');
/** Название набора, вес в прайсе, вес в каталоге. */
const SETS = [
  ['Лунный свет', 500, 500],
  ['Зимняя сказка', 600, 640],
  ['Тёплый вечер', 450, 450],
] as const;

const cell = (title: string, grams: number) =>
  `Подарочный набор "${title}", ${grams} гр.\n${COMPOSITION}`;

const TABLE: string[][] = [
  ['Наименование', 'Артикул'],
  ...SETS.map(([title, grams], i) => [cell(title, grams), `46100000${i}`]),
  ['Итого', ''],
  ['', '0'],
  ['', '0 ₽'],
];

const parserOf = (table: string[][]): DocumentParser =>
  ({
    async parse() {
      return {
        text: '', tables: [table], needsOcr: false, hasHiddenContent: false,
        hiddenSheets: [], truncated: false, warnings: [],
      };
    },
  }) as unknown as DocumentParser;

function catalogPage(): PdfLayoutPage {
  const lines = SETS.flatMap(([title, , grams], i) => {
    const x0 = 60 + i * 250;
    return [
      { text: 'Подарочный набор', x0: x0 + 50, top: 287, x1: x0 + 146, bottom: 298 },
      { text: `«${title.toUpperCase()}» ${grams} г`, x0, top: 300, x1: x0 + 196, bottom: 311 },
    ];
  });
  return {
    number: 1, width: 842, height: 595, lines,
    images: [{ x0: 40, top: 105, x1: 800, bottom: 530, width_px: 1500, height_px: 850 }],
  };
}

/** Порт раскладки: страницы и байты фото задаются по байтам файла (первый байт - метка). */
const portOf = (pages: PdfLayoutPage[], photo: (mark: number) => Uint8Array): PdfLayoutPort => ({
  layout: async () => ({ ok: true, pageCount: pages.length, pages, truncated: false }),
  crop: async (file, regions) => ({
    ok: true,
    crops: regions.map((region) => ({
      id: region.id, status: 'ok' as const, bytes: photo(file.bytes[0] ?? 0),
      width: 300, height: 200, dpi: 144,
    })),
  }),
});

function zipNames(bytes: Uint8Array): string[] {
  const buf = Buffer.from(bytes);
  const info = readEndOfCentralDirectory(buf, findEndOfCentralDirectory(buf));
  return readCentralEntries(buf, info.offset, info.total).map((entry) => entry.name);
}

describe('название из ячейки с составом и служебные строки', () => {
  test('название с весом до нумерованного состава, остальное - состав', () => {
    const { name, rest } = splitItemName(cell('Лунный свет', 500));
    expect(name).toBe('Подарочный набор "Лунный свет", 500 гр');
    expect(rest.startsWith('1. Десерт')).toBe(true);
    const packed = '1.Шоколад "Б", 50 гр 2.Десерт "В" Размер 23х17см';
    expect(splitItemName(`Набор «А», 440 гр ${packed}`)).toEqual({
      name: 'Набор «А», 440 гр', rest: packed,
    });
  });

  test('режется только по составу: «Набор 12. Весна» и многострочное название целы', () => {
    expect(splitItemName('Набор 12. Весна, 500 г').name).toBe('Набор 12. Весна, 500 г');
    expect(splitItemName('Набор 12. Весна\n1. Десерт').rest).toBe('');
    expect(splitItemName('Ваза\nбольшая, 300 г')).toEqual({
      name: 'Ваза\nбольшая, 300 г',
      rest: '',
    });
    expect(splitItemName('Ваза\nбольшая\n1. Роза\n2. Тюльпан').name).toBe('Ваза большая');
  });

  test('«Итого/Всего/Сумма» целиком и нули - служебные; «Сумма ощущений» нет', () => {
    expect(isServiceRow(['Итого'])).toBe(true);
    expect(isServiceRow(['Всего:', '100'])).toBe(true);
    expect(isServiceRow(['0', '0 ₽', '0,00'])).toBe(true);
    expect(isServiceRow(['Сумма ощущений', '100'])).toBe(false);
    expect(isServiceRow(['Набор «А»', '4610093055793'])).toBe(false);
    expect(isServiceRow(['', ''])).toBe(false);
    // Строка с одним значением без цены не служебная: без эвристики её не выбросить.
    expect(isServiceRow(['Коробка-книжка, размер 28х22х5,5см'])).toBe(false);
  });

  test('имя файла длиннее 120 знаков: тип и текст в кавычках, запрещённые знаки в _', () => {
    const long = `Подарочный набор «Лунный свет» ${'очень длинная приписка '.repeat(8)}`;
    expect(photoFileNameOf(long)).toBe('Подарочный набор «Лунный свет».jpg');
    expect(photoFileNameOf('Набор "Лунный свет", 500 гр')).toBe('Набор _Лунный свет_, 500 гр.jpg');
  });
});

describe('вес набора и причины', () => {
  const crop = cropByCaptionsOf(portOf([catalogPage()], () => PNG_OLD));
  const run = (name: string) =>
    crop('К.pdf', new Uint8Array([1]), [{ key: 'k', name }]);

  test('набор: полное совпадение, одна подпись - фото с предупреждением о весе', async () => {
    const out = await run('Подарочный набор «Зимняя сказка», 600 гр');
    expect(out.status === 'ok' && out.photos).toHaveLength(1);
    expect(out.status === 'ok' && out.warnings).toEqual([
      'Подарочный набор «Зимняя сказка», 600 гр: вес в каталоге 640 г, в прайсе 600 г, проверьте',
    ]);
  });

  test('не набор с другим весом фото не получает, причина названа', async () => {
    const page = catalogPage();
    page.lines[1] = { ...page.lines[1]!, text: '«ЛУННЫЙ СВЕТ» 500 г' };
    page.lines[0] = { ...page.lines[0]!, text: 'Драже' };
    const out = await cropByCaptionsOf(portOf([page], () => PNG_OLD))(
      'К.pdf', new Uint8Array([1]), [{ key: 'k', name: 'Драже «Лунный свет», 550 гр' }],
    );
    expect(out.status === 'ok' && out.photos).toHaveLength(0);
    expect(out.status === 'ok' && out.notFound[0]?.reason).toBe('тип или вес товара другой');
  });

  test('две строки набора с разным весом при одной подписи: фото только совпавшему', () => {
    const caps = captionsOf(catalogPage());
    const exact = 'Подарочный набор «Лунный свет», 500 гр';
    const other = 'Подарочный набор «Лунный свет», 300 гр';
    for (const order of [[exact, other], [other, exact]]) {
      const got = matchCells(order.map((name) => ({ key: name, name })), caps);
      expect(got.get(exact)?.status).toBe('matched');
      expect(got.get(other)).toEqual({ status: 'not_found', reason: 'тип или вес товара другой' });
    }
    // Вес не совпал ни у одной из двух строк: фото нет ни у одной, причина названа.
    const a = 'Подарочный набор «Лунный свет», 300 гр';
    const b = 'Подарочный набор «Лунный свет», 400 гр';
    const none = matchCells([a, b].map((name) => ({ key: name, name })), caps);
    expect(none.get(a)?.status).toBe('not_found');
    expect(none.get(b)?.status).toBe('not_found');
    // Исключение остаётся для одиночной строки с расходящимся весом.
    const alone = matchCells([{ key: other, name: other }], caps).get(other);
    expect(alone?.status).toBe('matched');
  });

  test('набор с неполным совпадением названия вес не прощается', async () => {
    const out = await run('Подарочный набор «Зимняя сказка 2», 600 гр');
    expect(out.status === 'ok' && out.photos).toHaveLength(0);
  });
});

describe('прайс -> шаблон -> ZIP', () => {
  async function prepare() {
    const world = await buildTemplateWorld();
    world.deps.parser = parserOf(TABLE);
    world.setChatFile('прайс.csv', new Uint8Array([1]));
    const { workbookId = '' } = await prepareCleanTemplate.execute({}, world.deps, world.ctx);
    const transfer = await transferTemplateRows.execute(
      {
        workbookId, file: 'прайс.csv', tableIndex: 0, headerRows: 1, overwrite: false,
        requestedByEmployee: false, stampManager: true,
        mapping: [
          { from: 'Наименование', to: 'Название' },
          { from: 'Артикул', to: 'Артикул' },
        ],
      },
      world.deps,
      world.ctx,
    );
    return { world, workbookId, transfer };
  }

  /** Каталоги чата: одинаковые имена, разные файлы (fileId) и байты фото. */
  function catalogs(world: Awaited<ReturnType<typeof buildTemplateWorld>>, marks: number[]) {
    const bytesOf = new Map<number, Uint8Array>();
    marks.forEach((mark, at) => {
      bytesOf.set(100 + at, new Uint8Array([mark]));
      world.deps.botFiles?.remember(THREAD_ID, { botId: 1, fileId: 100 + at, name: 'Каталог.pdf' });
    });
    world.deps.attachments = {
      async fetchAttachments(request) {
        const id = request.botFiles?.[0]?.fileId ?? 0;
        const bytes = bytesOf.get(id) ?? new Uint8Array([1]);
        return {
          attachments: [{ name: 'Каталог.pdf', mime: 'application/pdf', bytes, source: 'bot' }],
          errors: [],
        };
      },
    };
  }

  async function send(marks: number[], pagesOf: (mark: number) => PdfLayoutPage[]) {
    const { world, workbookId, transfer } = await prepare();
    const pages = pagesOf(marks[0] ?? 1);
    world.deps.catalogImages = {
      read: async () => ({ text: '', images: [] }),
      cropByCaptions: cropByCaptionsOf({
        ...portOf(pages, (mark) => (mark === 2 ? PNG_NEW : PNG_OLD)),
        layout: async (file) => ({
          ok: true, pageCount: 1, truncated: false, pages: pagesOf(file.bytes[0] ?? 1),
        }),
      }),
    };
    catalogs(world, marks);
    const sent = await sendTemplateFile.execute({ workbookId }, world.deps, world.ctxOf('op-send'));
    const loaded = await loadWorkbook(world.deps, workbookId);
    const model = JSON.parse(new TextDecoder().decode(loaded.bytes)) as {
      cells: Record<string, Record<string, string>>;
    };
    const files = world.deps.chat.outbox.flatMap((r) => ('file' in r ? [r.file] : []));
    return { transfer, sent, sheet: model.cells[SHEET_MAIN] ?? {}, files };
  }

  test('название с весом, состав в описании, служебных строк нет', async () => {
    const { transfer } = await prepare();
    expect(transfer.rowsTransferred).toBe(3);
    expect(transfer.warnings.join('\n')).toContain('(строки прайса 5, 6, 7)');
  });

  test('один каталог: 3 фото, архив = колонке фото, вес набора на проверку', async () => {
    const { sent, sheet, files } = await send([1], () => [catalogPage()]);
    expect(sheet['H12']).toBe('Подарочный набор "Лунный свет", 500 гр');
    expect(Object.values(sheet).some((value) => /итого/i.test(String(value)))).toBe(false);
    const zip = files.find((file) => file.name.endsWith('.zip'));
    const names = zipNames(zip?.content ?? new Uint8Array());
    expect(names).toHaveLength(3);
    expect([sheet['J12'], sheet['J13'], sheet['J14']].sort()).toEqual([...names].sort());
    expect(sent.photos).toMatchObject({ status: 'sent', requested: 3, found: 3 });
    expect(sent.warnings?.join('\n')).toContain('вес в каталоге 640 г, в прайсе 600 г');
  });

  test('тот же PDF дважды (одинаковое имя): 3 фото, не «неоднозначно»', async () => {
    const { sent, files } = await send([1, 1], () => [catalogPage()]);
    expect(sent.photos).toMatchObject({ status: 'sent', requested: 3, found: 3 });
    const zip = files.find((file) => file.name.endsWith('.zip'));
    expect(zipNames(zip?.content ?? new Uint8Array())).toHaveLength(3);
  });

  test('старый и новый каталог с одним товаром: фото из нового', async () => {
    const one = (): PdfLayoutPage => {
      const page = catalogPage();
      return { ...page, lines: page.lines.slice(0, 2) };
    };
    const { sent, files } = await send([1, 2], () => [one()]);
    expect(sent.photos).toMatchObject({ requested: 3, found: 1 });
    const zip = files.find((file) => file.name.endsWith('.zip'));
    expect(zipNames(zip?.content ?? new Uint8Array())).toHaveLength(1);
    const bytes = zip?.content ? Buffer.from(zip.content) : Buffer.alloc(0);
    expect(bytes.includes(Buffer.from(PNG_NEW))).toBe(true);
    expect(sent.photos?.message).toContain('подпись с таким названием не найдена');
  });
});
