import { describe, expect, test } from 'bun:test';
import type { TemplateSheetRequest, TemplateStructure } from '@business-ai/core';
import { fillTemplateRows } from '../../src/agents/site-export/fill-template-rows';
import { prepareCleanTemplate } from '../../src/agents/site-export/prepare-clean-template';
import { sendTemplateFile } from '../../src/agents/site-export/send-template-file';
import { buildTemplateWorld } from '../agents/site-template-support';

/** Проверка готового файла читает строки книги до конца (бой site/2508: 214 строк, предел). */

const ROWS = 214;
/** Сколько строк отдаёт сервис за одно чтение (меньше числа строк книги). */
const SERVICE_PAGE = 100;
const flags = {
  requestedByEmployee: false,
  confirmedByEmployee: false,
  overwrite: false,
  stampManager: true,
} as const;

describe('чтение строк книги до конца', () => {
  test('предел сервиса на порцию: итог по книге есть, без предупреждения о неполноте', async () => {
    const world = await buildTemplateWorld();
    world.setChatFile('Прайс.xlsx', new Uint8Array([1]));
    const inner = world.deps.workbook;
    let reads = 0;
    world.deps.workbook = Object.assign(Object.create(inner), {
      async inspect(request: TemplateSheetRequest): Promise<TemplateStructure> {
        reads += 1;
        const full = await inner.inspect(request);
        const rows = full.exampleRows.slice(0, SERVICE_PAGE);
        return {
          ...full,
          exampleRows: rows,
          examplesTruncated: full.exampleRows.length > SERVICE_PAGE,
        };
      },
    });
    const { workbookId = '' } = await prepareCleanTemplate.execute({}, world.deps, world.ctx);
    const items = Array.from({ length: ROWS }, (_, i) => ({
      cells: [{ column: 'Название', value: `Чайная пара ${i + 1}` }],
    }));
    await fillTemplateRows.execute(
      { ...flags, workbookId, items },
      world.deps,
      world.ctxOf('op-fill'),
    );
    reads = 0;
    const out = await sendTemplateFile.execute({ workbookId }, world.deps, world.ctxOf('op-send'));
    expect(out.delivered).toBe(true);
    expect(reads).toBeGreaterThan(1);
    expect(out.book?.filledRows).toBe(ROWS);
    expect((out.warnings ?? []).join(' ')).not.toContain('прочитаны не целиком');
  });
});
