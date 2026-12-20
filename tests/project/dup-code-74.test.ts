import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { z } from 'zod';
import { defineTool, type AgentDeclaration, type AnyToolDefinition } from '@business-ai/core';
import { MemoryWorkflowStateStore } from '@business-ai/adapters';
import { callTool, say, scriptedRuntime } from '@business-ai/testing';
import { configureDirectToolCall } from '../../src/assembly/direct-tool-call';
import {
  directShortlistPlan,
  type ShortlistSource,
} from '../../src/assembly/direct-shortlist-plan';
import {
  configureToolSummaryGuard,
  withToolCallNotes,
} from '../../src/assembly/tool-summary-guard';
import { clearReshow, noteProductWords, withShortlistReshow } from '../../src/shortlist-reshow';
import { MODEL_ALIAS } from '../agents/support';
import { resetAssemblyGuards } from './guards-reset';

// Охраны сборки глобальны на весь процесс: после файла возвращаем исходное состояние.
afterAll(resetAssemblyGuards);

/**
 * Патч 74 (код показывает список): бой 17.12 19:38, order/2508 - модель трижды ответила «уже
 * собран». После первой отговорки сохранённый список показывает код, а не уговоры модели.
 */

const THREAD = 'order/t-74-code';
const NOW = new Date('2026-12-17T19:38:00Z');
const REQUEST = 'req-74';
const ASK =
  'собери шорт-лист на поставщиков вязаных индивидуальных изделий из базы , которые делают ' +
  'изделия индивидуальные под заказ. корпоративные, с логотипом';
const DUP = 'Шорт-лист по этой заявке уже собран и показан выше.';
const SHOWN = 'Шорт-лист: 1. Вязаный мир; 2. Нитка. Кому готовить запросы?';
const LIST = 'Шорт-лист по новой заявке: 1. Керамика Плюс.';

// Как в сборке агентов: прямой вызов ставится ДО страховки итога, её повтор идёт через него.
configureDirectToolCall({ enabled: false });
configureToolSummaryGuard({ enabled: false });

let store = new MemoryWorkflowStateStore();
let shows: Array<{ requestId: string; version: string }> = [];
let items: readonly string[] = ['Вязаные изделия'];
let version: string | null = 'v1';
/** Показ кодом ничего не отправил (сбой канала): сотрудник не увидел текста. */
let silentShow = false;
let events: string[] = [];

const askTool = defineTool<{ requestId: string; version: string }, { asked: boolean }, unknown>({
  name: 'askManagerToChoose',
  description: 'Показ шорт-листа',
  sideEffect: true,
  endsTurn: true,
  endsTurnWhen: (output) => output.asked,
  inputSchema: z.object({ requestId: z.string(), version: z.string() }),
  outputSchema: z.object({ asked: z.boolean() }),
  idempotencyKey: (input) => `order-ask:${input.requestId}:${input.version}`,
  async execute(input, _deps, context) {
    shows.push(input);
    if (!silentShow) context.noteShown?.(SHOWN);
    return { asked: true };
  },
});
const plain = (name: string): AnyToolDefinition =>
  defineTool<{ q: string }, { status: string }, unknown>({
    name,
    description: name,
    inputSchema: z.object({ q: z.string() }),
    outputSchema: z.object({ status: z.string() }),
    async execute() {
      return { status: 'ok' };
    },
  }) as unknown as AnyToolDefinition;

const declaration: AgentDeclaration = withToolCallNotes(
  withShortlistReshow({
    id: 'order-calc',
    prompt: 'Тест 74 код',
    tools: [
      askTool as unknown as AnyToolDefinition,
      plain('saveIntakeRequest'),
      plain('buildShortlist'),
    ],
    validators: [],
    model: MODEL_ALIAS,
  }),
);

const source: ShortlistSource = {
  activeRequest: async () => REQUEST,
  itemNames: async () => items,
  shortlistVersion: async () => version,
};

async function ask(scripted: ReturnType<typeof scriptedRuntime>, text: string): Promise<string> {
  await noteProductWords(store, THREAD, text, NOW);
  return (await scripted.runtime.run(scripted.spec, THREAD, text)).output;
}

beforeEach(() => {
  store = new MemoryWorkflowStateStore();
  shows = [];
  items = ['Вязаные изделия'];
  version = 'v1';
  silentShow = false;
  events = [];
  configureToolSummaryGuard({
    enabled: true,
    log: (event, fields = {}) => events.push(`${event}:${String(fields['attempt'])}`),
  });
  configureDirectToolCall({
    enabled: true,
    planFor: (_spec, threadId) => {
      clearReshow(threadId);
      return directShortlistPlan(store, threadId, NOW, source);
    },
  });
});
afterAll(() => {
  configureToolSummaryGuard({ enabled: false });
  configureDirectToolCall({ enabled: false });
});

describe('после отговорки список показывает код', () => {
  test('модель упрямится на всех попытках - список всё равно приходит', async () => {
    const scripted = scriptedRuntime(declaration, {}, [say(DUP), say(DUP), say(DUP), say(DUP)]);
    expect(await ask(scripted, ASK)).toBe(SHOWN);
    expect(shows).toEqual([{ requestId: REQUEST, version: 'v1' }]);
    expect(events).toEqual(['tool_summary_without_call:1']);
  });

  test('товар другой - новая заявка, повтор без прошлых ответов', async () => {
    items = ['Вазы фарфоровые'];
    const scripted = scriptedRuntime(declaration, {}, [
      say(DUP),
      callTool('c1', 'saveIntakeRequest', { q: 'новая' }),
      callTool('c2', 'buildShortlist', { q: 'новая' }),
      say(LIST),
    ]);
    expect(await ask(scripted, ASK)).toBe(LIST);
    expect(shows).toEqual([]);
    expect(JSON.stringify(scripted.gateway.requests.at(-1))).toContain('без прошлых ответов');
  });

  test('сохранённой версии нет - повтор без истории, показа кодом нет', async () => {
    version = null;
    const scripted = scriptedRuntime(declaration, {}, [
      say(DUP),
      callTool('c1', 'saveIntakeRequest', { q: 'новая' }),
      callTool('c2', 'buildShortlist', { q: 'новая' }),
      say(LIST),
    ]);
    expect(await ask(scripted, ASK)).toBe(LIST);
    expect(shows).toEqual([]);
  });

  test('показ кодом ничего не отправил - повтор через модель, текст сотруднику', async () => {
    silentShow = true;
    const scripted = scriptedRuntime(declaration, {}, [
      say(DUP),
      callTool('c1', 'saveIntakeRequest', { q: 'новая' }),
      callTool('c2', 'buildShortlist', { q: 'новая' }),
      say(LIST),
    ]);
    expect(await ask(scripted, ASK)).toBe(LIST);
    expect(shows).toHaveLength(1);
    expect(events).toEqual(['tool_summary_without_call:1']);
  });

  test('показ кодом пуст, модель снова отговаривается - текст отказа', async () => {
    silentShow = true;
    const scripted = scriptedRuntime(declaration, {}, [say(DUP), say(DUP), say(DUP)]);
    const text = await ask(scripted, ASK);
    expect(text).toBe('Не получилось собрать шорт-лист. Повторите, пожалуйста, запрос.');
  });

  test.each(['что с заявкой?', 'берём 1 и 3', 'какой список ты показывал'])(
    '«%s»: ответ не затронут, код ничего не показывает',
    async (text) => {
      const scripted = scriptedRuntime(declaration, {}, [say(DUP)]);
      expect(await ask(scripted, text)).toBe(DUP);
      expect(shows).toEqual([]);
      expect(events).toEqual([]);
    },
  );
});
