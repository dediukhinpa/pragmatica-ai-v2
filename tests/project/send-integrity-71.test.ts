import { describe, expect, test } from 'bun:test';
import { fillTemplateRows } from '../../src/agents/site-export/fill-template-rows';
import { writeTransferAttempt } from '../../src/agents/site-export/photo-rows';
import { prepareCleanTemplate } from '../../src/agents/site-export/prepare-clean-template';
import { sendTemplateFile } from '../../src/agents/site-export/send-template-file';
import { buildTemplateWorld } from '../agents/site-template-support';

/**
 * Срочная 71, пункт 1: перед отправкой код сверяет книгу с учётом переноса. Две строки книги от
 * одной строки источника, лишние строки прошлых попыток и строки «Итого» - файл не уходит,
 * причина названа. Данные выдуманные.
 */

const flags = {
  requestedByEmployee: false,
  confirmedByEmployee: false,
  overwrite: false,
  stampManager: true,
} as const;
const SOURCE = 'прайс.xlsx:h:0';

async function book(names: string[]) {
  const world = await buildTemplateWorld();
  const { workbookId = '' } = await prepareCleanTemplate.execute({}, world.deps, world.ctx);
  await fillTemplateRows.execute(
    {
      ...flags,
      workbookId,
      items: names.map((name) => ({ cells: [{ column: 'Название', value: name }] })),
    },
    world.deps,
    world.ctxOf('op-fill'),
  );
  const attempt = async (rows: number[], pairs: Array<[number, number]>, attemptNo: number) =>
    writeTransferAttempt(world.deps, workbookId, {
      turnNumber: world.ctx.turnNumber,
      source: SOURCE,
      attempt: attemptNo,
      rows,
      sourceRows: [...new Set(pairs.map(([src]) => src))],
      pairs,
      coverage: [],
    });
  const send = () => sendTemplateFile.execute({ workbookId }, world.deps, world.ctxOf('op-send'));
  return { world, attempt, send };
}

const files = (world: Awaited<ReturnType<typeof book>>['world']) =>
  world.deps.chat.outbox.flatMap((record) => ('file' in record ? [record.file] : []));

describe('сверка книги перед отправкой', () => {
  test('две строки книги от одной строки источника: файл не уходит', async () => {
    const { world, attempt, send } = await book(['Набор А', 'Набор А ', 'Набор Б']);
    await attempt([12, 13, 14], [[8, 12], [8, 13], [9, 14]], 2);
    const out = await send();
    expect(out.delivered).toBe(false);
    expect(out.message).toContain('одной строки источника');
    expect(files(world)).toHaveLength(0);
  });

  test('после нескольких попыток в книге строки не из последней: файл не уходит', async () => {
    const { world, attempt, send } = await book(['Набор А', 'Набор Б', 'Набор В']);
    await attempt([12, 13], [[8, 12], [9, 13]], 3);
    const out = await send();
    expect(out.delivered).toBe(false);
    expect(out.message).toContain('не из последней попытки');
    expect(files(world)).toHaveLength(0);
  });

  test('строка «Итого» в книге: файл не уходит', async () => {
    const { world, attempt, send } = await book(['Набор А', 'Итого']);
    await attempt([12, 13], [[8, 12], [9, 13]], 1);
    const out = await send();
    expect(out.delivered).toBe(false);
    expect(out.message).toContain('служебн');
    expect(files(world)).toHaveLength(0);
  });

  test('книга сходится с последней попыткой: файл уходит', async () => {
    const { world, attempt, send } = await book(['Набор А', 'Набор Б']);
    await attempt([12, 13], [[8, 12], [9, 13]], 3);
    const out = await send();
    expect(out.delivered).toBe(true);
    expect(files(world).length).toBeGreaterThan(0);
  });
});
