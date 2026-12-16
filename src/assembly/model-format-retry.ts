import { AnthropicModelGateway } from '@business-ai/adapters';
import type { ModelStreamEvent } from '@business-ai/core';

/**
 * Один повтор шага модели при «неверном формате» ответа (бой 16.12, ход site-export, ~26 вызовов
 * записи: после 89 с ожидания пришёл 200 с телом не по схеме, `kind=format`, `retryable=false`,
 * и ход умер). Платформа такой сбой не повторяет, а править её нельзя, поэтому метод одной
 * попытки шлюза (`streamOnce` / `completeOnce` на прототипе `AnthropicModelGateway`) повторяется
 * здесь ОДИН раз и только пока от шага ничего не отдано потребителю: поток, уже выдавший
 * события, не повторяется (иначе задвоились бы куски текста и вызовов). Второй сбой идёт дальше
 * как есть: частичный файл и честный текст отдаёт `model-failure-salvage.ts`. В журнал - только
 * коды и числа.
 */

/** Событие журнала: шаг модели повторён после сбоя формата. */
export const MODEL_FORMAT_RETRY_EVENT = 'model_format_retry';

type DiagLog = (event: string, fields?: Record<string, string | number>) => void;
type Patchable = Record<string | symbol, unknown>;
type AnyMethod = (this: unknown, ...args: unknown[]) => unknown;

const INSTALLED = Symbol.for('pragmatika.modelFormatRetry.installed');
let log: DiagLog | undefined;

/** Ошибка вида «ответ неожиданного формата» (не повторяемая платформой). */
export function isFormatFailure(error: unknown): boolean {
  const { kind, retryable } = (error ?? {}) as { kind?: unknown; retryable?: unknown };
  return kind === 'format' && retryable !== true;
}

function methodOf(proto: Patchable, name: string): AnyMethod {
  const method = proto[name];
  if (typeof method !== 'function') {
    throw new Error(`Повтор формата: в платформе нет метода ${name}.`);
  }
  return method as AnyMethod;
}

function note(operation: string, started: number): void {
  try {
    log?.(MODEL_FORMAT_RETRY_EVENT, { operation, elapsedMs: Date.now() - started });
  } catch {
    // Журнал вторичен.
  }
}

/** Отмена хода: повторять нельзя. */
function aborted(signal: unknown): boolean {
  return (signal as AbortSignal | undefined)?.aborted === true;
}

/** Поставить повтор (один раз за процесс) и журнал. */
export function installModelFormatRetry(logger?: DiagLog): void {
  log = logger;
  const proto = AnthropicModelGateway.prototype as unknown as Patchable;
  if (proto[INSTALLED] === true) return;
  const streamOnce = methodOf(proto, 'streamOnce');
  const completeOnce = methodOf(proto, 'completeOnce');
  proto['streamOnce'] = async function* retryingStreamOnce(
    this: unknown,
    ...args: unknown[]
  ): AsyncGenerator<ModelStreamEvent> {
    const started = Date.now();
    let yielded = false;
    try {
      for await (const event of streamOnce.apply(this, args) as AsyncIterable<ModelStreamEvent>) {
        yielded = true;
        yield event;
      }
      return;
    } catch (error) {
      const options = args[1] as { signal?: AbortSignal } | undefined;
      if (yielded || !isFormatFailure(error) || aborted(options?.signal)) throw error;
      note('stream', started);
    }
    yield* streamOnce.apply(this, args) as AsyncIterable<ModelStreamEvent>;
  };
  proto['completeOnce'] = async function retryingCompleteOnce(
    this: unknown,
    ...args: unknown[]
  ): Promise<unknown> {
    const started = Date.now();
    try {
      return await completeOnce.apply(this, args);
    } catch (error) {
      if (!isFormatFailure(error) || aborted(args[1])) throw error;
      note('complete', started);
    }
    return completeOnce.apply(this, args);
  };
  proto[INSTALLED] = true;
}
