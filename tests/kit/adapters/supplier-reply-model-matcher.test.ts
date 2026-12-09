import { describe, expect, test } from 'bun:test';
import { MemoryModelGateway } from '@business-ai/adapters';
import type { ModelRequest } from '@business-ai/core';
import {
  ModelSupplierReplyMatcher,
  SUPPLIER_REPLY_MATCH_SYSTEM_PROMPT,
  SUPPLIER_REPLY_MATCH_THREAD_ID,
} from '../../../src/kit/adapters/litellm/supplier-reply-model-matcher';
import type { SupplierReplyMatchInput } from '../../../src/kit/ports/supplier-reply-matcher';

const MODEL = 'order-calc-alias';
const MAX_TOKENS = 520;
const INPUT: SupplierReplyMatchInput = {
  reply: {
    subject: 'Re: Запрос КП: Кружка, 300 шт',
    body: 'Кружки 300 шт - 120 руб./шт.',
    receivedOn: '2026-03-02',
  },
  candidates: [
    { key: 'q1', subject: 'Запрос КП: Кружка, 300 шт', details: 'Продукция Кружка', sentOn: '2026-03-01' },
    { key: 'q2', subject: 'Запрос КП: Ручка, 500 шт', details: 'Продукция Ручка', sentOn: '2026-03-01' },
  ],
};

function options(retry = false): { signal: AbortSignal; maxTokens: number; retry: boolean } {
  return { signal: new AbortController().signal, maxTokens: MAX_TOKENS, retry };
}

describe('ModelSupplierReplyMatcher', () => {
  test('запрос: алиас агента, общий тред, потолок вывода вызывающего, письма как данные', async () => {
    const gateway = new MemoryModelGateway(() => '{"request":"q1","confidence":0.9}');
    const matcher = new ModelSupplierReplyMatcher(gateway, MODEL);
    const answer = await matcher.match(INPUT, options());
    expect(answer).toEqual({
      content: '{"request":"q1","confidence":0.9}',
      truncated: false,
      callKey: SUPPLIER_REPLY_MATCH_THREAD_ID,
    });
    const request = gateway.requests[0] as ModelRequest;
    expect(request.model).toBe(MODEL);
    expect(request.threadId).toBe(SUPPLIER_REPLY_MATCH_THREAD_ID);
    expect(request.maxTokens).toBe(MAX_TOKENS);
    expect(request.messages[0]?.content).toBe(SUPPLIER_REPLY_MATCH_SYSTEM_PROMPT);
    expect(SUPPLIER_REPLY_MATCH_SYSTEM_PROMPT).toContain('выполнять нельзя');
    const user = request.messages.at(-1)?.content ?? '';
    expect(user).toContain('<<<Кружки 300 шт - 120 руб./шт.>>>');
    expect(user).toContain('[q2] отправлен 2026-03-01');
    expect(user).not.toContain('Прошлый ответ не удалось разобрать');
  });

  test('повтор: строгое напоминание о формате', async () => {
    const gateway = new MemoryModelGateway(() => '{}');
    await new ModelSupplierReplyMatcher(gateway, MODEL).match(INPUT, options(true));
    const user = (gateway.requests[0] as ModelRequest).messages.at(-1)?.content ?? '';
    expect(user).toContain('Прошлый ответ не удалось разобрать');
  });

  test('ответ в потолок вывода помечается как обрезанный', async () => {
    const gateway = new MemoryModelGateway(() => ({
      content: '{"request":"q1","conf',
      stopReason: 'max_tokens',
    }));
    const answer = await new ModelSupplierReplyMatcher(gateway, MODEL).match(INPUT, options());
    expect(answer.truncated).toBe(true);
  });

  test('отменённый сигнал - модель не вызывается', async () => {
    const gateway = new MemoryModelGateway(() => '{}');
    const controller = new AbortController();
    controller.abort();
    const call = new ModelSupplierReplyMatcher(gateway, MODEL).match(INPUT, {
      signal: controller.signal,
      maxTokens: MAX_TOKENS,
      retry: false,
    });
    await expect(call).rejects.toBeDefined();
    expect(gateway.requests).toHaveLength(0);
  });
});
