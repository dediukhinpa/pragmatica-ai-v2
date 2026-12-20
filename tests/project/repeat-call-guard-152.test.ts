import { afterAll, describe, expect, test } from 'bun:test';
import { z } from 'zod';
import {
  DomainError,
  createToolContext,
  defineTool,
  type AgentDeclaration,
  type AnyToolDefinition,
  type ModelRequest,
} from '@business-ai/core';
import { callTool, say, scriptedRuntime, type Step } from '@business-ai/testing';
import { createOrderCalcAgent } from '../../src/agents/order-calc/declaration';
import { saveIntakeRequest } from '../../src/agents/order-calc/save-intake-request';
import {
  REPEAT_ASKED_EVENT,
  REPEAT_STOPPED_EVENT,
  RepeatCallGuard,
  repeatQuestionText,
} from '../../src/assembly/repeat-call-guard';
import { buildOrderDeps } from '../agents/order-support';
import { MODEL_ALIAS } from '../agents/support';
import { buildPragmatika } from './support';
import { configureTurnRuntimeWrap } from '../../src/assembly/turn-runtime-wrap';
import { resetAssemblyGuards } from './guards-reset';

// Охраны сборки глобальны на весь процесс: после файла возвращаем исходное состояние.
afterAll(resetAssemblyGuards);

/** patch-152: петля одинаковых вызовов с той же ошибкой останавливается кодом. */

const THREAD = 'order-calc/u-152';
const INTAKE_TOOL = 'saveIntakeRequest';
/** Как на бою: заявка «мёд, 200 шт» без items, только текстом в comment. */
const LOOP_ARGS = { source: 'text', comment: 'мёд, 200 шт', title: 'мёд' };
/** Сколько раз заглушка модели готова повторять вызов (на бою лимит шагов 60). */
const MODEL_REPEATS = 60;
/** Предел вызовов инструмента в ходе после исправления (бриф: не больше 4). */
const MAX_CALLS_AFTER_FIX = 4;
/** Сколько одинаковых вызовов до «остановитесь» включительно. */
const REPEAT_STOP_AT_CALLS = 3;

interface LogEntry {
  event: string;
  fields: Record<string, string | number>;
}

/** Ответы инструментов в запросах модели (последнее сообщение каждого запроса). */
function toolAnswers(requests: readonly ModelRequest[]): string[] {
  return requests.slice(1).map((request) => JSON.stringify(request.messages.at(-1) ?? null));
}

/** Заглушка модели, которая всё время зовёт один инструмент с одними аргументами. */
function loopSteps(tool: string, args: Record<string, unknown>, times: number): Step[] {
  return [
    ...Array.from({ length: times }, (_, index) => callTool(`c${index}`, tool, args)),
    say('Не получилось обработать запрос'),
  ];
}

async function orderCalc(guard: RepeatCallGuard | undefined) {
  const declaration = createOrderCalcAgent({ model: MODEL_ALIAS, intake: true });
  const deps = await buildOrderDeps({ request: null });
  return {
    declaration: guard === undefined ? declaration : guard.wrapDeclaration(declaration),
    deps,
  };
}

/**
 * Число вызовов инструмента в ходе: каждый запрос модели в этих сценариях отвечает вызовом,
 * кроме последнего `say` (его нет, если ход закончил код приостановкой).
 */
const callsOf = (requests: readonly ModelRequest[], endedBySay: boolean): number =>
  endedBySay ? requests.length - 1 : requests.length;

/** Другой агент: инструмент «статус» с ошибкой по одному id и успехом по другому. */
interface OtherDeps {
  calls: string[];
}
const STATUS_TOOL = 'checkStatus';
const checkStatus = defineTool<{ id: string }, { status: string }, OtherDeps>({
  name: STATUS_TOOL,
  description: 'Статус по id',
  inputSchema: z.object({ id: z.string() }),
  outputSchema: z.object({ status: z.string() }),
  async execute(input, deps) {
    deps.calls.push(input.id);
    if (input.id.startsWith('bad')) throw new DomainError('not_found', 'Запись не найдена.');
    return { status: 'в работе' };
  },
});
const otherDeclaration: AgentDeclaration = {
  id: 'other-agent',
  prompt: 'Тест',
  tools: [checkStatus as unknown as AnyToolDefinition],
  validators: [],
  model: MODEL_ALIAS,
};

function guardWithLog(): { guard: RepeatCallGuard; entries: LogEntry[] } {
  const entries: LogEntry[] = [];
  const guard = new RepeatCallGuard((event, fields = {}) => entries.push({ event, fields }));
  return { guard, entries };
}

describe('воспроизведение: «мёд, 200 шт» без items', () => {
  test('без защиты: каждый ответ одинаковый (~130 токенов), цикл до конца', async () => {
    const { declaration, deps } = await orderCalc(undefined);
    const repeats = 6;
    const { gateway, runtime, spec } = scriptedRuntime(
      declaration,
      deps,
      loopSteps(INTAKE_TOOL, LOOP_ARGS, repeats),
    );
    await runtime.run(spec, THREAD, 'Найди поставщиков меда, 200 штук');
    expect(callsOf(gateway.requests, true)).toBe(repeats);
    const answers = toolAnswers(gateway.requests).slice(0, repeats);
    const texts = answers.map((answer) => answer.replace(/c\d+/g, 'cN'));
    expect(new Set(texts).size).toBe(1);
    expect(answers[0]).toContain('Не хватает полей заявки');
  });

  test('с защитой: 3-й вызов - «остановитесь», 4-й - вопрос сотруднику кодом', async () => {
    const { guard, entries } = guardWithLog();
    const { declaration, deps } = await orderCalc(guard);
    const { gateway, runtime, spec } = scriptedRuntime(
      declaration,
      deps,
      loopSteps(INTAKE_TOOL, LOOP_ARGS, MODEL_REPEATS),
    );
    const result = await runtime.run(spec, THREAD, 'Найди поставщиков меда, 200 штук');
    expect(callsOf(gateway.requests, false)).toBeLessThanOrEqual(MAX_CALLS_AFTER_FIX);
    expect(result.status).toBe('suspended');
    expect(result.output).toContain('какой товар нужен и сколько штук');
    expect(result.output).not.toContain('Не получилось обработать');
    const answers = toolAnswers(gateway.requests);
    expect(answers[0]).toContain('Не хватает полей заявки');
    expect(answers[2]).toContain('ОСТАНОВИТЕСЬ');
    expect(entries.map((entry) => entry.event)).toEqual([
      REPEAT_STOPPED_EVENT,
      REPEAT_ASKED_EVENT,
    ]);
    // В журнал - только имена агента и инструмента, без треда и аргументов.
    expect(JSON.stringify(entries)).not.toContain(THREAD);
    expect(JSON.stringify(entries)).not.toContain('мёд');
  });
});

describe('защита для всех агентов', () => {
  test('другой агент: петля с той же ошибкой заканчивается вопросом', async () => {
    const { guard } = guardWithLog();
    const deps: OtherDeps = { calls: [] };
    const { gateway, runtime, spec } = scriptedRuntime(
      guard.wrapDeclaration(otherDeclaration),
      deps,
      loopSteps(STATUS_TOOL, { id: 'bad-1' }, MODEL_REPEATS),
    );
    const result = await runtime.run(spec, 'other/t1', 'проверь');
    expect(result.status).toBe('suspended');
    expect(result.output).toContain('Запись не найдена');
    expect(callsOf(gateway.requests, false)).toBe(MAX_CALLS_AFTER_FIX);
    // 4-й вызов инструмент не исполняет: вопрос задаёт код.
    expect(deps.calls).toHaveLength(MAX_CALLS_AFTER_FIX - 1);
  });

  test('законный повтор с разными аргументами не трогается', async () => {
    const { guard, entries } = guardWithLog();
    const deps: OtherDeps = { calls: [] };
    const ids = ['bad-1', 'bad-2', 'bad-3', 'bad-4', 'bad-5'];
    const steps: Step[] = [
      ...ids.map((id, index) => callTool(`c${index}`, STATUS_TOOL, { id })),
      say('итог'),
    ];
    const { runtime, spec } = scriptedRuntime(guard.wrapDeclaration(otherDeclaration), deps, steps);
    const result = await runtime.run(spec, 'other/t2', 'проверь');
    expect(result.status).toBe('completed');
    expect(result.output).toBe('итог');
    expect(deps.calls).toEqual(ids);
    expect(entries).toHaveLength(0);
  });

  test('поллинг: одинаковые успешные вызовы не трогаются', async () => {
    const { guard, entries } = guardWithLog();
    const deps: OtherDeps = { calls: [] };
    const polls = 6;
    const { runtime, spec } = scriptedRuntime(
      guard.wrapDeclaration(otherDeclaration),
      deps,
      loopSteps(STATUS_TOOL, { id: 'ok-1' }, polls),
    );
    const result = await runtime.run(spec, 'other/t3', 'жди');
    expect(result.status).toBe('completed');
    expect(deps.calls).toHaveLength(polls);
    expect(entries).toHaveLength(0);
  });

  test('новая реплика сотрудника (другой ход) начинает счёт заново', async () => {
    const { guard } = guardWithLog();
    const tool = guard.wrapTool('other-agent', checkStatus as unknown as AnyToolDefinition);
    const deps: OtherDeps = { calls: [] };
    const contextOf = (turnNumber: number) =>
      createToolContext({ threadId: 't', agentId: 'other-agent', operationId: 'o', turnNumber });
    const run = (turn: number): Promise<unknown> =>
      tool.execute({ id: 'bad-1' }, deps, contextOf(turn)).then(
        () => 'ok',
        (error: unknown) => (error instanceof Error ? error.message : 'unknown'),
      );
    expect(await run(1)).toBe('Запись не найдена.');
    expect(await run(1)).toBe('Запись не найдена.');
    expect(await run(1)).toContain('ОСТАНОВИТЕСЬ');
    expect(await run(2)).toBe('Запись не найдена.');
  });

  test('другая ошибка на тех же аргументах - счёт заново, «остановитесь» нет', async () => {
    const { guard, entries } = guardWithLog();
    let attempt = 0;
    const flaky: AnyToolDefinition = {
      ...(checkStatus as unknown as AnyToolDefinition),
      async execute() {
        attempt += 1;
        throw new DomainError('conflict', `Запись занята, попытка ${attempt}.`);
      },
    };
    const tool = guard.wrapTool('other-agent', flaky);
    const context = createToolContext({ threadId: 't', agentId: 'other-agent', operationId: 'o' });
    const messages: string[] = [];
    for (let call = 0; call < MAX_CALLS_AFTER_FIX; call += 1) {
      messages.push(
        await tool.execute({ id: 'x' }, {}, context).then(
          () => 'ok',
          (error: unknown) => (error instanceof Error ? error.message : 'unknown'),
        ),
      );
    }
    expect(messages.every((message) => message.startsWith('Запись занята'))).toBe(true);
    expect(entries).toHaveLength(0);
  });

  test('вопрос сотруднику без готового текста - по тексту ошибки', () => {
    expect(repeatQuestionText('anyTool', 'Нет ИНН поставщика')).toContain('Нет ИНН поставщика');
    expect(repeatQuestionText(INTAKE_TOOL, 'x')).toContain('сколько штук');
  });
});

describe('минимальная заявка «товар + тираж»', () => {
  const context = createToolContext({
    threadId: THREAD,
    agentId: 'order-calc',
    operationId: 'op-152',
  });

  test('плоские name и quantity принимаются одной позицией', async () => {
    const deps = await buildOrderDeps({ request: null });
    const saved = await saveIntakeRequest.execute(
      { source: 'text', name: 'мёд', quantity: 200, title: 'мёд' },
      deps,
      context,
    );
    expect(saved.itemCount).toBe(1);
    const request = await deps.requests.get(saved.requestId);
    expect(request?.items).toEqual([expect.objectContaining({ name: 'мёд', quantity: 200 })]);
  });

  test('товар без тиража тоже принимается (количество «не указано»)', async () => {
    const deps = await buildOrderDeps({ request: null });
    const saved = await saveIntakeRequest.execute({ source: 'text', name: 'мёд' }, deps, context);
    expect(saved.itemCount).toBe(1);
  });

  test('без товара - отказ с формой items для модели', async () => {
    const deps = await buildOrderDeps({ request: null });
    const error = await saveIntakeRequest
      .execute({ source: 'text', quantity: 200 }, deps, context)
      .then(
        () => null,
        (caught: unknown) => caught,
      );
    expect(error).toBeInstanceOf(DomainError);
    expect((error as DomainError).message).toContain('"items":[{"name":"мёд","quantity":200}]');
  });

  test('с защитой «мёд, 200 шт» плоско проходит с первого вызова', async () => {
    const { guard, entries } = guardWithLog();
    const { declaration, deps } = await orderCalc(guard);
    const { gateway, runtime, spec } = scriptedRuntime(declaration, deps, [
      callTool('c0', INTAKE_TOOL, { source: 'text', name: 'мёд', quantity: 200 }),
      say('Заявка сохранена'),
    ]);
    const result = await runtime.run(spec, THREAD, 'Найди поставщиков меда, 200 штук');
    expect(result.status).toBe('completed');
    expect(toolAnswers(gateway.requests)[0]).toContain('requestId');
    expect(entries).toHaveLength(0);
  });
});

describe('сборка проекта', () => {
  test('инструменты собранных агентов обёрнуты защитой (saveIntakeRequest)', async () => {
    const { app } = buildPragmatika({ ORDER_CALC_INTAKE_ENABLED: 'true' });
    const tool = app.registry.get('order-calc').tools.find((item) => item.name === INTAKE_TOOL);
    expect(tool).toBeDefined();
    const context = createToolContext({ threadId: 't', agentId: 'order-calc', operationId: 'o' });
    const answers: string[] = [];
    for (let call = 0; call < REPEAT_STOP_AT_CALLS; call += 1) {
      // Отказ формы ввода случается до обращения к зависимостям.
      answers.push(
        await (tool as AnyToolDefinition).execute(LOOP_ARGS, {}, context).then(
          () => 'ok',
          (error: unknown) => (error instanceof Error ? error.message : 'unknown'),
        ),
      );
    }
    expect(answers[0]).toContain('Не хватает полей заявки');
    expect(answers[2]).toContain('ОСТАНОВИТЕСЬ');
  });
});

describe('повтор уже выполненного действия (побочный эффект, ответ из хранилища)', () => {
  const HONEY_ARGS = { source: 'text', items: [{ name: 'мёд', quantity: 200 }], title: 'мёд' };

  test('3-й одинаковый успешный вызов - «остановитесь», 4-й - вопрос кодом', async () => {
    const { guard, entries } = guardWithLog();
    const { declaration, deps } = await orderCalc(guard);
    const { gateway, runtime, spec } = scriptedRuntime(
      declaration,
      deps,
      loopSteps(INTAKE_TOOL, HONEY_ARGS, MODEL_REPEATS),
    );
    const result = await runtime.run(spec, THREAD, 'Найди поставщиков меда, 200 штук');
    expect(callsOf(gateway.requests, false)).toBe(MAX_CALLS_AFTER_FIX);
    expect(result.status).toBe('suspended');
    expect(result.output).toContain('уже выполнено');
    const answers = toolAnswers(gateway.requests);
    expect(answers[0]).toContain('requestId');
    expect(answers[1]).toContain('requestId');
    expect(answers[2]).toContain('уже выполнен в этом ходе');
    expect(entries.map((entry) => entry.event)).toEqual([
      REPEAT_STOPPED_EVENT,
      REPEAT_ASKED_EVENT,
    ]);
  });

  test('два одинаковых успешных вызова не трогаются', async () => {
    const { guard, entries } = guardWithLog();
    const { declaration, deps } = await orderCalc(guard);
    const { gateway, runtime, spec } = scriptedRuntime(declaration, deps, [
      ...loopSteps(INTAKE_TOOL, HONEY_ARGS, 2).slice(0, 2),
      say('итог'),
    ]);
    const result = await runtime.run(spec, THREAD, 'мёд, 200 шт');
    expect(result.status).toBe('completed');
    expect(toolAnswers(gateway.requests)[1]).toContain('requestId');
    expect(entries).toHaveLength(0);
  });
});

describe('повтор действия, которое каждый раз выполняется заново', () => {
  test('ключ меняется на каждом вызове - всё равно «остановитесь» на 3-м', async () => {
    const { guard } = guardWithLog();
    let state = 0;
    const deps: OtherDeps = { calls: [] };
    const save = defineTool<{ id: string }, { saved: boolean }, OtherDeps>({
      name: 'saveThing',
      description: 'Сохранить',
      sideEffect: true,
      inputSchema: z.object({ id: z.string() }),
      outputSchema: z.object({ saved: z.boolean() }),
      // Состояние до операции меняется после каждого сохранения: повтор не берётся из хранилища.
      idempotencyPredecessor: async () => String(state),
      async execute(input, toolDeps) {
        state += 1;
        toolDeps.calls.push(input.id);
        return { saved: true };
      },
    });
    const declaration: AgentDeclaration = {
      ...otherDeclaration,
      tools: [save as unknown as AnyToolDefinition],
    };
    const { gateway, runtime, spec } = scriptedRuntime(
      guard.wrapDeclaration(declaration),
      deps,
      loopSteps('saveThing', { id: 'a' }, MODEL_REPEATS),
    );
    const result = await runtime.run(spec, 'other/t9', 'сохрани');
    expect(result.status).toBe('suspended');
    expect(callsOf(gateway.requests, false)).toBe(MAX_CALLS_AFTER_FIX);
    expect(deps.calls).toEqual(['a', 'a']);
  });
});

// Сборка проекта включает обёртки рантайма (текст шагов всех агентов) на весь процесс:
// возвращаем прежнее поведение, чтобы соседние файлы тестов его не унаследовали.
afterAll(() =>
  configureTurnRuntimeWrap({ enabled: false, stepTextEnabled: false, pricesAgentId: '' }),
);
