import { afterAll, describe, expect, test } from 'bun:test';
import { z } from 'zod';
import { defineTool, type AgentDeclaration, type AnyToolDefinition } from '@business-ai/core';
import { say, scriptedRuntime } from '@business-ai/testing';
import { configureDirectToolCall, dropExcuseReplies } from '../../src/assembly/direct-tool-call';
import {
  configureToolSummaryGuard,
  withToolCallNotes,
} from '../../src/assembly/tool-summary-guard';
import { MODEL_ALIAS } from '../agents/support';
import { resetAssemblyGuards } from './guards-reset';

// Охраны сборки глобальны на весь процесс: после файла возвращаем исходное состояние.
afterAll(resetAssemblyGuards);

/** Отговорки «список уже собран» не попадают в историю, которую видит модель (бой order/2508). */

const THREAD = 'order/t-74-excuse';
const ASK = 'собери шорт-лист на поставщиков вязаных изделий из базы';
const LIST = 'Шорт-лист: 1. Вязаный мир, 2. Нитка.';
const EXCUSE = 'Шорт-лист по этой заявке уже собран и показан выше.';
const ANSWER = 'По заявке показан список из двух поставщиков.';

const isExcuse = (text: string): boolean => /уже собран/u.test(text);
const msg = (role: 'user' | 'assistant', content: string) => ({ role, content });

describe('dropExcuseReplies', () => {
  test('отговорка на 540 знаков скрыта, короткий настоящий список с заголовком нет', () => {
    const wordy = `Шорт-лист уже собран и показан в этом диалоге. ${'Это заявка. '.repeat(40)}`;
    const real = `Шорт-лист поставщиков (уже собран выше): 1. Вязаный мир.`;
    expect(wordy.length).toBeGreaterThan(400);
    expect(wordy.length).toBeLessThan(700);
    const history = [
      msg('user', ASK), msg('assistant', wordy),
      msg('user', ASK), msg('assistant', real),
      msg('user', 'что с заявкой?'),
    ];
    expect(dropExcuseReplies(history, isExcuse)).toEqual([
      msg('user', ASK), msg('assistant', real), msg('user', 'что с заявкой?'),
    ]);
  });

  test('отговорка и копия просьбы перед ней убираются, список остаётся', () => {
    const history = [
      msg('user', ASK), msg('assistant', LIST),
      msg('user', ASK), msg('assistant', EXCUSE),
      msg('user', ASK), msg('assistant', LIST),
      msg('user', 'что с заявкой?'),
    ];
    expect(dropExcuseReplies(history, isExcuse)).toEqual([
      msg('user', ASK), msg('assistant', LIST),
      msg('user', ASK), msg('assistant', LIST),
      msg('user', 'что с заявкой?'),
    ]);
  });

  test('отговорка без такой же просьбы следом: просьба остаётся', () => {
    const history = [msg('user', ASK), msg('assistant', EXCUSE), msg('user', 'что с заявкой?')];
    expect(dropExcuseReplies(history, isExcuse)).toEqual([
      msg('user', ASK), msg('user', 'что с заявкой?'),
    ]);
  });

  test('реплики текущего хода и длинные ответы не трогаются', () => {
    const long = `${EXCUSE} ${'Подробности. '.repeat(60)}`;
    const history = [
      msg('user', ASK), msg('assistant', long),
      msg('user', ASK), msg('assistant', EXCUSE),
    ];
    expect(dropExcuseReplies(history, isExcuse)).toEqual(history);
  });
});

const lookup = defineTool<{ q: string }, { ok: boolean }, unknown>({
  name: 'buildShortlist',
  description: 'Список',
  inputSchema: z.object({ q: z.string() }),
  outputSchema: z.object({ ok: z.boolean() }),
  async execute() {
    return { ok: true };
  },
}) as unknown as AnyToolDefinition;
const declaration: AgentDeclaration = withToolCallNotes({
  id: 'order-calc',
  prompt: 'Тест',
  tools: [lookup],
  validators: [],
  model: MODEL_ALIAS,
});

afterAll(() => {
  configureToolSummaryGuard({ enabled: false });
  configureDirectToolCall({ enabled: false });
});

describe('история к модели из настоящего рантайма', () => {
  test('отговорка из базы к модели не уходит, настоящие ответы остаются', async () => {
    configureDirectToolCall({ enabled: true, planFor: async () => undefined });
    // Ходы с отговоркой записываем без охраны: так она оказалась в базе до правки.
    configureToolSummaryGuard({ enabled: false });
    const { gateway, runtime, spec } = scriptedRuntime(declaration, {}, [
      say(LIST), say(EXCUSE), say(LIST), say(ANSWER),
    ]);
    for (let turn = 0; turn < 3; turn += 1) await runtime.run(spec, THREAD, ASK);
    configureToolSummaryGuard({ enabled: true });
    for await (const event of runtime.stream(spec, THREAD, 'что с заявкой?')) void event;
    const sent = gateway.requests.at(-1)?.messages.map((m) => m.content) ?? [];
    expect(sent.some((text) => text.includes('уже собран'))).toBe(false);
    expect(sent.filter((text) => text === LIST)).toHaveLength(2);
    expect(sent.filter((text) => text === ASK)).toHaveLength(2);
  });
});
