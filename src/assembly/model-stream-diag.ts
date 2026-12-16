import type { ModelRequest, ModelStreamEvent } from '@business-ai/core';

/**
 * Диагностика обрыва потока модели (бой 16.12: kind=format, ход молча умер). В журнал идут
 * только числа и коды: сколько токенов успело прийти, чем кончился поток, шёл ли вызов
 * инструмента и сколько знаков его аргументов успело накопиться. Тексты и аргументы не пишутся.
 */

/** Событие журнала: поток модели закончился исключением. */
export const MODEL_STREAM_FAILED_EVENT = 'model_stream_failed_diag';

type DiagLog = (event: string, fields?: Record<string, string | number>) => void;

let log: DiagLog | undefined;

/** Задать журнал (сборка агентов); `undefined` - диагностика молчит. */
export function setModelStreamDiagLog(next: DiagLog | undefined): void {
  log = next;
}

/** Размер последнего тела запроса по треду (байты JSON): растёт вместе с контекстом хода. */
const bodyBytesByThread = new Map<string, number>();
const MAX_TRACKED_THREADS = 1_000;

/** Запомнить размер тела запроса треда. */
export function noteBodyBytes(request: unknown, body: unknown): void {
  const { threadId } = (request ?? {}) as Partial<ModelRequest>;
  if (typeof threadId !== 'string') return;
  bodyBytesByThread.delete(threadId);
  bodyBytesByThread.set(threadId, JSON.stringify(body).length);
  if (bodyBytesByThread.size > MAX_TRACKED_THREADS) {
    const oldest = bodyBytesByThread.keys().next().value;
    if (oldest !== undefined) bodyBytesByThread.delete(oldest);
  }
}

/** Размер последнего тела запроса треда; нет - 0. */
export function bodyBytesOf(request: unknown): number {
  const { threadId } = (request ?? {}) as Partial<ModelRequest>;
  return typeof threadId === 'string' ? (bodyBytesByThread.get(threadId) ?? 0) : 0;
}

/** Наблюдатель одного запроса к модели. */
export interface StreamDiag {
  note(event: ModelStreamEvent): void;
  fail(error: unknown): void;
}

/** Начать наблюдение за потоком одного запроса. */
export function startStreamDiag(request: unknown): StreamDiag {
  const started = Date.now();
  const { maxTokens } = (request ?? {}) as Partial<ModelRequest>;
  let outputTokens = 0;
  let stopReason = 'none';
  let openTool = false;
  let argsChars = 0;
  let toolCalls = 0;
  let events = 0;
  return {
    note(event) {
      events += 1;
      if (event.type === 'usage') outputTokens = event.usage.outputTokens ?? outputTokens;
      else if (event.type === 'stop') stopReason = event.reason;
      else if (event.type === 'tool_call_start') {
        openTool = true;
        argsChars = 0;
      } else if (event.type === 'tool_call_args_delta') argsChars += event.delta.length;
      else if (event.type === 'tool_call_end') {
        openTool = false;
        toolCalls += 1;
      }
    },
    fail(error) {
      const kind = (error as { kind?: unknown } | null)?.kind;
      const retryable = (error as { retryable?: unknown } | null)?.retryable;
      try {
        log?.(MODEL_STREAM_FAILED_EVENT, {
          kind: typeof kind === 'string' ? kind : 'unknown',
          retryable: retryable === true ? 1 : 0,
          outputTokens,
          stopReason,
          toolCallOpen: openTool ? 1 : 0,
          openToolArgsChars: openTool ? argsChars : 0,
          toolCalls,
          events,
          elapsedMs: Date.now() - started,
          requestBodyBytes: bodyBytesOf(request),
          ...(maxTokens === undefined ? {} : { requestMaxTokens: maxTokens }),
        });
      } catch {
        // Журнал вторичен.
      }
    },
  };
}
