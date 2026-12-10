import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ExportedFile, TableExporter } from '@business-ai/core';
import { supplierTemplateLoader } from '../../src/assembly/supplier-template-loader';
import { blankWorkbookBytes, blankWorkbookReads } from '../../src/template-blank';
import { countTemplateBraces } from '../../src/template-blank-tags';
import { UNFILLED_FIELD_MARKER } from '../../src/unfilled-field-marker';
import { partXml, syntheticXlsx, xlsxTexts } from './template-blank-support';

/**
 * patch-147: книги xlsx, которые уходят сотруднику бланком с диска (шаблон поставщиков, шаблон
 * сайта до заполнения), не несут сырых меток. Синтетика, файлы - во временном каталоге теста.
 */

const MARK = UNFILLED_FIELD_MARKER;
const TAGGED = syntheticXlsx(
  ['<si><t>Поставщик {{supplier_name}}</t></si>', '<si><t>Артикул</t></si>'],
  '<worksheet><sheetData/></worksheet>',
);
const CLEAN = syntheticXlsx(['<si><t>Артикул</t></si>'], '<worksheet><sheetData/></worksheet>');
const STRAY = syntheticXlsx(['<si><t>Итог }} без пары</t></si>'], '<worksheet/>');
const dir = mkdtempSync(join(tmpdir(), 'blank-147-'));

afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** Выгрузка таблиц, собирающая «шаблон кодом»: тест видит, что сработал запасной путь. */
const builtTemplate: ExportedFile = {
  fileName: 'Шаблон_поставщика.xlsx',
  mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  bytes: new Uint8Array([1, 2, 3]),
};
const exporter = { export: async () => builtTemplate } as unknown as TableExporter;

describe('blankWorkbookBytes', () => {
  test('метки - «[ЗАПОЛНИТЬ]», без меток и не zip - те же байты', () => {
    const blank = blankWorkbookBytes(TAGGED);
    expect(countTemplateBraces(blank)).toBe(0);
    expect(xlsxTexts(partXml(blank, 'xl/sharedStrings.xml'))).toEqual([
      `Поставщик ${MARK}`,
      'Артикул',
    ]);
    expect(blankWorkbookBytes(CLEAN)).toBe(CLEAN);
    const legacy = new Uint8Array([0xd0, 0xcf, 0x11, 0xe0]);
    expect(blankWorkbookBytes(legacy)).toBe(legacy);
  });

  test('битая книга - байты как есть (чистка не останавливает выдачу)', () => {
    const broken = TAGGED.slice(0, TAGGED.length - 30);
    expect(blankWorkbookBytes(broken)).toBe(broken);
  });
});

describe('шаблон сайта читается бланком', () => {
  test('xlsx с метками - маркер, прочие файлы и stat не меняются', async () => {
    const files = {
      read: async (path: string) => (path.endsWith('.xlsx') ? TAGGED : new Uint8Array([7])),
      stat: async () => null,
    };
    const reads = blankWorkbookReads(files);
    expect(countTemplateBraces(await reads.read('Шаблоны/Сайт.xlsx'))).toBe(0);
    expect(Array.from(await reads.read('Шаблоны/Сайт.docx'))).toEqual([7]);
    expect(await reads.stat('Шаблоны/Сайт.xlsx')).toBeNull();
  });
});

describe('шаблон поставщиков с диска', () => {
  const loadFrom = (bytes: Uint8Array, name: string, events: string[]) => {
    const path = join(dir, name);
    writeFileSync(path, bytes);
    return supplierTemplateLoader(path, exporter, (event) => events.push(event))();
  };

  test('метки в файле - уходит бланк с «[ЗАПОЛНИТЬ]»', async () => {
    const events: string[] = [];
    const file = await loadFrom(TAGGED, 'tagged.xlsx', events);
    expect(countTemplateBraces(file.bytes)).toBe(0);
    expect(partXml(file.bytes, 'xl/sharedStrings.xml')).toContain(`Поставщик ${MARK}`);
    expect(events).toEqual([]);
  });

  test('скобки без пары - событие, уходит шаблон, собранный кодом', async () => {
    const events: string[] = [];
    const file = await loadFrom(STRAY, 'stray.xlsx', events);
    expect(file).toBe(builtTemplate);
    expect(events).toEqual(['template_blank_tags_left']);
  });

  test('без меток - файл с диска байт в байт', async () => {
    const events: string[] = [];
    const file = await loadFrom(CLEAN, 'clean.xlsx', events);
    expect(Array.from(file.bytes)).toEqual(Array.from(CLEAN));
    expect(events).toEqual([]);
  });
});
