import { describe, expect, test } from 'bun:test';
import { encodeMemoryWorkbook } from '@business-ai/adapters';
import type {
  DocumentParser,
  ExportedFile,
  ParsedDocument,
  TableExporter,
  TableSheet,
} from '@business-ai/core';
import { loadWorkbook } from '../../src/agents/site-export/template-store';
import { openChatTemplate } from '../../src/agents/site-export/open-chat-template';
import { isXlsName, xlsAsXlsx, xlsxNameOf } from '../../src/agents/site-export/xls-template';
import { buildBook, buildTemplateWorld, headersOf } from '../agents/site-template-support';

/**
 * patch-172: шаблон в старом формате .xls открывается как рабочая книга (через перевод в xlsx),
 * а не читается как материал. Синтетика: вымышленные позиции.
 */

const HEADER_ROW = 11;
const XLS_BYTES = new TextEncoder().encode('xls-синтетика');
const ITEMS = 300;

/** Таблица «как из .xls»: пояснение, пустые строки, шапка в 11-й строке, позиции ниже. */
function xlsTable(items: number): string[][] {
  const width = 9;
  const row = (cells: Record<number, string>): string[] =>
    Array.from({ length: width }, (_, index) => cells[index] ?? '');
  const table: string[][] = [row({ 0: 'Пояснение к шаблону' })];
  while (table.length < HEADER_ROW - 1) table.push(row({}));
  table.push(row({ 0: 'Раздел', 7: 'Название', 8: 'Артикул' }));
  for (let index = 1; index <= items; index += 1) {
    table.push(row({ 7: `Плед флисовый ${index}`, 8: `ART-${index}` }));
  }
  return table;
}

const parsedOf = (tables: string[][][]): ParsedDocument => ({
  text: '',
  tables,
  needsOcr: false,
  hasHiddenContent: false,
  hiddenSheets: [],
  truncated: false,
  warnings: [],
});

/** Буквы колонки по номеру с 1. */
function letterOf(column: number): string {
  let rest = column;
  let letters = '';
  while (rest > 0) {
    const index = (rest - 1) % 26;
    letters = String.fromCharCode(65 + index) + letters;
    rest = Math.floor((rest - 1) / 26);
  }
  return letters;
}

/**
 * Экспорт-заглушка: лист - в книгу заглушки рабочей книги, строка листа N - строка книги N
 * (шапка листа - строка 1). Так видно, что перевод не сдвигает строки.
 */
class CapturingExporter implements TableExporter {
  sheets: readonly TableSheet[] = [];

  async export(
    sheets: readonly TableSheet[],
    _format: string,
    name: string,
  ): Promise<ExportedFile> {
    this.sheets = sheets;
    const [first] = sheets;
    if (first === undefined) throw new Error('нет листов');
    const cells: Record<string, string> = {};
    [first.columns, ...first.rows].forEach((row, rowIndex) => {
      row.forEach((value, column) => {
        if (value === '' || value === null) return;
        cells[`${letterOf(column + 1)}${rowIndex + 1}`] = String(value);
      });
    });
    const bytes = encodeMemoryWorkbook({
      sheets: [first.name],
      headerRow: HEADER_ROW,
      headers: headersOf(),
      cells: { [first.name]: cells },
    });
    return { fileName: `${name}.xlsx`, mimeType: 'application/xlsx', bytes };
  }
}

async function worldWithXls(tables: string[][][]) {
  const world = await buildTemplateWorld();
  const exporter = new CapturingExporter();
  const parser: DocumentParser = { parse: async () => parsedOf(tables) };
  world.deps = { ...world.deps, parser, tableExporter: exporter };
  return { world, exporter };
}

describe('шаблон .xls', () => {
  test('имена: .xls - да, .xlsx и .xlsm - нет; имя xlsx на месте .xls', () => {
    expect(isXlsName('Шаблон сайта.XLS')).toBe(true);
    expect(isXlsName('шаблон.xlsx')).toBe(false);
    expect(isXlsName('шаблон.xlsm')).toBe(false);
    expect(xlsxNameOf('Шаблон сайта.xls')).toBe('Шаблон сайта.xlsx');
  });

  test('в чате только .xls: открыт как книга, строки на месте, все позиции', async () => {
    const { world, exporter } = await worldWithXls([xlsTable(ITEMS)]);
    world.setChatFile('Шаблон сайта.xls', XLS_BYTES);
    const out = await openChatTemplate.execute({}, world.deps, world.ctx);
    expect(out.status).toBe('ok');
    expect(out.fileName).toBe('Шаблон сайта.xlsx');
    expect(out.summary?.headersMissing).toBe(false);
    // Шапка осталась 11-й строкой, позиции - сразу под ней, без потерь.
    expect(out.summary?.firstFreeRow).toBe(HEADER_ROW + ITEMS + 1);
    expect(exporter.sheets[0]?.rows).toHaveLength(HEADER_ROW - 1 + ITEMS);
    expect(out.warnings?.join(' ')).toContain('.xls');
    const loaded = await loadWorkbook(world.deps, out.workbookId ?? '');
    expect(loaded.record.fileName).toBe('Шаблон сайта.xlsx');
    expect(loaded.record.source).toBe('chat_file');
  });

  test('.xls по имени тоже открывается', async () => {
    const { world } = await worldWithXls([xlsTable(5)]);
    world.setChatFile('прайс заказчика.xls', XLS_BYTES);
    const out = await openChatTemplate.execute(
      { name: 'прайс заказчика.xls' },
      world.deps,
      world.ctx,
    );
    expect(out.status).toBe('ok');
    expect(out.fileName).toBe('прайс заказчика.xlsx');
  });

  test('xlsx в чате - прежний путь без перевода', async () => {
    const { world, exporter } = await worldWithXls([xlsTable(5)]);
    world.setChatFile('мой.xlsx', buildBook());
    const out = await openChatTemplate.execute({}, world.deps, world.ctx);
    expect(out.status).toBe('ok');
    expect(out.fileName).toBe('мой.xlsx');
    expect(exporter.sheets).toEqual([]);
    expect(out.warnings).toBeUndefined();
  });

  test('в .xls нет таблиц или нет экспорта - not_xlsx с понятной причиной', async () => {
    const { world } = await worldWithXls([]);
    world.setChatFile('пусто.xls', XLS_BYTES);
    const empty = await openChatTemplate.execute({}, world.deps, world.ctx);
    expect(empty.status).toBe('not_xlsx');
    expect(empty.message).toContain('таблиц');
    const none = { parser: undefined, tableExporter: undefined };
    const bare = await xlsAsXlsx(none, 'a.xls', XLS_BYTES);
    expect(bare.ok).toBe(false);
  });
});
