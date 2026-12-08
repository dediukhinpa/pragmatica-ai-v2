import { describe, expect, test } from 'bun:test';
import type { ModelGateway, ModelRequest } from '@business-ai/core';

import {
  DIGEST_PAGES_PICK_THREAD_ID,
  ModelDigestPagePicker,
} from '../../src/adapters/digest-page-picker-model';
import { ModelAnswerError } from '../../src/kit/domain/model-answer';
import type { DigestPagePickInput } from '../../src/supplier-digest-v2';

/*
 * Выбор страниц сайта моделью (patch-140, схема v2): вызов со схемой через общий слой, модели
 * уходят только запрос, разделы и ссылки; негодный ответ после повтора - ошибка с кодом.
 */

const INPUT: DigestPagePickInput = {
  query: 'кружки с логотипом',
  sections: [{ id: 'prices', label: 'Цены' }],
  min: 1,
  max: 2,
  links: [{ n: 1, url: 'https://suvenir.test/akcii/', title: 'Акции' }],
};

function gateway(contents: readonly string[]): { models: ModelGateway; seen: ModelRequest[] } {
  const seen: ModelRequest[] = [];
  const models: ModelGateway = {
    async complete(request) {
      seen.push(request);
      const content = contents[seen.length - 1] ?? '';
      return { model: request.model, content, stopReason: 'end_turn' };
    },
    // eslint-disable-next-line require-yield
    async *stream() {
      throw new Error('не используется');
    },
  };
  return { models, seen };
}

describe('выбор страниц моделью', () => {
  test('номера из ответа; в запросе запрос, разделы и ссылки; потолок вывода задан', async () => {
    const { models, seen } = gateway(['```json\n{"pages":[1]}\n```']);
    const picker = new ModelDigestPagePicker(models, 'alias-order-calc');
    expect(await picker.pickPages(INPUT, { signal: AbortSignal.timeout(1000) })).toEqual([1]);
    expect(seen[0]?.threadId).toBe(DIGEST_PAGES_PICK_THREAD_ID);
    expect(seen[0]?.maxTokens).toBeGreaterThan(0);
    const user = String(seen[0]?.messages.at(-1)?.content ?? '');
    expect(user).toContain('https://suvenir.test/akcii/');
    expect(user).not.toContain('"id"');
  });

  test('негодный ответ повторяется один раз, затем ошибка с кодом', async () => {
    const { models, seen } = gateway(['не json', '{"pages":"все"}']);
    const picker = new ModelDigestPagePicker(models, 'alias');
    const call = picker.pickPages(INPUT, { signal: AbortSignal.timeout(1000) });
    await expect(call).rejects.toBeInstanceOf(ModelAnswerError);
    expect(seen).toHaveLength(2);
  });
});
