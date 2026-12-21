import {
  VERDICT_MAX_CALLS,
  evaluateCandidates,
  type CandidateVerdict,
  type VerdictOrderMark,
  type VerdictRequestPosition,
  type VerdictRun,
  type VerdictRunDeps,
} from './candidate-verdict';
import type { CandidateVerdictChecker } from './kit/ports/candidate-verdict';
import type { ShortlistEntry } from './kit/domain/shortlist';

/**
 * Повтор полного подбора сильной моделью (.84, F1). Основная оценка и порядок модели уже есть;
 * если в первой десятке показа мало «тех же» и есть «похожие», весь набор кандидатов позиций
 * оценивается второй раз сильной моделью (настройка `candidate-verdict:recheck-model`). Её
 * проверенный вердикт заменяет вердикт основной по тому же ключу; сбой, таймаут, мусор,
 * обрыв по потолку и ключ без ответа оставляют вердикт основной. Слова и корни не участвуют.
 */

/** Повтор нужен, если поставщиков с вердиктом `same` в первой десятке меньше этого. */
export const RECHECK_SAME_BELOW = 5;
/** ...и поставщиков с вердиктом `similar` или `unknown` в той же десятке не меньше этого. */
export const RECHECK_WEAK_AT_LEAST = 3;
/** Не больше вызовов сильной модели на подбор (свой счётчик, не из четырёх основных). */
export const RECHECK_MAX_CALLS = 2;
/** Первая десятка показа, по которой решается повтор. */
export const RECHECK_TOP = 10;
/** Запас потолка ответа сильной модели: рассуждение тратит `max_tokens` (токены). */
export const RECHECK_REASONING_TOKENS = 4000;
/** Событие журнала повтора. */
export const RECHECK_EVENT = 'candidate_verdict_recheck';

/** Причина решения о повторе. */
export type RecheckReason = 'no_setting' | 'enough_same' | 'few_weak' | 'run';

/**
 * Нужен ли повтор по первой десятке показа (после порядка модели и рамок кода, без названных
 * сотрудником): `run` или причина отказа. Настройку проверяет вызывающий код.
 */
export function recheckNeedFor(shown: readonly ShortlistEntry[]): Exclude<
  RecheckReason,
  'no_setting'
> {
  const top = shown.slice(0, RECHECK_TOP);
  const same = top.filter((entry) => entry.verdict?.verdict === 'same').length;
  const weak = top.filter(
    (entry) => entry.verdict?.verdict === 'similar' || entry.verdict?.verdict === 'unknown',
  ).length;
  if (same >= RECHECK_SAME_BELOW) return 'enough_same';
  if (weak < RECHECK_WEAK_AT_LEAST) return 'few_weak';
  return 'run';
}

/** Повтор включён: есть порт и запись настройки (без неё `identity` пуст). */
export async function recheckEnabled(
  checker: CandidateVerdictChecker | undefined,
): Promise<boolean> {
  if (checker === undefined) return false;
  if (checker.identity === undefined) return true;
  try {
    return (await checker.identity()) !== undefined;
  } catch {
    return false;
  }
}

/** Сводка повтора для журнала. */
export interface RecheckStats {
  calls: number;
  candidates: number;
  replaced: number;
  toForeign: number;
  toSame: number;
  memoryHits: number;
  failed: number;
  inputTokens: number;
  outputTokens: number;
}

export interface RecheckDeps {
  state: VerdictRunDeps['state'];
  clock: VerdictRunDeps['clock'];
  signal?: AbortSignal | undefined;
  log?: VerdictRunDeps['log'];
  recheck: CandidateVerdictChecker;
}

/** Журнал: события вложенной оценки идут с приставкой, чтобы не путаться с основной. */
function nestedLog(log: VerdictRunDeps['log']): VerdictRunDeps['log'] {
  if (log === undefined) return undefined;
  return (event, fields) => {
    if (event === 'candidate_verdict_summary') return;
    log(`recheck_${event}`, fields);
  };
}

/** Слить повтор в основной ход: вердикты по ключам, порядок повтора заменяет порядок основной. */
function mergeRuns(
  main: VerdictRun,
  again: VerdictRun,
): { run: VerdictRun; stats: Pick<RecheckStats, 'replaced' | 'toForeign' | 'toSame' | 'failed'> } {
  let replaced = 0;
  let toForeign = 0;
  let toSame = 0;
  let failed = 0;
  const verdicts = main.verdicts.map((map) => new Map(map));
  const order = main.order.map((map) => new Map(map));
  // Пачки повтора нумеруются после пачек основной: места в пачках между собой не путаются.
  const offset =
    1 +
    Math.max(-1, ...main.order.flatMap((map) => [...map.values()].map((mark) => mark.batch)));
  again.verdicts.forEach((map, index) => {
    for (const [key, verdict] of map) {
      // Нет ответа, не прошёл проверку или «не знаю» - остаётся вердикт основной.
      if (verdict.source === 'failure') {
        failed += 1;
        continue;
      }
      if (verdict.verdict === 'unknown') continue;
      const before = main.verdicts[index]?.get(key);
      verdicts[index]?.set(key, verdict as CandidateVerdict);
      replaced += 1;
      if (verdict.verdict === 'foreign' && before?.verdict !== 'foreign') toForeign += 1;
      if (verdict.verdict === 'same' && before?.verdict !== 'same') toSame += 1;
      const mark = again.order[index]?.get(key);
      if (mark !== undefined) {
        const placed: VerdictOrderMark = { ...mark, batch: mark.batch + offset };
        order[index]?.set(key, placed);
      }
    }
  });
  return {
    run: { verdicts, overflow: main.overflow, order, summary: main.summary },
    stats: { replaced, toForeign, toSame, failed },
  };
}

/**
 * Повторить оценку ВСЕГО набора (тот же вход, что у основной) сильной моделью и слить с ходом
 * основной. Пачки до 40, не больше `RECHECK_MAX_CALLS` вызовов; память вердиктов повтора
 * учитывается (ключ включает модель). Событие журнала `candidate_verdict_recheck`.
 */
export async function recheckVerdicts(
  deps: RecheckDeps,
  positions: readonly VerdictRequestPosition[],
  main: VerdictRun,
): Promise<{ run: VerdictRun; stats: RecheckStats }> {
  const again = await evaluateCandidates(
    {
      state: deps.state,
      clock: deps.clock,
      signal: deps.signal,
      log: nestedLog(deps.log),
      checker: deps.recheck,
      // Свой счётчик: остаётся ровно `RECHECK_MAX_CALLS` вызовов из общего предела.
      budget: { used: VERDICT_MAX_CALLS - RECHECK_MAX_CALLS },
      extraAnswerTokens: RECHECK_REASONING_TOKENS,
    },
    positions,
  );
  const merged = mergeRuns(main, again);
  const stats: RecheckStats = {
    calls: again.summary.calls,
    candidates: again.summary.candidates,
    memoryHits: again.summary.memoryHits,
    inputTokens: again.summary.inputTokens,
    outputTokens: again.summary.outputTokens,
    ...merged.stats,
  };
  const model = deps.recheck.modelName?.();
  deps.log?.(RECHECK_EVENT, {
    triggered: 1,
    reason: 'run',
    ...stats,
    ...(model === undefined || model === '' ? {} : { model }),
  });
  return { run: merged.run, stats };
}

/** Событие журнала, когда повтор не запускался. */
export function logRecheckSkipped(log: VerdictRunDeps['log'], reason: RecheckReason): void {
  log?.(RECHECK_EVENT, { triggered: 0, reason });
}

/**
 * «Ещё 10» и уточнение: вердикты повтора берутся только из памяти (без вызова модели) и
 * заменяют вердикты основной; нет настройки или записей - ход основной как был.
 */
export async function overlayRecheckMemory(
  deps: RecheckDeps,
  positions: readonly VerdictRequestPosition[],
  main: VerdictRun,
): Promise<VerdictRun> {
  if (!(await recheckEnabled(deps.recheck))) return main;
  const again = await evaluateCandidates(
    {
      state: deps.state,
      clock: deps.clock,
      checker: deps.recheck,
      memoryOnly: true,
    },
    positions,
  );
  if (again.summary.memoryHits === 0) return main;
  return mergeRuns(main, again).run;
}
