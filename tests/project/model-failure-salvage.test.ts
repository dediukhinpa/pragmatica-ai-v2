import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { z } from 'zod';
import { PlatformModelGateway } from '../../src/model-clients';
import {
  DomainError,
  createToolContext,
  defineTool,
  type AgentDeclaration,
  type AnyToolDefinition,
} from '@business-ai/core';
import { callTool, scriptedRuntime } from '@business-ai/testing';
import { fillTemplateRows } from '../../src/agents/site-export/fill-template-rows';
import { prepareCleanTemplate } from '../../src/agents/site-export/prepare-clean-template';
import {
  MODEL_FAILURE_SALVAGED_EVENT,
  configureModelFailureSalvage,
  isFatalModelFailure,
  noteWorkbook,
  withWorkbookNotes,
  workbookOfThread,
} from '../../src/assembly/model-failure-salvage';
import { createFailureSalvage } from '../../src/assembly/site-failure-salvage';
import { installModelFormatRetry } from '../../src/assembly/model-format-retry';
import {
  MODEL_STREAM_FAILED_EVENT,
  setModelStreamDiagLog,
  startStreamDiag,
} from '../../src/assembly/model-stream-diag';
import { buildTemplateWorld, THREAD_ID } from '../agents/site-template-support';
import { MODEL_ALIAS } from '../agents/support';
import { resetAssemblyGuards } from './guards-reset';

// Охраны сборки глобальны на весь процесс: после файла возвращаем исходное состояние.
afterAll(resetAssemblyGuards);

/** Сбой модели посреди хода: частичный файл и честный текст; один повтор формата. */

const SITE = 'site-export';
const PRICES = 'prices';
const flags = {
  requestedByEmployee: false,
  confirmedByEmployee: false,
  overwrite: false,
  stampManager: true,
} as const;

/** Ошибка вида «ответ неожиданного формата» (как у платформы: external_failure, kind=format). */
function formatError(retryable = false): DomainError {
  const error = new DomainError('external_failure', 'format', { retryable });
  Object.assign(error, { kind: 'format' });
  return error;
}

const probe = defineTool<{ workbookId: string }, { workbookId: string }, unknown>({
  name: 'probe',
  description: 'Проба',
  inputSchema: z.object({ workbookId: z.string() }),
  outputSchema: z.object({ workbookId: z.string() }),
  async execute(input) {
    return { workbookId: input.workbookId };
  },
});
const declaration: AgentDeclaration = withWorkbookNotes({
  id: SITE,
  prompt: 'Тест',
  tools: [probe as unknown as AnyToolDefinition],
  validators: [],
  model: MODEL_ALIAS,
});

interface Entry {
  event: string;
  fields: Record<string, string | number>;
}
let entries: Entry[] = [];

/** Мир с книгой, в которую уже записана позиция (revision 1), и спасением по ней. */
async function worldWithPartialBook() {
  const world = await buildTemplateWorld();
  const { workbookId = '' } = await prepareCleanTemplate.execute({}, world.deps, world.ctx);
  await fillTemplateRows.execute(
    { ...flags, workbookId, items: [{ cells: [{ column: 'Название', value: 'Чайная пара' }] }] },
    world.deps,
    world.ctxOf('op-fill'),
  );
  noteWorkbook(THREAD_ID, workbookId);
  configureModelFailureSalvage({
    enabled: true,
    salvage: createFailureSalvage(world.deps, { site: SITE, prices: PRICES }),
    log: (event, fields = {}) => entries.push({ event, fields }),
  });
  return { world, workbookId };
}

/** Сценарий: первый шаг - вызов инструмента с книгой, на втором вызове модели сбой. */
const failing = (error: unknown) => (_request: unknown, call: number) => {
  if (call >= 1) throw error;
  return callTool('c1', 'probe', { workbookId: workbookOfThread(THREAD_ID) ?? 'wb-none' });
};

beforeEach(() => {
  entries = [];
});
afterAll(() => configureModelFailureSalvage({ enabled: false }));

describe('отметки книги по инструментам', () => {
  test('workbookId из входа и результата запоминается по треду', async () => {
    const tool = declaration.tools[0];
    if (tool === undefined) throw new Error('нет инструмента');
    const context = createToolContext({
      threadId: 'orders/notes',
      agentId: SITE,
      operationId: 'o',
    });
    await tool.execute({ workbookId: 'wb-abc' }, {}, context);
    expect(workbookOfThread('orders/notes')).toBe('wb-abc');
    await tool.execute({ workbookId: 'чужое' }, {}, context);
    expect(workbookOfThread('orders/notes')).toBe('wb-abc');
  });
});

describe('какие сбои спасаются', () => {
  test('неповторяемый сбой модели - да; повторяемый, отмена и чужие ошибки - нет', () => {
    expect(isFatalModelFailure(formatError())).toBe(true);
    expect(isFatalModelFailure(formatError(true))).toBe(false);
    expect(isFatalModelFailure(new DomainError('invalid_input', 'нет'))).toBe(false);
    expect(isFatalModelFailure(new Error('сеть'))).toBe(false);
    const controller = new AbortController();
    controller.abort();
    expect(isFatalModelFailure(formatError(), { signal: controller.signal })).toBe(false);
  });
});

describe('ход site-export с обрывом модели', () => {
  test('run: сотруднице уходит частичная книга и честный текст, исключения нет', async () => {
    const { world, workbookId } = await worldWithPartialBook();
    const { runtime, spec } = scriptedRuntime(declaration, {}, failing(formatError()));
    const result = await runtime.run(spec, THREAD_ID, 'заполни');
    expect(result.status).toBe('completed');
    expect(result.output).toContain('сбоя модели');
    expect(result.output).toContain('файл неполный');
    const files = world.deps.chat.outboxOf(THREAD_ID).filter((record) => record.file !== undefined);
    expect(files).toHaveLength(1);
    expect(files[0]?.file?.name).toContain('не дописано');
    expect(workbookId).toStartWith('wb-');
    expect(entries.map((entry) => entry.event)).toEqual([MODEL_FAILURE_SALVAGED_EVENT]);
    expect(entries[0]?.fields).toMatchObject({ agent: SITE, outcome: 'file_sent' });
  });

  test('stream: вместо исключения приходят текст и done', async () => {
    const { world } = await worldWithPartialBook();
    const { runtime, spec } = scriptedRuntime(declaration, {}, failing(formatError()));
    const types: string[] = [];
    let output = '';
    for await (const event of runtime.stream(spec, THREAD_ID, 'заполни')) {
      types.push(event.type);
      if (event.type === 'done') output = event.result.output;
    }
    expect(types[types.length - 1]).toBe('done');
    expect(output).toContain('Отправляю то, что успело записаться');
    expect(world.deps.chat.outboxOf(THREAD_ID).filter((r) => r.file !== undefined)).toHaveLength(1);
  });

  test('повторяемый сбой не спасается: исключение идёт насосу как раньше', async () => {
    await worldWithPartialBook();
    const { runtime, spec } = scriptedRuntime(declaration, {}, failing(formatError(true)));
    await expect(runtime.run(spec, THREAD_ID, 'заполни')).rejects.toThrow();
    expect(entries).toHaveLength(0);
  });

  test('в книгу ничего не записано: файла нет, текст честный', async () => {
    const world = await buildTemplateWorld();
    const { workbookId = '' } = await prepareCleanTemplate.execute({}, world.deps, world.ctx);
    noteWorkbook(THREAD_ID, workbookId);
    configureModelFailureSalvage({
      enabled: true,
      salvage: createFailureSalvage(world.deps, { site: SITE, prices: PRICES }),
      log: (event, fields = {}) => entries.push({ event, fields }),
    });
    const { runtime, spec } = scriptedRuntime(declaration, {}, failing(formatError()));
    const result = await runtime.run(spec, THREAD_ID, 'заполни');
    expect(result.output).toContain('в файле ничего нового нет');
    expect(world.deps.chat.outboxOf(THREAD_ID).filter((r) => r.file !== undefined)).toHaveLength(0);
    expect(entries[0]?.fields['outcome']).toBe('nothing_written');
  });

  test('та же версия уже отправлена: второй файл не уходит', async () => {
    const { world, workbookId } = await worldWithPartialBook();
    const { sendTemplateFile } = await import('../../src/agents/site-export/send-template-file');
    await sendTemplateFile.execute({ workbookId }, world.deps, world.ctxOf('op-send'));
    const { runtime, spec } = scriptedRuntime(declaration, {}, failing(formatError()));
    const result = await runtime.run(spec, THREAD_ID, 'заполни');
    expect(result.output).toContain('уже отправлена выше');
    expect(world.deps.chat.outboxOf(THREAD_ID).filter((r) => r.file !== undefined)).toHaveLength(1);
  });

  test('агент без спасения и выключатель: исключение как прежде', async () => {
    await worldWithPartialBook();
    const other = { ...declaration, id: 'order-calc' };
    const first = scriptedRuntime(other, {}, failing(formatError()));
    await expect(first.runtime.run(first.spec, THREAD_ID, 'x')).rejects.toThrow();
    configureModelFailureSalvage({ enabled: false });
    const second = scriptedRuntime(declaration, {}, failing(formatError()));
    await expect(second.runtime.run(second.spec, THREAD_ID, 'x')).rejects.toThrow();
  });

  test('прайсы: честный текст без своего файла', async () => {
    const { world } = await worldWithPartialBook();
    const prices = { ...declaration, id: PRICES };
    const { runtime, spec } = scriptedRuntime(prices, {}, failing(formatError()));
    const result = await runtime.run(spec, THREAD_ID, 'x');
    expect(result.output).toContain('сбоя модели');
    expect(world.deps.chat.outboxOf(THREAD_ID).filter((r) => r.file !== undefined)).toHaveLength(0);
  });
});

describe('один повтор шага модели при неверном формате', () => {
  const okBody = { model: 'm', content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn' };
  const json = (body: unknown): Response =>
    new Response(JSON.stringify(body), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  const request = {
    model: 'm',
    threadId: 't',
    messages: [{ role: 'user' as const, content: 'q' }],
  };

  const gatewayWith = (replies: Array<() => Response>) => {
    let calls = 0;
    const gateway = new PlatformModelGateway({
      baseUrl: 'http://gw.local',
      apiKey: 'k',
      fetchFn: async () => {
        const reply = replies[calls] ?? replies[replies.length - 1];
        calls += 1;
        if (reply === undefined) throw new Error('нет ответа');
        return reply();
      },
    });
    return { gateway, calls: () => calls };
  };

  beforeEach(() =>
    installModelFormatRetry((event, fields = {}) => entries.push({ event, fields })),
  );

  test('complete: первый ответ не по схеме, второй годный - итог второго', async () => {
    const { gateway, calls } = gatewayWith([() => json({ error: 'x' }), () => json(okBody)]);
    const response = await gateway.complete(request);
    expect(response.content).toBe('ok');
    expect(calls()).toBe(2);
    expect(entries.map((entry) => entry.event)).toEqual(['model_format_retry']);
  });

  test('complete: второй сбой формата идёт дальше (повтор один)', async () => {
    const { gateway, calls } = gatewayWith([() => json({ error: 'x' })]);
    await expect(gateway.complete(request)).rejects.toMatchObject({ kind: 'format' });
    expect(calls()).toBe(2);
  });

  test('stream: ответ JSON не по схеме до первого события - повтор', async () => {
    const { gateway, calls } = gatewayWith([() => json({ error: 'x' }), () => json(okBody)]);
    const texts: string[] = [];
    for await (const event of gateway.stream(request)) {
      if (event.type === 'text_delta') texts.push(event.text);
    }
    expect(texts.join('')).toBe('ok');
    expect(calls()).toBe(2);
  });
});

describe('диагностика обрыва потока', () => {
  test('в журнал идут числа и коды: токены, stop_reason, оборванный вызов; текстов нет', () => {
    setModelStreamDiagLog((event, fields = {}) => entries.push({ event, fields }));
    const diag = startStreamDiag({ threadId: 'orders/diag', maxTokens: 16000 });
    diag.note({ type: 'usage', usage: { outputTokens: 1234 } });
    diag.note({ type: 'tool_call_start', id: 'c1', name: 'fillTemplateRows' });
    diag.note({ type: 'tool_call_args_delta', id: 'c1', delta: '{"items":[' });
    diag.fail(formatError());
    const fields = entries[0]?.fields ?? {};
    expect(entries[0]?.event).toBe(MODEL_STREAM_FAILED_EVENT);
    expect(fields).toMatchObject({
      kind: 'format',
      outputTokens: 1234,
      stopReason: 'none',
      toolCallOpen: 1,
      openToolArgsChars: 10,
      requestMaxTokens: 16000,
    });
    expect(JSON.stringify(entries[0])).not.toContain('items');
    setModelStreamDiagLog(undefined);
  });
});
