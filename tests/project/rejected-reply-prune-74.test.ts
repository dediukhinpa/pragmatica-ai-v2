import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { z } from 'zod';
import {
  ToolSuspension,
  defineTool,
  type AgentDeclaration,
  type AnyToolDefinition,
} from '@business-ai/core';
import { callTool, say, scriptedRuntime } from '@business-ai/testing';
import {
  REJECTED_PRUNE_FAILED_EVENT,
  TOOL_SUMMARY_FAMILIES,
  configureToolSummaryGuard,
  withToolCallNotes,
} from '../../src/assembly/tool-summary-guard';
import { MODEL_ALIAS } from '../agents/support';

/** Пойманные охраной ответы не остаются в истории чата (бой order/2508, 19:38). */

const THREAD = 'order/t-prune';
const PROMISE_1 = 'Шаблон у меня есть. Проверю структуру заново.';
const PROMISE_2 = 'Сейчас перечитаю файл.';
const PROMISE_3 = 'Приступаю к расчёту цены.';
const REAL = 'Структура прочитана: шапка в строке 11, 17 колонок.';
const OLD_ANSWER = 'Прошлый ответ, он остаётся.';
const FAIL_TEXT = TOOL_SUMMARY_FAMILIES.find((item) => item.id === 'promise')?.failText ?? '';

interface Entry {
  event: string;
  fields: Record<string, string | number>;
}
let entries: Entry[] = [];

const readThing = defineTool<{ id: string }, { status: string }, unknown>({
  name: 'readThing',
  description: 'Прочитать',
  inputSchema: z.object({ id: z.string() }),
  outputSchema: z.object({ status: z.string() }),
  async execute() {
    return { status: 'ok' };
  },
});
const askEmployee = defineTool<{ q: string }, { never: string }, unknown>({
  name: 'askEmployee',
  description: 'Спросить сотрудника',
  inputSchema: z.object({ q: z.string() }),
  outputSchema: z.object({ never: z.string() }),
  async execute(input) {
    throw new ToolSuspension(`ждём ответ: ${input.q}`);
  },
});
const ask = callTool('q', 'askEmployee', { q: 'какой номер?' });
const declaration: AgentDeclaration = withToolCallNotes({
  id: 'prune-agent',
  prompt: 'Тест',
  tools: [
    readThing as unknown as AnyToolDefinition,
    askEmployee as unknown as AnyToolDefinition,
  ],
  validators: [],
  model: MODEL_ALIAS,
});

beforeEach(() => {
  entries = [];
  configureToolSummaryGuard({
    enabled: true,
    log: (event, fields = {}) => entries.push({ event, fields }),
  });
});
afterAll(() => configureToolSummaryGuard({ enabled: false }));

interface Stored {
  state: { messages: Array<{ role: string; text: string }> };
}

async function textsOf(runtime: unknown): Promise<string[]> {
  const threads = Reflect.get(Object(runtime), 'threads') as {
    load(id: string): Promise<Stored | null>;
  };
  const stored = await threads.load(THREAD);
  return (stored?.state.messages ?? []).map((message) => `${message.role}: ${message.text}`);
}

describe('история треда после пойманных подделок', () => {
  test('run: две подделки, настоящий ответ - в треде одна реплика и один ответ', async () => {
    const { runtime, spec } = scriptedRuntime(declaration, {}, [
      say(OLD_ANSWER),
      say(PROMISE_1),
      say(PROMISE_2),
      callTool('c1', 'readThing', { id: 'a' }),
      say(REAL),
    ]);
    await runtime.run(spec, THREAD, 'привет');
    const result = await runtime.run(spec, THREAD, 'заполни шаблон');
    expect(result.output).toBe(REAL);
    expect(await textsOf(runtime)).toEqual([
      'user: привет',
      `agent: ${OLD_ANSWER}`,
      'user: заполни шаблон',
      `agent: ${REAL}`,
    ]);
  });

  test('run: три подделки подряд - сотруднику честный отказ, в треде он же', async () => {
    const { runtime, spec } = scriptedRuntime(declaration, {}, [
      say(PROMISE_1),
      say(PROMISE_2),
      say(PROMISE_3),
    ]);
    const result = await runtime.run(spec, THREAD, 'заполни шаблон');
    expect(result.output).toBe(FAIL_TEXT);
    expect(await textsOf(runtime)).toEqual(['user: заполни шаблон', `agent: ${FAIL_TEXT}`]);
  });

  test('stream: то же, что у run', async () => {
    const { runtime, spec } = scriptedRuntime(declaration, {}, [
      say(OLD_ANSWER),
      say(PROMISE_1),
      callTool('c1', 'readThing', { id: 'a' }),
      say(REAL),
    ]);
    await runtime.run(spec, THREAD, 'привет');
    let done = '';
    for await (const event of runtime.stream(spec, THREAD, 'заполни шаблон')) {
      if (event.type === 'done') done = event.result.output;
    }
    expect(done).toBe(REAL);
    expect(await textsOf(runtime)).toEqual([
      'user: привет',
      `agent: ${OLD_ANSWER}`,
      'user: заполни шаблон',
      `agent: ${REAL}`,
    ]);
  });

  test('run: подделка, затем вопрос сотруднику - в треде её нет, resume работает', async () => {
    const { runtime, spec } = scriptedRuntime(declaration, {}, [
      say(OLD_ANSWER),
      say(PROMISE_1),
      ask,
      say(REAL),
    ]);
    await runtime.run(spec, THREAD, 'привет');
    const result = await runtime.run(spec, THREAD, 'заполни шаблон');
    expect(result.status).toBe('suspended');
    const texts = await textsOf(runtime);
    expect(texts.join('|')).not.toContain(PROMISE_1);
    expect(texts.slice(0, 3)).toEqual([
      'user: привет',
      `agent: ${OLD_ANSWER}`,
      'user: заполни шаблон',
    ]);
    expect(texts).toHaveLength(3);
    const threads = Reflect.get(Object(runtime), 'threads') as {
      load(id: string): Promise<{ suspension?: unknown } | null>;
    };
    expect((await threads.load(THREAD))?.suspension).toBeDefined();
    const resumed = await runtime.resume(THREAD, '2');
    expect(resumed.output).toBe(REAL);
    expect((await textsOf(runtime)).join('|')).not.toContain(PROMISE_1);
  });

  test('stream: подделка, затем вопрос сотруднику - то же', async () => {
    const { runtime, spec } = scriptedRuntime(declaration, {}, [
      say(OLD_ANSWER),
      say(PROMISE_1),
      ask,
      say(REAL),
    ]);
    await runtime.run(spec, THREAD, 'привет');
    let status = '';
    for await (const event of runtime.stream(spec, THREAD, 'заполни шаблон')) {
      if (event.type === 'done') status = event.result.status;
    }
    expect(status).toBe('suspended');
    expect((await textsOf(runtime)).join('|')).not.toContain(PROMISE_1);
    expect((await runtime.resume(THREAD, '2')).output).toBe(REAL);
  });

  test('ход без подделки: тред не трогается', async () => {
    const { runtime, spec } = scriptedRuntime(declaration, {}, [say(REAL)]);
    await runtime.run(spec, THREAD, 'заполни шаблон');
    expect(await textsOf(runtime)).toEqual(['user: заполни шаблон', `agent: ${REAL}`]);
    expect(entries).toHaveLength(0);
  });

  test('сбой хранилища: событие в журнал без текста, ход не падает', async () => {
    const { runtime, spec } = scriptedRuntime(declaration, {}, [say(PROMISE_1), say(REAL)]);
    const threads = Reflect.get(Object(runtime), 'threads') as { save: unknown };
    const realSave = (threads.save as (value: unknown) => Promise<void>).bind(threads);
    let saved = 0;
    threads.save = async (value: unknown) => {
      const length = (value as Stored).state.messages.length;
      // Сбой только у записи, которая укорачивает тред (то есть у чистки охраны).
      if (length < saved) throw new Error('сбой записи');
      saved = length;
      return realSave(value);
    };
    const result = await runtime.run(spec, THREAD, 'заполни шаблон');
    expect(result.output).toBe(REAL);
    const failed = entries.filter((entry) => entry.event === REJECTED_PRUNE_FAILED_EVENT);
    expect(failed).toHaveLength(1);
    expect(JSON.stringify(failed[0])).not.toContain(PROMISE_1);
  });
});
