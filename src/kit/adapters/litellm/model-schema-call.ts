import type { ModelGateway, ModelRequest } from '@business-ai/core';
import type { z } from 'zod';
import {
  ModelAnswerError,
  checkModelAnswer,
  retryHint,
  type ModelAnswerFailure,
} from '../../domain/model-answer';

/**
 * Единый слой вызовов модели со схемой ответа (patch-142): жёсткий потолок вывода задаёт
 * вызывающий адаптер в `request.maxTokens` (оценка ответа x запас), ответ проверяет
 * `checkModelAnswer` (цикл, обрыв пределом, терпимый JSON, Zod с путём ошибки), негодный ответ
 * повторяется один раз с текстом ошибки. После всех попыток - `ModelAnswerError` с кодами и
 * числами каждой попытки: вызывающий код пишет их в журнал и идёт своим запасным путём.
 */

/** Повторов при негодном ответе: один (задание patch-142). */
export const SCHEMA_CALL_RETRIES = 1;

/** Параметры вызова. */
export interface SchemaCallOptions {
  signal: AbortSignal;
  /** Повторов при негодном ответе; по умолчанию `SCHEMA_CALL_RETRIES`. */
  retries?: number | undefined;
}

/**
 * Вызвать модель и вернуть ответ, прошедший схему. Сбой шлюза и отмена пробрасываются как есть
 * (их повторяет сам шлюз платформы); повторяется только негодный ответ. Повтор - тот же запрос
 * плюс короткое указание, что было не так; прошлый ответ в запрос не идёт.
 */
export async function completeWithSchema<T>(
  models: ModelGateway,
  request: ModelRequest,
  schema: z.ZodType<T>,
  options: SchemaCallOptions,
): Promise<T> {
  const attempts = 1 + Math.max(0, options.retries ?? SCHEMA_CALL_RETRIES);
  const failures: ModelAnswerFailure[] = [];
  let messages = request.messages;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    options.signal.throwIfAborted();
    const response = await models.complete({ ...request, messages }, { signal: options.signal });
    const checked = checkModelAnswer(response.content, response.stopReason, schema);
    if (checked.ok) return checked.value;
    failures.push(checked.failure);
    messages = [...request.messages, { role: 'user', content: retryHint(checked.failure) }];
  }
  throw new ModelAnswerError(failures);
}
