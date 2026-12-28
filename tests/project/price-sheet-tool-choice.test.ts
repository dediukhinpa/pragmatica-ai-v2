import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { FixedClock, MastraAgentRuntime, MemoryWorkflowStateStore } from '@business-ai/adapters';
import { toRunSpec, writeState } from '@business-ai/core';
import type { AgentDeclaration, AgentRunOptions } from '@business-ai/core';
import { z } from 'zod';
import { PRICES_AGENT_ID } from '../../src/agents/prices/deps';
import {
  installToolChoice, TOOL_CHOICE_RETRY_EVENT,
} from '../../src/assembly/model-tool-choice';
import { configureTurnRuntimeWrap } from '../../src/assembly/turn-runtime-wrap';
import { PlatformModelGateway } from '../../src/model-clients';
import { createSheetModeChooser, SHEET_MODE_PROMPT } from '../../src/price-sheet-mode';
import { PRICE_ROW_QUESTION_NAMESPACE } from '../../src/price-sheet-question';
import { resetTurnFileBufferForTests, runWithTurnFiles } from '../../src/turn-file-buffer';
import { resetAssemblyGuards } from './guards-reset';

/** 231-7: первый запрос узкого хода идёт с обязательным вызовом инструмента, и только он. */

afterAll(resetAssemblyGuards);

interface Body {
  tool_choice?: { type: string };
  system?: unknown;
  tools?: Array<{ name: string }>;
  messages: Array<{ role: string; content: Array<{ type: string; text?: string }> }>;
}

const file = 'Сотрудник прислал файл «Прайс.xlsx», путь in/1';
const sheetTurn = (text: string): string => `${text}\n\n${file}`;
const OTHER_AGENT = 'order-calc';
const NAMES = ['updatePriceSheet', 'resendLastPriceFile', 'searchBase'];
const PAUSE_MS = 5;

const declaration = (id: string): AgentDeclaration => ({
  id,
  prompt: 'ШИРОКИЙ ПРОМПТ',
  model: 'prices-model',
  validators: [],
  tools: NAMES.map((name) => ({
    name,
    description: `описание ${name}`,
    inputSchema: z.object({}),
    outputSchema: z.object({}),
    execute: async () => ({}),
  })),
}) as unknown as AgentDeclaration;

let bodies: Body[] = [];
let events: string[] = [];
let reject = 0;
let state = new MemoryWorkflowStateStore();

const hasResult = (body: Body): boolean =>
  body.messages.at(-1)?.content.some(({ type }) => type === 'tool_result') === true;

const fetchFn = (async (_url: unknown, init?: RequestInit) => {
  const body = JSON.parse(String(init?.body)) as Body;
  bodies.push(body);
  // Ходы двух тредов перемежаются
  await Bun.sleep(PAUSE_MS);
  if (reject > 0 && body.tool_choice !== undefined) {
    return new Response('{}', { status: reject });
  }
  const call = !hasResult(body);
  return Response.json({
    model: 'm',
    content: call
      ? [{ type: 'tool_use', id: `c${bodies.length}`, name: 'resendLastPriceFile', input: {} }]
      : [{ type: 'text', text: 'Готово, что-то ещё?' }],
    stop_reason: call ? 'tool_use' : 'end_turn',
    usage: { input_tokens: 1, output_tokens: 1 },
  });
}) as unknown as typeof fetch;

const gateway = new PlatformModelGateway({ baseUrl: 'http://g.test', apiKey: 't', fetchFn });

function runtimeOf(id: string) {
  const agent = declaration(id);
  return {
    runtime: new MastraAgentRuntime({ models: gateway, declarations: [agent], toolDeps: {} }),
    spec: toRunSpec(agent),
  };
}

let turns = 0;
async function turn(
  input: string, how: 'run' | 'stream',
  { agent = PRICES_AGENT_ID, thread = `t${turns += 1}`, run = undefined as
    AgentRunOptions | undefined } = {},
): Promise<void> {
  const { runtime, spec } = runtimeOf(agent);
  if (how === 'run') await runtime.run(spec, thread, input, run);
  else for await (const _event of runtime.stream(spec, thread, input, run)) { /* всё */ }
}

const forced = (): Array<string | undefined> => bodies.map((body) => body.tool_choice?.type);

beforeEach(() => {
  resetTurnFileBufferForTests();
  bodies = [];
  events = [];
  reject = 0;
  state = new MemoryWorkflowStateStore();
  installToolChoice((event) => events.push(event));
  configureTurnRuntimeWrap({
    enabled: true,
    stepTextEnabled: true,
    allAgents: true,
    pricesAgentId: PRICES_AGENT_ID,
    sheetMode: createSheetModeChooser({ state, clock: new FixedClock(), log: () => {} }),
  });
});

describe.each(['run', 'stream'] as const)('%s', (how) => {
  test('первый запрос - с tool_choice any, второй - без', async () => {
    await turn(sheetTurn('убери зефир'), how);
    expect(forced()).toEqual(['any', undefined]);
    expect(JSON.stringify(bodies[0]?.system)).toContain('устарели');
  });

  test('параллельные ходы: прайсы два треда и другой агент', async () => {
    await Promise.all([
      turn(sheetTurn('убери зефир'), how),
      turn('спасибо', how),
      turn(sheetTurn('убери пастилу'), how, { agent: OTHER_AGENT }),
      turn(sheetTurn('подними цены на 7%'), how),
    ]);
    const seen = bodies.filter((body) => !hasResult(body)).map((body) => {
      const said = JSON.stringify(body.messages.at(-1)?.content);
      const other = !JSON.stringify(body.system).includes('Актуализация прайса');
      const name = ['убери зефир', 'убери пастилу', 'подними цены', 'спасибо']
        .find((text) => said.includes(text));
      return `${name}:${other ? 'wide' : 'narrow'}:${body.tool_choice?.type ?? '-'}`;
    }).sort();
    expect(seen).toEqual([
      'подними цены:narrow:any', 'спасибо:wide:-', 'убери зефир:narrow:any',
      'убери пастилу:wide:-',
    ]);
    expect(bodies.filter(hasResult).map((body) => body.tool_choice)).toEqual(
      [undefined, undefined, undefined, undefined]);
  });

  test('повтор той же просьбы в том же треде - снова any', async () => {
    await turn(sheetTurn('убери зефир'), how, { thread: 'same' });
    await turn(sheetTurn('убери зефир'), how, { thread: 'same' });
    expect(forced()).toEqual(['any', undefined, 'any', undefined]);
  });

  test.each(['спасибо', 'ок', 'нет, не надо', 'не надо удалять', 'хорошо, спасибо'])(
    'после узкого хода «%s» - без tool_choice', async (text) => {
      await turn(sheetTurn('убери зефир'), how, { thread: 'short' });
      bodies = [];
      await turn(text, how, { thread: 'short' });
      expect(JSON.stringify(bodies[0]?.system)).toContain('Актуализация прайса');
      expect(forced()[0]).toBeUndefined();
    });

  test('после узкого хода просьба о листе - any', async () => {
    await turn(sheetTurn('убери зефир'), how, { thread: 'follow' });
    bodies = [];
    await turn('теперь округли до сотен', how, { thread: 'follow' });
    expect(forced()[0]).toBe('any');
  });

  test.each([['answer', 'any'], ['unclear', 'any'], ['wait', undefined]])(
    'открытый вопрос, reply %s', async (kind, expected) => {
      await writeState(state, PRICE_ROW_QUESTION_NAMESPACE, 'q', {
        createdAt: '2026-01-01T00:00:00.000Z', expiresAt: '2100-01-01T00:00:00.000Z', turn: 1,
        file: 'прайс', prints: [], deleting: true, keep: false, options: [],
        reply: { kind, turn: 1, said: 'x' },
      }, { done: true });
      await turn('все 13 позиций', how, { thread: 'q' });
      expect(JSON.stringify(bodies[0]?.system)).toContain('Актуализация прайса');
      expect(forced()[0]).toBe(expected);
    });

  test('плановый ход - без tool_choice', async () => {
    await turn(sheetTurn('убери зефир'), how, {
      run: { context: { initiator: { kind: 'scheduler' } } } as AgentRunOptions,
    });
    expect(forced()).toEqual([undefined, undefined]);
  });

  test.each([400, 422])('отказ %i на tool_choice - повтор без него', async (status) => {
    reject = status;
    await turn(sheetTurn('убери зефир'), how);
    expect(forced()).toEqual(['any', undefined, undefined]);
    expect(events).toContain(TOOL_CHOICE_RETRY_EVENT);
  });
});

test('вспомогательный вызов модели внутри хода - без tool_choice', async () => {
  await runWithTurnFiles(async () => {
    const { currentTurnFiles } = await import('../../src/turn-file-buffer');
    const store = currentTurnFiles();
    if (store !== undefined) store.requireTool = true;
    await gateway.complete(
      { model: 'm', threadId: 's', messages: [{ role: 'user', content: 'сводка' }] });
  });
  expect(forced()).toEqual([undefined]);
});

test('шлюз без buildBody - обёртка не ставится, событие в журнале', () => {
  installToolChoice((event) => events.push(event), {});
  expect(events.at(-1)).toBe('model_tool_choice_unavailable');
});

test('промпт узкого режима короткий', () => {
  expect(SHEET_MODE_PROMPT).toContain('устарели');
  expect(SHEET_MODE_PROMPT.length).toBeLessThanOrEqual(6000);
});
