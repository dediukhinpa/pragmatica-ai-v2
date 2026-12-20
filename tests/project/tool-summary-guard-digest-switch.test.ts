import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { z } from 'zod';
import { defineTool, type AgentDeclaration, type AnyToolDefinition } from '@business-ai/core';
import { callTool, say, scriptedRuntime } from '@business-ai/testing';
import {
  TOOL_SUMMARY_FAKE_EVENT,
  TOOL_SUMMARY_FAMILIES,
  configureToolSummaryGuard,
  fakeSummaryFamily,
  withToolCallNotes,
} from '../../src/assembly/tool-summary-guard';
import { DIGEST_OFF_REPLY, DIGEST_ON_REPLY } from '../../src/agents/order-calc/digest-switch';
import { MODEL_ALIAS } from '../agents/support';
import { resetAssemblyGuards } from './guards-reset';

// Охраны сборки глобальны на весь процесс: после файла возвращаем исходное состояние.
afterAll(resetAssemblyGuards);

/** Охрана ответа: «сводка отключена / включена» без вызова setDigestEnabled не уходит. */

const THREAD = 'order/t-digest-switch';
const FAMILY = TOOL_SUMMARY_FAMILIES.find((item) => item.id === 'digest_switch');
/** Просьбы сотрудников дословно. */
const ASK_STOP_PLANS = 'не отправляй мне эти планы каждый день';
const ASK_STOP = 'не присылай сводку';
const ASK_START = 'включи сводку';
/** Ответ боя 1952: обещание без вызова инструмента. */
const BATTLE_TEXT = 'Утренняя сводка больше приходить не будет.';

interface Entry {
  event: string;
  fields: Record<string, string | number>;
}
let entries: Entry[] = [];

const toggle = defineTool<{ enabled: boolean }, { message: string }, unknown>({
  name: 'setDigestEnabled',
  description: 'Включить или выключить сводку',
  inputSchema: z.object({ enabled: z.boolean() }),
  outputSchema: z.object({ message: z.string() }),
  async execute(input) {
    return { message: input.enabled ? DIGEST_ON_REPLY : DIGEST_OFF_REPLY };
  },
});
const declaration: AgentDeclaration = withToolCallNotes({
  id: 'digest-switch-agent',
  prompt: 'Тест выключателя сводки',
  tools: [toggle as unknown as AnyToolDefinition],
  validators: [],
  model: MODEL_ALIAS,
});
const AGENT_TOOLS = new Set(['setDigestEnabled']);

beforeEach(() => {
  entries = [];
  configureToolSummaryGuard({
    enabled: true,
    log: (event, fields = {}) => entries.push({ event, fields }),
  });
});
afterAll(() => configureToolSummaryGuard({ enabled: false }));

describe('признак обещания отключить или включить сводку', () => {
  test('ловится только у агента с инструментом и без вызова', () => {
    const fake = [BATTLE_TEXT, DIGEST_OFF_REPLY, DIGEST_ON_REPLY, 'Сводка отключена.'];
    for (const text of fake) {
      const none = fakeSummaryFamily(text, new Set(), undefined, AGENT_TOOLS);
      expect(none?.id).toBe('digest_switch');
      expect(fakeSummaryFamily(text, new Set(['setDigestEnabled']), undefined, AGENT_TOOLS))
        .toBeUndefined();
      // У агента без инструмента такой текст законен.
      expect(fakeSummaryFamily(text, new Set(), undefined, new Set(['other']))).toBeUndefined();
    }
    expect(FAMILY).toBeDefined();
  });

  test('обычные ответы про сводку не ловятся', () => {
    const fine = [
      'Сводка приходит в рабочие дни в 9:00.',
      'Чтобы отключить сводку, напишите «не присылай сводку».',
    ];
    for (const text of fine) {
      expect(fakeSummaryFamily(text, new Set(), undefined, AGENT_TOOLS)).toBeUndefined();
    }
  });
});

describe('ход с обещанием вместо вызова', () => {
  test.each([
    [ASK_STOP_PLANS, BATTLE_TEXT, false, DIGEST_OFF_REPLY],
    [ASK_STOP, DIGEST_OFF_REPLY, false, DIGEST_OFF_REPLY],
    [ASK_START, DIGEST_ON_REPLY, true, DIGEST_ON_REPLY],
  ])('«%s»: повтор с принуждением зовёт инструмент', async (ask, fakeText, enabled, reply) => {
    const { gateway, runtime, spec } = scriptedRuntime(declaration, {}, [
      say(fakeText),
      callTool('c1', 'setDigestEnabled', { enabled }),
      say(reply),
    ]);
    const result = await runtime.run(spec, THREAD, ask);
    expect(result.output).toBe(reply);
    expect(JSON.stringify(gateway.requests[gateway.requests.length - 1])).toContain(
      'setDigestEnabled в этом ходе не вызывался',
    );
    expect(entries).toEqual([
      { event: TOOL_SUMMARY_FAKE_EVENT, fields: { family: 'digest_switch', attempt: 1 } },
    ]);
  });

  test('повтор снова без вызова: честный отказ, а не обещание', async () => {
    const { runtime, spec } = scriptedRuntime(declaration, {}, [
      say(BATTLE_TEXT),
      say(DIGEST_OFF_REPLY),
      say(DIGEST_OFF_REPLY),
    ]);
    const result = await runtime.run(spec, THREAD, ASK_STOP_PLANS);
    expect(result.output).toBe(FAMILY?.failText ?? '');
    expect(entries.map((entry) => entry.fields['attempt'])).toEqual([1, 2, 3]);
  });

  test('вызов в том же ходе: ответ уходит сразу, без повтора', async () => {
    const { runtime, spec } = scriptedRuntime(declaration, {}, [
      callTool('c0', 'setDigestEnabled', { enabled: false }),
      say(DIGEST_OFF_REPLY),
    ]);
    const result = await runtime.run(spec, THREAD, ASK_STOP);
    expect(result.output).toBe(DIGEST_OFF_REPLY);
    expect(entries).toEqual([]);
  });

  test('вопрос о состоянии: повтор без обещания принимается', async () => {
    const { runtime, spec } = scriptedRuntime(declaration, {}, [
      say('Сводка отключена.'),
      say('Сводка приходит в рабочие дни в 9:00.'),
    ]);
    const result = await runtime.run(spec, THREAD, 'приходит ли мне сводка?');
    expect(result.output).toBe('Сводка приходит в рабочие дни в 9:00.');
  });
});
