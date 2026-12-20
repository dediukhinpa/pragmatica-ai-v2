import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import {
  FixedClock,
  MemoryAuditRepository,
  MemoryChatChannel,
  MemoryCrm,
  MemoryIdempotencyStore,
  MemoryWorkflowStateStore,
  SystemIdGenerator,
} from '@business-ai/adapters';
import {
  defineTool,
  type AgentDeclaration,
  type AgentEvent,
  type AgentRunOptions,
  type AgentRunResult,
  type AgentRunSpec,
  type AgentRuntime,
  type ChatChannel,
  type ChatEvent,
  type ChatFile,
} from '@business-ai/core';
import {
  ChatPump,
  TurnDedupChannel,
  composeProduction,
  loadProductionConfig,
  type ProductionApp,
} from '@business-ai/core/compose';
import { removeTempDirs, say, scriptedRuntime, type Step } from '@business-ai/testing';
import { pragmatikaProject } from '../../src';
import { PRICES_AGENT_ID } from '../../src/agents/prices/deps';
import { applyChatDraftStreaming } from '../../src/assembly/chat-draft-streaming';
import { configureEmptyReplyGuard } from '../../src/assembly/empty-reply-guard';
import { configureFillReportGuard } from '../../src/assembly/fill-report-guard';
import {
  STEP_TEXT_DROPPED_EVENT,
  configureTurnRuntimeWrap,
} from '../../src/assembly/turn-runtime-wrap';
import { pragmatikaConfigSchema } from '../../src/config';
import { PROJECT_EVENT_SEVERITY } from '../../src/event-severity';
import { guardReplyLanguage } from '../../src/reply-language';
import { resetTurnFileBufferForTests, turnFileChat } from '../../src/turn-file-buffer';
import { nullDb, pragmatikaEnv } from './support';
import { resetAssemblyGuards } from './guards-reset';

// Охраны сборки глобальны на весь процесс: после файла возвращаем исходное состояние.
afterAll(resetAssemblyGuards);

/**
 * patch-147, шаг 2: `CHAT_DRAFT_STREAMING`. При `false` у канала насоса чата нет `updateMessage`
 * (платформа 1.3.3 тогда не заводит черновик): ответ уходит одним `reply`, без сообщения из
 * первых букв, «печатает» остаётся. При `true` - как было. Тест-контракт на `ChatPump` платформы:
 * если платформа сменит проверку «есть ли черновик», тест упадёт.
 */

const ROOT = join(import.meta.dir, '..', '..');
const VARIABLE = 'CHAT_DRAFT_STREAMING';
const EVENT = 'chat_draft_streaming_off';
const THREAD = 'thread-draft-147';
const ANSWER = 'Привет! Договор готов, проверьте реквизиты.';
const AGENT = 'documents';
/** Обязательные предметные переменные схемы (синтетика). */
const REQUIRED_ENV = {
  PRICES_FILES_ROOT: '/files/prices',
  TEMPLATES_FILES_ROOT: '/files/templates',
  OWN_COMPANY_NAMES: 'Тестовая компания',
};

afterAll(removeTempDirs);
// Сборка включает обёртки рантайма глобально (на весь процесс bun test): сбрасываем.
afterAll(() => {
  configureEmptyReplyGuard({ enabled: false });
  configureFillReportGuard({ enabled: false });
  configureTurnRuntimeWrap({ enabled: false, stepTextEnabled: false, pricesAgentId: '' });
  resetTurnFileBufferForTests();
});

/** Журнал: события по порядку. */
function journal(): { log: (event: string) => void; events: string[] } {
  const events: string[] = [];
  return { log: (event) => events.push(event), events };
}

/** Канал насоса как на бою: защита от дублей над каналом с черновиками и «печатает». */
function pumpChannel(): { memory: MemoryChatChannel; chat: TurnDedupChannel } {
  const memory = new MemoryChatChannel();
  return { memory, chat: new TurnDedupChannel(memory, () => undefined) };
}

describe('переменная CHAT_DRAFT_STREAMING', () => {
  test('умолчание схемы true (как было), пусто - true, только true|false', () => {
    const parse = (env: Record<string, string>): unknown =>
      pragmatikaConfigSchema.parse({ ...REQUIRED_ENV, ...env })[VARIABLE];
    expect(parse({})).toBe('true');
    expect(parse({ [VARIABLE]: '' })).toBe('true');
    expect(parse({ [VARIABLE]: 'false' })).toBe('false');
    const bad = { ...REQUIRED_ENV, [VARIABLE]: 'no' };
    expect(pragmatikaConfigSchema.safeParse(bad).success).toBe(false);
  });

  // Как у всех флагов: compose и пример окружения повторяют умолчание кода, а `false` у
  // Прагматики ставит строка .env пакета (вместе с отделением текста шагов у всех агентов).
  test('compose и пример окружения - умолчание кода true', () => {
    const compose = readFileSync(join(ROOT, 'deploy', 'compose.project.yml'), 'utf8');
    expect(compose).toContain(`${VARIABLE}: \${${VARIABLE}:-true}`);
    const example = readFileSync(join(ROOT, 'deploy', '.env.example'), 'utf8');
    expect(example).toContain(`\n${VARIABLE}=true\n`);
  });

  test('событие выключения - в таблице классов (info)', () => {
    expect(PROJECT_EVENT_SEVERITY[EVENT]).toBe('info');
  });
});

describe('applyChatDraftStreaming', () => {
  test('true - канал не трогается, события нет', () => {
    const { chat } = pumpChannel();
    const before = Object.getOwnPropertyDescriptor(chat, 'updateMessage');
    const { log, events } = journal();
    applyChatDraftStreaming(chat, true, log);
    expect(Object.getOwnPropertyDescriptor(chat, 'updateMessage')).toEqual(before);
    expect(typeof chat.updateMessage).toBe('function');
    expect(events).toEqual([]);
  });

  test('false - updateMessage недоступен навсегда, typing остаётся, одно событие', () => {
    const { chat } = pumpChannel();
    const { log, events } = journal();
    applyChatDraftStreaming(chat, false, log);
    applyChatDraftStreaming(chat, false, log);
    expect(chat.updateMessage).toBeUndefined();
    expect(Object.getOwnPropertyDescriptor(chat, 'updateMessage')).toEqual({
      value: undefined,
      writable: false,
      enumerable: true,
      configurable: false,
    });
    const reassign = (): void => {
      (chat as { updateMessage?: unknown }).updateMessage = () => undefined;
    };
    expect(reassign).toThrow(TypeError);
    expect(chat.updateMessage).toBeUndefined();
    expect(typeof chat.typing).toBe('function');
    expect(events).toEqual([EVENT]);
  });

  test('обёртки каналов не возвращают updateMessage', () => {
    const { chat } = pumpChannel();
    applyChatDraftStreaming(chat, false, () => undefined);
    expect(turnFileChat(chat).updateMessage).toBeUndefined();
    expect(guardReplyLanguage(chat).updateMessage).toBeUndefined();
    // Насос заворачивает канал не своего типа: и тогда черновика нет.
    expect(new TurnDedupChannel(chat, () => undefined).updateMessage).toBeUndefined();
    expect(typeof turnFileChat(chat).typing).toBe('function');
  });
});

/** Боевая сборка Прагматики на заглушках: приложение и `services.chat`, что видела сборка. */
function composeWith(env: Record<string, string>): {
  app: ProductionApp;
  memory: MemoryChatChannel;
  servicesChat: ChatChannel | undefined;
} {
  let servicesChat: ChatChannel | undefined;
  const project = {
    ...pragmatikaProject,
    agents: (ctx: Parameters<typeof pragmatikaProject.agents>[0]) => {
      servicesChat = ctx.services.chat;
      return pragmatikaProject.agents(ctx);
    },
  };
  const config = loadProductionConfig(pragmatikaEnv(env), pragmatikaProject);
  const db = nullDb();
  const extra = pragmatikaProject.ports?.({ config, portal: undefined, db });
  const memory = new MemoryChatChannel();
  const app = composeProduction(
    config,
    { chat: memory, crm: new MemoryCrm(new Map()), ...(extra ? { extra } : {}) },
    project,
    { db },
  );
  return { app, memory, servicesChat };
}

/** Рантайм с потоком: дельты по буквам, итог `done`; `run` отдаёт тот же итог. */
function streamingRuntime(): { runtime: AgentRuntime; calls: string[] } {
  const calls: string[] = [];
  const result = (threadId: string): AgentRunResult => ({
    threadId,
    status: 'completed',
    output: ANSWER,
  });
  const runtime: AgentRuntime = {
    async run(_spec, threadId) {
      calls.push('run');
      return result(threadId);
    },
    async resume(threadId) {
      calls.push('resume');
      return result(threadId);
    },
    async *stream(_spec, threadId): AsyncGenerator<AgentEvent> {
      calls.push('stream');
      for (const letter of ANSWER) yield { type: 'text_delta', text: letter };
      yield { type: 'done', result: result(threadId) };
    },
    // eslint-disable-next-line require-yield
    async *streamResume(): AsyncGenerator<AgentEvent> {
      throw new Error('возобновление тесту не нужно');
    },
    async suspend() {},
    async getThread() {
      return null;
    },
  };
  return { runtime, calls };
}

/** Насос как в `createService` платформы: канал - `app.chat` без своих обёрток. */
function pumpOf(channel: ChatChannel, runtime: AgentRuntime, agent: AgentRunSpec): ChatPump {
  const pump = new ChatPump({
    channel,
    access: { isAllowed: async () => true },
    runtime,
    agent,
    audit: new MemoryAuditRepository(),
    clock: new FixedClock(),
    ids: new SystemIdGenerator(),
    log: () => undefined,
    state: new MemoryWorkflowStateStore(),
    idempotency: new MemoryIdempotencyStore(),
  });
  pump.attach();
  return pump;
}

const message = (text: string): ChatEvent => ({
  kind: 'message',
  threadId: THREAD,
  userId: 'u-147',
  text,
});

const spec = (id: string): AgentRunSpec => ({ id, prompt: '', model: 'test-model', tools: [] });

/** Один ход через насос; исходящие тексты, правки черновика и «печатает». */
async function turnThrough(app: ProductionApp, memory: MemoryChatChannel) {
  const { runtime, calls } = streamingRuntime();
  const pump = pumpOf(app.chat, runtime, spec(AGENT));
  await memory.emit(message('подготовь договор'));
  await pump.whenIdle();
  const replies = memory.outboxOf(THREAD).flatMap((entry) => entry.message?.text ?? []);
  return { calls, replies, drafts: [...memory.drafts], typing: memory.typingLog.length };
}

describe('сборка и насос чата (контракт ChatPump 1.3.3)', () => {
  test('services.chat сборки - тот же объект, что канал насоса (app.chat)', () => {
    const { app, servicesChat } = composeWith({ [VARIABLE]: 'false' });
    expect(servicesChat).toBe(app.chat);
    expect(app.chat).toBeInstanceOf(TurnDedupChannel);
    expect(app.chat.updateMessage).toBeUndefined();
    expect(typeof app.chat.typing).toBe('function');
  });

  test('false: ход с потоком дельт - один reply, ни одной правки черновика', async () => {
    const { app, memory } = composeWith({ [VARIABLE]: 'false' });
    const turn = await turnThrough(app, memory);
    expect(turn.replies).toEqual([ANSWER]);
    expect(turn.drafts).toEqual([]);
    expect(turn.calls).toEqual(['run']);
    expect(turn.typing).toBeGreaterThan(0);
  });

  test('true (умолчание): черновик как было - первая буква сразу, итог правкой', async () => {
    const { app, memory } = composeWith({});
    expect(typeof app.chat.updateMessage).toBe('function');
    const turn = await turnThrough(app, memory);
    expect(turn.calls).toEqual(['stream']);
    expect(turn.drafts[0]).toEqual(
      expect.objectContaining({ threadId: THREAD, text: ANSWER.slice(0, 1), final: false }),
    );
    expect(turn.drafts.at(-1)).toEqual(expect.objectContaining({ text: ANSWER, final: true }));
    expect(turn.replies).toEqual([ANSWER]);
  });

  test('сборка: false - текст шагов прайсов отделяется и в run, true - run прежний', async () => {
    composeWith({ [VARIABLE]: 'false', STEP_TEXT_ALL_AGENTS_ENABLED: 'false' });
    const off = scripted(PRICES_AGENT_ID);
    expect((await off.runtime.run(off.spec, THREAD, 'правь')).output).toBe('B');
    composeWith({ STEP_TEXT_ALL_AGENTS_ENABLED: 'false' });
    const on = scripted(PRICES_AGENT_ID);
    expect((await on.runtime.run(on.spec, THREAD, 'правь')).output).toBe('AB');
  });

  test('сборка по умолчанию (все агенты): run отделяет текст шагов и с черновиком', async () => {
    composeWith({});
    for (const id of [PRICES_AGENT_ID, 'documents']) {
      const agent = scripted(id);
      expect((await agent.runtime.run(agent.spec, THREAD, 'правь')).output).toBe('B');
    }
  });
});

/** Инструмент правки прайса: файл уходит через канал инструмента. */
const sendEdit = defineTool({
  name: 'sendEdit',
  description: 'Отправить файл правки',
  inputSchema: z.object({ text: z.string() }),
  outputSchema: z.object({ ok: z.boolean() }),
  async execute(input, deps: { chat: ChatChannel }) {
    const file: ChatFile = {
      name: 'price.xlsx',
      mimeType: 'application/vnd.ms-excel',
      content: new TextEncoder().encode(input.text),
    };
    await deps.chat.sendFile(THREAD, file, `edit-${input.text}`);
    return { ok: true };
  },
});

/** «A» перед инструментом, «B» после: без отделения шагов итог склеился бы в «AB». */
const stepScript = (): Step[] => [
  {
    content: 'A',
    toolCalls: [{ id: '1', name: 'sendEdit', arguments: { text: 'x' } }],
    stopReason: 'tool_use',
  },
  say('B'),
];

/** Рантайм агента со сценарием; файлы инструмента - в канал в памяти. */
function scripted(agentId: string, steps: Step[] = stepScript()) {
  const memory = new MemoryChatChannel();
  const declaration: AgentDeclaration = {
    id: agentId,
    prompt: 'Ты тест.',
    model: agentId,
    tools: [sendEdit],
    validators: [],
  };
  return { memory, ...scriptedRuntime(declaration, { chat: turnFileChat(memory) }, steps) };
}

describe('текст шагов агента прайсов без черновика (run)', () => {
  const events: string[] = [];
  const configure = (stepTextOnRun: boolean): void => {
    events.length = 0;
    configureTurnRuntimeWrap({
      enabled: true,
      stepTextEnabled: true,
      stepTextOnRun,
      pricesAgentId: PRICES_AGENT_ID,
      log: (event) => events.push(event),
    });
  };
  afterEach(() => {
    configureTurnRuntimeWrap({ enabled: false, stepTextEnabled: false, pricesAgentId: '' });
  });

  test('без черновика: итог run - только текст после инструмента, файл ушёл', async () => {
    configure(true);
    const { runtime, spec: agent, memory } = scripted(PRICES_AGENT_ID);
    const result = await runtime.run(agent, THREAD, 'правь');
    expect(result.output).toBe('B');
    expect(events).toContain(STEP_TEXT_DROPPED_EVENT);
    expect(memory.outbox.filter((entry) => entry.file !== undefined)).toHaveLength(1);
  });

  test('с черновиком (true): run прежний байт в байт - склейка', async () => {
    configure(false);
    const { runtime, spec: agent } = scripted(PRICES_AGENT_ID);
    expect((await runtime.run(agent, THREAD, 'правь')).output).toBe('AB');
    expect(events).not.toContain(STEP_TEXT_DROPPED_EVENT);
  });

  test('другой агент и плановый запуск прайсов: run прежний', async () => {
    configure(true);
    const other = scripted('other-agent');
    expect((await other.runtime.run(other.spec, THREAD, 'правь')).output).toBe('AB');
    const planned = scripted(PRICES_AGENT_ID);
    const scheduler: AgentRunOptions = { context: { initiator: { kind: 'scheduler' } } };
    const result = await planned.runtime.run(planned.spec, THREAD, 'правь', scheduler);
    expect(result.output).toBe('AB');
  });

  test('насос без черновика: агенту прайсов уходит один ответ «B»', async () => {
    configure(true);
    const { runtime, spec: agent } = scripted(PRICES_AGENT_ID);
    const { chat, memory } = pumpChannel();
    applyChatDraftStreaming(chat, false, () => undefined);
    const pump = pumpOf(chat, runtime, agent);
    await memory.emit(message('правь цены'));
    await pump.whenIdle();
    const replies = memory.outboxOf(THREAD).flatMap((entry) => entry.message?.text ?? []);
    expect(replies).toEqual(['B']);
    expect(memory.drafts).toEqual([]);
  });
});
