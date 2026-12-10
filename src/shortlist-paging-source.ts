import { DomainError } from '@business-ai/core';
import type { SourceResult, SupplierSource } from './kit/domain/shortlist';
import type { ShortlistPageState } from './shortlist-paging-state';

/**
 * Источник страницы «ещё» (patch-155).
 *
 * Бой 17.11: «нужны вазы фарфоровые» -> шорт-лист 10/10 из базы; «найти ещё в интернете» ->
 * бот пересобрал тот же шорт-лист из базы. У `showMoreSuppliers` не было параметра источника, а
 * страница всегда начинается с базы: интернет получал только свободные места, которых при
 * полной базе нет. Теперь сотрудник может попросить конкретный источник:
 * - `any` (по умолчанию) - прежнее правило «база -> канал -> интернет», ничего не меняется;
 * - `web` / `telegram` / `base` - страница только из этого источника, без остальных; показанные
 *   раньше (на всех страницах заявки) исключаются тем же набором идентичностей.
 * Источник не подключён - честный ответ кодом (`source_unavailable`), а не страница из базы.
 */

/** Допустимые источники страницы. */
export const PAGING_SOURCES = ['any', 'base', 'telegram', 'web'] as const;
export type PagingSource = (typeof PAGING_SOURCES)[number];

/** По умолчанию - прежнее поведение (смешанная страница). */
export const DEFAULT_PAGING_SOURCE: PagingSource = 'any';

/** Код сбоя поиска «интернет не подключён» (`UnconfiguredWebSearch` бросает `not_configured`). */
export const WEB_NOT_CONFIGURED = 'not_configured';
/** Прочий сбой поиска (как было: не лимит, но и не ответ). */
const WEB_UNAVAILABLE = 'unavailable';

/** Какой источник результатов поиска соответствует источнику страницы. */
const RESULT_SOURCE: Record<Exclude<PagingSource, 'any'>, SupplierSource> = {
  base: 'knowledge',
  telegram: 'telegram',
  web: 'web',
};

/** Название источника в сообщениях (предложный падеж: «в интернете», «в базе»). */
const SOURCE_PLACE: Record<Exclude<PagingSource, 'any'>, string> = {
  base: 'в нашей базе',
  telegram: 'в Telegram-канале',
  web: 'в интернете',
};

/** Входит ли результат поиска в пул страницы этого источника. */
export function isPoolResultOf(source: PagingSource, result: SourceResult): boolean {
  return source === 'any' || RESULT_SOURCE[source] === result.source;
}

/** Опрашивается ли этот вид поиска на странице: `any` - все, иначе только выбранный. */
export function usesSource(source: PagingSource, wanted: Exclude<PagingSource, 'any'>): boolean {
  return source === 'any' || source === wanted;
}

/**
 * Код сбоя поиска в интернете для состояния страницы: лимит (его код даёт платформа), «не
 * подключён» или прочий сбой. Прежде любой не-лимит был `unavailable`; `not_configured`
 * выделен, чтобы «ещё из интернета» без поиска ответило честно, а не «повторите позже».
 */
export function webFailureReason(error: unknown, limitReason: string | undefined): string {
  if (limitReason !== undefined) return limitReason;
  return error instanceof DomainError && error.code === WEB_NOT_CONFIGURED
    ? WEB_NOT_CONFIGURED
    : WEB_UNAVAILABLE;
}

/**
 * Источник исчерпан для режима одного источника. База - флаг состояния; канал - его
 * дополнительный запрос уже сделан (он один на состояние); интернет - формулировки и бюджет
 * вышли, и это не лимит.
 */
export function sourceExhausted(
  source: Exclude<PagingSource, 'any'>,
  state: ShortlistPageState,
  webLimited: boolean,
): boolean {
  if (source === 'base') return state.baseExhausted;
  if (source === 'telegram') return state.telegramExtra !== undefined;
  return state.webExhausted && !webLimited;
}

/** Ответ «источник не подключён»: честно и без страницы из другого источника. */
export function sourceUnavailableMessage(source: Exclude<PagingSource, 'any'>): string {
  const what = source === 'web' ? 'Поиск в интернете' : 'Telegram-канал поставщиков';
  return (
    `${what} сейчас не подключён, поэтому искать ${SOURCE_PLACE[source]} нельзя. ` +
    'Можно показать следующих из других источников («ещё»).'
  );
}

/** Ответ «в этом источнике новых нет» (исчерпан) или «пока не нашлось» (поиск не закончен). */
export function sourceNoNewMessage(
  source: Exclude<PagingSource, 'any'>,
  exhausted: boolean,
): string {
  const place = SOURCE_PLACE[source];
  return exhausted
    ? `${capitalized(place)} новых подходящих поставщиков нет: все найденные уже показаны.`
    : `${capitalized(place)} новых поставщиков пока не нашлось, но поиск ещё не исчерпан.`;
}

/** Строка под страницей, когда источник исчерпан: «все», но только про этот источник. */
export function sourceExhaustedNote(source: Exclude<PagingSource, 'any'>): string {
  return `Это все новые подходящие поставщики ${SOURCE_PLACE[source]}.`;
}

function capitalized(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}
