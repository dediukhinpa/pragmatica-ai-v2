import { readFileSync } from 'node:fs';

import { z } from 'zod';

import type { FetchFn } from '@business-ai/adapters';

/*
 * Вызовы модели сводки в замере (`--model`): учёт токенов и цены по ответам шлюза и загрузка
 * тарифа. Шлюз и маршрут - как у приложения на бою (см. app-digester.ts); здесь только счёт.
 */

/** Один вызов модели, как его видит транспорт шлюза. */
export interface MeteredCall {
  inputTokens: number;
  outputTokens: number;
  /** Причина остановки из ответа (max_tokens - обрыв по пределу ответа). */
  stopReason?: string;
  /** Стоимость, сообщённая прокси (`x-litellm-response-cost`), USD. */
  proxyCostUsd?: number;
  status: number;
}

/** Заголовок стоимости вызова у прокси шлюза. */
const PROXY_COST_HEADER = 'x-litellm-response-cost';
const usageSchema = z
  .object({
    usage: z
      .object({
        input_tokens: z.number().optional(),
        output_tokens: z.number().optional(),
      })
      .optional(),
    stop_reason: z.string().nullable().optional(),
  })
  .passthrough();

/**
 * Счётчик расхода: обёртка над fetch шлюза. Тело ответа читается из копии (ответ уходит
 * шлюзу нетронутым); в счётчик попадают только числа и причина остановки, без текстов.
 */
export class UsageMeter {
  readonly calls: MeteredCall[] = [];

  constructor(private readonly inner: FetchFn = (input, init) => fetch(input, init)) {}

  readonly fetch: FetchFn = async (input, init) => {
    const response = await this.inner(input, init);
    const type = response.headers.get('content-type') ?? '';
    if (!type.includes('application/json')) return response;
    try {
      const parsed = usageSchema.safeParse(await response.clone().json());
      if (parsed.success && parsed.data.usage !== undefined) {
        const cost = Number.parseFloat(response.headers.get(PROXY_COST_HEADER) ?? '');
        const stop = parsed.data.stop_reason;
        this.calls.push({
          inputTokens: parsed.data.usage.input_tokens ?? 0,
          outputTokens: parsed.data.usage.output_tokens ?? 0,
          ...(stop === null || stop === undefined ? {} : { stopReason: stop }),
          ...(Number.isFinite(cost) ? { proxyCostUsd: cost } : {}),
          status: response.status,
        });
      }
    } catch {
      // Не JSON - не вызов модели: считать нечего.
    }
    return response;
  };

  /** Вызовы, сделанные после отметки `from` (номер в списке). */
  since(from: number): MeteredCall[] {
    return this.calls.slice(from);
  }
}

/** Тариф модели, USD за миллион токенов. */
export interface ModelTariff {
  model: string;
  inputPerMillion: number;
  outputPerMillion: number;
}

const TOKENS_PER_MILLION = 1_000_000;
const tariffFileSchema = z.object({
  note: z.string().optional(),
  source: z.string().optional(),
  checkedAt: z.string().optional(),
  currency: z.literal('USD'),
  models: z.record(
    z.string(),
    z.object({
      inputPerMillion: z.number().nonnegative(),
      outputPerMillion: z.number().nonnegative(),
    }),
  ),
  /** Модель, по которой считается замер (что стоит за алиасами шлюза). */
  default: z.string().optional(),
});

/** Тариф из файла (формат eval/tariffs.example.json); `model` - иначе `default` файла. */
export function loadTariff(path: string, model?: string): ModelTariff {
  const file = tariffFileSchema.parse(JSON.parse(readFileSync(path, 'utf8')));
  const name = model ?? file.default;
  if (name === undefined) throw new Error('Тариф: не указана модель (--tariff-model или default)');
  const prices = file.models[name];
  if (prices === undefined) throw new Error(`Тариф: модели ${name} нет в файле`);
  return { model: name, ...prices };
}

/** Стоимость по тарифу, USD. */
export function costOf(tariff: ModelTariff, inputTokens: number, outputTokens: number): number {
  return (
    (inputTokens * tariff.inputPerMillion + outputTokens * tariff.outputPerMillion) /
    TOKENS_PER_MILLION
  );
}
