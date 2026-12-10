import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { z } from 'zod';
import {
  DomainError,
  createToolContext,
  defineTool,
  type AgentDeclaration,
  type AnyToolDefinition,
} from '@business-ai/core';
import { callTool, say, scriptedRuntime, type Step } from '@business-ai/testing';
import {
  activeRequestBlock,
  markTurnInterrupted,
  setActiveRequest,
} from '../../src/agents/order-calc/active-request';
import { INTERRUPTED_TURN_LINE } from '../../src/agents/order-calc/interrupted-turn';
import { saveIntakeRequest } from '../../src/agents/order-calc/save-intake-request';
import { configureInterruptedTurn } from '../../src/assembly/interrupted-turn-wrap';
import { RepeatCallGuard } from '../../src/assembly/repeat-call-guard';
import { buildOrderDeps, type OrderTestDeps } from '../agents/order-support';
import { MODEL_ALIAS } from '../agents/support';

/**
 * patch-152, часть 2: после хода, упавшего по пределу шагов или законченного вопросом защиты
 * от повторов, активная заявка не продолжается молча.
 */

const THREAD = 'bot/u-152';
/** Правило блока: вопрос без данных заявки - ответ на вопрос, а не продолжение. */
const QUESTION_RULE = 'Это справка, а не задание';
/** Предел шагов сценария со сбоем (модель всё время зовёт инструмент). */
const SMALL_STEP_LIMIT = 3;
const LOOP_LENGTH = 10;

let deps: OrderTestDeps;
let marked: string[] = [];

/** Сохранить заявку «мёд» и сделать её активной (как успешный последний шаг на бою). */
async function saveHoney(): Promise<string> {
  const saved = await saveIntakeRequest.execute(
    { source: 'text', title: 'мёд', items: [{ name: 'мёд', quantity: 200 }] },
    deps,
    createToolContext({ threadId: THREAD, agentId: 'order-calc', operationId: 'op-1' }),
  );
  await setActiveRequest(deps, THREAD, saved.requestId);
  return saved.requestId;
}

const blockText = async (): Promise<string> =>
  (await activeRequestBlock(deps, THREAD))?.text ?? '';

/** Агент с инструментом, который всегда отвечает одной ошибкой. */
interface LoopDeps {
  calls: number;
}
const failing = defineTool<{ q: string }, { ok: boolean }, LoopDeps>({
  name: 'failingTool',
  description: 'Всегда ошибка',
  inputSchema: z.object({ q: z.string() }),
  outputSchema: z.object({ ok: z.boolean() }),
  async execute(_input, loopDeps) {
    loopDeps.calls += 1;
    throw new DomainError('invalid_input', 'Не хватает поля q2.');
  },
});
const loopDeclaration: AgentDeclaration = {
  id: 'loop-agent',
  prompt: 'Тест',
  tools: [failing as unknown as AnyToolDefinition],
  validators: [],
  model: MODEL_ALIAS,
};
const loopSteps = (args: Record<string, unknown>[]): Step[] => [
  ...args.map((input, index) => callTool(`c${index}`, 'failingTool', input)),
  say('итог'),
];
const sameArgs = Array.from({ length: LOOP_LENGTH }, () => ({ q: 'a' }));

beforeEach(async () => {
  deps = await buildOrderDeps({ request: null });
  marked = [];
  configureInterruptedTurn({
    onInterrupted: async (threadId) => {
      marked.push(threadId);
      await markTurnInterrupted(deps, threadId);
    },
  });
});
afterAll(() => configureInterruptedTurn({ onInterrupted: undefined }));

describe('блок активной заявки', () => {
  test('всегда несёт правило: вопрос без данных заявки - ответ, а не продолжение', async () => {
    await saveHoney();
    const text = await blockText();
    expect(text).toContain(QUESTION_RULE);
    expect(text).toContain('«продолжай», «да», «дальше»');
    expect(text).not.toContain(INTERRUPTED_TURN_LINE);
  });

  test('после прерванного хода строка о прерывании подаётся один раз', async () => {
    await saveHoney();
    await markTurnInterrupted(deps, THREAD);
    expect(await blockText()).toContain(INTERRUPTED_TURN_LINE);
    // Следующий ход («продолжай» или ответ на вопрос) - строки уже нет, правило остаётся.
    const next = await blockText();
    expect(next).not.toContain(INTERRUPTED_TURN_LINE);
    expect(next).toContain(QUESTION_RULE);
  });

  test('без активной заявки отметки нет; отметка чужой заявки не показывается', async () => {
    await markTurnInterrupted(deps, THREAD);
    const first = await saveHoney();
    expect(await blockText()).not.toContain(INTERRUPTED_TURN_LINE);
    await markTurnInterrupted(deps, THREAD);
    // Новая заявка в треде после сбоя: отметка была о прежней, не о ней.
    const other = await saveIntakeRequest.execute(
      { source: 'text', title: 'кружки', items: [{ name: 'кружка', quantity: 300 }] },
      deps,
      createToolContext({ threadId: THREAD, agentId: 'order-calc', operationId: 'op-2' }),
    );
    expect(other.requestId).not.toBe(first);
    expect(await blockText()).not.toContain(INTERRUPTED_TURN_LINE);
  });
});

describe('отметка прерванного хода в рантайме', () => {
  test('предел шагов (как на бою): ход отмечен, следующий блок говорит о прерывании', async () => {
    await saveHoney();
    const { runtime, spec } = scriptedRuntime(
      loopDeclaration,
      { calls: 0 },
      loopSteps(sameArgs),
      { runtime: { maxSteps: SMALL_STEP_LIMIT } },
    );
    await expect(runtime.run(spec, THREAD, 'мёд, 200 шт')).rejects.toThrow();
    expect(marked).toEqual([THREAD]);
    expect(await blockText()).toContain(INTERRUPTED_TURN_LINE);
  });

  test('поток: сбой хода тоже отмечается', async () => {
    await saveHoney();
    const { runtime, spec } = scriptedRuntime(
      loopDeclaration,
      { calls: 0 },
      loopSteps(sameArgs),
      { runtime: { maxSteps: SMALL_STEP_LIMIT } },
    );
    const drain = async (): Promise<void> => {
      for await (const _event of runtime.stream(spec, THREAD, 'мёд')) {
        // Читаем поток до конца или до ошибки.
      }
    };
    await expect(drain()).rejects.toThrow();
    expect(marked).toEqual([THREAD]);
  });

  test('обычный законченный ход не отмечается', async () => {
    await saveHoney();
    const { runtime, spec } = scriptedRuntime(loopDeclaration, { calls: 0 }, [say('ответ')]);
    const result = await runtime.run(spec, THREAD, 'как обновить базу поставщиков?');
    expect(result.status).toBe('completed');
    expect(marked).toEqual([]);
    expect(await blockText()).not.toContain(INTERRUPTED_TURN_LINE);
  });

  test('дочерний ход (режим вызова) не отмечается', async () => {
    const { runtime, spec } = scriptedRuntime(
      loopDeclaration,
      { calls: 0 },
      loopSteps(sameArgs),
      { runtime: { maxSteps: SMALL_STEP_LIMIT } },
    );
    await expect(
      runtime.run(spec, THREAD, 'x', { context: { mode: 'call' } }),
    ).rejects.toThrow();
    expect(marked).toEqual([]);
  });

  test('вопрос защиты от повторов отмечает прерванный ход по заявке', async () => {
    await saveHoney();
    const asked: string[] = [];
    const guard = new RepeatCallGuard(undefined, async (threadId) => {
      asked.push(threadId);
      await markTurnInterrupted(deps, threadId);
    });
    const { runtime, spec } = scriptedRuntime(
      guard.wrapDeclaration(loopDeclaration),
      { calls: 0 },
      loopSteps(sameArgs),
    );
    const result = await runtime.run(spec, THREAD, 'мёд');
    expect(result.status).toBe('suspended');
    expect(asked).toEqual([THREAD]);
    expect(await blockText()).toContain(INTERRUPTED_TURN_LINE);
  });
});
