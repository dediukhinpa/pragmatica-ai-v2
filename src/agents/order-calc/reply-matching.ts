import { z } from 'zod';
import {
  SUPPLIER_REQUEST_ANALOGS_LINE,
  SUPPLIER_REQUEST_THREAD_LINE,
  renderSupplierRequest,
  supplierRequestSubject,
  templateValuesFromForm,
} from '../../kit/domain/supplier-request-template';
import type {
  SupplierReplyMatchCandidate,
  SupplierReplyMatchInput,
  SupplierReplyMatcher,
} from '../../kit/ports/supplier-reply-matcher';
import type { OrderCalcDeps } from './deps';
import type { RouteCandidate } from './reply-routing';
import { loadCompleteness, loadSent, sentAtFor } from './state';

/**
 * Сопоставление ответа поставщика с отправленными запросами по смыслу (решение владельца 08.12:
 * метки заявки в письме нет). Порядок привязки: заголовки `In-Reply-To`/`References` -> адрес
 * или домен отправителя и его открытые запросы -> этот модуль -> вопрос сотруднику. Модель
 * отвечает меткой запроса и уверенностью по схеме Zod; разбор терпимый (блок кода, текст вокруг,
 * число строкой), негодный или обрезанный ответ - один повтор. Неуверенно - не угадываем.
 * Свой минимальный слой: общий слой структурных ответов (patch-142) ещё не готов.
 */

/** Ниже этой уверенности ответ модели не привязывает письмо: решает сотрудник. */
export const MATCH_MIN_CONFIDENCE = 0.8;
/** Сколько запросов уходит модели за один вызов: длинный список размывает сравнение. */
export const MATCH_BATCH_SIZE = 6;
/**
 * Потолок вывода: основа и прибавка на кандидата. Модель шлюза (flash) склонна тратить вывод на
 * рассуждение и упираться в потолок, поэтому потолок с запасом и растёт с размером пачки.
 */
export const MATCH_BASE_MAX_TOKENS = 400;
export const MATCH_TOKENS_PER_CANDIDATE = 60;
/** Во сколько раз поднимается потолок при повторе после обрезанного ответа. */
export const MATCH_RETRY_TOKENS_FACTOR = 2;
/** Больше разных запросов-кандидатов - модель не зовём (дорого и ненадёжно), решает человек. */
export const MATCH_MAX_REQUESTS = 24;
/** Сколько знаков ответа поставщика уходит модели (цитата исходного письма обычно ниже). */
export const MATCH_REPLY_MAX_CHARS = 4000;
/** Предел ожидания одного вызова модели. */
const MATCH_TIMEOUT_MS = 30_000;
/** Длина даты `ГГГГ-ММ-ДД` в ISO-строке. */
const ISO_DATE_CHARS = 10;
/** Префикс метки кандидата для модели: номера заявок модели не нужны. */
const CANDIDATE_KEY_PREFIX = 'q';
/** Ответ модели «ни один не подходит». */
const NO_MATCH = 'none';

/** Уверенность: число 0..1; терпимо к числу строкой и десятичной запятой. */
const confidenceSchema = z.preprocess(
  (value) => (typeof value === 'string' ? Number(value.trim().replace(',', '.')) : value),
  z.number().min(0).max(1),
);

/** Схема ответа модели: метка запроса (или none) и уверенность. */
export const matchAnswerSchema = z.object({
  request: z.string().trim().min(1),
  confidence: confidenceSchema,
});
export type MatchAnswer = z.infer<typeof matchAnswerSchema>;

/** Блок кода markdown вокруг ответа. */
const CODE_FENCE = /```(?:json)?/gi;

/**
 * Терпимый разбор ответа модели: блок кода и текст вокруг отбрасываются, берётся первый
 * JSON-объект, метка - в нижнем регистре. Негодный ответ - null (вызывающий повторяет один раз).
 */
export function parseMatchAnswer(raw: string): MatchAnswer | null {
  const text = raw.replace(CODE_FENCE, '');
  const start = text.indexOf('{');
  if (start < 0) return null;
  // Первый объект целиком: до парной закрывающей скобки (строки без скобок в ответе ожидаются).
  let depth = 0;
  let end = -1;
  for (let index = start; index < text.length; index += 1) {
    if (text[index] === '{') depth += 1;
    if (text[index] === '}') depth -= 1;
    if (depth === 0) {
      end = index;
      break;
    }
  }
  if (end < 0) return null;
  let value: unknown;
  try {
    value = JSON.parse(text.slice(start, end + 1));
  } catch {
    return null;
  }
  const parsed = matchAnswerSchema.safeParse(value);
  if (!parsed.success) return null;
  return { ...parsed.data, request: parsed.data.request.toLowerCase() };
}

/**
 * Итог сопоставления: одна пара «заявка - поставщик» или «не уверены» (решает сотрудник). При
 * уверенно выбранной заявке с несколькими поставщиками-кандидатами `candidates` сужены до неё.
 */
export type ContentMatch =
  | { kind: 'assigned'; candidate: RouteCandidate }
  | { kind: 'uncertain'; candidates: RouteCandidate[] };

/** Ответ поставщика для сопоставления. */
export interface ReplyForMatch {
  subject: string;
  body: string;
  receivedAt: string;
}

/** Строки письма с параметрами заказа: без вводной и общих просьб (они у всех одинаковы). */
function detailsOf(text: string): string {
  const common = new Set([SUPPLIER_REQUEST_ANALOGS_LINE, SUPPLIER_REQUEST_THREAD_LINE]);
  return text
    .split('\n')
    .slice(1)
    .filter((line) => !common.has(line))
    .join('\n');
}

/** Что ушло поставщику по заявке: тема и строки письма по сохранённым параметрам заказа. */
async function sentLetterOf(
  deps: OrderCalcDeps,
  requestId: string,
  supplierIds: readonly string[],
  key: string,
): Promise<SupplierReplyMatchCandidate> {
  const completeness = await loadCompleteness(deps, requestId);
  const values =
    completeness === null
      ? {}
      : templateValuesFromForm(completeness.kind, completeness.values, completeness.deferred);
  const sent = await loadSent(deps, requestId);
  const times = supplierIds
    .map((id) => (sent === null ? undefined : sentAtFor(sent, id)))
    .filter((at): at is string => at !== undefined)
    .sort();
  return {
    key,
    subject: supplierRequestSubject(values),
    details: detailsOf(renderSupplierRequest({ values, known: new Set() }).text),
    sentOn: (times[0] ?? sent?.sentAt ?? '').slice(0, ISO_DATE_CHARS),
  };
}

/** Итог одной пачки: выбранная метка (уверенно), «никого» или сбой разбора/вызова. */
type BatchOutcome = { kind: 'picked'; key: string } | { kind: 'none' } | { kind: 'failed' };

/** Потолок вывода для пачки из `size` кандидатов. */
export function matchMaxTokens(size: number): number {
  return MATCH_BASE_MAX_TOKENS + MATCH_TOKENS_PER_CANDIDATE * size;
}

/**
 * Одна пачка: вызов, разбор, при негодном или обрезанном ответе - один повтор с поднятым
 * потолком. Ответ ниже порога уверенности или с чужой меткой - «никого».
 */
async function askBatch(
  matcher: SupplierReplyMatcher,
  input: SupplierReplyMatchInput,
  log: OrderCalcDeps['log'],
): Promise<BatchOutcome> {
  const keys = new Set(input.candidates.map((candidate) => candidate.key));
  let maxTokens = matchMaxTokens(input.candidates.length);
  // Ключ первой попытки: повтор идёт тем же тредом псевдонимизации (patch-145).
  let callKey: string | undefined;
  for (const retry of [false, true]) {
    let answer: MatchAnswer | null = null;
    let truncated = false;
    try {
      const response = await matcher.match(input, {
        signal: AbortSignal.timeout(MATCH_TIMEOUT_MS),
        maxTokens,
        retry,
        ...(callKey === undefined ? {} : { callKey }),
      });
      truncated = response.truncated;
      callKey = response.callKey;
      answer = parseMatchAnswer(response.content);
    } catch (error) {
      // Сбой вызова не повторяем: сотрудник решит сам. В журнал - только имя ошибки.
      log?.('order_reply_match_failed', { code: error instanceof Error ? error.name : 'unknown' });
      return { kind: 'failed' };
    }
    if (answer !== null) {
      if (answer.request === NO_MATCH || !keys.has(answer.request)) return { kind: 'none' };
      return answer.confidence >= MATCH_MIN_CONFIDENCE
        ? { kind: 'picked', key: answer.request }
        : { kind: 'none' };
    }
    // Обрезанный ответ - потолок мал для этой модели: повтор с запасом.
    if (truncated) maxTokens *= MATCH_RETRY_TOKENS_FACTOR;
  }
  log?.('order_reply_match_unparsed', { candidates: input.candidates.length });
  return { kind: 'failed' };
}

/**
 * Сопоставить ответ с заявками-кандидатами по смыслу. Модель видит ответ (обрезанный) и
 * письма-запросы пачками по `MATCH_BATCH_SIZE`; привязка - только если ровно одна заявка
 * выбрана уверенно, ни одна пачка не сбоила, и у этой заявки один поставщик-кандидат. Иначе
 * (нет порта, слишком много заявок, сбой, неуверенность) - `uncertain`: решает сотрудник.
 */
export async function matchReplyByContent(
  deps: OrderCalcDeps,
  reply: ReplyForMatch,
  candidates: readonly RouteCandidate[],
): Promise<ContentMatch> {
  const matcher = deps.replyMatcher;
  const requestIds = [...new Set(candidates.map((candidate) => candidate.requestId))];
  const uncertain: ContentMatch = { kind: 'uncertain', candidates: [...candidates] };
  if (matcher === undefined || requestIds.length === 0) return uncertain;
  if (requestIds.length > MATCH_MAX_REQUESTS) {
    deps.log?.('order_reply_match_skipped', { requests: requestIds.length });
    return uncertain;
  }
  const letters: SupplierReplyMatchCandidate[] = [];
  for (const [index, requestId] of requestIds.entries()) {
    const supplierIds = candidates
      .filter((candidate) => candidate.requestId === requestId)
      .map((candidate) => candidate.supplierId);
    const key = `${CANDIDATE_KEY_PREFIX}${index + 1}`;
    letters.push(await sentLetterOf(deps, requestId, supplierIds, key));
  }
  const replyInput: SupplierReplyMatchInput['reply'] = {
    subject: reply.subject,
    body: reply.body.slice(0, MATCH_REPLY_MAX_CHARS),
    receivedOn: reply.receivedAt.slice(0, ISO_DATE_CHARS),
  };
  const picked: string[] = [];
  let failed = false;
  for (let from = 0; from < letters.length; from += MATCH_BATCH_SIZE) {
    const batch = letters.slice(from, from + MATCH_BATCH_SIZE);
    const outcome = await askBatch(matcher, { reply: replyInput, candidates: batch }, deps.log);
    if (outcome.kind === 'picked') picked.push(outcome.key);
    if (outcome.kind === 'failed') failed = true;
  }
  const [only] = picked;
  const requestId =
    picked.length === 1 && only !== undefined && !failed
      ? requestIds[letters.findIndex((letter) => letter.key === only)]
      : undefined;
  const matching = candidates.filter((candidate) => candidate.requestId === requestId);
  const [candidate] = matching;
  // В журнал - только числа: без тем, текстов и адресов.
  deps.log?.('order_reply_content_match', {
    requests: requestIds.length,
    picked: picked.length,
    failed,
    assigned: matching.length === 1,
  });
  if (candidate === undefined) return uncertain;
  // Заявка выбрана, но поставщиков у неё несколько (адрес не опознан): сотрудник выберет из них.
  if (matching.length > 1) return { kind: 'uncertain', candidates: matching };
  return { kind: 'assigned', candidate };
}
