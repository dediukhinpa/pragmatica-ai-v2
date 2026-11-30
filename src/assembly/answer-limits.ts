import {
  AnthropicModelGateway,
  AnthropicWebPageReader,
  AnthropicWebSearch,
  GatewayImageReader,
} from '@business-ai/adapters';
import type { ModelRequest, ModelResponse, ModelStreamEvent } from '@business-ai/core';

/**
 * Пределы ответа модели (решение владельца 30.11: предел не должен мешать сотруднику).
 *
 * Рассуждения модели входят в `max_tokens`, поэтому малые пределы служебных вызовов (80-4096 у
 * классификаторов, сводки, чтения сайтов и фото) обрывали ответ до текста. Платформу менять
 * нельзя, поэтому нижняя граница ставится здесь, одна на все запросы к модели. Оплачиваются
 * только выданные токены, не сам предел. Предел хода агента задаёт `MODEL_MAX_TOKENS`.
 *
 * Здесь же запоминается, что последний ответ агента в треде оборван пределом: по этой отметке
 * `empty-reply-guard.ts` говорит сотруднику настоящую причину.
 */

/** Нижняя граница предела: столько успевает прийти и без потокового режима. */
export const MIN_ANSWER_TOKENS = 16_000;

/** Метка на прототипе: обёртка уже стоит. */
const INSTALLED = Symbol.for('pragmatika.answerLimits.installed');

/** Треды, в которых последний ответ агента оборван пределом. */
const limited = new Set<string>();

/** Забыть отметку треда (начало и конец хода). */
export function clearAnswerLimit(threadId: string): void {
  limited.delete(threadId);
}

/** Оборван ли пределом последний ответ агента в треде. */
export function isAnswerLimited(threadId: string): boolean {
  return limited.has(threadId);
}

/** Запомнить итог ответа. Служебные вызовы (у них свой `maxTokens`) к ходу не относятся. */
function noteStop(request: ModelRequest, reason: ModelResponse['stopReason']): void {
  if (request.maxTokens !== undefined || request.threadId === undefined) return;
  if (reason === 'max_tokens') limited.add(request.threadId);
  else limited.delete(request.threadId);
}

/** Тело запроса с пределом не ниже границы; тело без предела не меняется. */
export function withAnswerFloor(body: Record<string, unknown>): Record<string, unknown> {
  const current = body['max_tokens'];
  if (typeof current !== 'number' || current >= MIN_ANSWER_TOKENS) return body;
  return { ...body, max_tokens: MIN_ANSWER_TOKENS };
}

type AnyMethod = (this: unknown, ...args: unknown[]) => unknown;
type Patchable = Record<string | symbol, unknown>;

/** Метод прототипа; пропал после обновления платформы - сборка падает, а не молчит. */
function methodOf(proto: Patchable, name: string): AnyMethod {
  const method = proto[name];
  if (typeof method !== 'function') {
    throw new Error(`Пределы ответа: в платформе нет метода ${name}.`);
  }
  return method as AnyMethod;
}

/** Поставить границу клиентам, которые сами собирают тело и отдают его в `request`. */
function patchRequest(proto: Patchable): void {
  const request = methodOf(proto, 'request');
  proto['request'] = function limitedRequest(this: unknown, ...args: unknown[]): unknown {
    const [body, ...rest] = args;
    return request.call(this, withAnswerFloor(body as Record<string, unknown>), ...rest);
  };
}

/** Поставить границу и отметку обрыва основному шлюзу модели. */
function patchGateway(proto: Patchable): void {
  const buildBody = methodOf(proto, 'buildBody');
  const complete = methodOf(proto, 'complete');
  const stream = methodOf(proto, 'stream');
  proto['buildBody'] = function limitedBody(this: unknown, ...args: unknown[]): unknown {
    return withAnswerFloor(buildBody.apply(this, args) as Record<string, unknown>);
  };
  proto['complete'] = async function trackedComplete(
    this: unknown,
    request: unknown,
    ...rest: unknown[]
  ): Promise<ModelResponse> {
    const response = (await complete.call(this, request, ...rest)) as ModelResponse;
    noteStop(request as ModelRequest, response.stopReason);
    return response;
  };
  proto['stream'] = async function* trackedStream(
    this: unknown,
    request: unknown,
    ...rest: unknown[]
  ): AsyncGenerator<ModelStreamEvent> {
    const events = stream.call(this, request, ...rest) as AsyncIterable<ModelStreamEvent>;
    for await (const event of events) {
      if (event.type === 'stop') noteStop(request as ModelRequest, event.reason);
      yield event;
    }
  };
}

/** Поставить обёртки (один раз за процесс). */
export function installAnswerLimits(): void {
  const gateway = AnthropicModelGateway.prototype as unknown as Patchable;
  if (gateway[INSTALLED] === true) return;
  patchGateway(gateway);
  for (const client of [AnthropicWebSearch, AnthropicWebPageReader, GatewayImageReader]) {
    patchRequest(client.prototype as unknown as Patchable);
  }
  gateway[INSTALLED] = true;
}
