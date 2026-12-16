import { describe, expect, test } from 'bun:test';
import { encodeMemoryWorkbook, type MemoryWorkbookModel } from '@business-ai/adapters';
import { openChatTemplate } from '../../src/agents/site-export/open-chat-template';
import { prepareCleanTemplate } from '../../src/agents/site-export/prepare-clean-template';
import { buildSiteExportPrompt } from '../../src/agents/site-export/prompt';
import { classifyChatWorkbook } from '../../src/agents/site-export/template-kind';
import {
  COLUMNS,
  EXAMPLE_CELLS,
  SHEET_MAIN,
  buildBook,
  buildTemplateWorld,
  headersOf,
} from './site-template-support';

/**
 * Этап 196 (жалоба site/1952, 16.12): присланный прайс .xlsx открывался как шаблон, и бот
 * отвечал «это не шаблон, пришлите шаблон». Теперь вид файла решает код: kind template | source.
 * Данные выдуманные.
 */

/** Прайс без шапки шаблона: заголовки в первой строке, строка 11 пуста. */
function buildPriceBook(): Uint8Array {
  const model: MemoryWorkbookModel = {
    sheets: ['Прайс'],
    headerRow: 11,
    headers: [],
    cells: {
      Прайс: { A1: 'Товар', B1: 'Цена', C1: 'Остаток', A2: 'Кружка Тест', B2: 100, C2: 5 },
    },
  };
  return encodeMemoryWorkbook(model);
}

/** Прайс с заголовками в строке 11, но без жёлтых колонок и с чужими названиями. */
function buildPriceBookWithHeaderRow(): Uint8Array {
  return buildBook({
    columns: [
      { letter: 'A', col: 1, text: 'Товар', yellow: false },
      { letter: 'B', col: 2, text: 'Цена опт', yellow: false },
    ],
  });
}

/** Прайс с одной жёлтой ячейкой в шапке, но заголовки не от шаблона. */
function buildPriceBookOneYellow(): Uint8Array {
  return buildBook({
    columns: [
      { letter: 'A', col: 1, text: 'Товар', yellow: true },
      { letter: 'B', col: 2, text: 'Цена опт', yellow: false },
    ],
  });
}

describe('присланный xlsx: шаблон или источник', () => {
  test('прайс без шапки: kind=source, книга не создаётся, в подсказке шаблон с диска', async () => {
    const world = await buildTemplateWorld();
    world.setChatFile('прайс.xlsx', buildPriceBook());
    const out = await openChatTemplate.execute({}, world.deps, world.ctx);
    expect(out.status).toBe('ok');
    expect(out.kind).toBe('source');
    expect(out.workbookId).toBeUndefined();
    expect(out.hint).toContain('prepareCleanTemplate');
    expect(out.hint).toContain('readChatAttachments');
    expect(out.summary?.headersMissing).toBe(true);
  });

  test('после source чистый шаблон берётся с диска без вопросов', async () => {
    const world = await buildTemplateWorld();
    world.setChatFile('прайс.xlsx', buildPriceBook());
    const opened = await openChatTemplate.execute({}, world.deps, world.ctx);
    expect(opened.kind).toBe('source');
    const prepared = await prepareCleanTemplate.execute({}, world.deps, world.ctx);
    expect(prepared.status).toBe('ok');
    expect(prepared.workbookId).toBeDefined();
    expect(prepared.summary?.yellowColumns.length).toBeGreaterThan(0);
  });

  test('шапка в строке 11 без жёлтых колонок: source', async () => {
    const world = await buildTemplateWorld();
    world.setChatFile('прайс2.xlsx', buildPriceBookWithHeaderRow());
    const out = await openChatTemplate.execute({}, world.deps, world.ctx);
    expect(out.kind).toBe('source');
    expect(out.hint).toContain('нет жёлтых колонок');
  });

  test('одна жёлтая ячейка, но заголовки не от шаблона на диске: source', async () => {
    const world = await buildTemplateWorld();
    world.setChatFile('прайс3.xlsx', buildPriceBookOneYellow());
    const out = await openChatTemplate.execute({}, world.deps, world.ctx);
    expect(out.kind).toBe('source');
    expect(out.hint).toContain('не совпадают с шаблоном на диске');
  });

  test('файл шаблона: kind=template, книга открыта, примеры не очищены', async () => {
    const world = await buildTemplateWorld();
    world.setChatFile('мой.xlsx', buildBook({ cells: EXAMPLE_CELLS }));
    const out = await openChatTemplate.execute({}, world.deps, world.ctx);
    expect(out.kind).toBe('template');
    expect(out.workbookId).toBeDefined();
    expect(out.hint).toBeUndefined();
    expect(out.templateCheck?.diskTemplate).toBe('same');
  });

  test('регресс .49: шаблон с пояснениями над шапкой и другой версией остаётся шаблоном', async () => {
    const world = await buildTemplateWorld();
    const edited = buildBook({
      cells: { ...EXAMPLE_CELLS, A4: 'Поле', B4: 'Подсказка', A5: 'Название', B5: 'коротко' },
      columns: COLUMNS.filter((column) => column.letter !== 'Q'),
    });
    world.setChatFile('старый.xlsx', edited);
    const out = await openChatTemplate.execute({}, world.deps, world.ctx);
    expect(out.kind).toBe('template');
    // Отличие содержимого - единственное, что можно сказать о версии (правило .49).
    expect(out.templateCheck?.diskTemplate).toBe('differs');
    expect(out.templateCheck?.note).toContain('не значит');
    expect(out.workbookId).toBeDefined();
  });

  test('шаблона на диске нет: файл с шапкой и жёлтыми колонками всё равно шаблон, прайс - нет', async () => {
    const world = await buildTemplateWorld({ diskBytes: null });
    world.setChatFile('мой.xlsx', buildBook());
    expect((await openChatTemplate.execute({}, world.deps, world.ctx)).kind).toBe('template');
    const second = await buildTemplateWorld({ diskBytes: null });
    second.setChatFile('прайс.xlsx', buildPriceBook());
    const out = await openChatTemplate.execute({}, second.deps, second.ctx);
    expect(out.kind).toBe('source');
    const prepared = await prepareCleanTemplate.execute({}, second.deps, second.ctx);
    expect(prepared.status).toBe('template_not_found');
  });

  test('классификатор: пустая шапка, нет жёлтых, общие заголовки', async () => {
    const world = await buildTemplateWorld();
    const full = await world.deps.workbook?.inspect({ bytes: buildBook() });
    const headerless = await world.deps.workbook?.inspect({ bytes: buildPriceBook() });
    expect(full).toBeDefined();
    expect(headerless).toBeDefined();
    if (full === undefined || headerless === undefined) return;
    expect(classifyChatWorkbook(full, undefined).kind).toBe('template');
    expect(classifyChatWorkbook(full, full).kind).toBe('template');
    expect(classifyChatWorkbook(headerless, full).kind).toBe('source');
    const noYellow = { ...full, headers: headersOf([]).concat(full.headers.map((h) => ({ ...h, yellow: false }))) };
    expect(classifyChatWorkbook(noYellow, full).kind).toBe('source');
    expect(SHEET_MAIN.length).toBeGreaterThan(0);
  });
});

describe('промпт', () => {
  test('прайс - источник, шаблон с диска без вопросов; правило .49 о версии цело', () => {
    const prompt = buildSiteExportPrompt();
    expect(prompt).toContain('kind=source');
    expect(prompt).toContain('prepareCleanTemplate');
    expect(prompt).toContain('без вопросов');
    expect(prompt).toContain('templateCheck.diskTemplate=differs');
    expect(prompt).toContain('above_header');
  });
});
