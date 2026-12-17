import { describe, expect, test } from 'bun:test';
import type { DocumentParser, ParsedDocument } from '@business-ai/core';
import { MemoryDocumentParser } from '@business-ai/adapters';
import { createSiteExportAgent } from '../../src/agents/site-export/declaration';
import { prepareCleanTemplate } from '../../src/agents/site-export/prepare-clean-template';
import { loadWorkbook } from '../../src/agents/site-export/template-store';
import {
  NOT_TRANSFERRED_MAX_PERCENT,
  TRANSFER_ROWS_MAX,
  transferTemplateRows,
} from '../../src/agents/site-export/transfer-template-rows';
import {
  SHEET_MAIN,
  buildTemplateWorld,
  type TemplateWorld,
} from '../agents/site-template-support';

/** Перенос строк прайса в шаблон кодом (срочное исправление 193, часть б). */

const encoder = new TextEncoder();
/** Первая строка данных в чистом шаблоне. */
const FIRST_ROW = 12;

const base = {
  tableIndex: 0,
  headerRows: 1,
  overwrite: false,
  requestedByEmployee: false,
  stampManager: true,
} as const;

const NAME_MAP = { from: 'Наименование', to: 'Название' };
const SKU_MAP = { from: 'Артикул', to: 'Артикул' };

/** csv прайса: шапка и строки по порядку. */
function csv(header: string[], rows: string[][]): Uint8Array {
  return encoder.encode([header, ...rows].map((row) => row.join(',')).join('\n'));
}

interface Sent {
  world: TemplateWorld;
  id: string;
}

/** Мир с парсером-заглушкой, чистой книгой и файлом прайса в чате. */
async function setup(file: Uint8Array, name = 'прайс.csv', parser?: DocumentParser): Promise<Sent> {
  const world = await buildTemplateWorld();
  world.deps.parser = parser ?? new MemoryDocumentParser();
  world.setChatFile(name, file);
  const out = await prepareCleanTemplate.execute({}, world.deps, world.ctx);
  return { world, id: out.workbookId ?? '' };
}

async function mainCells(world: TemplateWorld, id: string) {
  const loaded = await loadWorkbook(world.deps, id);
  const model = JSON.parse(new TextDecoder().decode(loaded.bytes)) as {
    cells: Record<string, Record<string, string | number>>;
  };
  return { cells: model.cells[SHEET_MAIN] ?? {}, revision: loaded.record.revision };
}

/** Парсер, отдающий готовые таблицы (как это делает сервис документов для xlsx). */
function tablesParser(
  tables: string[][][],
  extra: Partial<ParsedDocument> = {},
): DocumentParser {
  return {
    async parse(): Promise<ParsedDocument> {
      return {
        text: 'x',
        tables,
        needsOcr: false,
        hasHiddenContent: false,
        hiddenSheets: [],
        truncated: false,
        warnings: [],
        ...extra,
      };
    },
  };
}

describe('transferTemplateRows: ядро', () => {
  test('переносит строки файла чата в колонки шаблона и отдаёт сводку', async () => {
    const file = csv(
      ['Наименование', 'Артикул', 'Цена'],
      [
        ['Кружка', 'K-1', '100'],
        ['Ручка', 'R-2', '50'],
        ['Блокнот', 'B-3', '70'],
      ],
    );
    const { world, id } = await setup(file);
    const out = await transferTemplateRows.execute(
      { ...base, workbookId: id, mapping: [NAME_MAP, SKU_MAP] },
      world.deps,
      world.ctx,
    );
    expect(out.status).toBe('ok');
    expect(out.rowsRead).toBe(3);
    expect(out.rowsTransferred).toBe(3);
    expect(out.rowsNotTransferred).toBe(0);
    expect(out.source?.name).toBe('прайс.csv');
    expect(out.source?.dataRows).toBe(3);
    expect(out.mapping).toEqual([
      { from: '0: Наименование', to: 'Название' },
      { from: '1: Артикул', to: 'Артикул' },
    ]);
    const { cells, revision } = await mainCells(world, id);
    expect(cells[`H${FIRST_ROW}`]).toBe('Кружка');
    expect(cells[`I${FIRST_ROW + 2}`]).toBe('B-3');
    expect(revision).toBe(1);
    expect(out.revision).toBe(1);
    expect(out.sample?.[0]).toMatchObject({ sourceRow: 2, row: FIRST_ROW });
    expect(out.sample).toHaveLength(3);
  });

  test('120 строк: все записаны, ответ короткий и не растёт с числом строк', async () => {
    const rows = Array.from({ length: 120 }, (_, n) => [`Позиция ${n + 1}`, `A-${n + 1}`]);
    const { world, id } = await setup(csv(['Наименование', 'Артикул'], rows));
    const out = await transferTemplateRows.execute(
      { ...base, workbookId: id, mapping: [NAME_MAP, SKU_MAP] },
      world.deps,
      world.ctx,
    );
    expect(out.status).toBe('ok');
    expect(out.rowsTransferred).toBe(120);
    expect(out.sample?.length).toBeLessThanOrEqual(5);
    expect(JSON.stringify(out).length).toBeLessThan(4_000);
    const { cells } = await mainCells(world, id);
    expect(cells[`H${FIRST_ROW + 119}`]).toBe('Позиция 120');
  });

  test('заголовок можно назвать началом или номером столбца', async () => {
    const { world, id } = await setup(csv(['Наименование товара', 'Артикул'], [['Кружка', 'K-1']]));
    const out = await transferTemplateRows.execute(
      {
        ...base,
        workbookId: id,
        mapping: [{ from: 'Наименование', to: 'Название' }, { from: 1, to: 'Артикул' }],
      },
      world.deps,
      world.ctx,
    );
    expect(out.status).toBe('ok');
    const { cells } = await mainCells(world, id);
    expect(cells[`H${FIRST_ROW}`]).toBe('Кружка');
    expect(cells[`I${FIRST_ROW}`]).toBe('K-1');
  });

  test('шапка из нескольких строк склеивается в заголовок', async () => {
    const parser = tablesParser([
      [
        ['Товар', ''],
        ['наименование', 'артикул'],
        ['Кружка', 'K-1'],
      ],
    ]);
    const { world, id } = await setup(new Uint8Array([1]), 'прайс.xlsx', parser);
    const out = await transferTemplateRows.execute(
      {
        ...base,
        headerRows: 2,
        workbookId: id,
        mapping: [{ from: 'Товар наименование', to: 'Название' }],
      },
      world.deps,
      world.ctx,
    );
    expect(out.status).toBe('ok');
    expect(out.rowsRead).toBe(1);
  });

  test('пустые строки не считаются позициями и не портят долю', async () => {
    const { world, id } = await setup(
      csv(['Наименование', 'Артикул'], [['Кружка', 'K-1'], ['', ''], ['Ручка', 'R-2']]),
    );
    const out = await transferTemplateRows.execute(
      { ...base, workbookId: id, mapping: [NAME_MAP, SKU_MAP] },
      world.deps,
      world.ctx,
    );
    expect(out.rowsRead).toBe(2);
    expect(out.emptyRows).toBe(1);
    expect(out.status).toBe('ok');
  });

  test('диапазон firstRow и lastRow ограничивает перенос', async () => {
    const rows = Array.from({ length: 10 }, (_, n) => [`П${n + 1}`, `A${n + 1}`]);
    const { world, id } = await setup(csv(['Наименование', 'Артикул'], rows));
    const out = await transferTemplateRows.execute(
      { ...base, workbookId: id, firstRow: 4, lastRow: 6, mapping: [NAME_MAP, SKU_MAP] },
      world.deps,
      world.ctx,
    );
    expect(out.rowsRead).toBe(3);
    const { cells } = await mainCells(world, id);
    expect(cells[`H${FIRST_ROW}`]).toBe('П3');
    expect(cells[`H${FIRST_ROW + 2}`]).toBe('П5');
  });

  test('диапазон длиннее предела вызова: nextRow для продолжения', async () => {
    const total = TRANSFER_ROWS_MAX + 50;
    const rows = Array.from({ length: total }, (_, n) => [`П${n + 1}`, `A${n + 1}`]);
    const { world, id } = await setup(csv(['Наименование', 'Артикул'], rows));
    const first = await transferTemplateRows.execute(
      { ...base, workbookId: id, mapping: [NAME_MAP, SKU_MAP] },
      world.deps,
      world.ctx,
    );
    expect(first.rowsRead).toBe(TRANSFER_ROWS_MAX);
    expect(first.nextRow).toBe(TRANSFER_ROWS_MAX + 2);
    const second = await transferTemplateRows.execute(
      { ...base, workbookId: id, firstRow: first.nextRow, mapping: [NAME_MAP, SKU_MAP] },
      world.deps,
      world.ctx,
    );
    expect(second.rowsRead).toBe(50);
    expect(second.nextRow).toBeUndefined();
    expect(second.status).toBe('ok');
  }, 60_000);
});

describe('transferTemplateRows: отказы до записи', () => {
  test('нет столбца источника: отказ с заголовками, книга не менялась', async () => {
    const { world, id } = await setup(csv(['Наименование', 'Артикул'], [['Кружка', 'K-1']]));
    const out = await transferTemplateRows.execute(
      { ...base, workbookId: id, mapping: [{ from: 'Цена опт', to: 'Название' }] },
      world.deps,
      world.ctx,
    );
    expect(out.status).toBe('refused');
    expect(out.message).toContain('Наименование');
    expect((await mainCells(world, id)).revision).toBe(0);
  });

  test('нет колонки шаблона: отказ, ничего не записано', async () => {
    const { world, id } = await setup(csv(['Наименование'], [['Кружка']]));
    const out = await transferTemplateRows.execute(
      { ...base, workbookId: id, mapping: [{ from: 'Наименование', to: 'Несуществующая' }] },
      world.deps,
      world.ctx,
    );
    expect(out.status).toBe('refused');
    expect((await mainCells(world, id)).revision).toBe(0);
  });

  test('две записи mapping в одну колонку шаблона - отказ', async () => {
    const { world, id } = await setup(csv(['Наименование', 'Артикул'], [['Кружка', 'K-1']]));
    const out = await transferTemplateRows.execute(
      { ...base, workbookId: id, mapping: [NAME_MAP, { from: 'Артикул', to: 'Название' }] },
      world.deps,
      world.ctx,
    );
    expect(out.status).toBe('refused');
  });

  test('неоднозначный заголовок источника: просит номер столбца', async () => {
    const { world, id } = await setup(
      csv(['Цена розница', 'Цена опт'], [['10', '8']]),
    );
    const out = await transferTemplateRows.execute(
      { ...base, workbookId: id, mapping: [{ from: 'Цена', to: 'Название' }] },
      world.deps,
      world.ctx,
    );
    expect(out.status).toBe('refused');
    expect(out.message).toContain('номер столбца');
  });

  test('нет такой таблицы и нет файла в чате', async () => {
    const { world, id } = await setup(csv(['Наименование'], [['Кружка']]));
    const noTable = await transferTemplateRows.execute(
      { ...base, tableIndex: 3, workbookId: id, mapping: [NAME_MAP] },
      world.deps,
      world.ctx,
    );
    expect(noTable.status).toBe('refused');
    const noFile = await transferTemplateRows.execute(
      { ...base, workbookId: id, file: 'нет.csv', mapping: [NAME_MAP] },
      world.deps,
      world.ctx,
    );
    expect(noFile.status).toBe('refused');
    expect(noFile.message).toContain('прайс.csv');
  });
});

describe('transferTemplateRows: полнота и повторный перенос', () => {
  test('непринятая ячейка не делает строку не перенесённой, причина видна по ячейкам', async () => {
    // «Срок» - колонка со списком 1..7: значение 99 не в списке, ячейка пуста.
    const rows = Array.from({ length: 10 }, (_, n) => [`П${n + 1}`, n < 3 ? '99' : '3']);
    const { world, id } = await setup(csv(['Наименование', 'Срок'], rows));
    const out = await transferTemplateRows.execute(
      {
        ...base,
        workbookId: id,
        mapping: [NAME_MAP, { from: 'Срок', to: 'Срок изготовления, недели' }],
      },
      world.deps,
      world.ctx,
    );
    // Название записано у всех строк: строка перенесена, непринятая ячейка видна в skippedByReason.
    expect(out.rowsTransferred).toBe(10);
    expect(out.skippedByReason?.some((item) => item.reason === 'not_in_list')).toBe(true);
    expect(out.status).toBe('ok');
  });

  test('строки, где не записано ничего, считаются не перенесёнными', async () => {
    // Только «Срок» со значением вне списка: у 4 из 10 строк записать нечего.
    const rows = Array.from({ length: 10 }, (_, n) => [n < 4 ? '99' : '3']);
    const { world, id } = await setup(csv(['Срок'], rows));
    const out = await transferTemplateRows.execute(
      {
        ...base,
        workbookId: id,
        mapping: [{ from: 'Срок', to: 'Срок изготовления, недели' }],
      },
      world.deps,
      world.ctx,
    );
    expect(out.rowsNotTransferred).toBe(4);
    expect(out.notTransferredPercent).toBe(40);
    expect(out.notTransferredPercent).toBeGreaterThan(NOT_TRANSFERRED_MAX_PERCENT);
    expect(out.status).toBe('incomplete');
    expect(out.message).toContain('готово');
    expect(out.notTransferred?.[0]).toMatchObject({ sourceRow: 2, reason: 'not_in_list' });
  });

  test('файл прочитан не целиком: incomplete независимо от доли', async () => {
    const parser = tablesParser([[['Наименование'], ['Кружка']]], { truncated: true });
    const { world, id } = await setup(new Uint8Array([1]), 'прайс.xlsx', parser);
    const out = await transferTemplateRows.execute(
      { ...base, workbookId: id, mapping: [NAME_MAP] },
      world.deps,
      world.ctx,
    );
    expect(out.rowsTransferred).toBe(1);
    expect(out.status).toBe('incomplete');
  });

  test('повтор с исправленным mapping и тем же startRow правит свои строки', async () => {
    const first = csv(['Наименование', 'Артикул'], [['Кружка', 'K-1'], ['Ручка', 'R-2']]);
    const { world, id } = await setup(first);
    const done = await transferTemplateRows.execute(
      { ...base, workbookId: id, mapping: [NAME_MAP, SKU_MAP] },
      world.deps,
      world.ctx,
    );
    expect(done.targetRows).toEqual({ first: FIRST_ROW, last: FIRST_ROW + 1 });
    // Тот же файл, исправленное сопоставление: артикул теперь в «Название», те же строки шаблона.
    const fixed = await transferTemplateRows.execute(
      {
        ...base,
        workbookId: id,
        startRow: FIRST_ROW,
        overwrite: true,
        mapping: [{ from: 'Артикул', to: 'Название' }],
      },
      world.deps,
      world.ctx,
    );
    expect(fixed.status).toBe('ok');
    expect(fixed.rowsTransferred).toBe(2);
    const { cells } = await mainCells(world, id);
    expect(cells[`H${FIRST_ROW}`]).toBe('K-1');
    expect(cells[`H${FIRST_ROW + 1}`]).toBe('R-2');
    expect(cells[`H${FIRST_ROW + 2}`]).toBeUndefined();
  });

  test('тот же перенос повторно без startRow не дублирует позиции', async () => {
    const { world, id } = await setup(csv(['Наименование', 'Артикул'], [['Кружка', 'K-1']]));
    const args = { ...base, workbookId: id, mapping: [NAME_MAP, SKU_MAP] };
    await transferTemplateRows.execute(args, world.deps, world.ctx);
    const again = await transferTemplateRows.execute(args, world.deps, world.ctx);
    // Повтор в том же ходе заменяет строки прошлой попытки (задача .69), а не дублирует их.
    expect(again.status).toBe('ok');
    expect((await mainCells(world, id)).cells[`H${FIRST_ROW}`]).toBe('Кружка');
    expect((await mainCells(world, id)).cells[`H${FIRST_ROW + 1}`]).toBeUndefined();
  });
});

describe('transferTemplateRows: цена с коэффициентом', () => {
  const PRICE = 'Стоимость при минимальном тираже, руб./шт. С НДС';

  test('цена умножается на k, пишется числом; артикул как есть', async () => {
    const { world, id } = await setup(
      csv(
        ['Наименование', 'Артикул', 'Цена'],
        [['Кружка', 'K-001', '1000.5'], ['Ручка', 'R-2', '50']],
      ),
    );
    const out = await transferTemplateRows.execute(
      {
        ...base,
        workbookId: id,
        mapping: [NAME_MAP, SKU_MAP, { from: 'Цена', to: PRICE, multiplier: 1.7 }],
      },
      world.deps,
      world.ctx,
    );
    expect(out.status).toBe('ok');
    expect(out.mapping?.[2]?.to).toContain('×1.7');
    const { cells } = await mainCells(world, id);
    expect(cells[`AA${FIRST_ROW}`]).toBe(1700.85);
    expect(cells[`AA${FIRST_ROW + 1}`]).toBe(85);
    expect(cells[`I${FIRST_ROW}`]).toBe('K-001');
  });

  test('«по запросу» не превращается в число: ячейка пуста, видно в сводке', async () => {
    const { world, id } = await setup(
      csv(['Наименование', 'Цена'], [['Кружка', '100'], ['Ручка', 'по запросу']]),
    );
    const out = await transferTemplateRows.execute(
      {
        ...base,
        workbookId: id,
        mapping: [NAME_MAP, { from: 'Цена', to: PRICE, multiplier: 1 }],
      },
      world.deps,
      world.ctx,
    );
    expect(out.rowsTransferred).toBe(2);
    expect(out.cellProblems?.count).toBe(1);
    expect(out.cellProblems?.examples[0]).toMatchObject({ sourceRow: 3, value: 'по запросу' });
    expect((await mainCells(world, id)).cells[`AA${FIRST_ROW + 1}`]).toBeUndefined();
  });

  test('строка только с непонятной ценой не перенесена и входит в долю', async () => {
    const rows = [['100'], ['100'], ['100'], ['по запросу']];
    const { world, id } = await setup(csv(['Цена'], rows));
    const out = await transferTemplateRows.execute(
      { ...base, workbookId: id, mapping: [{ from: 'Цена', to: PRICE, multiplier: 2 }] },
      world.deps,
      world.ctx,
    );
    expect(out.rowsRead).toBe(4);
    expect(out.rowsNotTransferred).toBe(1);
    expect(out.status).toBe('incomplete');
    expect(out.notTransferred?.[0]).toMatchObject({ sourceRow: 5, reason: 'not_a_price' });
  });
});

describe('transferTemplateRows: честные отказы', () => {
  const cases: Array<[string, string]> = [
    ['прайс.xls', 'xls'],
    ['прайс.pdf', 'PDF'],
    ['прайс.jpg', 'Фото'],
  ];
  for (const [name, mark] of cases) {
    test(`${name}: отказ, книга не менялась`, async () => {
      const { world, id } = await setup(new Uint8Array([1, 2, 3]), name);
      const out = await transferTemplateRows.execute(
        { ...base, workbookId: id, mapping: [NAME_MAP] },
        world.deps,
        world.ctx,
      );
      expect(out.status).toBe('refused');
      expect(out.message).toContain(mark);
      expect((await mainCells(world, id)).revision).toBe(0);
    });
  }

  test('скан без текстового слоя (needsOcr): отказ', async () => {
    const parser = tablesParser([], { needsOcr: true });
    const { world, id } = await setup(new Uint8Array([1]), 'прайс.docx', parser);
    const out = await transferTemplateRows.execute(
      { ...base, workbookId: id, mapping: [NAME_MAP] },
      world.deps,
      world.ctx,
    );
    expect(out.status).toBe('refused');
    expect(out.message).toContain('текстового слоя');
  });

  test('формат, который парсер не читает: отказ с его текстом, а не исключение', async () => {
    const { world, id } = await setup(new Uint8Array([1]), 'прайс.xyz');
    const out = await transferTemplateRows.execute(
      { ...base, workbookId: id, mapping: [NAME_MAP] },
      world.deps,
      world.ctx,
    );
    expect(out.status).toBe('refused');
  });
});

describe('transferTemplateRows: подключение к агенту', () => {
  test('инструмент зарегистрирован, промпт шагов 3 и 6 называет его', () => {
    const agent = createSiteExportAgent({ model: 'm' });
    expect(agent.tools.map((tool) => tool.name)).toContain('transferTemplateRows');
    expect(agent.prompt).toContain('transferTemplateRows одним вызовом на весь файл');
    expect(agent.prompt).toContain('Сопоставление у сотрудника НЕ подтверждай');
    expect(agent.prompt).toContain('startRow');
  });
});
