import { PlatformModelGateway } from '../model-clients';
import type { ModelStreamEvent } from '@business-ai/core';

/**
 * Один повтор шага модели при «неверном формате» ответа (бой 16.12, ход site-export, ~26 вызовов
 * записи: после 89 с ожидания пришёл 200 с телом не по схеме, `kind=format`, `retryable=false`,
 * и ход умер). Платформа такой сбой не повторяет, а править её нельзя, поэтому метод одной
 * попытки шлюза (`streamOnce` / `completeOnce` на прототипе `PlatformModelGateway`) повторяется
 * здесь ОДИН раз и только пока от шага ничего не отдано потребителю: поток, уже выдавший
 * события, не повторяется (иначе задвоились бы куски текста и вызовов). Второй сбой идёт дальше
 * как есть: частичный файл и честный текст отдаёт `model-failure-salvage.ts`. В журнал - только
 * коды и числа.
 */

/** Событие журнала: шаг модели повторён после сбоя формата. */
export const MODEL_FORMAT_RETRY_EVENT = 'model_format_retry';

/** Событие журнала: у шлюза платформы нет ожидаемых методов, повтор не поставлен. */
export const MODEL_FORMAT_RETRY_UNAVAILABLE_EVENT = 'model_format_retry_unavailable';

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

let unavailableLogged = false;

/** Один раз сообщить, что платформа изменилась и обёртка не ставится. */
function noteUnavailable(reason: string): void {
  if (unavailableLogged) return;
  unavailableLogged = true;
  try {
    log?.(MODEL_FORMAT_RETRY_UNAVAILABLE_EVENT, { reason });
  } catch {
    // Журнал вторичен.
  }
}

/**
 * Поставить повтор (один раз за процесс) и журнал. Если прототип шлюза или нужные методы
 * не найдены (платформа обновилась), обёртка не ставится, работа идёт как раньше.
 * @param target прототип шлюза; по умолчанию прототип PlatformModelGateway (для тестов).
 */
export function installModelFormatRetry(logger?: DiagLog, target?: object): void {
  log = logger;
  const proto = (target ?? PlatformModelGateway?.prototype) as Patchable | undefined;
  if (proto === undefined || proto === null) return noteUnavailable('no_prototype');
  if (proto[INSTALLED] === true) return;
  const streamOnce = proto['streamOnce'];
  const completeOnce = proto['completeOnce'];
  if (typeof streamOnce !== 'function' || typeof completeOnce !== 'function') {
    return noteUnavailable('method_missing');
  }
  const streamFn = streamOnce as AnyMethod;
  const completeFn = completeOnce as AnyMethod;
  proto['streamOnce'] = function retryingStreamOnce(this: unknown, ...args: unknown[]): unknown {
    const first = streamFn.apply(this, args);
    // Сигнатура другая (не поток событий): отдаём как есть.
    if (typeof (first as AsyncIterable<ModelStreamEvent>)?.[Symbol.asyncIterator] !== 'function') {
      noteUnavailable('stream_not_iterable');
      return first;
    }
    const again = (): unknown => streamFn.apply(this, args);
    return retryStream(first as AsyncIterable<ModelStreamEvent>, again, args);
  };
  proto['completeOnce'] = async function retryingCompleteOnce(
    this: unknown,
    ...args: unknown[]
  ): Promise<unknown> {
    const started = Date.now();
    try {
      return await completeFn.apply(this, args);
    } catch (error) {
      if (!isFormatFailure(error) || aborted(args[1])) throw error;
      note('complete', started);
    }
    return completeFn.apply(this, args);
  };
  proto[INSTALLED] = true;
}

/** Повтор потока: не больше одного и только если потребителю ещё ничего не отдано. */
async function* retryStream(
  first: AsyncIterable<ModelStreamEvent>,
  again: () => unknown,
  args: unknown[],
): AsyncGenerator<ModelStreamEvent> {
  const started = Date.now();
  let yielded = false;
  try {
    for await (const event of first) {
      yielded = true;
      yield event;
    }
    return;
  } catch (error) {
    const options = args[1] as { signal?: AbortSignal } | undefined;
    if (yielded || !isFormatFailure(error) || aborted(options?.signal)) throw error;
    note('stream', started);
  }
  yield* again() as AsyncIterable<ModelStreamEvent>;
}

/** Сброс состояния для тестов. */
export function resetModelFormatRetryForTests(): void {
  unavailableLogged = false;
  log = undefined;
}
