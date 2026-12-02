import { describe, expect, test } from 'bun:test';
import {
  DIGEST_SYSTEM_PROMPT,
  ModelSupplierDigester,
} from '../../../src/kit/adapters/litellm/web-candidate-model';
import { SUPPLIER_DIGEST_SECTIONS } from '../../../src/kit/domain/supplier-digest';
import type { ModelGateway, ModelRequest, ModelStopReason } from '@business-ai/core';

const TIMEOUT_MS = 5_000;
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

  test('обрыв лимитом токенов или не JSON: null, неполной сводки не бывает', async () => {
    const input = { query: 'игрушки', name: 'Ёлка-Опт', sources: [] };
    const cut = new ModelSupplierDigester(gatewayOf('{"items":[]}', 'max_tokens').gateway, 'a');
    expect(await cut.digest(input, signal())).toBeNull();
    const text = new ModelSupplierDigester(gatewayOf('не знаю').gateway, 'a');
    expect(await text.digest(input, signal())).toBeNull();
  });

  test('инструкция знает все разделы, которые принимает код', () => {
    for (const section of SUPPLIER_DIGEST_SECTIONS) {
      expect(DIGEST_SYSTEM_PROMPT).toContain(`- ${section}:`);
    }
  });
});
