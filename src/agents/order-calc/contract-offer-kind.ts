import { z } from 'zod';
import { mapPool } from '@business-ai/core';
import { priceRelevanceAnswerSchema } from '../../kit/domain/price-relevance-answer';
import { matchesProductWords, type OfferingKindFit } from '../../kit/domain/shortlist-profile';
import type { SupplierOffering } from '../../kit/domain/supplier-card-extra';
import { CONTRACT_OFFER_KIND_GRADES } from '../../kit/ports/contract-offer-kind';
import type { PriceRelevanceItem } from '../../kit/ports/price-relevance';
import type { OrderCalcDeps } from './deps';
import {
  PRICE_RELEVANCE_MAX_NAMES,
  PRICE_RELEVANCE_TIMEOUT_MS,
  echoMatches,
  nameKey,
  namesIn,
  packCalls,
  type Piece,
} from './price-relevance';
import { failureFields, withTimeout } from './web-enrichment';

/**
 * Подбор контрактных предложений карточек по виду товара (patch-145, `CONTRACT_OFFER_KIND_MATCH`).
 * Прежнее правило слов (`matchesProductWords`) требует все значимые слова товара в предложении,
 * поэтому «Кружки керамические» не подходили к «кружка с логотипом». Теперь все пары (не больше
 * `CONTRACT_OFFER_KIND_MAX_CANDIDATES` на ход) решает модель: называет вид товара и вид
 * предложения и отвечает `same|other`; ответ принимается, только если повтор начала названия
 * (`n`) совпал с названием ключа; расхождение - один малый переспрос (как сверка ключа в
 * проверке строк patch-144).
 * - Пара, подошедшая по словам, тоже идёт модели на подтверждение, в той же пачке (замер 5ш на
 *   бою 09.12: слова подбирали «обложки для блокнотов» к «блокнот А5» и брелоки в форме товара
 *   к самому товару): `other` её снимает, `same` подтверждает.
 * - Без ответа модели (сбой, пустой ответ, пропущенный ключ, чужой повтор после переспроса,
 *   пара сверх предела) пару решает прежнее правило слов: подошедшая по словам остаётся, не
 *   подошедшая - нет; сбой - событие в журнал, не отказ.
 * Пачки, ключи `p1`, `p2`..., потолок, ожидание и сверка повтора - общие с проверкой строк.
 */

/**
 * Сколько пар «товар - предложение» решает модель за ход (разных названий предложений по
 * каждому товару). Шорт-лист - до 10 карточек, в карточке до 50 предложений; на практике
 * контрактных меньше десятка. Сверх предела - прежнее правило слов (`overLimit` в журнале).
 */
export const CONTRACT_OFFER_KIND_MAX_CANDIDATES = 80;
/** Сколько пачек идёт одновременно (как у проверки строк). */
const CONTRACT_OFFER_KIND_CONCURRENCY = 4;
const KEY_PREFIX = 'p';
/** Разделитель товара и названия в ключе пары: в тексте его не бывает. */
const PAIR_SEPARATOR = '\u0000';
/** Событие итога подбора за ход: только числа. */
export const CONTRACT_OFFER_KIND_EVENT = 'contract_offer_kind_match';

const gradeSchema = z.enum(CONTRACT_OFFER_KIND_GRADES);

/** Пара на подбор: товар заявки и контрактное предложение карточки. */
export interface OfferKindPair {
  product: string;
  offering: SupplierOffering;
}

/** Кто решил пару: правило слов, модель или откат на правило слов. */
export type OfferKindSource = 'words' | 'model' | 'fallback';

export interface OfferKindVerdict {
  matched: boolean;
  source: OfferKindSource;
}

/** Числа подбора за ход (журнал `contract_offer_kind_match`, замер). */
export interface OfferKindStats {
  /**
   * Пар (товар - название), подошедших по словам и оставленных словами без ответа модели (сбой,
   * пропуск, чужой повтор, предел). Подтверждённые и снятые моделью - в `byModel`.
   */
  byWords: number;
  /** Пар, решённых моделью (`same` или `other`), и подошедших по словам, и нет. */
  byModel: number;
  /** Пар, не подошедших по словам и оставшихся без ответа модели (не подходят). */
  byFallback: number;
  /** Из решённых моделью - подошедших (`same`). */
  modelMatched: number;
  /** Пар, подошедших по словам, которые модель подтвердила (`same`). */
  wordsConfirmed: number;
  /** Пар, подошедших по словам, которые модель сняла (`other`). */
  wordsRejected: number;
  /** Пар сверх предела на ход (входят в `byWords` или `byFallback`). */
  overLimit: number;
  /** Вызовов модели (пачки и переспрос). */
  calls: number;
  /** Вызовов со сбоем (их пары - откат). */
  failedCalls: number;
  /** Ключей с чужим повтором начала названия в первом проходе. */
  echoMismatch: number;
  /** Вызовов переспроса по ним. */
  echoRetryCalls: number;
}

/** Итог подбора: решение по паре и числа. */
export interface OfferKindOutcome {
  /** Решение по паре из входа; пары не было во входе - `undefined`. */
  verdictOf(offering: SupplierOffering, product: string): OfferKindVerdict | undefined;
  stats: OfferKindStats;
}

export interface OfferKindOptions {
  /** Отмена хода: ответ после неё уже не ждут. */
  signal?: AbortSignal | undefined;
  /** Предел пар на модель; по умолчанию `CONTRACT_OFFER_KIND_MAX_CANDIDATES` (замер - свой). */
  maxCandidates?: number | undefined;
}

/** Ключ пары: товар как есть и название предложения без регистра и лишних пробелов. */
function pairKey(product: string, name: string): string {
  return `${product}${PAIR_SEPARATOR}${nameKey(name)}`;
}

/** Ответ одного вызова: решения по парам и части пачки с чужим повтором. */
type AskOutcome =
  | { kind: 'ok'; verdicts: Map<string, boolean>; mismatched: Piece[] }
  | { kind: 'failed' };

/**
 * Решить пары моделью (`deps.contractOfferKind`), подошедшие по словам - тоже (подтверждение);
 * без ответа модели - прежнее правило слов. Нет модели - только правило слов, вызовов и журнала
 * нет. Итог - в журнал одним событием (только числа), если была хоть одна пара.
 */
export async function decideOfferKinds(
  deps: Pick<OrderCalcDeps, 'log' | 'contractOfferKind'>,
  pairs: readonly OfferKindPair[],
  options: OfferKindOptions = {},
): Promise<OfferKindOutcome> {
  const limit = options.maxCandidates ?? CONTRACT_OFFER_KIND_MAX_CANDIDATES;
  const stats: OfferKindStats = {
    byWords: 0,
    byModel: 0,
    byFallback: 0,
    modelMatched: 0,
    wordsConfirmed: 0,
    wordsRejected: 0,
    overLimit: 0,
    calls: 0,
    failedCalls: 0,
    echoMismatch: 0,
    echoRetryCalls: 0,
  };
  const byWords = new Set<string>();
  const candidates = new Set<string>();
  const pieces = new Map<string, Piece>();
  let toModel = 0;
  for (const { product, offering } of pairs) {
    const key = pairKey(product, offering.name);
    // Одно название под товар - один вопрос; подошло по словам хоть раз - пара слов.
    if (matchesProductWords(offering, product)) byWords.add(key);
    if (candidates.has(key)) continue;
    candidates.add(key);
    if (deps.contractOfferKind === undefined) continue;
    if (toModel >= limit) {
      stats.overLimit += 1;
      continue;
    }
    toModel += 1;
    const piece = pieces.get(product) ?? {
      groupIndex: pieces.size,
      position: product,
      entries: [],
    };
    piece.entries.push({
      key: `${KEY_PREFIX}${piece.entries.length + 1}`,
      name: offering.name,
      nameKey: nameKey(offering.name),
    });
    pieces.set(product, piece);
  }
  const verdicts = new Map<string, boolean>();
  const mismatched: Piece[] = [];
  const ask = async (call: readonly Piece[]): Promise<AskOutcome> => {
    stats.calls += 1;
    const outcome = await askKinds(deps, call, options.signal);
    if (outcome.kind === 'failed') stats.failedCalls += 1;
    else for (const [key, same] of outcome.verdicts) verdicts.set(key, same);
    return outcome;
  };
  const calls = packCalls([...pieces.values()], PRICE_RELEVANCE_MAX_NAMES);
  await mapPool(calls, CONTRACT_OFFER_KIND_CONCURRENCY, async (call) => {
    const outcome = await ask(call);
    if (outcome.kind === 'ok') mismatched.push(...outcome.mismatched);
  });
  stats.echoMismatch = namesIn(mismatched);
  // Чужой повтор - один малый переспрос; снова чужой или сбой - откат на правило слов.
  if (mismatched.length > 0 && options.signal?.aborted !== true) {
    const retries = packCalls(mismatched, PRICE_RELEVANCE_MAX_NAMES);
    await mapPool(retries, CONTRACT_OFFER_KIND_CONCURRENCY, async (call) => {
      stats.echoRetryCalls += 1;
      await ask(call);
    });
  }
  for (const key of candidates) {
    const same = verdicts.get(key);
    const words = byWords.has(key);
    if (same === undefined) {
      if (words) stats.byWords += 1;
      else stats.byFallback += 1;
      continue;
    }
    stats.byModel += 1;
    if (same) stats.modelMatched += 1;
    if (words && same) stats.wordsConfirmed += 1;
    if (words && !same) stats.wordsRejected += 1;
  }
  if (deps.contractOfferKind !== undefined && candidates.size > 0) {
    if (stats.echoMismatch > 0) {
      deps.log?.('contract_offer_kind_echo_mismatch', {
        mismatched: stats.echoMismatch,
        retryCalls: stats.echoRetryCalls,
      });
    }
    deps.log?.(CONTRACT_OFFER_KIND_EVENT, { ...stats });
  }
  return {
    stats,
    verdictOf(offering, product) {
      const key = pairKey(product, offering.name);
      if (!candidates.has(key)) return undefined;
      const same = verdicts.get(key);
      if (same !== undefined) return { matched: same, source: 'model' };
      // Без ответа модели - прежнее правило слов для этого предложения.
      return matchesProductWords(offering, product)
        ? { matched: true, source: 'words' }
        : { matched: false, source: 'fallback' };
    },
  };
}

/**
 * Подбор по виду для `matchOfferings`: пары решены заранее одним проходом на ход; пары не было
 * во входе (карточка не того вида) - прежнее правило слов. Пар нет или модели нет -
 * `undefined`: подбор только по словам, как до patch-145.
 */
export async function offerKindFit(
  deps: Pick<OrderCalcDeps, 'log' | 'contractOfferKind'>,
  pairs: readonly OfferKindPair[],
  signal?: AbortSignal,
): Promise<OfferingKindFit | undefined> {
  if (deps.contractOfferKind === undefined || pairs.length === 0) return undefined;
  const outcome = await decideOfferKinds(deps, pairs, { signal });
  return (offering, product) =>
    outcome.verdictOf(offering, product)?.matched ?? matchesProductWords(offering, product);
}

/**
 * Один вызов модели и разбор ответа. Принимается ответ `same|other` по известному ключу с
 * совпавшим повтором начала названия; ответ без повтора или с чужим - в переспрос. Сбой
 * (негодный ответ после повтора слоя, ответ без товаров, сбой шлюза, таймаут, отмена) -
 * событие `contract_offer_kind_failed` (только коды и числа), пары пачки идут откатом.
 */
async function askKinds(
  deps: Pick<OrderCalcDeps, 'log' | 'contractOfferKind'>,
  call: readonly Piece[],
  signal: AbortSignal | undefined,
): Promise<AskOutcome> {
  const checker = deps.contractOfferKind;
  if (checker === undefined) return { kind: 'failed' };
  const sent = namesIn(call);
  const input: PriceRelevanceItem[] = call.map((piece, item) => ({
    item,
    position: piece.position,
    names: piece.entries.map(({ key, name }) => ({ key, name })),
  }));
  try {
    const raw = await withTimeout(
      (inner) => checker.check({ items: input }, { signal: inner }),
      signal,
      PRICE_RELEVANCE_TIMEOUT_MS,
    );
    const parsed = priceRelevanceAnswerSchema.safeParse(raw);
    if (!parsed.success) {
      deps.log?.('contract_offer_kind_failed', { code: 'bad_answer', sent });
      return { kind: 'failed' };
    }
    const verdicts = new Map<string, boolean>();
    const mismatched: Piece[] = [];
    const seen = new Set<number>();
    for (const result of parsed.data.results) {
      const piece = call[result.item];
      if (piece === undefined || seen.has(result.item)) continue;
      seen.add(result.item);
      const known = new Map(piece.entries.map((entry) => [entry.key, entry]));
      const done = new Set<string>();
      const wrongEcho = new Set<string>();
      for (const grade of result.grades) {
        const key = grade.key.trim().toLowerCase();
        const entry = known.get(key);
        const value = gradeSchema.safeParse(grade.grade.trim().toLowerCase());
        if (entry === undefined || done.has(key) || !value.success) continue;
        // Повтор обязателен: без него нельзя доказать, что ответ относится к этому названию.
        if (grade.n === undefined || !echoMatches(grade.n, entry.name)) {
          wrongEcho.add(key);
          continue;
        }
        done.add(key);
        verdicts.set(pairKey(piece.position, entry.name), value.data === 'same');
      }
      const retry = piece.entries.filter(
        (entry) => wrongEcho.has(entry.key) && !done.has(entry.key),
      );
      if (retry.length > 0) mismatched.push({ ...piece, entries: retry });
    }
    if (seen.size === 0) {
      deps.log?.('contract_offer_kind_failed', { code: 'no_items', sent });
      return { kind: 'failed' };
    }
    return { kind: 'ok', verdicts, mismatched };
  } catch (error) {
    const code = signal?.aborted === true ? { code: 'cancelled' } : failureFields(error);
    deps.log?.('contract_offer_kind_failed', { ...code, sent });
    return { kind: 'failed' };
  }
}
