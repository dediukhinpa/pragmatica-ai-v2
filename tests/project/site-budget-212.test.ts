import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { z } from 'zod';
import {
  createContextBudget,
  defineTool,
  type AgentDeclaration,
  type AnyToolDefinition,
} from '@business-ai/core';
import { callTool, say, scriptedRuntime } from '@business-ai/testing';
import { fillTemplateRows } from '../../src/agents/site-export/fill-template-rows';
import { prepareCleanTemplate } from '../../src/agents/site-export/prepare-clean-template';
import { sendTemplateFile } from '../../src/agents/site-export/send-template-file';
import { transferTemplateRows } from '../../src/agents/site-export/transfer-template-rows';
import {
  configureModelFailureSalvage,
  noteWorkbook,
  withWorkbookNotes,
  workbookOfThread,
} from '../../src/assembly/model-failure-salvage';
import {
  BUDGET_FINALIZED_EVENT,
  compactFillResult,
  noteTransfer,
  resetTransferTally,
  withSiteBudgetTools,
} from '../../src/assembly/site-budget-guard';
import { createBudgetFinal, createFailureSalvage } from '../../src/assembly/site-failure-salvage';
import { buildTemplateWorld, THREAD_ID } from '../agents/site-template-support';
import { MODEL_ALIAS } from '../agents/support';
import { resetAssemblyGuards } from './guards-reset';

// Охраны сборки глобальны на весь процесс: после файла возвращаем исходное состояние.
afterAll(resetAssemblyGuards);

/** Задача 212: бюджет результатов исчерпан - файл всё равно уходит, числа из журнала переноса. */

const SITE = 'site-export';
const ROWS_IN_FILE = 214;
const WRONG_TEXT = 'Заполнено 200 из 214, напишите продолжи';
const flags = {
  requestedByEmployee: false,
  confirmedByEmployee: false,
  overwrite: false,
  stampManager: true,
} as const;

const read = defineTool<{ workbookId: string }, { workbookId: string; data: string }, unknown>({
  name: 'readSomething',
  description: 'Чтение',
  inputSchema: z.object({ workbookId: z.string() }),
  outputSchema: z.object({ workbookId: z.string(), data: z.string() }),
  async execute(input) {
    return { workbookId: input.workbookId, data: 'x'.repeat(200) };
  },
});
const declaration: AgentDeclaration = withWorkbookNotes({
  id: SITE,
  prompt: 'Тест',
  tools: [read as unknown as AnyToolDefinition],
  validators: [],
  model: MODEL_ALIAS,
});
const TINY_BUDGET = createContextBudget({
  windowTokens: 10_000,
  replyReserveTokens: 100,
  stepsReserveTokens: 10,
  systemSharePercent: 1,
});

let events: string[] = [];
beforeEach(() => {
  events = [];
  resetTransferTally();
});
afterAll(() => configureModelFailureSalvage({ enabled: false }));

async function partialBookWorld() {
  const world = await buildTemplateWorld();
  const { workbookId = '' } = await prepareCleanTemplate.execute({}, world.deps, world.ctx);
  await fillTemplateRows.execute(
    { ...flags, workbookId, items: [{ cells: [{ column: 'Название', value: 'Чайная пара' }] }] },
    world.deps,
    world.ctxOf('op-fill'),
  );
  noteWorkbook(THREAD_ID, workbookId);
  configureModelFailureSalvage({
    enabled: true,
    budgetFinal: createBudgetFinal(world.deps, SITE),
    salvage: createFailureSalvage(world.deps, { site: SITE, prices: 'prices' }),
    log: (event) => events.push(event),
  });
  return { world, workbookId };
}

/** Три чтения подряд: второе упирается в бюджет, потом модель пишет неверный итог. */
const budgetScript = (workbookId: string) => [
  callTool('c1', 'readSomething', { workbookId }),
  callTool('c2', 'readSomething', { workbookId }),
  say(WRONG_TEXT),
];

async function streamOutput(
  runtime: ReturnType<typeof scriptedRuntime>['runtime'],
  spec: ReturnType<typeof scriptedRuntime>['spec'],
): Promise<string> {
  let output = '';
  for await (const event of runtime.stream(spec, THREAD_ID, 'заполни')) {
    if (event.type === 'done') output = event.result.output;
  }
  return output;
}

describe('бюджет результатов исчерпан в ходе site-export', () => {
  test('файл уходит с пометкой «не дописано», числа из журнала, не из модели', async () => {
    const { world, workbookId } = await partialBookWorld();
    noteTransfer(workbookId, {
      rowsRead: ROWS_IN_FILE,
      rowsTransferred: ROWS_IN_FILE,
      rowsNotTransferred: 0,
    });
    const { runtime, spec } = scriptedRuntime(declaration, {}, budgetScript(workbookId), {
      runtime: { contextBudget: TINY_BUDGET },
    });
    const output = await streamOutput(runtime, spec);
    expect(output).toContain(`Перенесено ${ROWS_IN_FILE} из ${ROWS_IN_FILE}`);
    expect(output).not.toContain('200 из 214');
    const files = world.deps.chat.outboxOf(THREAD_ID).filter((r) => r.file !== undefined);
    expect(files).toHaveLength(1);
    expect(files[0]?.file?.name).toContain('не дописано');
    expect(events).toContain(BUDGET_FINALIZED_EVENT);
    expect(workbookOfThread(THREAD_ID)).toBe(workbookId);
  });

  test('файл уже отправлен: второго нет, текст всё равно из журнала', async () => {
    const { world, workbookId } = await partialBookWorld();
    await sendTemplateFile.execute({ workbookId }, world.deps, world.ctxOf('op-send'));
    noteTransfer(workbookId, { rowsRead: 5, rowsTransferred: 4, rowsNotTransferred: 1 });
    const { runtime, spec } = scriptedRuntime(declaration, {}, budgetScript(workbookId), {
      runtime: { contextBudget: TINY_BUDGET },
    });
    const output = await streamOutput(runtime, spec);
    expect(output).toContain('Перенесено 4 из 5 строк источника, не перенесено 1.');
    expect(world.deps.chat.outboxOf(THREAD_ID).filter((r) => r.file !== undefined)).toHaveLength(1);
  });

  test('без отказа по бюджету ответ модели не трогается', async () => {
    const { workbookId } = await partialBookWorld();
    const { runtime, spec } = scriptedRuntime(
      declaration,
      {},
      [callTool('c1', 'readSomething', { workbookId }), say('Готово')],
      { runtime: { contextBudget: TINY_BUDGET } },
    );
    expect(await streamOutput(runtime, spec)).toBe('Готово');
    expect(events).toEqual([]);
  });
});

describe('инструменты записи и выдачи вне бюджета чтений', () => {
  test('три инструмента budgetExempt, остальные нет', () => {
    const tools = [fillTemplateRows, transferTemplateRows, sendTemplateFile, read];
    const wrapped = withSiteBudgetTools({
      ...declaration,
      tools: tools as unknown as AnyToolDefinition[],
    });
    const exempt = wrapped.tools.filter((t) => t.budgetExempt === true).map((t) => t.name);
    expect(exempt.sort()).toEqual(['fillTemplateRows', 'sendTemplateFile', 'transferTemplateRows']);
  });
});

describe('сжатый ответ fillTemplateRows', () => {
  test('длинные списки обрезаются, счётчики остаются', () => {
    const skipped = Array.from({ length: 50 }, (_, i) => ({ item: i, column: 'a' }));
    const missing = [
      { row: 1, position: 'p', columns: [{ column: 'c', options: [1, 2, 3, 4, 5, 6, 7, 8] }] },
    ];
    const result = compactFillResult({
      written: 50,
      skippedTotal: 50,
      skipped,
      overwrittenCells: Array.from({ length: 80 }, (_, i) => `A${i}`),
      missingListValues: missing,
    }) as Record<string, unknown[]>;
    expect(result['skipped']).toHaveLength(10);
    expect(result['overwrittenCells']).toHaveLength(20);
    expect(JSON.stringify(result['missingListValues'])).toContain('[1,2,3,4,5]');
    expect(JSON.stringify(result['missingListValues'])).not.toContain('6');
    expect(result).toMatchObject({ written: 50, skippedTotal: 50 });
  });
});
