import { estimateCallCostUsd, type ModelPriceTable } from '@business-ai/core';
import { PlatformModelGateway } from '../model-clients';

/**
 * Учёт расхода модели за шлюзом OpenRouter (10.12.2026).
 *
 * С 07.12 алиас `agent-main` шлюза идёт в OpenRouter, и LiteLLM переводит его ответы в формат
 * `/v1/messages` иначе, чем прежний поставщик:
 * - в потоке `message_start` несёт `input_tokens: 0`, настоящие входные токены (и кэш) приходят
 *   только в последнем `message_delta`, а разбор потока платформы берёт оттуда лишь выход. Итог:
 *   входные токены каждого вызова - 0, оценка стоимости считает один выход;
 * - у обычного (не потокового) ответа нет заголовка `x-litellm-response-cost`, а стоимость такого
 *   ответа платформа берёт только из него. Итог: сотни служебных вызовов в сутки без стоимости.
 *
 * Платформу менять нельзя (решение владельца 10.12: правка только в проекте), поэтому ответ шлюза
 * поправляется до разбора платформой, в `fetchFn` её клиента модели:
 * - в поток перед таким `message_delta` вставляется `message_start` с входными токенами из него:
 *   платформа и телеметрия берут последнее значение счётчика, так что 0 заменяется настоящим;
 * - обычному ответу без заголовка стоимости заголовок ставится по его `usage` и таблице цен
 *   (`MODEL_PRICES_FILE`). Ответ с заголовком прокси не меняется.
 * Ответ, где входные токены пришли уже в `message_start` (прежний поставщик), не меняется. *
 * Цены алиаса - файл `src/model-prices.json` в образе app (`MODEL_PRICES_FILE=
 * /app/project/src/model-prices.json`): каталог OpenRouter (`/api/v1/models`) на 10.12.2026 для
 * `deepseek/deepseek-v4-pro` (с 10.12.2026 по решению владельца) - вход 0.49, выход 1.50,
 * чтение кэша 0.23 USD за 1 млн токенов.
 * Без файла платформа считала бы по встроенной цене прежней модели (выход в 20-30 раз дороже).
 */

/** Заголовок стоимости вызова, который платформа читает у обычного ответа. */
export const COST_HEADER = 'x-litellm-response-cost';

const SSE_CONTENT_TYPE = 'text/event-stream';
const JSON_CONTENT_TYPE = 'application/json';
/** Конец события SSE: пустая строка (любой из допустимых переводов строки). */
const SSE_EVENT_END = /\r\n\r\n|\n\n|\r\r/;

/** Метка на прототипе: обёртка методов уже стоит. */
const INSTALLED = Symbol.for('pragmatika.modelUsage.installed');
/** Метка на функции: `fetchFn` клиента уже обёрнут. */
const WRAPPED = Symbol.for('pragmatika.modelUsage.fetch');

/** Сеть клиента модели платформы (`FetchFn` адаптеров). */
export type ModelFetch = (input: string, init: RequestInit) => Promise<Response>;

/** Расход из `usage` ответа формата `/v1/messages`. */
interface WireUsage {
  readonly input: number;
  readonly output: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
}

function count(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function wireUsage(value: unknown): WireUsage | undefined {
  const usage = record(value);
  if (usage === undefined) return undefined;
  return {
    input: count(usage['input_tokens']),
    output: count(usage['output_tokens']),
    cacheRead: count(usage['cache_read_input_tokens']),
    cacheWrite: count(usage['cache_creation_input_tokens']),
  };
}

/** Все входные токены: свежие и кэш. */
function inputOf(usage: WireUsage): number {
  return usage.input + usage.cacheRead + usage.cacheWrite;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** Есть ли у ответа годная стоимость от прокси (та же проверка, что у платформы). */
function hasCostHeader(headers: Headers): boolean {
  const value = headers.get(COST_HEADER);
  if (value === null || value.trim() === '') return false;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0;
}

/** Алиас модели из тела запроса (`model`); тело не JSON - `undefined`. */
function modelOf(init: RequestInit): string | undefined {
  if (typeof init.body !== 'string') return undefined;
  const model = record(parseJson(init.body))?.['model'];
  return typeof model === 'string' ? model : undefined;
}

/** Копия заголовков ответа для нового тела: длина и сжатие у него свои. */
function bodyHeaders(response: Response): Headers {
  const headers = new Headers(response.headers);
  headers.delete('content-length');
  headers.delete('content-encoding');
  return headers;
}

/**
 * Обычный ответ без заголовка стоимости: заголовок по `usage` тела и таблице цен. Алиаса нет в
 * таблице или нет `usage` - ответ прежний (стоимость остаётся «неизвестно», как у платформы).
 */
async function withCostHeader(
  response: Response,
  model: string | undefined,
  prices: ModelPriceTable,
): Promise<Response> {
  if (model === undefined || hasCostHeader(response.headers)) return response;
  const text = await response.text();
  const usage = wireUsage(record(parseJson(text))?.['usage']);
  const headers = bodyHeaders(response);
  const cost =
    usage === undefined
      ? undefined
      : estimateCallCostUsd(prices, model, {
          // У платформы входные токены включают кэш: полная цена - только за остаток.
          input: inputOf(usage),
          output: usage.output,
          cacheRead: usage.cacheRead,
          cacheWrite: usage.cacheWrite,
        });
  if (cost !== undefined) headers.set(COST_HEADER, String(cost));
  return new Response(text, { status: response.status, statusText: response.statusText, headers });
}

/** Данные (`data:`) одного события SSE как JSON-объект; иначе `undefined`. */
function eventData(block: string): Record<string, unknown> | undefined {
  const lines = block.split(/\r\n|\n|\r/).filter((line) => line.startsWith('data:'));
  if (lines.length === 0) return undefined;
  const text = lines.map((line) => line.slice('data:'.length).replace(/^ /, '')).join('\n');
  return record(parseJson(text));
}

/** Событие `message_start` с входными токенами (модель - из исходного `message_start`). */
function inputStartEvent(model: string, usage: WireUsage): string {
  const data = {
    type: 'message_start',
    message: {
      model,
      usage: {
        input_tokens: usage.input,
        cache_read_input_tokens: usage.cacheRead,
        cache_creation_input_tokens: usage.cacheWrite,
      },
    },
  };
  return `event: message_start\ndata: ${JSON.stringify(data)}\n\n`;
}

/**
 * Поправщик потока: события проходят побайтно как есть, перед `message_delta` с входными
 * токенами вставляется `message_start` с ними, если исходный `message_start` нёс 0.
 */
export class StreamInputFixer {
  private buffer = '';
  private model = '';
  private needsInput = false;

  /** Принять кусок текста потока, вернуть готовый к отдаче текст. */
  push(chunk: string): string {
    this.buffer += chunk;
    let out = '';
    for (;;) {
      const end = SSE_EVENT_END.exec(this.buffer);
      if (end === null) return out;
      const stop = end.index + end[0].length;
      const block = this.buffer.slice(0, stop);
      this.buffer = this.buffer.slice(stop);
      out += this.event(block) + block;
    }
  }

  /** Конец потока: хвост без пустой строки отдаётся как есть. */
  flush(): string {
    const rest = this.buffer;
    this.buffer = '';
    return rest;
  }

  /** Что вставить перед событием (обычно ничего). */
  private event(block: string): string {
    const data = eventData(block);
    if (data === undefined) return '';
    if (data['type'] === 'message_start') {
      const message = record(data['message']);
      const model = message?.['model'];
      this.model = typeof model === 'string' ? model : '';
      const usage = wireUsage(message?.['usage']);
      this.needsInput = usage === undefined || inputOf(usage) === 0;
      return '';
    }
    if (data['type'] !== 'message_delta' || !this.needsInput) return '';
    const usage = wireUsage(data['usage']);
    if (usage === undefined || inputOf(usage) === 0) return '';
    this.needsInput = false;
    return inputStartEvent(this.model, usage);
  }
}

/** Поток ответа с поправкой входных токенов. */
function withStreamInput(response: Response): Response {
  if (response.body === null) return response;
  const fixer = new StreamInputFixer();
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  const body = response.body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        const text = fixer.push(decoder.decode(chunk, { stream: true }));
        if (text !== '') controller.enqueue(encoder.encode(text));
      },
      flush(controller) {
        const text = fixer.push(decoder.decode()) + fixer.flush();
        if (text !== '') controller.enqueue(encoder.encode(text));
      },
    }),
  );
  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers: bodyHeaders(response),
  });
}

/** Сеть клиента модели с поправкой учёта расхода (см. описание модуля). */
export function withUsageAccounting(inner: ModelFetch, prices: ModelPriceTable): ModelFetch {
  const wrapped: ModelFetch = async (input, init) => {
    const response = await inner(input, init);
    if (!response.ok || response.body === null) return response;
    const type = response.headers.get('content-type') ?? '';
    if (type.startsWith(SSE_CONTENT_TYPE)) return withStreamInput(response);
    if (type.startsWith(JSON_CONTENT_TYPE)) return withCostHeader(response, modelOf(init), prices);
    return response;
  };
  Object.defineProperty(wrapped, WRAPPED, { value: true });
  return wrapped;
}

type AnyMethod = (this: unknown, ...args: unknown[]) => unknown;
type Patchable = Record<string | symbol, unknown>;

/** Метод прототипа; пропал после обновления платформы - сборка падает, а не молчит. */
function methodOf(proto: Patchable, name: string): AnyMethod {
  const method = proto[name];
  if (typeof method !== 'function') {
    throw new Error(`Учёт расхода модели: в платформе нет метода ${name}.`);
  }
  return method as AnyMethod;
}

/** Таблица цен, которой считается стоимость обычных ответов. */
let priceTable: ModelPriceTable = {};

/**
 * Обернуть `fetchFn` клиента (один раз на объект). Поле `fetchFn` проверяет тест: при его
 * переименовании в платформе сборка падает.
 */
function ensureWrapped(gateway: unknown): void {
  const target = gateway as { fetchFn?: unknown };
  const current = target.fetchFn;
  if (typeof current !== 'function') {
    throw new Error('Учёт расхода модели: у клиента модели платформы нет поля fetchFn.');
  }
  if ((current as unknown as Patchable)[WRAPPED] === true) return;
  target.fetchFn = withUsageAccounting(current as ModelFetch, priceTable);
}

/**
 * Поставить поправку учёта клиенту модели платформы (основной маршрут и маршрут страниц).
 * Повторный вызов только обновляет таблицу цен.
 */
export function installModelUsageAccounting(prices: ModelPriceTable): void {
  priceTable = prices;
  const proto = PlatformModelGateway.prototype as unknown as Patchable;
  if (proto[INSTALLED] === true) return;
  const complete = methodOf(proto, 'complete');
  const stream = methodOf(proto, 'stream');
  proto['complete'] = function accountedComplete(this: unknown, ...args: unknown[]): unknown {
    ensureWrapped(this);
    return complete.apply(this, args);
  };
  proto['stream'] = function accountedStream(this: unknown, ...args: unknown[]): unknown {
    ensureWrapped(this);
    return stream.apply(this, args);
  };
  proto[INSTALLED] = true;
}
