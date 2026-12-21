import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { z } from 'zod';
import {
  createToolContext,
  defineTool,
  type AgentDeclaration,
  type AnyToolDefinition,
} from '@business-ai/core';
import type { ChatEvent } from '@business-ai/core';
import type { ChatIncomingServices } from '@business-ai/core/compose';
import { callTool, say as modelSay, scriptedRuntime } from '@business-ai/testing';
import { ORDER_CALC_AGENT_ID } from '../../src/agents/order-calc';
import { saveIntakeRequest } from '../../src/agents/order-calc/save-intake-request';
import { configureDirectToolCall } from '../../src/assembly/direct-tool-call';
import { REFINE_FAMILY_ID, refineRebuildRequired } from '../../src/assembly/refine-rebuild';
import {
  configureToolSummaryGuard,
  withToolCallNotes,
} from '../../src/assembly/tool-summary-guard';
import { projectOnIncoming } from '../../src/chat-hooks';
import { validateReading } from '../../src/incoming-reading';
import {
  INCOMING_READING_SYSTEM_PROMPT,
  setIncomingReader,
} from '../../src/incoming-reading-model';
import { clearPragmatikaRuntime, setPragmatikaRuntime } from '../../src/runtime';
import type { PragmatikaRuntime } from '../../src/runtime';
import { emptyBoard } from '../../src/task-switch';
import { MODEL_ALIAS } from '../agents/support';
import { buildOrderDeps, type OrderTestDeps } from '../agents/order-support';
import { TEST_USER_ID, messageEvent } from './chat-support';
import { resetAssemblyGuards } from './guards-reset';

// Охраны сборки глобальны на весь процесс: после файла возвращаем исходное состояние.
afterAll(resetAssemblyGuards);

/**
 * Бой 19:19: «Найди на диске К информацию с ценами на календарь с постером...» разобрана как
 * уточнение заявки, охрана REFINE отбросила верный ответ по файлам диска и повторила ход:
 * пришёл лишний шорт-лист. Просьба о файле - не уточнение (признак `files` разбора); S6.3
 * (уточнение + посторонний инструмент) принуждается как раньше.
 */
const THREAD = 'order/p84-223';
const ASK = 'Найди на диске К информацию с ценами на календарь с постером из объемного пластика';
const REFINE_ASK = 'ищем, кто делает по индивидуальному дизайну';
const DISK_ANSWER = 'В презентации на диске К цены: 120 руб. за штуку от 100 шт.';
const OLD_LIST = 'Вот список поставщиков, который я собрала раньше: 1. 3D Folio.';
const NEW_LIST = 'Пересобрала подбор: 1. Мастерская Пример.';
const KEEP = { web: 'keep', base: 'keep', cityOnly: 'keep', madeToOrderOnly: 'keep' };
const ctx = createToolContext({
  threadId: THREAD,
  agentId: 'a',
  operationId: 'op-223',
  initiator: { kind: 'user', userId: TEST_USER_ID },
  turnNumber: 1,
});
let deps: OrderTestDeps;
let calls: string[] = [];

const answer = (extra: Record<string, unknown>): unknown => ({
  link: 'clarify',
  product: null,
  returnTo: null,
  maker: 'none',
  modes: KEEP,
  city: null,
  excludedCities: [],
  budget: null,
  budgetBasis: null,
  quantity: null,
  ...extra,
});

const tool = (name: string, endsTurn = false): AnyToolDefinition =>
  defineTool<Record<string, unknown>, Record<string, unknown>, unknown>({
    name,
    description: name,
    inputSchema: z.object({}).passthrough(),
    outputSchema: z.object({}).passthrough(),
    ...(endsTurn ? { endsTurn: true } : {}),
    async execute() {
      calls.push(name);
      return name === 'askManagerToChoose' ? { asked: true } : { status: 'ok' };
    },
  }) as unknown as AnyToolDefinition;

const orderCalc: AgentDeclaration = withToolCallNotes({
  id: 'order-calc',
  prompt: 'Тест 223',
  tools: [
    tool('searchDiskContent'),
    tool('sendDiskFile'),
    tool('searchWeb'),
    tool('buildShortlist'),
    tool('askManagerToChoose', true),
  ],
  validators: [],
  model: MODEL_ALIAS,
});

async function hear(text: string): Promise<void> {
  const services: ChatIncomingServices = {
    state: deps.state,
    agentId: ORDER_CALC_AGENT_ID,
    log: () => undefined,
  };
  await projectOnIncoming(
    messageEvent(text, { threadId: THREAD }) as Extract<ChatEvent, { kind: 'message' }>,
    services,
  );
}

beforeEach(async () => {
  deps = await buildOrderDeps({ request: null });
  calls = [];
  setPragmatikaRuntime({
    clock: deps.clock,
    state: deps.state,
    orderCalc: deps,
  } as unknown as PragmatikaRuntime);
  configureDirectToolCall({ enabled: false });
  configureToolSummaryGuard({
    enabled: true,
    required: async () =>
      (await refineRebuildRequired(deps.state, deps, THREAD, deps.clock.now())) === undefined
        ? undefined
        : REFINE_FAMILY_ID,
  });
  await hear('Нужны квартальные настенные календари с объёмными шапками');
  await saveIntakeRequest.execute(
    { source: 'text', items: [{ name: 'квартальные календари' }] } as never,
    deps,
    ctx,
  );
});
afterEach(() => {
  clearPragmatikaRuntime();
  setIncomingReader(undefined);
});

describe('223: просьба найти файл на диске - не уточнение заявки', () => {
  test('подсказка разбора называет признак files', () => {
    expect(INCOMING_READING_SYSTEM_PROMPT).toContain('"files":false');
    expect(INCOMING_READING_SYSTEM_PROMPT).toContain('файл');
  });

  test('files=true при link=clarify сводится к action, предмет не берётся', () => {
    const board = emptyBoard();
    const reading = validateReading(answer({ files: true, product: 'календарь' }), {
      text: ASK,
      board,
      requestItems: ['квартальные календари'],
    });
    expect(reading?.link).toBe('action');
    expect(reading?.fileAsk).toBe(true);
    expect(reading?.product).toBeNull();
  });

  test('без files уточнение остаётся уточнением', () => {
    const reading = validateReading(answer({}), {
      text: REFINE_ASK,
      board: emptyBoard(),
      requestItems: ['квартальные календари'],
    });
    expect(reading?.link).toBe('clarify');
    expect(reading?.fileAsk).toBeUndefined();
  });

  test('бой: диск + ответ по файлам - без повтора и без шорт-листа', async () => {
    setIncomingReader({ read: async () => answer({ files: true, product: 'календарь' }) });
    await hear(ASK);
    expect(await refineRebuildRequired(deps.state, deps, THREAD, deps.clock.now())).toBeUndefined();
    const { gateway, runtime, spec } = scriptedRuntime(orderCalc, {}, [
      callTool('c1', 'searchDiskContent', { query: 'календарь пластик' }),
      modelSay(DISK_ANSWER),
    ]);
    const result = await runtime.run(spec, THREAD, ASK);
    expect(result.output).toBe(DISK_ANSWER);
    expect(gateway.requests).toHaveLength(2);
    expect(calls).toEqual(['searchDiskContent']);
  });

  test('S6.3: уточнение без файла + посторонний инструмент - принуждение как раньше', async () => {
    setIncomingReader({ read: async () => answer({}) });
    await hear(REFINE_ASK);
    const { runtime, spec } = scriptedRuntime(orderCalc, {}, [
      callTool('c1', 'searchDiskContent', { query: 'календари' }),
      modelSay(OLD_LIST),
      callTool('c2', 'buildShortlist', {}),
      modelSay(NEW_LIST),
    ]);
    const result = await runtime.run(spec, THREAD, REFINE_ASK);
    expect(result.output).toBe(NEW_LIST);
    expect(calls).toContain('buildShortlist');
  });
});
