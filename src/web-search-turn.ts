import {
  WebSearchRateLimitedError,
  runAuditedWebSearch,
  type AuditedWebSearchOutcome,
} from '@business-ai/core';

import { isWideWebSearch, runWideSearch } from './wide-web-search';

/**
 * Платный поиск на ход (.84, Q4c): кэш по (запрос, домен) и предел числа поисков на ход.
 * В .83 одна реплика давала ~27 поисков: план, `site:`-обогащение, проверка сайтов строк, повтор
 * при отказе; часть запросов совпадала (один домен спрашивали разные шаги). Теперь повтор того же
 * запроса в ходе берётся из кэша, а сверх `WEB_SEARCHES_PER_TURN_MAX` поиск отказывает так же,
 * как исчерпанный лимит хода: вызывающий код это уже обрабатывает («работаем без веба дальше»).
 * Город входит в текст запроса (`withRequestCity`), поэтому ключ «запрос + домен» - это и
 * «запрос + город». Состояние живёт на объекте зависимостей и ходе (`threadId`, `turnNumber`).
 */

/** Предел платных поисков на ход (SPEC .84 Q4c: цель не больше 15). */
export const WEB_SEARCHES_PER_TURN_MAX = 15;
/** Сколько последних ходов помнит кэш одного набора зависимостей. */
const TURNS_KEPT = 8;

type SearchHost = Parameters<typeof runAuditedWebSearch>[0];
type SearchContext = Parameters<typeof runAuditedWebSearch>[1];
type AuditedOptions = NonNullable<Parameters<typeof runAuditedWebSearch>[3]>;
/**
 * Опции поиска; `optional` - второстепенный запрос (реквизиты, контакты): отсекается первым;
 * `wide` - плановый запрос F20 (F25): просит у поиска полную выдачу, если сервис её умеет.
 */
type SearchOptions = AuditedOptions & { optional?: boolean; wide?: boolean };

/** Сколько поисков хода оставлено основным запросам: второстепенные до этого порога. */
export const WEB_SEARCHES_RESERVED_FOR_MAIN = 6;

interface Cached {
  limit: number;
  outcome: Promise<AuditedWebSearchOutcome>;
}

interface TurnState {
  done: number;
  cache: Map<string, Cached>;
}

const STATES = new WeakMap<object, Map<string, TurnState>>();

/** Ключ запроса: без регистра и лишних пробелов, с доменом. */
function keyOf(query: string, options: SearchOptions): string {
  const text = query.replace(/\s+/gu, ' ').trim().toLowerCase();
  return `${options.siteDomain?.toLowerCase() ?? ''}|${text}`;
}

/** Состояние хода; старые ходы забываются. */
function stateOf(host: SearchHost, context: SearchContext): TurnState {
  // Производные наборы зависимостей (копии deps в шагах сборки) делят лимитер и сервис поиска:
  // счёт хода ведётся по ним, иначе у каждой копии свой счётчик и предел не держится.
  const owner: object = host.webSearchLimiter ?? host.web ?? host;
  let turns = STATES.get(owner);
  if (turns === undefined) {
    turns = new Map();
    STATES.set(owner, turns);
  }
  const turnKey = `${context.threadId}:${String(context.turnNumber)}`;
  let state = turns.get(turnKey);
  if (state === undefined) {
    state = { done: 0, cache: new Map() };
    turns.set(turnKey, state);
    while (turns.size > TURNS_KEPT) {
      const oldest = turns.keys().next().value;
      if (oldest === undefined) break;
      turns.delete(oldest);
    }
  }
  return state;
}

/** Поиск как `runAuditedWebSearch`, но с кэшем и пределом на ход. */
export async function runTurnWebSearch(
  host: SearchHost,
  context: SearchContext,
  query: string,
  options: SearchOptions = {},
): Promise<AuditedWebSearchOutcome> {
  const state = stateOf(host, context);
  const key = keyOf(query, options);
  // Широкий запрос: только плановый, без `site:`-домена и когда сервис умеет полную выдачу.
  const wideGroups =
    options.wide === true && options.siteDomain === undefined && isWideWebSearch(host.web)
      ? host.web.groups
      : 0;
  const limit = wideGroups > 0 ? wideGroups : (options.limit ?? Number.POSITIVE_INFINITY);
  const cached = state.cache.get(key);
  if (cached !== undefined && cached.limit >= limit) {
    const outcome = await cached.outcome;
    return { ...outcome, hits: outcome.hits.slice(0, Math.min(limit, outcome.hits.length)) };
  }
  const ceiling =
    options.optional === true
      ? WEB_SEARCHES_PER_TURN_MAX - WEB_SEARCHES_RESERVED_FOR_MAIN
      : WEB_SEARCHES_PER_TURN_MAX;
  if (state.done >= ceiling) {
    throw new WebSearchRateLimitedError(
      `Лимит поиска в интернете: не более ${WEB_SEARCHES_PER_TURN_MAX} поисков за один ответ.`,
    );
  }
  // Списывается до await: параллельные шаги не превысят предел хода.
  state.done += 1;
  const { optional: _optional, wide: _wide, ...audited } = options;
  const outcome =
    wideGroups > 0
      ? runWide(host, context, query, audited, wideGroups)
      : runAuditedWebSearch(host, context, query, audited);
  state.cache.set(key, { limit, outcome });
  try {
    return await outcome;
  } catch (error) {
    // Сбой не кэшируется: следующий шаг вправе повторить.
    state.cache.delete(key);
    throw error;
  }
}

/** Широкий вызов: тот же аудированный поиск, но с полным списком хитов вместо десяти. */
async function runWide(
  host: SearchHost,
  context: SearchContext,
  query: string,
  options: AuditedOptions,
  groups: number,
): Promise<AuditedWebSearchOutcome> {
  const { value, hits } = await runWideSearch(groups, () =>
    runAuditedWebSearch(host, context, query, options),
  );
  return hits === null ? value : { ...value, hits };
}
