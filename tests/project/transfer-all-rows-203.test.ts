import { describe, expect, test } from 'bun:test';
import { HttpDocumentParser, MemoryDocumentParser } from '@business-ai/adapters';
import type { ImageAttachment, ImageReader, ImageReadItem } from '@business-ai/core';
import {
  IMAGES_SKIPPED_WARNING,
  TextRowsFirstTableParser,
  hasTextRows,
} from '../../src/assembly/document-parsers';
import {
  TOOL_SUMMARY_FAMILIES,
  asksAboutRemaining,
  fakeSummaryFamily,
} from '../../src/assembly/tool-summary-guard';
import { createSiteExportAgent } from '../../src/agents/site-export/declaration';
import { prepareCleanTemplate } from '../../src/agents/site-export/prepare-clean-template';
import { loadWorkbook } from '../../src/agents/site-export/template-store';
import {
  TRANSFER_CHUNK_ITEMS,
  transferTemplateRows,
} from '../../src/agents/site-export/transfer-template-rows';
import {
  SHEET_MAIN,
  buildTemplateWorld,
  type TemplateWorld,
} from '../agents/site-template-support';

/**
 * Бой .51 (срочно 203): прайс чайных пар на ~200 строк заполнен на 30, затем вопрос «загружать
 * ли оставшиеся ~170?»; до того шесть проходов зрения по картинкам прайса, где текст строк уже
 * есть. Данные синтетические.
 */

const FIRST_ROW = 12;
const base = {
  tableIndex: 0,
  headerRows: 1,
  overwrite: false,
  requestedByEmployee: false,
  stampManager: true,
} as const;
const MAPPING = [
  { from: 'Наименование', to: 'Название' },
  { from: 'Артикул', to: 'Артикул' },
];

function priceCsv(count: number): Uint8Array {
  const rows = Array.from({ length: count }, (_, n) => `Чайная пара ${n + 1},TP-${n + 1}`);
  return new TextEncoder().encode(['Наименование,Артикул', ...rows].join('\n'));
}

async function setup(count: number): Promise<{ world: TemplateWorld; id: string }> {
  const world = await buildTemplateWorld();
  world.deps.parser = new MemoryDocumentParser();
  world.setChatFile('чайные пары.csv', priceCsv(count));
  const out = await prepareCleanTemplate.execute({}, world.deps, world.ctx);
  return { world, id: out.workbookId ?? '' };
}

async function cells(world: TemplateWorld, id: string) {
  const loaded = await loadWorkbook(world.deps, id);
  const model = JSON.parse(new TextDecoder().decode(loaded.bytes)) as {
    cells: Record<string, Record<string, string | number>>;
  };
  return model.cells[SHEET_MAIN] ?? {};
}

describe('перенос всех позиций прайса без вопроса об остальных', () => {
  test('200 строк прайса одним вызовом: перенесены все, продолжения нет', async () => {
    const { world, id } = await setup(200);
    const out = await transferTemplateRows.execute(
      { ...base, workbookId: id, mapping: MAPPING },
      world.deps,
      world.ctx,
    );
    expect(out.status).toBe('ok');
    expect(out.rowsRead).toBe(200);
    expect(out.rowsTransferred).toBe(200);
    expect(out.nextRow).toBeUndefined();
    const sheet = await cells(world, id);
    expect(sheet[`H${FIRST_ROW}`]).toBe('Чайная пара 1');
    expect(sheet[`H${FIRST_ROW + 199}`]).toBe('Чайная пара 200');
  });

  test('больше порции записи: код сам идёт порциями до конца, без nextRow', async () => {
    const total = TRANSFER_CHUNK_ITEMS * 2 + 150;
    const { world, id } = await setup(total);
    const out = await transferTemplateRows.execute(
      { ...base, workbookId: id, mapping: MAPPING },
      world.deps,
      world.ctx,
    );
    expect(out.status).toBe('ok');
    expect(out.rowsTransferred).toBe(total);
    expect(out.nextRow).toBeUndefined();
    expect(out.revision).toBe(3);
    const sheet = await cells(world, id);
    expect(sheet[`H${FIRST_ROW + total - 1}`]).toBe(`Чайная пара ${total}`);
  }, 60_000);

  test('агент: перенос в инструментах, промпт запрещает вопрос про остальные', () => {
    const agent = createSiteExportAgent({ model: 'm' });
    expect(agent.tools.map((tool) => tool.name)).toContain('transferTemplateRows');
    expect(agent.prompt).toContain('ВСЕ\n   позиции файла, без вопросов');
    expect(agent.prompt).toContain('сначала\n   transferTemplateRows');
  });
});

describe('страховка: вопрос «загружать ли оставшиеся» не доходит до сотрудника', () => {
  const asked = [
    'Заполнено 30 из ~200 позиций. Загружать ли оставшиеся ~170?',
    'Перенести остальные 170 позиций?',
    'Продолжить загрузку оставшихся позиций?',
  ];
  const fine = [
    'Остальные колонки оставить пустыми?',
    'Перенесено 200 из 200 позиций.',
    'Какой столбец взять за название?',
    'Нужна ли цена с НДС?',
    'Какой шаблон использовать?',
    'Все 200 позиций перенесены. Продолжить с другим файлом?',
    'Перенос закончен. Продолжить?',
  ];
  for (const text of asked) {
    test(`ловится: ${text}`, () => {
      const lower = text.toLowerCase().replaceAll('ё', 'е');
      expect(asksAboutRemaining(lower)).toBe(true);
      // Вызовы хода не оправдывают вопрос: семейство безусловное.
      const family = fakeSummaryFamily(lower, new Set(['transferTemplateRows']));
      expect(family?.id).toBe('remaining_question');
    });
  }
  for (const text of fine) {
    test(`не ловится: ${text}`, () => {
      expect(asksAboutRemaining(text.toLowerCase())).toBe(false);
    });
  }
  test('принуждение называет инструмент и запрещает вопрос', () => {
    const family = TOOL_SUMMARY_FAMILIES.find((item) => item.id === 'remaining_question');
    expect(family?.unconditional).toBe(true);
    expect(family?.forceText).toContain('transferTemplateRows');
    expect(family?.forceText).toContain('вопрос про остальные запрещён');
  });
});

describe('зрение не гоняется по картинкам таблицы, где текст строк уже есть', () => {
  const PLACEHOLDER = '[[IMAGE:1]]';
  const textTable = (rows: number): string =>
    [
      '| Наименование | Цена |',
      '|---|---|',
      ...Array.from({ length: rows }, (_, n) => `| Чайная пара ${n + 1} | ${100 + n} |`),
      PLACEHOLDER,
    ].join('\n');
  const pictureTable = '| 1 | 2 |\n|---|---|\n| 10 | 20 |\n' + PLACEHOLDER;

  function rig(markdown: string) {
    const calls = { parse: [] as boolean[], seen: [] as string[] };
    const fetchFn = async (_url: string, init: RequestInit): Promise<Response> => {
      const form = init.body as FormData;
      calls.parse.push(form.get('extract_images') === 'true');
      const images =
        form.get('extract_images') === 'true'
          ? [
              {
                index: 1,
                placeholder: PLACEHOLDER,
                mime: 'image/png',
                bytes_b64: Buffer.from('x').toString('base64'),
                location: 'лист 1',
                rendered: false,
              },
            ]
          : [];
      return Response.json({
        format: 'xlsx',
        markdown,
        sections: [],
        needs_ocr: false,
        has_hidden_content: false,
        warnings: [],
        ...(images.length === 0 ? {} : { images }),
      });
    };
    const reader: ImageReader = {
      async describe(images: readonly ImageAttachment[]) {
        calls.seen.push(...images.map((image) => image.name));
        const items = images.map(
          (image): ImageReadItem => ({
            name: image.name,
            source: image.source,
            status: 'ok',
            text: '| Товар | Цена |\n|---|---|\n| Блокнот | 40 |',
          }),
        );
        return { items, usage: { inputTokens: 0, outputTokens: 0, images: images.length } };
      },
    };
    const source = new HttpDocumentParser({ baseUrl: 'http://documents.test', fetchFn });
    return { calls, parser: new TextRowsFirstTableParser(source, reader) };
  }

  test('xlsx с текстом строк: картинки зрению не уходят, предупреждение есть', async () => {
    const { calls, parser } = rig(textTable(40));
    const parsed = await parser.parse('прайс.xlsx', new Uint8Array([1]));
    expect(calls.seen).toEqual([]);
    expect(calls.parse).toEqual([false]);
    expect(parsed.warnings).toContain(IMAGES_SKIPPED_WARNING);
    expect(parsed.tables[0]).toHaveLength(41);
  });

  test('повторные проходы по одному файлу тоже без зрения', async () => {
    const { calls, parser } = rig(textTable(40));
    for (let pass = 0; pass < 6; pass += 1) {
      await parser.parse('прайс.xlsx', new Uint8Array([1]));
    }
    expect(calls.seen).toEqual([]);
  });

  test('прайс - реальные картинки без текста строк: зрение читает, как раньше', async () => {
    const { calls, parser } = rig(pictureTable);
    const parsed = await parser.parse('прайс.xlsx', new Uint8Array([1]));
    expect(calls.seen).toHaveLength(1);
    expect(parsed.warnings).not.toContain(IMAGES_SKIPPED_WARNING);
  });

  test('не таблица (docx) идёт прежним путём с чтением картинок', async () => {
    const { calls, parser } = rig(textTable(40));
    await parser.parse('договор.docx', new Uint8Array([1]));
    expect(calls.seen).toHaveLength(1);
  });

  test('hasTextRows: числа и пустые строки текстом не считаются', () => {
    const doc = (tables: string[][][]) =>
      ({ tables, text: '', needsOcr: false, hasHiddenContent: false, hiddenSheets: [],
        truncated: false, warnings: [] }) as Parameters<typeof hasTextRows>[0];
    expect(hasTextRows(doc([[['1', '2'], ['3', '4'], ['', '']]]))).toBe(false);
    const named = Array.from({ length: 5 }, (_, n) => [`Товар ${n}`, '1']);
    expect(hasTextRows(doc([named]))).toBe(true);
    expect(hasTextRows(doc([named.slice(0, 4)]))).toBe(false);
  });
});
