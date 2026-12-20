import { beforeAll, describe, expect, test } from 'bun:test';
import { z } from 'zod';
import { MemoryWorkflowStateStore } from '@business-ai/adapters';
import {
  EMPLOYEE_TEXT_NAMESPACE,
  noteEmployeeMessage,
} from '../../src/agents/documents/employee-messages';
import { clearPragmatikaRuntime, setPragmatikaRuntime } from '../../src/runtime';
import type { PragmatikaRuntime } from '../../src/runtime';
import { MemorySessionStore, MemoryThreadStore } from '@business-ai/adapters';
import {
  SessionSummarizer,
  ToolSuspension,
  defineTool,
  type AgentDeclaration,
  type AnyToolDefinition,
} from '@business-ai/core';
import { callTool, say, scriptedRuntime } from '@business-ai/testing';
import {
  SPEC_TOOLS_DROPPED_EVENT,
  SUSPENSION_RELEASED_EVENT,
  THREAD_CONFLICT_EVENT,
  configureSuspendedRelease,
} from '../../src/assembly/suspended-thread-release';
import { MODEL_ALIAS } from '../agents/support';

/**
 * patch-198: приостановленный тред, который платформа не умеет возобновить (удалённый инструмент
 * в сохранённом spec), не блокирует сотрудника: сообщение обрабатывается, «Новый диалог» работает.
 */

const THREAD = 'bot/u-198';
const ANSWER = 'Продолжаю по вашему ответу';

const ask = defineTool<{ q: string }, { ok: boolean }, object>({
  name: 'askSomething',
  description: 'Спросить сотрудника',
  inputSchema: z.object({ q: z.string() }),
  outputSchema: z.object({ ok: z.boolean() }),
  async execute() {
    throw new ToolSuspension('Напишите, что сделать дальше.');
  },
});
const removed = defineTool<{ q: string }, { ok: boolean }, object>({
  name: 'toolRemovedLater',
  description: 'Инструмент, которого позже не станет',
  inputSchema: z.object({ q: z.string() }),
  outputSchema: z.object({ ok: z.boolean() }),
  async execute() {
    return { ok: true };
  },
});
const declaration = (tools: AnyToolDefinition[]): AgentDeclaration => ({
  id: 'agent-198',
  prompt: 'Тест',
  tools,
  validators: [],
  model: MODEL_ALIAS,
});
const OLD = declaration([ask, removed] as unknown as AnyToolDefinition[]);
const NEW = declaration([ask] as unknown as AnyToolDefinition[]);

const events: Array<{ event: string; fields: Record<string, string | number> }> = [];
beforeAll(() => {
  configureSuspendedRelease({
    log: (event, fields) => events.push({ event, fields: fields ?? {} }),
  });
});

/** Тред, приостановленный старой декларацией; новая декларация без `toolRemovedLater`. */
async function suspendedWithOldSpec() {
  const threads = new MemoryThreadStore();
  const first = scriptedRuntime(OLD, {}, [callTool('c1', 'askSomething', { q: 'a' })], {
    runtime: { threads },
  });
  const suspended = await first.runtime.run(first.spec, THREAD, 'начало');
  expect(suspended.status).toBe('suspended');
  const next = scriptedRuntime(NEW, {}, [say(ANSWER)], { runtime: { threads } });
  return { threads, ...next };
}

describe('возобновление треда со старым набором инструментов', () => {
  test('resume работает: удалённый инструмент отброшен, ответ получен', async () => {
    events.length = 0;
    const { runtime } = await suspendedWithOldSpec();
    const result = await runtime.resume(THREAD, 'делайте дальше');
    expect(result.output).toContain(ANSWER);
    const dropped = events.find((item) => item.event === SPEC_TOOLS_DROPPED_EVENT);
    expect(dropped?.fields).toMatchObject({ agent: 'agent-198', count: 1 });
    expect(String(dropped?.fields['tools'])).toBe('toolRemovedLater');
  });

  test('потоковый resume работает так же', async () => {
    const { runtime } = await suspendedWithOldSpec();
    let text = '';
    for await (const event of runtime.streamResume(THREAD, 'делайте дальше')) {
      if (event.type === 'text_delta') text += event.text;
    }
    expect(text).toContain(ANSWER);
  });

  test('тред после возобновления не остаётся приостановленным и пишет текущий spec', async () => {
    const { runtime, threads } = await suspendedWithOldSpec();
    await runtime.resume(THREAD, 'делайте дальше');
    const stored = await threads.load(THREAD);
    expect(stored?.suspension).toBeUndefined();
    expect(stored?.spec.tools.map((tool) => tool.name)).toEqual(['askSomething']);
  });
});

describe('расхождение статуса и приостановки', () => {
  test('run по треду с приостановкой снимает её и идёт дальше', async () => {
    events.length = 0;
    const { runtime, spec, threads } = await suspendedWithOldSpec();
    const result = await runtime.run(spec, THREAD, 'новое сообщение');
    expect(result.output).toContain(ANSWER);
    expect((await threads.load(THREAD))?.suspension).toBeUndefined();
    expect(events.some((item) => item.event === SUSPENSION_RELEASED_EVENT)).toBe(true);
  });

  test('сбой хода не оставляет тред заблокированным: следующее сообщение идёт', async () => {
    const threads = new MemoryThreadStore();
    const broken = scriptedRuntime(NEW, {}, () => {
      throw new Error('сбой модели');
    }, { runtime: { threads } });
    await expect(broken.runtime.run(broken.spec, THREAD, 'раз')).rejects.toThrow();
    const ok = scriptedRuntime(NEW, {}, [say(ANSWER)], { runtime: { threads } });
    const result = await ok.runtime.run(ok.spec, THREAD, 'два');
    expect(result.output).toContain(ANSWER);
  });
});

describe('conflict попадает в журнал', () => {
  test('resume треда, который не приостановлен: событие с кодом, ошибка не меняется', async () => {
    events.length = 0;
    const threads = new MemoryThreadStore();
    const fresh = scriptedRuntime(NEW, {}, [say(ANSWER)], { runtime: { threads } });
    await fresh.runtime.run(fresh.spec, THREAD, 'раз');
    await expect(fresh.runtime.resume(THREAD, 'два')).rejects.toThrow();
    const noted = events.find((item) => item.event === THREAD_CONFLICT_EVENT);
    expect(noted?.fields).toEqual({ op: 'resume', code: 'conflict' });
  });
});

describe('«Новый диалог» в приостановленном треде', () => {
  async function summarizerOver(threads: MemoryThreadStore): Promise<SessionSummarizer> {
    const store = new MemorySessionStore();
    await store.touch(THREAD, new Date().toISOString());
    return new SessionSummarizer({
      store,
      threads,
      models: scriptedRuntime(NEW, {}, [say('сводка')]).gateway,
      clock: { now: () => new Date() },
      config: {
        idleHours: 6,
        summaryMaxChars: 500,
        summaryWaitMs: 1000,
        newDialogHintEveryTurns: 5,
      },
    });
  }

  test('приостановка снимается, сессия закрывается', async () => {
    const { threads } = await suspendedWithOldSpec();
    const summarizer = await summarizerOver(threads);
    const result = await summarizer.closeSession(THREAD, { rejectRunning: true });
    expect(result.status).not.toBe('suspended');
    expect((await threads.load(THREAD))?.suspension).toBeUndefined();
  });

  test('R36: ручная кнопка стирает слова треда, автосессия их не трогает', async () => {
    const state = new MemoryWorkflowStateStore();
    setPragmatikaRuntime({ state } as unknown as PragmatikaRuntime);
    try {
      await noteEmployeeMessage(state, THREAD, 'нужны кружки');
      const { threads } = await suspendedWithOldSpec();
      const summarizer = await summarizerOver(threads);
      await summarizer.closeSession(THREAD, {});
      expect(await state.get(EMPLOYEE_TEXT_NAMESPACE, THREAD)).not.toBeNull();
      const again = await summarizerOver(threads);
      await again.closeSession(THREAD, { rejectRunning: true });
      expect(await state.get(EMPLOYEE_TEXT_NAMESPACE, THREAD)).toBeNull();
    } finally {
      clearPragmatikaRuntime();
    }
  });
});
