import { describe, expect, test } from 'bun:test';
import { openChatTemplate } from '../../src/agents/site-export/open-chat-template';
import { prepareCleanTemplate } from '../../src/agents/site-export/prepare-clean-template';
import { buildSiteExportPrompt } from '../../src/agents/site-export/prompt';
import { readTemplateStructure } from '../../src/agents/site-export/read-template-structure';
import { EXAMPLE_CELLS, buildBook, buildTemplateWorld } from './site-template-support';

/**
 * Синтетика: служебная таблица-пояснение в строках 2-7 (свои заголовки, подсказки, образец
 * набора), настоящая шапка в строке 11, образец под ней. Данные выдуманные.
 */
const EXPLAIN_CELLS: Record<string, string | number> = {
  A2: 'Как заполнять',
  A4: 'Поле',
  B4: 'Подсказка',
  C4: 'Пример',
  A5: 'Название',
  B5: 'коротко, без артикула',
  C5: 'Набор-образец',
  A6: 'Код',
  B6: 'как в учёте',
  C6: 'ZZ-0001',
  A7: 'Срок',
  B7: 'в неделях',
  C7: 3,
};

const withExplain = { ...EXPLAIN_CELLS, ...EXAMPLE_CELLS };

describe('строки над шапкой не выдаются за колонки', () => {
  test('includeExamples: строки выше шапки помечены, шапка названа', async () => {
    const world = await buildTemplateWorld({ diskBytes: buildBook({ cells: withExplain }) });
    const prepared = await prepareCleanTemplate.execute({}, world.deps, world.ctx);
    const out = await readTemplateStructure.execute(
      { workbookId: prepared.workbookId ?? '', includeExamples: true },
      world.deps,
      world.ctx,
    );
    expect(out.headerRow).toBe(11);
    expect(out.headerRowNote).toContain('строка 11');
    expect(out.headerRowNote).toContain('не колонки');
    expect(out.aboveRowsCount).toBeGreaterThan(0);
    const above = out.aboveRows ?? [];
    expect(above.some((row) => row.row === 4)).toBe(true);
    expect(above.every((row) => row.kind === 'above_header' && row.row < 11)).toBe(true);
    expect(out.aboveRowsNote).toContain('не данные и не колонки');
    // Заголовки пояснительной таблицы не попали в колонки шапки.
    const names = out.columns.map((column) => column.name);
    expect(names).not.toContain('Подсказка');
    expect(names).toContain('Название');
  });

  test('без includeExamples строк выше шапки нет, но предупреждение о них есть', async () => {
    const world = await buildTemplateWorld({ diskBytes: buildBook({ cells: withExplain }) });
    const prepared = await prepareCleanTemplate.execute({}, world.deps, world.ctx);
    const out = await readTemplateStructure.execute(
      { workbookId: prepared.workbookId ?? '', includeExamples: false },
      world.deps,
      world.ctx,
    );
    expect(out.aboveRows).toBeUndefined();
    expect(out.aboveRowsCount).toBeGreaterThan(0);
    expect(out.headerRowNote).toContain('Строки над шапкой');
    expect(prepared.summary?.aboveHeaderRows).toBe(out.aboveRowsCount);
  });

  test('образцы под шапкой имеют вид example', async () => {
    const world = await buildTemplateWorld({ diskBytes: buildBook({ cells: withExplain }) });
    world.setChatFile('присланный.xlsx', buildBook({ cells: withExplain }));
    const opened = await openChatTemplate.execute({}, world.deps, world.ctx);
    const out = await readTemplateStructure.execute(
      { workbookId: opened.workbookId ?? '', includeExamples: true },
      world.deps,
      world.ctx,
    );
    expect((out.exampleRows ?? []).length).toBeGreaterThan(0);
    expect((out.exampleRows ?? []).every((row) => row.kind === 'example')).toBe(true);
    expect(out.exampleRowsNote).toContain('не шапка');
  });
});

describe('версия файла: только по сверке с диском', () => {
  test('тот же файл: same; изменённый: differs; нет диска: unknown', async () => {
    const same = await buildTemplateWorld({ diskBytes: buildBook({ cells: withExplain }) });
    same.setChatFile('a.xlsx', buildBook({ cells: withExplain }));
    const sameOut = await openChatTemplate.execute({}, same.deps, same.ctx);
    expect(sameOut.templateCheck?.diskTemplate).toBe('same');
    expect(sameOut.templateCheck?.fingerprint).toMatch(/^[0-9a-f]{12}$/u);

    const other = await buildTemplateWorld({ diskBytes: buildBook({ cells: withExplain }) });
    other.setChatFile('a.xlsx', buildBook({ cells: { ...withExplain, A2: 'Иначе' } }));
    const otherOut = await openChatTemplate.execute({}, other.deps, other.ctx);
    expect(otherOut.templateCheck?.diskTemplate).toBe('differs');
    expect(otherOut.templateCheck?.note).toContain('не значит');

    const none = await buildTemplateWorld({ diskBytes: null });
    none.setChatFile('a.xlsx', buildBook({ cells: withExplain }));
    const noneOut = await openChatTemplate.execute({}, none.deps, none.ctx);
    expect(noneOut.templateCheck?.diskTemplate).toBe('unknown');
    expect(noneOut.templateCheck?.note).toContain('Не утверждай');
  });

  test('prepareCleanTemplate отдаёт отпечаток шаблона с диска', async () => {
    const world = await buildTemplateWorld();
    const out = await prepareCleanTemplate.execute({}, world.deps, world.ctx);
    expect(out.fingerprint).toMatch(/^[0-9a-f]{12}$/u);
  });
});

describe('промпт агента', () => {
  test('правила шапки, версии и обещаний на месте', () => {
    const prompt = buildSiteExportPrompt();
    expect(prompt).toContain('above_header');
    expect(prompt).toContain('templateCheck.diskTemplate=differs');
    expect(prompt).toContain('Не заканчивай ход обещанием');
  });
});
