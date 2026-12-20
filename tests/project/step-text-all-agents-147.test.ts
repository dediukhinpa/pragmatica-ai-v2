import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { z } from 'zod';
import {
  defineTool,
  ToolSuspension,
  type AgentDeclaration,
  type AgentEvent,
  type AgentRunOptions,
  type AgentRunResult,
} from '@business-ai/core';
import { say, scriptedRuntime, type Step } from '@business-ai/testing';
import {
  STEP_TEXT_DROPPED_EVENT,
  STEP_TEXT_SEPARATOR,
  configureTurnRuntimeWrap,
  createSegmentTracker,
  trackEvent,
  withLastSegmentKept,
} from '../../src/assembly/turn-runtime-wrap';
import { resetTurnFileBufferForTests } from '../../src/turn-file-buffer';
import { resetAssemblyGuards } from './guards-reset';

// Охраны сборки глобальны на весь процесс: после файла возвращаем исходное состояние.
afterAll(resetAssemblyGuards);

/**
 * patch-147: текст шагов отделяется у всех агентов и на всех путях (`stream`, `run`, `resume`,
 * `streamResume`). Страховка от латиницы здесь выключена: проверяется само отделение.
 */

const THREAD = 'thread-steps-147';
const PRICES_ID = 'prices-agent';
const OTHER_ID = 'other-agent';
const STEP1 = 'Смотрю прайс.';
const STEP2 = 'Файл отправлен, проверяю итог.';
const FINAL = 'Цена в строке 5 изменена, файл отправлен.';
const GLUED = `${STEP1}${STEP2}${FINAL}`;
const EN1 = 'Let me check the price list first.';
const EN2 = 'The file is sent and it has all the changes.';
const FINAL_MIXED = `This matches the requested price. The file is sent. Now the итог: ${FINAL}`;
const NOTE = '\n\n(Ответ сокращён: достигнут предел длины.)';

let log: Array<{ event: string; fields: Record<string, unknown> }> = [];
const record = (event: string, fields: Record<string, unknown> = {}): void => {
  log.push({ event, fields });
};
const dropped = (): Array<Record<string, unknown>> =>
  log.filter((entry) => entry.event === STEP_TEXT_DROPPED_EVENT).map((entry) => entry.fields);

const lookup = defineTool({
  name: 'lookup',
  description: 'Посмотреть прайс',
  inputSchema: z.object({ q: z.string() }),
  outputSchema: z.object({ ok: z.boolean() }),
  async execute() {
    return { ok: true };
  },
});

const askEmployee = defineTool({
  name: 'askEmployee',
  description: 'Спросить сотрудника',
  inputSchema: z.object({ q: z.string() }),
  outputSchema: z.object({ never: z.string() }),
  async execute(input) {
    throw new ToolSuspension(`ждём ответ: ${input.q}`);
  },
});

const textAndTool = (id: string, content: string): Step => ({
  content,
  toolCalls: [{ id, name: 'lookup', arguments: { q: id } }],
  stopReason: 'tool_use',
});
const steps = (): Step[] => [textAndTool('1', STEP1), textAndTool('2', STEP2), say(FINAL)];
const ask: Step = {
  content: '',
  toolCalls: [{ id: 'q', name: 'askEmployee', arguments: { q: 'какой прайс?' } }],
  stopReason: 'tool_use',
};

function build(agentId: string, script: Step[]) {
  const declaration: AgentDeclaration = {
    id: agentId,
    prompt: 'Ты тест.',
    model: agentId,
    tools: [lookup, askEmployee],
    validators: [],
  };
  return scriptedRuntime(declaration, {}, script);
}

async function drain(events: AsyncIterable<AgentEvent>): Promise<AgentEvent[]> {
  const collected: AgentEvent[] = [];
  for await (const event of events) collected.push(event);
  return collected;
}
const deltas = (events: AgentEvent[]): string =>
  events.flatMap((event) => (event.type === 'text_delta' ? [event.text] : [])).join('');
const outputOf = (events: AgentEvent[]): string => {
  for (const event of events) if (event.type === 'done') return event.result.output;
  return '';
};

function configure(allAgents: boolean, foreignGuard = false, stepTextEnabled = true): void {
  configureTurnRuntimeWrap({
    enabled: true,
    stepTextEnabled,
    foreignGuard,
    allAgents,
    pricesAgentId: PRICES_ID,
    log: record,
  });
}

const SCHEDULER: AgentRunOptions = { context: { initiator: { kind: 'scheduler' } } };
const CALL: AgentRunOptions = { context: { mode: 'call', depth: 1 } };

beforeEach(() => {
  log = [];
  configure(true);
});
afterAll(() => {
  configureTurnRuntimeWrap({ enabled: false, stepTextEnabled: false, pricesAgentId: '' });
  resetTurnFileBufferForTests();
});

describe('все агенты, все пути: итог - текст после последнего инструмента', () => {
  for (const agentId of [PRICES_ID, OTHER_ID]) {
    test(`${agentId}: stream - разделители в потоке, итог только последний шаг`, async () => {
      const { runtime, spec } = build(agentId, steps());
      const events = await drain(runtime.stream(spec, THREAD, 'правь'));
      expect(deltas(events)).toBe(
        `${STEP1}${STEP_TEXT_SEPARATOR}${STEP2}${STEP_TEXT_SEPARATOR}${FINAL}`,
      );
      expect(outputOf(events)).toBe(FINAL);
      expect(dropped()).toEqual([{ segments: 2, chars: 0 }]);
    });

    test(`${agentId}: run - итог только последний шаг (без склейки)`, async () => {
      const { runtime, spec } = build(agentId, steps());
      expect((await runtime.run(spec, THREAD, 'правь')).output).toBe(FINAL);
      expect(dropped()).toEqual([{ segments: 2, chars: 0 }]);
    });

    test(`${agentId}: resume и streamResume - итог только последний шаг`, async () => {
      const first = build(agentId, [ask, ...steps()]);
      expect((await first.runtime.run(first.spec, THREAD, 'правь')).status).toBe('suspended');
      expect((await first.runtime.resume(THREAD, 'этот')).output).toBe(FINAL);
      const second = build(agentId, [ask, ...steps()]);
      await second.runtime.run(second.spec, `${THREAD}-2`, 'правь');
      const events = await drain(second.runtime.streamResume(`${THREAD}-2`, 'этот'));
      expect(deltas(events)).toContain(STEP_TEXT_SEPARATOR);
      expect(outputOf(events)).toBe(FINAL);
    });

    test(`${agentId}: жалоба «EN1+tool, EN2+tool, EN. Now the итог: RU» - только RU`, async () => {
      configure(true, true);
      const script = (): Step[] => [
        textAndTool('1', EN1),
        textAndTool('2', EN2),
        say(FINAL_MIXED),
      ];
      const viaRun = build(agentId, script());
      expect((await viaRun.runtime.run(viaRun.spec, THREAD, 'правь')).output).toBe(FINAL);
      const viaStream = build(agentId, script());
      const events = await drain(viaStream.runtime.stream(viaStream.spec, THREAD, 'правь'));
      expect(outputOf(events)).toBe(FINAL);
    });
  }

  test('плановый запуск и вызов агентом: run и поток прежние (склейка)', async () => {
    for (const options of [SCHEDULER, CALL]) {
      const viaRun = build(OTHER_ID, steps());
      expect((await viaRun.runtime.run(viaRun.spec, THREAD, 'правь', options)).output).toBe(
        GLUED,
      );
      const viaStream = build(OTHER_ID, steps());
      const events = await drain(viaStream.runtime.stream(viaStream.spec, THREAD, 'п', options));
      expect(deltas(events)).toBe(GLUED);
    }
    expect(dropped()).toEqual([]);
  });

  test('возобновление планового запуска: без разделителей и без среза', async () => {
    const viaStream = build(OTHER_ID, [ask, ...steps()]);
    await viaStream.runtime.run(viaStream.spec, THREAD, 'правь', SCHEDULER);
    const events = await drain(viaStream.runtime.streamResume(THREAD, 'этот', SCHEDULER));
    expect(deltas(events)).not.toContain(STEP_TEXT_SEPARATOR);
    const viaRun = build(OTHER_ID, [ask, ...steps()]);
    await viaRun.runtime.run(viaRun.spec, `${THREAD}-2`, 'правь', SCHEDULER);
    const resumed = await viaRun.runtime.resume(`${THREAD}-2`, 'этот', SCHEDULER);
    expect(resumed.output).not.toBe(FINAL);
    expect(dropped()).toEqual([]);
  });

  test('STEP_TEXT_SEPARATE_ENABLED=false выключает и отделение для всех', async () => {
    configure(true, false, false);
    const { runtime, spec } = build(OTHER_ID, steps());
    expect((await runtime.run(spec, THREAD, 'правь')).output).toBe(GLUED);
  });
});

describe('флаг STEP_TEXT_ALL_AGENTS_ENABLED выключен: поведение 9u байт в байт', () => {
  beforeEach(() => {
    configure(false);
  });

  test('другой агент: run склеен, поток без разделителей', async () => {
    const viaRun = build(OTHER_ID, steps());
    expect((await viaRun.runtime.run(viaRun.spec, THREAD, 'правь')).output).toBe(GLUED);
    const viaStream = build(OTHER_ID, steps());
    expect(deltas(await drain(viaStream.runtime.stream(viaStream.spec, THREAD, 'п')))).toBe(
      GLUED,
    );
    expect(dropped()).toEqual([]);
  });

  test('прайсы: поток с разделителями и прежним событием, run склеен', async () => {
    const viaStream = build(PRICES_ID, steps());
    const events = await drain(viaStream.runtime.stream(viaStream.spec, THREAD, 'правь'));
    expect(outputOf(events)).toBe(FINAL);
    expect(dropped()).toEqual([{ segments: 2 }]);
    const viaRun = build(PRICES_ID, steps());
    expect((await viaRun.runtime.run(viaRun.spec, THREAD, 'правь')).output).toBe(GLUED);
  });

  test('resume другого агента: без разделителей', async () => {
    const second = build(OTHER_ID, [ask, ...steps()]);
    await second.runtime.run(second.spec, THREAD, 'правь');
    const events = await drain(second.runtime.streamResume(THREAD, 'этот'));
    expect(deltas(events)).not.toContain(STEP_TEXT_SEPARATOR);
  });
});

/** Прогнать события через отслеживание сегментов и обрезать итог `withLastSegmentKept`. */
function keptOf(output: string, extra: Partial<AgentRunResult> = {}): string {
  const tracker = createSegmentTracker();
  const tool = (id: string): AgentEvent[] => [
    { type: 'tool_start', toolCallId: id, name: 'x', summary: '' },
    { type: 'tool_end', toolCallId: id, name: 'x', ok: true, summary: '' },
  ];
  const events: AgentEvent[] = [
    { type: 'text_delta', text: STEP1 },
    ...tool('1'),
    { type: 'text_delta', text: STEP2 },
    ...tool('2'),
    { type: 'text_delta', text: FINAL },
  ];
  for (const event of events) trackEvent(tracker, event);
  const result: AgentRunResult = { threadId: THREAD, status: 'completed', output, ...extra };
  return withLastSegmentKept(result, tracker).output;
}

describe('withLastSegmentKept: срез склейки, приписка защиты сохраняется', () => {
  test('склейка шагов - последний шаг, событие с числом срезанных символов', () => {
    expect(keptOf(GLUED)).toBe(FINAL);
    expect(dropped()).toEqual([{ segments: 2, chars: STEP1.length + STEP2.length }]);
  });

  test('склейка с пробелами между шагами - тоже последний шаг', () => {
    expect(keptOf(`${STEP1}\n\n${STEP2} ${FINAL}`)).toBe(FINAL);
  });

  test('приписка внутренней защиты (лимит ответа) после итога сохраняется', () => {
    expect(keptOf(`${GLUED}${NOTE}`)).toBe(`${FINAL}${NOTE}`);
  });

  test('итог уже последний шаг (поток Mastra) - не меняется, chars 0', () => {
    expect(keptOf(`${FINAL}${NOTE}`)).toBe(`${FINAL}${NOTE}`);
    expect(dropped()).toEqual([{ segments: 2, chars: 0 }]);
  });

  test('итог заменён защитой (другой текст) - не меняется', () => {
    expect(keptOf('Ответ получился слишком длинным.')).toBe('Ответ получился слишком длинным.');
  });

  test('тексты шагов не в начале итога (цитата внутри) - итог не меняется', () => {
    const quoted = `Защита: ${STEP1} ${STEP2} ${FINAL}`;
    expect(keptOf(quoted)).toBe(quoted);
  });

  test('ход закрыт инструментом или не completed - не меняется, события нет', () => {
    expect(keptOf(GLUED, { turnEndedByTool: true })).toBe(GLUED);
    expect(keptOf(GLUED, { status: 'suspended' })).toBe(GLUED);
    expect(dropped()).toEqual([]);
  });
});
