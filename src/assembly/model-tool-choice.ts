import { PlatformModelGateway } from '../model-clients';
import type { ModelStreamEvent } from '@business-ai/core';
import { SHEET_MODE_TOOLS } from '../price-sheet-mode';
import { currentTurnFiles } from '../turn-file-buffer';

/**
 * Обязательный вызов инструмента в узком режиме прайса (231-7, живой прогон: на повторную просьбу
 * модель отвечала по памяти, без инструмента, и теряла строку; подсказка в промпте не помогала,
 * `tool_choice any` дал 24 вызова из 24). Ставится только на ПЕРВЫЙ запрос хода: ход помечен в
 * хранилище хода (`requireTool`), а тело запроса - узкого агента и кончается репликой, не
 * результатом инструмента. Вспомогательные вызовы модели и другие агенты под это не подходят.
 */

/** Событие журнала: шлюз отклонил tool_choice, запрос повторён без него. */
export const TOOL_CHOICE_RETRY_EVENT = 'model_tool_choice_retry';
/** Событие журнала: у шлюза платформы нет ожидаемых методов, обёртка не поставлена. */
export const TOOL_CHOICE_UNAVAILABLE_EVENT = 'model_tool_choice_unavailable';

type ChoiceLog = (event: string, fields?: Record<string, string | number>) => void;
type Patchable = Record<string | symbol, unknown>;
type AnyMethod = (this: unknown, ...args: unknown[]) => unknown;

interface WireBody {
  tools?: Array<{ name: string }>;
  messages?: Array<{ role: string; content: Array<{ type: string }> }>;
  tool_choice?: { type: 'any' };
}

const INSTALLED = Symbol.for('pragmatika.modelToolChoice.installed');
const MAIN_TOOL = 'updatePriceSheet';
const CLIENT_ERRORS = 400;
const SERVER_ERRORS = 500;
/** Эти статусы повторяет сама платформа: tool_choice тут ни при чём. */
const TRANSIENT: ReadonlySet<number> = new Set([408, 429]);

/** Запросы, которым поставлен tool_choice, и те, которым после отказа его больше не ставят. */
const forced = new WeakSet<object>();
const refused = new WeakSet<object>();
let log: ChoiceLog | undefined;

function note(event: string, fields: Record<string, string | number>): void {
  try {
    log?.(event, fields);
  } catch {
    // Журнал вторичен.
  }
}

/** Первый запрос узкого хода: инструменты только узкие, последнее сообщение - реплика. */
function isFirstStep({ tools = [], messages = [] }: WireBody): boolean {
  const last = messages.at(-1);
  return tools.some(({ name }) => name === MAIN_TOOL) &&
    tools.every(({ name }) => SHEET_MODE_TOOLS.includes(name)) &&
    last?.role === 'user' && !last.content.some(({ type }) => type === 'tool_result');
}

/** Отказ по запросу (4xx), после которого есть смысл повторить без tool_choice. */
function rejected(request: unknown, error: unknown): boolean {
  const { status } = (error ?? {}) as { status?: unknown };
  if (typeof request !== 'object' || request === null) return false;
  if (!forced.has(request) || refused.has(request) || typeof status !== 'number') return false;
  if (status < CLIENT_ERRORS || status >= SERVER_ERRORS || TRANSIENT.has(status)) return false;
  refused.add(request);
  note(TOOL_CHOICE_RETRY_EVENT, { status });
  return true;
}

/**
 * Поставить обёртки (один раз за процесс). Нет прототипа или метода (платформа обновилась) -
 * обёртка не ставится, работа идёт как раньше.
 * @param target прототип шлюза; по умолчанию прототип PlatformModelGateway (для тестов).
 */
export function installToolChoice(logger?: ChoiceLog, target?: object): void {
  log = logger;
  const proto = (target ?? PlatformModelGateway?.prototype) as Patchable | undefined;
  if (proto === undefined || proto === null) {
    return note(TOOL_CHOICE_UNAVAILABLE_EVENT, { reason: 'no_prototype' });
  }
  if (proto[INSTALLED] === true) return;
  const { buildBody, streamOnce, completeOnce } = proto;
  if (typeof buildBody !== 'function' || typeof streamOnce !== 'function' ||
    typeof completeOnce !== 'function') {
    return note(TOOL_CHOICE_UNAVAILABLE_EVENT, { reason: 'method_missing' });
  }
  const build = buildBody as AnyMethod;
  const streamed = streamOnce as AnyMethod;
  const completed = completeOnce as AnyMethod;
  proto['buildBody'] = function choosingBody(this: unknown, ...args: unknown[]): unknown {
    const body = build.apply(this, args) as WireBody;
    const [request] = args;
    if (currentTurnFiles()?.requireTool !== true || typeof request !== 'object' ||
      request === null || refused.has(request) || !isFirstStep(body)) {
      return body;
    }
    forced.add(request);
    return { ...body, tool_choice: { type: 'any' } };
  };
  proto['streamOnce'] = async function* choosingStream(
    this: unknown, ...args: unknown[]
  ): AsyncGenerator<ModelStreamEvent> {
    let yielded = false;
    try {
      for await (const event of streamed.apply(this, args) as AsyncIterable<ModelStreamEvent>) {
        yielded = true;
        yield event;
      }
      return;
    } catch (error) {
      if (yielded || !rejected(args[0], error)) throw error;
    }
    yield* streamed.apply(this, args) as AsyncIterable<ModelStreamEvent>;
  };
  proto['completeOnce'] = async function choosingComplete(
    this: unknown, ...args: unknown[]
  ): Promise<unknown> {
    try {
      return await completed.apply(this, args);
    } catch (error) {
      if (!rejected(args[0], error)) throw error;
    }
    return completed.apply(this, args);
  };
  proto[INSTALLED] = true;
}
