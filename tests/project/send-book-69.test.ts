import { describe, expect, test } from 'bun:test';
import type { DocumentParser, ParsedDocument } from '@business-ai/core';
import { prepareCleanTemplate } from '../../src/agents/site-export/prepare-clean-template';
import { sendTemplateFile } from '../../src/agents/site-export/send-template-file';
import { transferTemplateRows } from '../../src/agents/site-export/transfer-template-rows';
import { writeTransferAttempt } from '../../src/agents/site-export/photo-rows';
import { buildTemplateWorld } from '../agents/site-template-support';

/** Итог по самой книге перед отправкой (задача .69): диапазон и остатки считает код. */

const table = [
  ['Наименование', 'Артикул'],
  ...Array.from({ length: 5 }, (_, i) => [`Набор «Номер ${i + 1}»`, `A-${i + 1}`]),
];
const parser = {
  async parse(): Promise<ParsedDocument> {
    return {
      text: 'x', tables: [table], needsOcr: false, hasHiddenContent: false,
      hiddenSheets: [], truncated: false, warnings: [],
    } as unknown as ParsedDocument;
  },
} as unknown as DocumentParser;

async function setup() {
  const world = await buildTemplateWorld();
  world.deps.parser = parser;
  world.setChatFile('прайс.csv', new Uint8Array([1]));
  const { workbookId = '' } = await prepareCleanTemplate.execute({}, world.deps, world.ctx);
  await transferTemplateRows.execute(
    {
      workbookId, file: 'прайс.csv', tableIndex: 0, headerRows: 1, overwrite: false,
      requestedByEmployee: false, stampManager: true,
      mapping: [{ from: 'Наименование', to: 'Название' }, { from: 'Артикул', to: 'Артикул' }],
    } as never,
    world.deps,
    world.ctx,
  );
  return { world, workbookId };
}

describe('итог по книге в sendTemplateFile', () => {
  test('число строк и диапазон считает код по книге', async () => {
    const { world, workbookId } = await setup();
    const sent = await sendTemplateFile.execute({ workbookId }, world.deps, world.ctxOf('op-s'));
    expect(sent.book).toMatchObject({ filledRows: 5, firstRow: 12, lastRow: 16, extraRows: [] });
    expect(sent.book?.summary).toContain('заполнено строк с названием: 5 (строки 12-16)');
    expect(sent.warnings ?? []).toEqual([]);
  });

  test('строки не из последней попытки названы остатками, не записанными', async () => {
    const { world, workbookId } = await setup();
    // Последняя попытка отметила только строки 12-14: 15 и 16 - остатки прошлой.
    await writeTransferAttempt(world.deps, workbookId, {
      turnNumber: world.ctx.turnNumber, source: 'прайс.csv:0', attempt: 2,
      rows: [12, 13, 14], sourceRows: [2, 3, 4], coverage: [], pairs: [],
    });
    const sent = await sendTemplateFile.execute({ workbookId }, world.deps, world.ctxOf('op-s'));
    expect(sent.book?.extraRows).toEqual([15, 16]);
    expect(sent.warnings?.join('\n')).toContain('Строки 15, 16 не относятся к последней попытке');
    expect(sent.book?.summary).toContain('последней попыткой переноса записано 3');
  });
});
