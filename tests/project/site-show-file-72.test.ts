import { describe, expect, test } from 'bun:test';
import { fillTemplateRows } from '../../src/agents/site-export/fill-template-rows';
import { prepareCleanTemplate } from '../../src/agents/site-export/prepare-clean-template';
import { reopenLastWorkbook } from '../../src/agents/site-export/reopen-last-workbook';
import { SITE_EXPORT_PROMPT } from '../../src/agents/site-export/prompt';
import { sendTemplateFile } from '../../src/agents/site-export/send-template-file';
import { buildTemplateWorld } from '../agents/site-template-support';

/**
 * Жалоба 8 (site/1952, 15.12 10:44-10:48): «покажи файл», затем «шаблон у тебя есть, заполни
 * шаблон по файлу»: бот «забыл» файл и шаблон. Реплики дословные, данные выдуманные.
 */

const SHOW_FILE = 'покажи файл';
const TEMPLATE_IS_THERE = 'шаблон у тебя есть, заполни шаблон по файлу';
const LATER_TURN = 40;
const flags = {
  requestedByEmployee: false,
  confirmedByEmployee: false,
  overwrite: false,
  stampManager: true,
} as const;

/** Промпт одной строкой: правила переносятся по строкам. */
const PROMPT = SITE_EXPORT_PROMPT.replace(/\s+/gu, ' ');

describe('просьба «покажи файл» и «шаблон у тебя есть»', () => {
  test('промпт называет обе реплики и действие: открыть последнюю книгу и выдать файл', () => {
    expect(PROMPT).toContain(`«${SHOW_FILE}»`);
    expect(PROMPT).toContain(`«${TEMPLATE_IS_THERE}»`);
    expect(PROMPT).toMatch(/покажи файл[\s\S]{0,400}reopenLastWorkbook/u);
    expect(PROMPT).toMatch(/покажи файл[\s\S]{0,600}sendTemplateFile/u);
  });

  test('в новом ходе уже отправленная книга выдаётся снова той же версией', async () => {
    const world = await buildTemplateWorld();
    const { workbookId = '' } = await prepareCleanTemplate.execute({}, world.deps, world.ctx);
    await fillTemplateRows.execute(
      { ...flags, workbookId, items: [{ cells: [{ column: 'Название', value: 'Набор' }] }] },
      world.deps,
      world.ctxOf('op-2'),
    );
    await sendTemplateFile.execute({ workbookId }, world.deps, world.ctxOf('op-3'));
    const later = { ...world.ctxOf('op-4'), turnNumber: LATER_TURN };
    const reopened = await reopenLastWorkbook.execute({}, world.deps, later);
    expect(reopened).toMatchObject({ status: 'ok', workbookId, alreadySent: true });
    const shown = await sendTemplateFile.execute({ workbookId }, world.deps, later);
    expect(shown.delivered).toBe(true);
    expect(shown.alreadySent).toBe(false);
  });

  test('книга не отправлялась, но есть: «покажи файл» выдаёт и её', async () => {
    const world = await buildTemplateWorld();
    const { workbookId = '' } = await prepareCleanTemplate.execute({}, world.deps, world.ctx);
    const later = { ...world.ctxOf('op-4'), turnNumber: LATER_TURN };
    const reopened = await reopenLastWorkbook.execute({}, world.deps, later);
    expect(reopened.workbookId).toBe(workbookId);
    const shown = await sendTemplateFile.execute({ workbookId }, world.deps, later);
    expect(shown.delivered).toBe(true);
  });
});
