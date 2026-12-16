import { describe, expect, test } from 'bun:test';
import { fillTemplateRows } from '../../src/agents/site-export/fill-template-rows';
import { loadWorkbook } from '../../src/agents/site-export/template-store';
import { prepareCleanTemplate } from '../../src/agents/site-export/prepare-clean-template';
import {
  BATCH_TOKEN_BUDGET,
  estimateArgsTokens,
} from '../../src/agents/site-export/batch-limit';
import { SHEET_MAIN, buildTemplateWorld, type TemplateWorld } from './site-template-support';

/** Порции записи fillTemplateRows: 50 и 100 строк, превышение, компактный вход (срочно 193). */

const base = {
  requestedByEmployee: false,
  confirmedByEmployee: false,
  overwrite: false,
  stampManager: true,
} as const;
/** Первая строка данных в чистом шаблоне. */
const FIRST_ROW = 12;
const COLUMNS = ['Название', 'Артикул', 'Срок изготовления, недели', 'Упаковка', 'Направления'];

type TableRow = { row?: number; values: (string | number | null)[] };
const tableRows = (count: number): TableRow[] =>
  Array.from({ length: count }, (_, n) => ({
    values: [`Позиция ${n + 1}`, `A-${n + 1}`, 3, 'ПОДАРОЧНАЯ', 'Категория A'],
  }));
const table = (count: number) => ({ columns: COLUMNS, rows: tableRows(count) });
/** Те же позиции в развёрнутой форме items. */
const itemsOf = (count: number) =>
  tableRows(count).map((entry) => ({
    cells: entry.values.map((value, col) => ({ column: COLUMNS[col] ?? '', value: value ?? '' })),
  }));

async function cleanBook(world: TemplateWorld): Promise<string> {
  const out = await prepareCleanTemplate.execute({}, world.deps, world.ctx);
  return out.workbookId ?? '';
}

async function mainCells(world: TemplateWorld, id: string) {
  const loaded = await loadWorkbook(world.deps, id);
  const model = JSON.parse(new TextDecoder().decode(loaded.bytes)) as {
    cells: Record<string, Record<string, string | number>>;
  };
  return { cells: model.cells[SHEET_MAIN] ?? {}, revision: loaded.record.revision };
}

describe('порции записи', () => {
  for (const count of [50, 100]) {
    test(`порция ${count} строк в компактной форме записывается целиком`, async () => {
      const world = await buildTemplateWorld();
      const id = await cleanBook(world);
      const args = { ...base, workbookId: id, table: table(count) };
      expect(estimateArgsTokens(args.table)).toBeLessThanOrEqual(BATCH_TOKEN_BUDGET);
      const out = await fillTemplateRows.execute(args, world.deps, world.ctx);
      expect(out.rows).toHaveLength(count);
      expect(out.rows[0]).toEqual({ item: 0, row: FIRST_ROW });
      expect(out.rows[count - 1]).toEqual({ item: count - 1, row: FIRST_ROW + count - 1 });
      expect(out.skippedTotal).toBe(0);
      const { cells } = await mainCells(world, id);
      expect(cells[`H${FIRST_ROW + count - 1}`]).toBe(`Позиция ${count}`);
      expect(cells[`I${FIRST_ROW}`]).toBe('A-1');
      expect(cells[`T${FIRST_ROW}`]).toBe(3);
    });
  }

  test('компактная форма в разы короче развёрнутой при тех же данных', () => {
    const compact = estimateArgsTokens(table(50));
    const expanded = estimateArgsTokens(itemsOf(50));
    expect(compact * 1.8).toBeLessThan(expanded);
  });

  test('null не меняет ячейку, номер строки из table соблюдается', async () => {
    const world = await buildTemplateWorld();
    const id = await cleanBook(world);
    const out = await fillTemplateRows.execute(
      {
        ...base,
        workbookId: id,
        table: {
          columns: ['Название', 'Артикул'],
          rows: [{ row: 20, values: ['Кружка', null] }],
        },
      },
      world.deps,
      world.ctx,
    );
    expect(out.rows).toEqual([{ item: 0, row: 20 }]);
    const { cells } = await mainCells(world, id);
    expect(cells['H20']).toBe('Кружка');
    expect(cells['I20']).toBeUndefined();
  });

  test('items и table вместе: сначала items, затем строки table', async () => {
    const world = await buildTemplateWorld();
    const id = await cleanBook(world);
    const out = await fillTemplateRows.execute(
      {
        ...base,
        workbookId: id,
        items: [{ cells: [{ column: 'Название', value: 'Из items' }] }],
        table: { columns: ['Название'], rows: [{ values: ['Из table'] }] },
      },
      world.deps,
      world.ctx,
    );
    expect(out.rows).toEqual([
      { item: 0, row: FIRST_ROW },
      { item: 1, row: FIRST_ROW + 1 },
    ]);
  });
});

describe('превышение порции', () => {
  /** Длинные описания: 100 строк заведомо больше половины потолка ответа. */
  const bulky = (count: number) => ({
    columns: ['Название', 'Описание / Легенда'],
    rows: Array.from({ length: count }, (_, n) => ({
      values: [`Позиция ${n + 1}`, `Описание изделия ${'слово '.repeat(120)}`],
    })),
  });

  test('слишком большая порция отклоняется целиком с подсказкой, книга не меняется', async () => {
    const world = await buildTemplateWorld();
    const id = await cleanBook(world);
    const before = await mainCells(world, id);
    const args = { ...base, workbookId: id, table: bulky(100) };
    expect(estimateArgsTokens(args.table)).toBeGreaterThan(BATCH_TOKEN_BUDGET);
    await expect(fillTemplateRows.execute(args, world.deps, world.ctx)).rejects.toThrow(
      /Уменьши порцию до \d+ позиций/,
    );
    const after = await mainCells(world, id);
    expect(after.revision).toBe(before.revision);
    expect(after.cells['H12']).toBeUndefined();
  });

  test('названная в ошибке порция проходит', async () => {
    const world = await buildTemplateWorld();
    const id = await cleanBook(world);
    let advised = 0;
    try {
      await fillTemplateRows.execute(
        { ...base, workbookId: id, table: bulky(100) },
        world.deps,
        world.ctx,
      );
    } catch (error) {
      advised = Number(/до (\d+) позиций/.exec(String(error))?.[1]);
    }
    expect(advised).toBeGreaterThan(0);
    expect(advised).toBeLessThan(100);
    const out = await fillTemplateRows.execute(
      { ...base, workbookId: id, table: bulky(advised) },
      world.deps,
      world.ctx,
    );
    expect(out.written).toBeGreaterThan(0);
    expect(out.rows).toHaveLength(advised);
  });

  test('одна позиция больше бюджета: просьба сократить тексты', async () => {
    const world = await buildTemplateWorld();
    const id = await cleanBook(world);
    const huge = { columns: ['Описание / Легенда'], rows: [{ values: ['слово '.repeat(5000)] }] };
    await expect(
      fillTemplateRows.execute({ ...base, workbookId: id, table: huge }, world.deps, world.ctx),
    ).rejects.toThrow(/Сократи длинные тексты/);
  });
});

describe('проверка входа', () => {
  test('значений больше, чем колонок: ошибка до записи', async () => {
    const world = await buildTemplateWorld();
    const id = await cleanBook(world);
    await expect(
      fillTemplateRows.execute(
        {
          ...base,
          workbookId: id,
          table: { columns: ['Название'], rows: [{ values: ['А', 'Б'] }] },
        },
        world.deps,
        world.ctx,
      ),
    ).rejects.toThrow(/значений 2, колонок 1/);
  });

  test('строка из одних null и вызов без позиций отклоняются', async () => {
    const world = await buildTemplateWorld();
    const id = await cleanBook(world);
    await expect(
      fillTemplateRows.execute(
        {
          ...base,
          workbookId: id,
          table: { columns: ['Название'], rows: [{ values: [null] }] },
        },
        world.deps,
        world.ctx,
      ),
    ).rejects.toThrow(/нет ни одного значения/);
    await expect(
      fillTemplateRows.execute({ ...base, workbookId: id }, world.deps, world.ctx),
    ).rejects.toThrow(/Передай позиции/);
  });
});
