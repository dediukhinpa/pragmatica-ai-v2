import { createHash } from 'node:crypto';

import { z } from 'zod';

import type { OrderCalcDeps } from '../../src/agents/order-calc/deps';
import { answerLoop, checkModelAnswer } from '../../src/kit/domain/model-answer';
import type { PriceItem } from '../../src/kit/domain/models';
import {
  productQueryWithoutPackaging,
  splitProductParts,
} from '../../src/kit/domain/product-search';
import type { ShortlistCompareFacts } from '../../src/kit/domain/shortlist-compare';
import type { SupplierCard } from '../../src/kit/domain/supplier-card';

/*
 * Признаки ответов модели для воспроизведения (patch-142, п.1): только коды и числа по сырому
 * телу ответа шлюза, обезличенная форма ответа для контрактных тестов и вход вызовов, собранный
 * так же, как в ходе. Без сети и базы: проверяется тестом.
 */

/** Вызовы, которые воспроизводятся. */
export type CallName = 'relevance' | 'compare' | 'rating' | 'enrich' | 'digest';

/** Строк прайса на часть позиции и названий на поставщика - как в приложении. */
const PRICE_ROWS_PER_ITEM = 100;
const NAMES_PER_SUPPLIER = 3;
/** Кандидатов сравнения (как в живом ходе: total=13) и мест шорт-листа. */
const COMPARE_CANDIDATES = 13;
const SHORTLIST_LIMIT = 10;
const OFFER_MAX_CHARS = 80;
/** Окно и шаг для доли повторяющихся кусков текста. */
const WINDOW_CHARS = 64;
const WINDOW_STEP = 32;
/** Строки короче не считаются при доле повторов строк. */
const LINE_MIN_CHARS = 8;
const SHARE_DIGITS = 3;
/** Знаков хэша в id строки прайса. */
const ROW_ID_CHARS = 12;
/** Цифр подряд, с которых число в форме ответа заменяется нулями (ИНН, телефоны). */
const LONG_NUMBER_DIGITS = 6;
const TOKENS_PER_MILLION = 1_000_000;
/** Тариф модели шлюза с 07.12, USD за 1M токенов (вход / выход). */
const TARIFF = { input: 0.05, output: 0.48 };

/** Схемы ответов (как их читает приложение) - для пути ошибки и признака `ok`. */
export const CALL_SCHEMAS: Readonly<Record<CallName, z.ZodType<unknown>>> = {
  relevance: z.object({
    results: z.array(
      z.object({
        item: z.coerce.number().int().nonnegative(),
        grades: z.array(z.object({ key: z.string(), grade: z.string() })),
      }),
    ),
  }),
  compare: z.union([
    z.object({ picks: z.array(z.unknown()) }),
    z.object({ order: z.array(z.unknown()) }),
  ]),
  rating: z.object({ score: z.number(), rationale: z.string() }),
  enrich: z.record(z.string(), z.unknown()),
  digest: z.object({ items: z.array(z.unknown()) }),
};

/** Признаки одного ответа шлюза (без текста). */
export interface AnswerSignals {
  call: CallName;
  run: number;
  seq: number;
  route: 'main' | 'webpage';
  status: number;
  ms: number;
  maxTokens: number | null;
  ok: boolean;
  /** `ok` или код отказа `checkModelAnswer`. */
  code: string;
  stopReason: string;
  inputTokens: number;
  outputTokens: number;
  textChars: number;
  thinkingBlocks: number;
  thinkingChars: number;
  loopChars: number | null;
  dupLineShare: number;
  windowRepeatShare: number;
  zodPath: string | null;
  costUsd: number;
}

/** Доля строк, повторяющих более раннюю строку ответа. */
export function duplicateLineShare(text: string): number {
  const lines = text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length >= LINE_MIN_CHARS);
  if (lines.length === 0) return 0;
  const seen = new Set<string>();
  let repeated = 0;
  for (const line of lines) {
    if (seen.has(line)) repeated += 1;
    seen.add(line);
  }
  return repeated / lines.length;
}

/** Доля окон по 64 знака (шаг 32), уже встречавшихся в тексте раньше. */
export function windowRepeatShare(text: string): number {
  const seen = new Set<string>();
  let total = 0;
  let repeated = 0;
  for (let at = 0; at + WINDOW_CHARS <= text.length; at += WINDOW_STEP) {
    const window = text.slice(at, at + WINDOW_CHARS);
    total += 1;
    if (seen.has(window)) repeated += 1;
    seen.add(window);
  }
  return total === 0 ? 0 : repeated / total;
}

const blockSchema = z.object({ type: z.string(), text: z.string().optional() }).passthrough();
const bodySchema = z
  .object({
    content: z.array(blockSchema).optional(),
    stop_reason: z.string().nullable().optional(),
    usage: z
      .object({ input_tokens: z.number().optional(), output_tokens: z.number().optional() })
      .optional(),
  })
  .passthrough();

/** Разобранное тело ответа шлюза: текст и блоки рассуждения. */
interface GatewayBody {
  text: string;
  thinkingBlocks: number;
  thinkingChars: number;
  stopReason: string;
  inputTokens: number;
  outputTokens: number;
}

function gatewayBody(bodyText: string): GatewayBody {
  let parsed: z.infer<typeof bodySchema> = {};
  try {
    const result = bodySchema.safeParse(JSON.parse(bodyText));
    if (result.success) parsed = result.data;
  } catch {
    // Не JSON: признаки останутся пустыми, статус покажет причину.
  }
  const blocks = parsed.content ?? [];
  const thinking = blocks.filter((block) => block.type.includes('thinking'));
  return {
    text: blocks.flatMap((block) => (block.type === 'text' ? [block.text ?? ''] : [])).join(''),
    thinkingBlocks: thinking.length,
    thinkingChars: thinking.reduce((sum, block) => sum + JSON.stringify(block).length, 0),
    stopReason: parsed.stop_reason ?? 'unknown',
    inputTokens: parsed.usage?.input_tokens ?? 0,
    outputTokens: parsed.usage?.output_tokens ?? 0,
  };
}

/** Признаки ответа по сырому телу шлюза. */
export function signalsOf(
  call: CallName,
  bodyText: string,
  meta: Pick<AnswerSignals, 'run' | 'seq' | 'route' | 'status' | 'ms' | 'maxTokens'> & {
    proxyCostUsd?: number | undefined;
  },
): AnswerSignals {
  const body = gatewayBody(bodyText);
  const loop = answerLoop(body.text, body.stopReason);
  const checked = checkModelAnswer(body.text, body.stopReason, CALL_SCHEMAS[call]);
  const tariffCost =
    (body.inputTokens * TARIFF.input + body.outputTokens * TARIFF.output) / TOKENS_PER_MILLION;
  const { proxyCostUsd, ...rest } = meta;
  return {
    ...rest,
    call,
    ok: checked.ok,
    code: checked.ok ? 'ok' : checked.failure.code,
    stopReason: body.stopReason,
    inputTokens: body.inputTokens,
    outputTokens: body.outputTokens,
    textChars: body.text.length,
    thinkingBlocks: body.thinkingBlocks,
    thinkingChars: body.thinkingChars,
    loopChars: loop?.chars ?? null,
    dupLineShare: Number(duplicateLineShare(body.text).toFixed(SHARE_DIGITS)),
    windowRepeatShare: Number(windowRepeatShare(body.text).toFixed(SHARE_DIGITS)),
    zodPath: checked.ok ? null : (checked.failure.path ?? null),
    costUsd: proxyCostUsd ?? tariffCost,
  };
}

/** Значения JSON, которые в форме ответа остаются как есть: ключи строк, коды, оценки. */
const KEPT_VALUE = /^(?:[pc]\d+|exact|analog|wrong)$/;
/** Имя поля JSON (после него `:`): латиница и подчёркивание. */
const FIELD_NAME = /^[a-zA-Z_]+$/;
const FIELD_COLON = /^\s*:/;
const STRING_LITERAL = /"(?:[^"\\]|\\.)*"/g;
const LETTERS = /\p{L}/gu;
const LONG_NUMBER = new RegExp(`\\d{${LONG_NUMBER_DIGITS},}`, 'g');

/** Обезличить кусок текста: буквы - `x`, длинные числа - нули; длина и разметка те же. */
function maskText(text: string): string {
  return text.replace(LETTERS, 'x').replace(LONG_NUMBER, (digits) => '0'.repeat(digits.length));
}

/** Обезличенная форма ответа (строка `shapes.jsonl`). */
export interface AnswerShape {
  stopReason: string;
  outputTokens: number;
  maxTokens: number | null;
  code: string;
  text: string;
}

/**
 * Обезличенная форма ответа для контрактных тестов: разметка, ключи (`p12`, `c3`), оценки и
 * имена полей остаются, прочие строки и текст вокруг JSON - буквы `x` той же длины, длинные числа
 * - нули. Названий товаров, поставщиков и ИНН в форме нет, а цикл, обрыв, обёртка и текст вокруг
 * видны так же, как у модели.
 */
export function anonymizeAnswer(
  signals: AnswerSignals,
  bodyText: string,
): AnswerShape {
  const { text } = gatewayBody(bodyText);
  let masked = '';
  let last = 0;
  for (const match of text.matchAll(STRING_LITERAL)) {
    const at = match.index ?? 0;
    masked += maskText(text.slice(last, at));
    const inner = match[0].slice(1, -1);
    last = at + match[0].length;
    const isField = FIELD_NAME.test(inner) && FIELD_COLON.test(text.slice(last));
    masked += KEPT_VALUE.test(inner) || isField ? match[0] : `"${maskText(inner)}"`;
  }
  masked += maskText(text.slice(last));
  return {
    stopReason: signals.stopReason,
    outputTokens: signals.outputTokens,
    maxTokens: signals.maxTokens,
    code: signals.code,
    text: masked,
  };
}

/** id строки прайса: хэш поставщика, названия и артикула (названий в выводе нет). */
export function priceRowId(row: Pick<PriceItem, 'supplierId' | 'productName' | 'sku'>): string {
  return createHash('sha256')
    .update(`${row.supplierId}\u0000${row.productName}\u0000${row.sku ?? ''}`)
    .digest('hex')
    .slice(0, ROW_ID_CHARS);
}

/** Ожидаемый исход строки по словам: кружки остаются, визитки и ленты отсеиваются. */
export function expectedClass(
  name: string,
  keepWords: readonly string[],
  dropWords: readonly string[],
): 'keep' | 'drop' | 'unknown' {
  const text = name.toLowerCase();
  if (dropWords.some((word) => word !== '' && text.includes(word))) return 'drop';
  if (keepWords.some((word) => word !== '' && text.includes(word))) return 'keep';
  return 'unknown';
}

/** Строки прайсов по позиции - как первый шаг поиска приложения (только чтение). */
export async function priceRows(deps: OrderCalcDeps, position: string): Promise<PriceItem[]> {
  const seen = new Set<string>();
  const rows: PriceItem[] = [];
  for (const part of splitProductParts(productQueryWithoutPackaging(position))) {
    for (const row of await deps.prices.searchRankedProducts(part, PRICE_ROWS_PER_ITEM)) {
      const key = priceRowId(row);
      if (seen.has(key)) continue;
      seen.add(key);
      rows.push(row);
    }
  }
  return rows;
}

/** Названия, которые уходят на проверку: до трёх разных от поставщика (как в приложении). */
export function namesToCheck(rows: readonly PriceItem[]): string[] {
  const names: string[] = [];
  const known = new Set<string>();
  const taken = new Map<string, number>();
  for (const row of rows) {
    const name = row.productName.replace(/\s+/g, ' ').trim();
    const key = name.toLowerCase();
    const count = taken.get(row.supplierId) ?? 0;
    if (known.has(key) || count >= NAMES_PER_SUPPLIER) continue;
    taken.set(row.supplierId, count + 1);
    known.add(key);
    names.push(name);
  }
  return names;
}

/** Адрес сайта со схемой. */
export function withScheme(site: string): string {
  return /^https?:\/\//i.test(site) ? site : `https://${site}`;
}

/** Домен сайта карточки или `undefined`. */
function siteHost(site: string | undefined): string | undefined {
  if (site === undefined) return undefined;
  try {
    return new URL(withScheme(site)).hostname;
  } catch {
    return undefined;
  }
}

/** Факты сравнения в том виде, в каком они были при сбое проверки цен (все цены `exact`). */
export function compareFacts(
  position: string,
  quantity: number,
  rows: readonly PriceItem[],
  cards: ReadonlyMap<string, SupplierCard>,
): ShortlistCompareFacts {
  const bySupplier = new Map<string, PriceItem>();
  for (const row of rows) if (!bySupplier.has(row.supplierId)) bySupplier.set(row.supplierId, row);
  const candidates = [...bySupplier.values()].slice(0, COMPARE_CANDIDATES).map((row, index) => {
    const site = siteHost(cards.get(row.supplierId)?.website);
    return {
      id: `c${index + 1}`,
      source: 'база' as const,
      pricedPositions: 1,
      exactPositions: 1,
      priceTier: 'base_exact' as const,
      ...(site === undefined ? {} : { site }),
      prices: [
        {
          position: 'p1',
          amount: row.price,
          currency: row.currency,
          offer: Array.from(row.productName).slice(0, OFFER_MAX_CHARS).join(''),
          exact: true,
          grade: 'exact' as const,
        },
      ],
      rating: null,
      hasContacts: false,
      hasCity: false,
      hasLeadTime: false,
    };
  });
  return {
    positions: [{ id: 'p1', name: position, quantity }],
    positionsTotal: 1,
    limit: SHORTLIST_LIMIT,
    candidates,
  };
}
