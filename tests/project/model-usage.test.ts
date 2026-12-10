import { beforeAll, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  estimateCallCostUsd,
  modelPricesFileSchema,
  type ModelPriceTable,
  type ModelStreamEvent,
} from '@business-ai/core';
import { PlatformModelGateway } from '../../src/model-clients';
import {
  COST_HEADER,
  StreamInputFixer,
  installModelUsageAccounting,
} from '../../src/assembly/model-usage';

const PRICES_PATH = join(import.meta.dir, '..', '..', 'src', 'model-prices.json');
const PRICES: ModelPriceTable = modelPricesFileSchema.parse(
  JSON.parse(readFileSync(PRICES_PATH, 'utf8')),
).models;
const ALIAS = 'agent-main';

beforeAll(() => installModelUsageAccounting(PRICES));

/** Событие SSE. */
function sse(type: string, data: Record<string, unknown>): string {
  return `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
}

/** Поток в виде, в каком LiteLLM отдаёт ответ OpenRouter: вход только в message_delta. */
const ROUTED_STREAM = [
  sse('message_start', { message: { model: ALIAS, usage: { input_tokens: 0, output_tokens: 0 } } }),
  sse('content_block_start', { index: 0, content_block: { type: 'text', text: '' } }),
  sse('content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'ответ' } }),
  sse('content_block_stop', { index: 0 }),
  sse('message_delta', {
    delta: { stop_reason: 'end_turn' },
    usage: { input_tokens: 1000, output_tokens: 40, cache_read_input_tokens: 200 },
  }),
  sse('message_stop', {}),
];

/** Прогнать текст потока через поправщик кусками заданной длины. */
function fixInChunks(text: string, size: number): string {
  const fixer = new StreamInputFixer();
  let out = '';
  for (let i = 0; i < text.length; i += size) out += fixer.push(text.slice(i, i + size));
  return out + fixer.flush();
}

describe('поправка входных токенов потока', () => {
  test('перед message_delta вставляется message_start с входом, прочее - побайтно', () => {
    const text = ROUTED_STREAM.join('');
    const out = fixInChunks(text, text.length);
    const inserted = sse('message_start', {
      message: {
        model: ALIAS,
        usage: { input_tokens: 1000, cache_read_input_tokens: 200, cache_creation_input_tokens: 0 },
      },
    });
    const expected = [...ROUTED_STREAM];
    expected.splice(4, 0, inserted);
    expect(out).toBe(expected.join(''));
  });

  test('куски любого размера дают тот же результат', () => {
    const text = ROUTED_STREAM.join('');
    const whole = fixInChunks(text, text.length);
    for (const size of [1, 3, 7, 64]) expect(fixInChunks(text, size)).toBe(whole);
  });

  test('вход уже в message_start (прежний поставщик) - поток не меняется', () => {
    const text = [
      sse('message_start', { message: { model: ALIAS, usage: { input_tokens: 500 } } }),
      sse('message_delta', { usage: { input_tokens: 500, output_tokens: 3 } }),
      sse('message_stop', {}),
    ].join('');
    expect(fixInChunks(text, 5)).toBe(text);
  });

  test('message_delta без входа - вставки нет', () => {
    const text = [
      sse('message_start', { message: { model: ALIAS, usage: { input_tokens: 0 } } }),
      sse('message_delta', { usage: { output_tokens: 3 } }),
    ].join('');
    expect(fixInChunks(text, 4)).toBe(text);
  });

  test('переводы строк CRLF', () => {
    const text = ROUTED_STREAM.join('').replaceAll('\n', '\r\n');
    expect(fixInChunks(text, 9)).toContain('"input_tokens":1000,"cache_read_input_tokens":200');
  });
});

/** Шлюз платформы с подменённой сетью. */
function gatewayWith(respond: () => Response): PlatformModelGateway {
  return new PlatformModelGateway({
    baseUrl: 'http://gateway.test',
    apiKey: 'test',
    defaultMaxTokens: 1000,
    fetchFn: (async () => respond()) as unknown as typeof fetch,
  });
}

const request = {
  model: ALIAS,
  threadId: 'bot/usage',
  messages: [{ role: 'user' as const, content: 'привет' }],
};

describe('шлюз платформы с поправкой учёта', () => {
  test('поток: итоговый расход - настоящие входные токены, а не 0', async () => {
    const gateway = gatewayWith(
      () =>
        new Response(ROUTED_STREAM.join(''), {
          headers: { 'content-type': 'text/event-stream' },
        }),
    );
    const usage: Record<string, number> = {};
    const events: ModelStreamEvent[] = [];
    for await (const event of gateway.stream(request)) {
      events.push(event);
      if (event.type === 'usage') Object.assign(usage, event.usage);
    }
    // Как у телеметрии платформы: последнее значение счётчика побеждает.
    expect(usage).toEqual({ inputTokens: 1200, outputTokens: 40, cacheReadInputTokens: 200,
      cacheCreationInputTokens: 0 });
    expect(events.some((event) => event.type === 'text_delta')).toBe(true);
    expect(events.at(-1)?.type).toBe('stop');
  });

  test('обычный ответ без заголовка стоимости: стоимость по usage и таблице цен', async () => {
    const body = {
      model: ALIAS,
      content: [{ type: 'text', text: 'ок' }],
      stop_reason: 'end_turn',
      usage: { input_tokens: 100_000, output_tokens: 10_000, cache_read_input_tokens: 50_000 },
    };
    const response = await gatewayWith(() => Response.json(body)).complete(request);
    const expected = estimateCallCostUsd(PRICES, ALIAS, {
      input: 150_000,
      output: 10_000,
      cacheRead: 50_000,
      cacheWrite: 0,
    });
    expect(expected).toBeGreaterThan(0);
    expect(response.costUsd).toBe(expected as number);
  });

  test('заголовок стоимости от прокси остаётся как есть', async () => {
    const body = { model: ALIAS, content: [], stop_reason: 'end_turn', usage: { input_tokens: 1 } };
    const response = await gatewayWith(() =>
      Response.json(body, { headers: { [COST_HEADER]: '0.5' } }),
    ).complete(request);
    expect(response.costUsd).toBe(0.5);
  });

  test('повторная установка не оборачивает методы второй раз', () => {
    const before = PlatformModelGateway.prototype.complete;
    installModelUsageAccounting(PRICES);
    expect(PlatformModelGateway.prototype.complete).toBe(before);
  });
});

describe('таблица цен', () => {
  test('у алиаса шлюза есть цены входа, выхода и кэша', () => {
    expect(PRICES[ALIAS]).toEqual({
      inputPerMillion: 0.12,
      outputPerMillion: 0.48,
      cacheReadPerMillion: 0.0024,
    });
  });
});
