import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { z } from 'zod';
import { defineTool, type AgentDeclaration, type AnyToolDefinition } from '@business-ai/core';
import { MemoryWorkflowStateStore } from '@business-ai/adapters';
import { say, scriptedRuntime } from '@business-ai/testing';
import { TO_MODEL, configureDirectToolCall } from '../../src/assembly/direct-tool-call';
import {
  DIRECT_LETTER_RULES,
  LETTER_SHOWN_TEXT,
  directLetterPlan,
  letterAnswer,
  parseLetterFlags,
} from '../../src/assembly/direct-letter-plan';
import {
  configureToolSummaryGuard,
  withToolCallNotes,
} from '../../src/assembly/tool-summary-guard';
import { hasLetterMarker, noteLetterIntent } from '../../src/supplier-letter-intent';
import { MODEL_ALIAS } from '../agents/support';
import { resetAssemblyGuards } from './guards-reset';

// Охраны сборки глобальны на весь процесс: после файла возвращаем исходное состояние.
afterAll(resetAssemblyGuards);

/** patch-157 (.22): письмо поставщику по активной заявке готовит код, а не пересказ модели. */

const THREAD = 'order/t-157-letter';
const NOW = new Date('2026-12-10T06:40:00Z');
const REQUEST = 'req-157';
const FAKE = 'Письмо поставщикам подготовлено и отправлено: 3 поставщика.';

let calls: Array<Record<string, unknown>> = [];
let shown: string[] = ['s1'];
let active: string | null = REQUEST;
let store = new MemoryWorkflowStateStore();

const letterTool = defineTool<
  Record<string, unknown>,
  { requestId: string; shownSupplierIds: string[] },
  unknown
>({
  name: 'prepareSupplierRequestText',
  description: 'Письмо',
  sideEffect: true,
  endsTurn: true,
  endsTurnWhen: (output) => output.shownSupplierIds.length > 0,
  idempotencyPredecessor: async (_input, _deps, threadId, turn) => `${threadId}:${turn}`,
  inputSchema: z.object({ requestId: z.string() }).passthrough(),
  outputSchema: z.object({ requestId: z.string(), shownSupplierIds: z.array(z.string()) }),
  async execute(input) {
    calls.push(input);
    return { requestId: REQUEST, shownSupplierIds: shown };
  },
});

const declaration: AgentDeclaration = withToolCallNotes({
  id: 'order-calc',
  prompt: 'Тест 157 письмо',
  tools: [letterTool as unknown as AnyToolDefinition],
  validators: [],
  model: MODEL_ALIAS,
});

function enable(): void {
  configureDirectToolCall({
    enabled: true,
    planFor: (_spec, threadId) =>
      directLetterPlan(store, threadId, NOW, () => Promise.resolve(active)),
  });
}

type Scripted = ReturnType<typeof scriptedRuntime>;

async function turn(scripted: Scripted, text: string): Promise<string> {
  await noteLetterIntent(store, THREAD, text, NOW);
  return (await scripted.runtime.run(scripted.spec, THREAD, text)).output;
}

beforeEach(() => {
  calls = [];
  shown = ['s1'];
  active = REQUEST;
  store = new MemoryWorkflowStateStore();
  configureToolSummaryGuard({ enabled: false });
  enable();
});
afterAll(() => configureDirectToolCall({ enabled: false }));

describe('признаки и разбор', () => {
  test('маркеры письма', () => {
    expect(hasLetterMarker('подготовь письмо поставщикам')).toBe(true);
    expect(hasLetterMarker('покажи текст запроса ещё раз')).toBe(true);
    expect(hasLetterMarker('сделай запрос поставщику')).toBe(true);
    expect(hasLetterMarker('найди поставщиков кружек')).toBe(false);
  });

  test('флаги: правки и вопросы - ход модели; мусор - null', () => {
    expect(parseLetterFlags({ make: true })).toEqual({});
    expect(parseLetterFlags({ make: true, reshow: true })).toEqual({ reshow: true });
    expect(parseLetterFlags({ make: true, includePreviouslyChosen: true })).toEqual({
      includePreviouslyChosen: true,
    });
    expect(parseLetterFlags({ make: true, edits: true })).toBe(TO_MODEL);
    expect(parseLetterFlags({ make: false })).toBe(TO_MODEL);
    expect(parseLetterFlags('да')).toBeNull();
  });

  test('итог: показано - текст кода; никому не показано - объясняет модель', () => {
    expect(letterAnswer({ shownSupplierIds: ['s1'] })).toBe(LETTER_SHOWN_TEXT);
    expect(letterAnswer({ shownSupplierIds: [] })).toBe(TO_MODEL);
    expect(letterAnswer({ error: 'нет выбора', code: 'invalid_input' })).toBe(TO_MODEL);
  });
});

describe('ход отдаёт код', () => {
  test('история с выдумкой + «подготовь письмо»: инструмент вызвал код', async () => {
    const scripted = scriptedRuntime(declaration, {}, [say(FAKE), say('{"make":true}')]);
    configureDirectToolCall({ enabled: false });
    expect(await turn(scripted, 'письмо')).toBe(FAKE);
    enable();
    await turn(scripted, 'подготовь письмо поставщикам');
    expect(calls).toEqual([{ requestId: REQUEST }]);
    expect(scripted.gateway.requests).toHaveLength(2);
    expect(scripted.gateway.requests[1]?.messages).toEqual([
      { role: 'system', content: DIRECT_LETTER_RULES },
      { role: 'user', content: 'подготовь письмо поставщикам' },
    ]);
  });

  test('«покажи письмо ещё раз» - reshow от извлекателя', async () => {
    const scripted = scriptedRuntime(declaration, {}, [say('{"make":true,"reshow":true}')]);
    await turn(scripted, 'покажи письмо ещё раз');
    expect(calls).toEqual([{ requestId: REQUEST, reshow: true }]);
  });

  test('правки значений и вопрос о письме - ход модели, инструмент кодом не вызван', async () => {
    for (const [text, json] of [
      ['письмо: тираж 500', '{"make":true,"edits":true}'],
      ['а письмо уже ушло?', '{"make":false}'],
    ] as const) {
      const scripted = scriptedRuntime(declaration, {}, [say(json), say('Ответ модели.')]);
      expect(await turn(scripted, text)).toBe('Ответ модели.');
      expect(scripted.gateway.requests[1]?.tools?.length).toBe(1);
    }
    expect(calls).toEqual([]);
  });

  test('без активной заявки - обычный ход модели, извлечения нет', async () => {
    active = null;
    const scripted = scriptedRuntime(declaration, {}, [say('Какая заявка?')]);
    expect(await turn(scripted, 'подготовь письмо')).toBe('Какая заявка?');
    expect(scripted.gateway.requests).toHaveLength(1);
    expect(calls).toEqual([]);
  });

  test('stream: никому не показано - итог пишет модель по результату инструмента', async () => {
    shown = [];
    const answer = 'Письма этим поставщикам уже готовили: назовите, кому показать снова.';
    const scripted = scriptedRuntime(declaration, {}, [say('{"make":true}'), say(answer)]);
    await noteLetterIntent(store, THREAD, 'подготовь письмо', NOW);
    const done: string[] = [];
    for await (const event of scripted.runtime.stream(scripted.spec, THREAD, 'письмо')) {
      if (event.type === 'done') done.push(event.result.output);
    }
    expect(calls).toEqual([{ requestId: REQUEST }]);
    expect(done).toEqual([answer]);
    expect(JSON.stringify(scripted.gateway.requests[1]?.messages)).toContain('shownSupplierIds');
  });
});
