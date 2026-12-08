import { describe, expect, test } from 'bun:test';
import { MemoryModelGateway } from '@business-ai/adapters';
import { z } from 'zod';
import { completeWithSchema } from '../../../src/kit/adapters/litellm/model-schema-call';
import {
  ModelPriceRelevanceChecker,
  priceRelevanceAnswerTokens,
} from '../../../src/kit/adapters/litellm/price-relevance-model';
import { ModelAnswerError } from '../../../src/kit/domain/model-answer';
import type { PriceRelevanceInput } from '../../../src/kit/ports/price-relevance';

/** Слой вызовов со схемой и потолок проверки цен (patch-142); ответы - синтетика. */

const schema = z.object({ score: z.number().int() });
const signal = (): { signal: AbortSignal } => ({ signal: new AbortController().signal });
const request = {
  model: 'alias',
  threadId: 't',
  messages: [{ role: 'user' as const, content: 'q' }],
};
/** Зацикленный ответ: однотипная оценка до потолка. */
const LOOP = `{"results":[{"item":0,"grades":[${'{"key":"p1","grade":"exact"},'.repeat(200)}`;
/** Прежний общий предел основного маршрута. */
const MAIN_ROUTE_FLOOR = 16_000;
/** Пачка по новому правилу и пачка живого хода 08.12. */
const BATCH_NAMES = 40;
const LIVE_BATCH_NAMES = 136;

function input(names: number): PriceRelevanceInput {
  return {
    items: [
      {
        item: 0,
        position: 'Кружка',
        names: Array.from({ length: names }, (_, index) => ({
          key: `p${index + 1}`,
          name: `Товар ${index}`,
        })),
      },
    ],
  };
}

describe('completeWithSchema', () => {
  test('негодный ответ повторяется один раз с указанием ошибки, годный принимается', async () => {
    const answers = ['{"score":"пять"}', '{"score":5}'];
    const models = new MemoryModelGateway(() => answers.shift() ?? '');
    expect(await completeWithSchema(models, request, schema, signal())).toEqual({ score: 5 });
    expect(models.requests).toHaveLength(2);
    const hint = String(models.requests[1]?.messages.at(-1)?.content);
    expect(hint).toContain('score');
    expect(hint).not.toContain('пять');
    // Повтор - тот же запрос плюс указание, без текста прежнего ответа.
    expect(models.requests[1]?.messages[0]).toEqual(request.messages[0]);
  });

  test('после повтора - ModelAnswerError с кодами обеих попыток', async () => {
    const models = new MemoryModelGateway(() => ({ content: LOOP, stopReason: 'max_tokens' }));
    const error = await completeWithSchema(models, request, schema, signal()).catch(
      (reason: unknown) => reason,
    );
    expect(error).toBeInstanceOf(ModelAnswerError);
    if (!(error instanceof ModelAnswerError)) return;
    expect(error.failures.map((failure) => failure.code)).toEqual([
      'answer_repetitive',
      'answer_repetitive',
    ]);
    expect(models.requests).toHaveLength(2);
  });

  test('сбой шлюза не повторяется слоем и пробрасывается как есть', async () => {
    let calls = 0;
    const models = new MemoryModelGateway(() => {
      calls += 1;
      throw new Error('gateway_down');
    });
    await expect(completeWithSchema(models, request, schema, signal())).rejects.toThrow(
      'gateway_down',
    );
    expect(calls).toBe(1);
  });

  test('отменённый ход модель не вызывает', async () => {
    const models = new MemoryModelGateway(() => '{"score":1}');
    const controller = new AbortController();
    controller.abort();
    await expect(
      completeWithSchema(models, request, schema, { signal: controller.signal }),
    ).rejects.toThrow();
    expect(models.requests).toHaveLength(0);
  });
});

describe('ModelPriceRelevanceChecker', () => {
  test('потолок вывода от размера пачки: 40 названий - ниже прежних 16000', () => {
    const small = priceRelevanceAnswerTokens(input(BATCH_NAMES));
    expect(small).toBeLessThan(MAIN_ROUTE_FLOOR);
    expect(priceRelevanceAnswerTokens(input(LIVE_BATCH_NAMES))).toBeGreaterThan(small);
  });

  test('цикл - повтор той же пачки, годный повтор принимается', async () => {
    const good = '{"results":[{"item":0,"grades":[{"key":"p1","grade":"exact"}]}]}';
    const answers = [{ content: LOOP, stopReason: 'max_tokens' as const }, good];
    const models = new MemoryModelGateway(() => answers.shift() ?? '');
    const checker = new ModelPriceRelevanceChecker(models, 'alias');
    const answer = await checker.check(input(1), signal());
    expect(answer).toEqual({ results: [{ item: 0, grades: [{ key: 'p1', grade: 'exact' }] }] });
    expect(models.requests).toHaveLength(2);
    expect(models.requests[0]?.maxTokens).toBe(priceRelevanceAnswerTokens(input(1)));
    expect(String(models.requests[1]?.messages.at(-1)?.content)).toContain('JSON');
  });
});
