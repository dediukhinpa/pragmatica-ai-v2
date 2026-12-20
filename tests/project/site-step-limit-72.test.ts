import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { z } from 'zod';
import {
  createToolContext,
  defineTool,
  type AgentDeclaration,
  type AnyToolDefinition,
} from '@business-ai/core';
import { callTool, scriptedRuntime } from '@business-ai/testing';
import { fillTemplateRows } from '../../src/agents/site-export/fill-template-rows';
import { prepareCleanTemplate } from '../../src/agents/site-export/prepare-clean-template';
import {
  configureModelFailureSalvage,
  noteWorkbook,
  withWorkbookNotes,
} from '../../src/assembly/model-failure-salvage';
import {
  noteTransfer,
  resetRefusalRuns,
  resetTransferTally,
  withSiteBudgetTools,
} from '../../src/assembly/site-budget-guard';
import { createFailureSalvage } from '../../src/assembly/site-failure-salvage';
import { buildTemplateWorld, THREAD_ID } from '../agents/site-template-support';
import { MODEL_ALIAS } from '../agents/support';
import { resetAssemblyGuards } from './guards-reset';

// Охраны сборки глобальны на весь процесс: после файла возвращаем исходное состояние.
afterAll(resetAssemblyGuards);

/**
 * Предел шагов хода (.72, site-export): ход, который упёрся в предел шагов, не молчит: файл
 * «не дописано», числа и строка продолжения. Два одинаковых отказа переноса подряд - причина и
 * остановка. Данные выдуманные.
 */

const SITE = 'site-export';
const STEP_LIMIT = 3;
const SOURCE_ROWS = 214;
const DONE_ROWS = 150;
const NEXT_ROW = 152;
const flags = {
  requestedByEmployee: false,
  confirmedByEmployee: false,
  overwrite: false,
  stampManager: true,
} as const;

const probe = defineTool<{ workbookId: string }, { workbookId: string }, unknown>({
  name: 'probe',
  description: 'Проба',
  inputSchema: z.object({ workbookId: z.string() }),
  outputSchema: z.object({ workbookId: z.string() }),
  async execute(input) {
    return { workbookId: input.workbookId };
  },
});
const declaration: AgentDeclaration = withWorkbookNotes({
  id: SITE,
  prompt: 'Тест',
  tools: [probe as unknown as AnyToolDefinition],
  validators: [],
  model: MODEL_ALIAS,
});

beforeEach(() => {
  resetTransferTally();
  resetRefusalRuns();
});
afterAll(() => configureModelFailureSalvage({ enabled: false }));

describe('ход упёрся в предел шагов', () => {
  test('сотрудник получает книгу «не дописано», числа и строку продолжения', async () => {
    const world = await buildTemplateWorld();
    const { workbookId = '' } = await prepareCleanTemplate.execute({}, world.deps, world.ctx);
    await fillTemplateRows.execute(
      { ...flags, workbookId, items: [{ cells: [{ column: 'Название', value: 'Чайная пара' }] }] },
      world.deps,
      world.ctxOf('op-fill'),
    );
    noteWorkbook(THREAD_ID, workbookId);
    noteTransfer(workbookId, {
      status: 'incomplete',
      rowsRead: DONE_ROWS,
      rowsTransferred: DONE_ROWS,
      rowsNotTransferred: 0,
      nextRow: NEXT_ROW,
      source: { dataRows: SOURCE_ROWS },
    });
    configureModelFailureSalvage({
      enabled: true,
      salvage: createFailureSalvage(world.deps, { site: SITE, prices: 'prices' }),
    });
    // Модель без конца зовёт инструмент: шаги кончаются раньше, чем работа.
    const { runtime, spec } = scriptedRuntime(
      declaration,
      {},
      (_request: unknown, call: number) => callTool(`c${call}`, 'probe', { workbookId }),
      { runtime: { maxSteps: STEP_LIMIT } },
    );
    const result = await runtime.run(spec, THREAD_ID, 'перенеси все 214 строк');
    expect(result.status).toBe('completed');
    expect(result.output).toContain('Шаги этого хода закончились');
    expect(result.output).toContain(`Перенесено ${DONE_ROWS} из ${SOURCE_ROWS}`);
    expect(result.output).toContain(`со строки ${NEXT_ROW}`);
    expect(result.output).toContain('«продолжай»');
    const files = world.deps.chat.outboxOf(THREAD_ID).filter((r) => r.file !== undefined);
    expect(files).toHaveLength(1);
    expect(files[0]?.file?.name).toContain('не дописано');
  });
});

describe('два одинаковых отказа переноса подряд', () => {
  const REASON = 'Не найден столбец цены в источнике.';
  let calls = 0;
  interface Refusal {
    status: string;
    message: string;
    warnings: string[];
  }
  const transfer = defineTool<{ workbookId: string }, Refusal, unknown>({
    name: 'transferTemplateRows',
    description: 'Перенос',
    inputSchema: z.object({ workbookId: z.string() }),
    outputSchema: z.object({
      status: z.string(),
      message: z.string(),
      warnings: z.array(z.string()),
    }),
    async execute() {
      calls += 1;
      return { status: 'refused', message: REASON, warnings: [] };
    },
  });
  const wrapped = withSiteBudgetTools({
    id: SITE,
    prompt: 'Тест',
    tools: [transfer as unknown as AnyToolDefinition],
    validators: [],
    model: MODEL_ALIAS,
  }).tools[0] as AnyToolDefinition;
  const context = (turnNumber: number) =>
    createToolContext({ threadId: 'orders/refuse', agentId: SITE, operationId: 'o', turnNumber });
  const run = (turn: number) =>
    wrapped.execute({ workbookId: 'wb-x' }, {}, context(turn)) as Promise<{ message: string }>;

  test('первый отказ без стоп-команды, второй - со стопом, третий не выполняется', async () => {
    calls = 0;
    const first = await run(1);
    expect(first.message).toBe(REASON);
    const second = await run(1);
    expect(second.message).toContain(REASON);
    expect(second.message).toContain('СТОП');
    const third = await run(1);
    expect(third.message).toContain('СТОП');
    expect(calls).toBe(2);
  });

  test('другой ход счёт не наследует', async () => {
    calls = 0;
    await run(2);
    await run(2);
    const next = await run(3);
    expect(next.message).toBe(REASON);
    expect(calls).toBe(3);
  });
});
