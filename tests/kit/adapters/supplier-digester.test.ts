import { describe, expect, test } from 'bun:test';
import {
  DIGEST_ANSWER_MAX_TOKENS,
  DIGEST_SYSTEM_PROMPT,
  ModelSupplierDigester,
} from '../../../src/kit/adapters/litellm/web-candidate-model';
import { ModelAnswerError } from '../../../src/kit/domain/model-answer';
import { SUPPLIER_DIGEST_SECTIONS } from '../../../src/kit/domain/supplier-digest';
import type { ModelGateway, ModelRequest, ModelStopReason } from '@business-ai/core';

const TIMEOUT_MS = 5_000;
/** Пробелов в зацикленном ответе (больше порога цикла). */
const LOOP_SPACES = 1000;
/** Предел маршрута страниц шлюза, который модель выписывала целиком. */
const PAGE_ROUTE_LIMIT = 8192;
const signal = (): { signal: AbortSignal } => ({ signal: AbortSignal.timeout(TIMEOUT_MS) });

/** Шлюз-заглушка: запоминает запросы и отдаёт заданный ответ. */
function gatewayOf(content: string, stopReason: ModelStopReason = 'end_turn') {
  const seen: ModelRequest[] = [];
  const gateway: ModelGateway = {
    async complete(request) {
      seen.push(request);
      return { model: request.model, content, stopReason };
    },
    // eslint-disable-next-line require-yield
    async *stream() {
      throw new Error('не используется');
    },
  };
  return { gateway, seen };
}

describe('ModelSupplierDigester', () => {
  test('модели уходят только запрос, название и тексты с номерами', async () => {
    const { gateway, seen } = gatewayOf('{"items":[]}');
    const source = { number: 1, text: 'Делаем игрушки', url: 'https://secret.test/page' };
    const input = { query: 'игрушки', name: 'Ёлка-Опт', sources: [source] };
    const answer = await new ModelSupplierDigester(gateway, 'alias').digest(input, signal());
    expect(answer).toEqual({ items: [] });
    const body = seen[0]?.messages[1]?.content ?? '';
    expect(seen[0]?.model).toBe('alias');
    expect(body).toContain('"number":1');
    expect(body).toContain('Делаем игрушки');
    // Лишнее поле объекта (адрес) в запрос не копируется: ссылки ставит только код.
    expect(body).not.toContain('secret.test');
  });

  test('обрыв, цикл или не JSON: повтор, затем ModelAnswerError', async () => {
    const input = { query: 'игрушки', name: 'Ёлка-Опт', sources: [] };
    const cutGateway = gatewayOf('{"items":[]}', 'max_tokens');
    const cut = new ModelSupplierDigester(cutGateway.gateway, 'a');
    const error = await cut.digest(input, signal()).catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(ModelAnswerError);
    if (error instanceof ModelAnswerError) expect(error.last.code).toBe('truncated');
    expect(cutGateway.seen).toHaveLength(2);
    const text = new ModelSupplierDigester(gatewayOf('не знаю').gateway, 'a');
    await expect(text.digest(input, signal())).rejects.toBeInstanceOf(ModelAnswerError);
    const loop = new ModelSupplierDigester(gatewayOf(' '.repeat(LOOP_SPACES)).gateway, 'a');
    const looped = await loop.digest(input, signal()).catch((reason: unknown) => reason);
    if (looped instanceof ModelAnswerError) expect(looped.last.code).toBe('answer_repetitive');
    else throw new Error('ожидался отказ');
  });

  test('потолок вывода сводки - свой, ниже 8192 маршрута страниц', async () => {
    const { gateway, seen } = gatewayOf('{"items":[]}');
    const digester = new ModelSupplierDigester(gateway, 'a');
    expect(await digester.digest({ query: 'q', name: 'n', sources: [] }, signal())).toEqual({
      items: [],
    });
    expect(seen[0]?.maxTokens).toBe(DIGEST_ANSWER_MAX_TOKENS);
    expect(DIGEST_ANSWER_MAX_TOKENS).toBeLessThan(PAGE_ROUTE_LIMIT);
  });

  test('инструкция знает все разделы, которые принимает код', () => {
    for (const section of SUPPLIER_DIGEST_SECTIONS) {
      expect(DIGEST_SYSTEM_PROMPT).toContain(`- ${section}:`);
    }
  });
});
