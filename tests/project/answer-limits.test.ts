import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import {
  AnthropicModelGateway,
  AnthropicWebPageReader,
  AnthropicWebSearch,
  GatewayImageReader,
} from '@business-ai/adapters';
import type { AgentRunResult } from '@business-ai/core';
import { buildDeclaration, callTool, scriptedRuntime } from '@business-ai/testing';
import {
  MIN_ANSWER_TOKENS,
  clearAnswerLimit,
  installAnswerLimits,
  isAnswerLimited,
  withAnswerFloor,
} from '../../src/assembly/answer-limits';
import {
  ANSWER_LIMIT_EVENT,
  ANSWER_LIMIT_NOTE,
  ANSWER_LIMIT_TEXT,
  configureEmptyReplyGuard,
  guardResult,
} from '../../src/assembly/empty-reply-guard';

const THREAD = 'bot/limits';
const AGENT_MAX_TOKENS = 64_000;
const SMALL_LIMIT = 300;
let events: string[] = [];

beforeEach(() => {
  events = [];
  clearAnswerLimit(THREAD);
  installAnswerLimits();
  configureEmptyReplyGuard({ enabled: true, log: (event) => events.push(event) });
});
afterAll(() => configureEmptyReplyGuard({ enabled: false }));

/** Настоящий шлюз платформы с подменённой сетью. */
function gatewayOf(stopReason: string, bodies: Array<Record<string, unknown>>) {
  const fetchFn = (async (_url: unknown, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
    return Response.json({
      model: 'm',
      content: [{ type: 'text', text: 'часть' }],
      stop_reason: stopReason,
      usage: { input_tokens: 1, output_tokens: 1 },
    });
  }) as unknown as typeof fetch;
  return new AnthropicModelGateway({
    baseUrl: 'http://gateway.test',
    apiKey: 'test',
    defaultMaxTokens: AGENT_MAX_TOKENS,
    fetchFn,
  });
}

const request = {
  model: 'm',
  threadId: THREAD,
  messages: [{ role: 'user' as const, content: 'привет' }],
};

describe('нижняя граница предела ответа', () => {
  test('малый предел поднимается, большой не меняется', async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const gateway = gatewayOf('end_turn', bodies);
    await gateway.complete({ ...request, maxTokens: SMALL_LIMIT });
    await gateway.complete(request);
    expect(bodies.map((body) => body['max_tokens'])).toEqual([
      MIN_ANSWER_TOKENS,
      AGENT_MAX_TOKENS,
    ]);
    expect(withAnswerFloor({ query: 'x' })).toEqual({ query: 'x' });
  });

  test('поиск, чтение страниц и фото идут через обёртку, повтор её не удваивает', () => {
    const before = AnthropicModelGateway.prototype.complete;
    installAnswerLimits();
    expect(AnthropicModelGateway.prototype.complete).toBe(before);
    for (const client of [AnthropicWebSearch, AnthropicWebPageReader, GatewayImageReader]) {
      const proto = client.prototype as unknown as { request: { name: string } };
      expect(proto.request.name).toBe('limitedRequest');
    }
  });
});

describe('сообщение сотруднику о пределе', () => {
  test('обрыв ответа агента отмечается, следующий полный ответ снимает отметку', async () => {
    await gatewayOf('max_tokens', []).complete(request);
    expect(isAnswerLimited(THREAD)).toBe(true);
    await gatewayOf('end_turn', []).complete(request);
    expect(isAnswerLimited(THREAD)).toBe(false);
  });

  test('обрыв служебного вызова к ответу агента не относится', async () => {
    await gatewayOf('max_tokens', []).complete({ ...request, maxTokens: SMALL_LIMIT });
    expect(isAnswerLimited(THREAD)).toBe(false);
  });

  test('пустой итог заменяется причиной, оборванный текст остаётся с пометкой', () => {
    const result: AgentRunResult = { threadId: THREAD, status: 'completed', output: '' };
    expect(guardResult(result, 'a', 'run', undefined, true).output).toBe(ANSWER_LIMIT_TEXT);
    const cut = guardResult({ ...result, output: 'Начало' }, 'a', 'run', undefined, true);
    expect(cut.output).toBe(`Начало\n\n${ANSWER_LIMIT_NOTE}`);
    expect(guardResult({ ...result, output: 'Итог' }, 'a', 'run', undefined, false).output).toBe(
      'Итог',
    );
    expect(events).toEqual([ANSWER_LIMIT_EVENT, ANSWER_LIMIT_EVENT]);
  });

  test('оборванный вызов инструмента: причина в run и в stream, а не общий сбой', async () => {
    const cutCall = { ...callTool('1', 'lookup', { query: 'a' }), stopReason: 'max_tokens' };
    const build = () =>
      scriptedRuntime(buildDeclaration(), { sent: [] }, [cutCall as ReturnType<typeof callTool>]);
    const first = build();
    expect((await first.runtime.run(first.spec, THREAD, 'сделай')).output).toBe(ANSWER_LIMIT_TEXT);
    const second = build();
    const outputs: string[] = [];
    for await (const event of second.runtime.stream(second.spec, THREAD, 'сделай')) {
      if (event.type === 'done') outputs.push(event.result.output);
    }
    expect(outputs).toEqual([ANSWER_LIMIT_TEXT]);
  });
});
