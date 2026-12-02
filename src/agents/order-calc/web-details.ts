import { isDomainError, type ToolContext } from '@business-ai/core';
import type { ShortlistEntry, SupplierCandidate } from '../../kit/domain/shortlist';
import type { OfferingRequest } from '../../kit/domain/shortlist-profile';
import { EXTERNAL_SUPPLIER_PREFIX, type OrderCalcDeps } from './deps';
import { applyEnrichments, enrichShownSuppliers, type EnrichProgress } from './supplier-enrich';
import { SEARCH_TIME_RESERVE_MS, withinTurnReserve } from './turn-reserve';
import {
  applyWebFacts,
  enrichWebCandidates,
  type WebEnrichProgress,
  type WebFound,
  type WebItemRequirements,
} from './web-enrichment';

/**
 * Работа с сайтами для шорт-листа в пределах запаса времени хода (п.9 и п.4). Ни сбой, ни
 * нехватка времени строк не убирают: найденное остаётся, а непроверенные строки помечены.
 */

/** Строка - поставщик с карточкой базы: обогащение карточек касается только их. */
function isBaseEntry(entry: ShortlistEntry): boolean {
  return (
    entry.sources.includes('knowledge') && !entry.supplierId.startsWith(EXTERNAL_SUPPLIER_PREFIX)
  );
}

/**
 * Прежнее обогащение карточек базы, но не дольше запаса времени. Не успели - найденное
 * остаётся, а непроверенные строки помечены.
 */
export async function enrichWithinReserve(
  deps: OrderCalcDeps,
  context: ToolContext,
  entries: readonly ShortlistEntry[],
): Promise<ShortlistEntry[]> {
  // Обогащение выключено: проверять нечего, и пометка была бы неправдой.
  if (deps.supplierEnrich === undefined || deps.webPageReader?.readUrl === undefined) {
    return [...entries];
  }
  const progress: EnrichProgress = { found: new Map() };
  const outcome = await withinTurnReserve(deps.clock, context, (bounded) =>
    enrichShownSuppliers(deps, bounded, entries, progress),
  );
  if (outcome.done) return outcome.value;
  const { pending } = progress;
  deps.log?.('shortlist_time_reserve', { step: 'enrich', rows: pending?.size ?? entries.length });
  return applyEnrichments(entries, progress.found).map((entry) =>
    // До чтения карточек не дошли - не проверена ни одна строка базы.
    (pending === undefined ? isBaseEntry(entry) : pending.has(entry.supplierId))
      ? { ...entry, unchecked: 'time' as const }
      : entry,
  );
}

/** Итог чтения сайтов кандидатов; `pending` - адреса, до которых не дошли. */
export interface CandidatesOutcome {
  candidates: SupplierCandidate[];
  pending: ReadonlySet<string>;
}

/**
 * Чтение сайтов веб-кандидатов, но не дольше запаса. `reserveMs` больше у поиска: после него
 * ещё идут сравнение и сборка шорт-листа.
 */
export async function enrichCandidatesWithinReserve(
  deps: OrderCalcDeps,
  context: ToolContext,
  found: readonly WebFound[],
  items: readonly string[],
  itemRequirements: readonly WebItemRequirements[],
  reserveMs: number = SEARCH_TIME_RESERVE_MS,
): Promise<CandidatesOutcome> {
  // Модели нет - сайты не читаются, и пометка о нехватке времени была бы неправдой.
  if (deps.webEnricher === undefined || found.length === 0) {
    return { candidates: found.map(({ candidate }) => candidate), pending: new Set() };
  }
  const progress: WebEnrichProgress = { facts: new Map() };
  const outcome = await withinTurnReserve(
    deps.clock,
    context,
    (bounded) => enrichWebCandidates(deps, bounded, found, items, itemRequirements, progress),
    reserveMs,
  );
  if (outcome.done) return { candidates: outcome.value, pending: new Set() };
  // Чтение не началось - не проверен никто из кандидатов.
  const pending = new Set(progress.pending ?? found.map(({ hit }) => hit.url));
  deps.log?.('shortlist_time_reserve', { step: 'web', rows: pending.size });
  return { candidates: applyWebFacts(found, progress.facts), pending };
}

/**
 * Недостающие сведения с сайта поставщика и отраслевых сайтов. Источник выключен - строки как
 * есть. Сбой шорт-лист не роняет; отмена хода пробрасывается.
 */
export async function withWebDetails(
  deps: OrderCalcDeps,
  context: ToolContext,
  entries: readonly ShortlistEntry[],
  wanted: OfferingRequest,
): Promise<ShortlistEntry[]> {
  if (deps.webDetails === undefined) return [...entries];
  try {
    return await deps.webDetails.add(context, entries, wanted);
  } catch (error) {
    if (context.signal?.aborted === true) throw error;
    deps.log?.('shortlist_web_details_failed', {
      code: isDomainError(error) ? error.code : 'unexpected',
    });
    return [...entries];
  }
}
