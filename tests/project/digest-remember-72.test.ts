import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { z } from 'zod';
import { defineTool, type AgentDeclaration, type AnyToolDefinition } from '@business-ai/core';
import { callTool, say, scriptedRuntime } from '@business-ai/testing';
import {
  configureToolSummaryGuard,
  fakeSummaryFamily,
  withToolCallNotes,
} from '../../src/assembly/tool-summary-guard';
import { DIGEST_OFF_REPLY, isServiceRequestText } from '../../src/agents/order-calc/digest-switch';
import { MODEL_ALIAS } from '../agents/support';
import { resetAssemblyGuards } from './guards-reset';

// Охраны сборки глобальны на весь процесс: после файла возвращаем исходное состояние.
afterAll(resetAssemblyGuards);

/**
 * Жалоба 15 (order/1952, 17.12 04:48): «Запомнить: не присылать утреннюю сводку» - бот ответил
 * «запомнил», а рассылка не изменилась (инструмент не вызывался).
 */

const ASK = 'Запомнить: не присылать утреннюю сводку';
const PROMISES = [
  'Запомнил: утреннюю сводку присылать не буду.',
  'Запомнил, не буду присылать утреннюю сводку.',
  'Хорошо, запомнил: утреннюю сводку больше не присылаю.',
  'Принято, утренняя сводка вам приходить не будет.',
];
const THREAD = 'order/t-remember';
const AGENT_TOOLS = new Set(['setDigestEnabled']);

const toggle = defineTool<{ enabled: boolean }, { message: string }, unknown>({
  name: 'setDigestEnabled',
  description: 'Включить или выключить сводку',
  inputSchema: z.object({ enabled: z.boolean() }),
  outputSchema: z.object({ message: z.string() }),
  async execute() {
    return { message: DIGEST_OFF_REPLY };
  },
});
const declaration: AgentDeclaration = withToolCallNotes({
  id: 'digest-remember-agent',
  prompt: 'Тест выключателя сводки',
  tools: [toggle as unknown as AnyToolDefinition],
  validators: [],
  model: MODEL_ALIAS,
});

beforeEach(() => configureToolSummaryGuard({ enabled: true, log: () => undefined }));
afterAll(() => configureToolSummaryGuard({ enabled: false }));

describe('«Запомнить: не присылать утреннюю сводку»', () => {
  test('просьба распознаётся как служебная', () => {
    expect(isServiceRequestText(ASK)).toBe(true);
  });

  test.each(PROMISES)('обещание «%s» без вызова инструмента ловится', (text) => {
    expect(fakeSummaryFamily(text, new Set(), undefined, AGENT_TOOLS)?.id).toBe('digest_switch');
    const called = new Set(['setDigestEnabled']);
    expect(fakeSummaryFamily(text, called, undefined, AGENT_TOOLS)).toBeUndefined();
  });

  test('ход: «запомнил» без вызова заменяется вызовом инструмента', async () => {
    const { runtime, spec } = scriptedRuntime(declaration, {}, [
      say(PROMISES[0] ?? ''),
      callTool('c1', 'setDigestEnabled', { enabled: false }),
      say(DIGEST_OFF_REPLY),
    ]);
    const result = await runtime.run(spec, THREAD, ASK);
    expect(result.output).toBe(DIGEST_OFF_REPLY);
  });
});
