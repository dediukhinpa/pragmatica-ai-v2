import {
  DomainError,
  isDomainError,
  joinKey,
  type AuditRepository,
  type Clock,
} from '@business-ai/core';

import {
  normalizeSupplierCard,
  validateSupplierCard,
  type SupplierCard,
} from './kit/domain/supplier-card';
import type { SupplierKind } from './kit/domain/supplier-card-full';
import type { PriceRepository, SupplierRepository } from './kit/ports/repositories.owned';
import {
  confidentSupplierKinds,
  priceFileFactsOf,
  supplierKindNote,
  type ConfidentKindVerdict,
} from './supplier-kinds-backfill';

/*
 * Вид поставщика при составлении шорт-листа (patch-143, Z6, владелец 08.12). У половины базы
 * вида нет, и такие кандидаты шли в конец списка. Теперь у кандидата с карточкой без вида код
 * определяет вид по правилам эвристики 08.12 (`supplier-kinds-backfill`): прайс в базе
 * (артикулы, остатки, папки), товарные группы, поля карточки и адрес её сайта. Уверенный вид
 * сразу пишется в карточку (только в пустое поле, источник - агент) и учитывается в порядке
 * этого же шорт-листа; сомнение не пишется, строка получает пометку «вид не определён».
 * Модель здесь не участвует: что писать, решает код.
 */

/** Кто изменил карточку: агент подбора поставщиков (источник записанного вида). */
export const SHORTLIST_KIND_ACTOR = 'agent:order-calc';
/** Действие в журнале аудита: id карточки и виды, без названий. */
export const SUPPLIER_AUDIT_SHORTLIST_KIND = 'suppliers.shortlist_kind';
/** Кто определил вид - словами для заметки-источника в карточке. */
const KIND_NOTE_ORIGIN = 'агент при составлении шорт-листа, ';
/**
 * Сколько карточек без вида проверяется за один вызов. Пул сравнения - 20 кандидатов, показ -
 * до 10 и названные сотрудником; предел только страхует ход от чтения прайсов сотни карточек.
 */
export const SHORTLIST_KIND_DETECT_MAX = 40;
/** Повторов записи после конфликта (карточку изменили между чтением и записью). */
const CONFLICT_RETRIES = 1;
/** Знаков даты в ISO-строке (ГГГГ-ММ-ДД). */
const ISO_DATE_CHARS = 10;

/**
 * Итог по карточке без вида:
 * - `detected` - уверенный вид (`written` - записан сейчас; нет - запись не удалась, вид всё
 *   равно учитывается в порядке этого шорт-листа);
 * - `known` - пока определяли, вид в карточку внёс человек: берётся его вид, запись пропущена;
 * - `undetermined` - сомнение (только слабые признаки) или признаков нет: ничего не пишется.
 */
export type ShortlistKindOutcome =
  | { status: 'detected'; kinds: SupplierKind[]; written: boolean }
  | { status: 'known'; kinds: SupplierKind[] }
  | { status: 'undetermined'; reason: 'doubtful' | 'no_signals' };

/** Что нужно определению вида. Нет прайсов или часов - определения нет (прежнее поведение). */
export interface ShortlistKindHost {
  suppliers: Pick<SupplierRepository, 'getCard' | 'saveCard'>;
  prices?: Pick<PriceRepository, 'listBySupplier'> | undefined;
  clock?: Clock | undefined;
  /** Журнал аудита модуля карточек; нет - запись видна по заметке и `updatedBy` карточки. */
  supplierCards?: { audit: AuditRepository } | undefined;
  log?: ((event: string, fields?: Record<string, string | number | boolean>) => void) | undefined;
}

/** Есть ли у карточки вид. */
function hasKinds(card: Pick<SupplierCard, 'supplierKinds'>): boolean {
  return (card.supplierKinds ?? []).length > 0;
}

/** Вид по данным карточки и её прайсов (правила эвристики 08.12 не меняются). */
async function verdictOf(
  prices: Pick<PriceRepository, 'listBySupplier'>,
  card: SupplierCard,
): Promise<ConfidentKindVerdict> {
  const items = await prices.listBySupplier(card.id);
  return confidentSupplierKinds({
    id: card.id,
    kinds: card.supplierKinds ?? [],
    categories: card.supplies.categories,
    personalizationTypes: card.personalizationTypes ?? [],
    website: card.website ?? null,
    offeringKinds: (card.offerings ?? []).map((offering) => offering.kind),
    priceFiles: priceFileFactsOf(items),
  });
}

/** Исход записи вида в карточку. */
type WriteResult =
  | { result: 'written' }
  | { result: 'occupied'; kinds: SupplierKind[] }
  | { result: 'gone' | 'invalid' };

/**
 * Записать вид, только если поле пусто и в момент записи. Карточку могли изменить между чтением
 * и записью: один повтор от свежей; вид, внесённый человеком, не перезаписывается.
 */
async function writeKinds(
  host: ShortlistKindHost & { clock: Clock },
  supplierId: string,
  verdict: ConfidentKindVerdict,
): Promise<WriteResult> {
  for (let attempt = 0; ; attempt += 1) {
    const current = await host.suppliers.getCard(supplierId);
    if (current === null) return { result: 'gone' };
    if (hasKinds(current)) return { result: 'occupied', kinds: [...(current.supplierKinds ?? [])] };
    const nowIso = host.clock.now().toISOString();
    const note = {
      text: supplierKindNote(
        verdict.kinds,
        verdict.rules,
        KIND_NOTE_ORIGIN,
        nowIso.slice(0, ISO_DATE_CHARS),
      ),
      authorId: SHORTLIST_KIND_ACTOR,
      createdAt: nowIso,
    };
    const next = normalizeSupplierCard({
      ...current,
      supplierKinds: [...verdict.kinds],
      notes: [...current.notes, note],
    });
    // Старые ошибки карточки здесь не исправляются: это изменило бы заполненные поля.
    if (validateSupplierCard(next).length > 0) return { result: 'invalid' };
    try {
      await host.suppliers.saveCard(
        { ...next, updatedBy: SHORTLIST_KIND_ACTOR, updatedAt: nowIso },
        current.updatedAt === undefined ? {} : { expectedUpdatedAt: current.updatedAt },
      );
      return { result: 'written' };
    } catch (error) {
      const conflict = error instanceof DomainError && error.code === 'conflict';
      if (!conflict || attempt >= CONFLICT_RETRIES) throw error;
    }
  }
}

/** Запись в журнал аудита; сбой журнала виден в логе, вид уже в карточке. */
async function auditWritten(
  host: ShortlistKindHost & { clock: Clock },
  supplierId: string,
  kinds: readonly SupplierKind[],
): Promise<void> {
  if (host.supplierCards === undefined) return;
  const at = host.clock.now().toISOString();
  try {
    await host.supplierCards.audit.append(
      {
        at,
        actor: SHORTLIST_KIND_ACTOR,
        agent: 'order-calc',
        action: SUPPLIER_AUDIT_SHORTLIST_KIND,
        details: `supplier=${supplierId} kinds=${kinds.join('+')}`,
        result: 'ok',
      },
      joinKey(SUPPLIER_AUDIT_SHORTLIST_KIND, supplierId, at),
    );
  } catch (error) {
    host.log?.('shortlist_kind_audit_failed', {
      code: isDomainError(error) ? error.code : 'unexpected',
    });
  }
}

/** Счётчики вызова для журнала: только числа. */
interface DetectCounts {
  checked: number;
  written: number;
  notWritten: number;
  known: number;
  doubtful: number;
  noSignals: number;
  failed: number;
}

/** Одна карточка без вида: определить и, если уверенно, записать. */
async function detectOne(
  host: ShortlistKindHost & { clock: Clock; prices: Pick<PriceRepository, 'listBySupplier'> },
  card: SupplierCard,
  counts: DetectCounts,
): Promise<ShortlistKindOutcome> {
  const verdict = await verdictOf(host.prices, card);
  if (verdict.kinds.length === 0) {
    const reason = verdict.doubtful.length > 0 ? 'doubtful' : 'no_signals';
    if (reason === 'doubtful') counts.doubtful += 1;
    else counts.noSignals += 1;
    return { status: 'undetermined', reason };
  }
  const write = await writeKinds(host, card.id, verdict);
  if (write.result === 'occupied') {
    counts.known += 1;
    return { status: 'known', kinds: write.kinds };
  }
  if (write.result === 'written') {
    counts.written += 1;
    await auditWritten(host, card.id, verdict.kinds);
  } else {
    // Карточку удалили или в ней старые ошибки: вид уверенный, но остаётся только в этом списке.
    counts.notWritten += 1;
  }
  return { status: 'detected', kinds: [...verdict.kinds], written: write.result === 'written' };
}

/**
 * Определить вид карточек без вида и записать уверенный. Карточки с видом не трогаются и в
 * итоге не появляются. Сбой одной карточки (прайс, запись) шорт-лист не роняет: её в итоге нет,
 * строка остаётся как раньше («вид не указан»), код сбоя - в журнале.
 */
export async function detectShortlistKinds(
  host: ShortlistKindHost,
  cards: readonly SupplierCard[],
): Promise<Map<string, ShortlistKindOutcome>> {
  const outcomes = new Map<string, ShortlistKindOutcome>();
  const { prices, clock } = host;
  if (prices === undefined || clock === undefined) return outcomes;
  const pending = cards.filter((card) => !hasKinds(card)).slice(0, SHORTLIST_KIND_DETECT_MAX);
  if (pending.length === 0) return outcomes;
  const counts: DetectCounts = {
    checked: pending.length,
    written: 0,
    notWritten: 0,
    known: 0,
    doubtful: 0,
    noSignals: 0,
    failed: 0,
  };
  for (const card of pending) {
    try {
      outcomes.set(card.id, await detectOne({ ...host, prices, clock }, card, counts));
    } catch (error) {
      counts.failed += 1;
      const code = isDomainError(error) ? error.code : undefined;
      host.log?.('shortlist_kind_detect_failed', {
        code: code ?? (error instanceof Error ? error.name : 'unexpected'),
      });
    }
  }
  host.log?.('shortlist_kind_detect', { ...counts });
  return outcomes;
}

/** Вид строки шорт-листа и пометка «вид не определён» (её показывает текст строки). */
export interface ShortlistRowKinds {
  kinds: SupplierKind[];
  kindUndetermined?: true | undefined;
}

/**
 * Вид строки по карточке и итогу определения: вид карточки, найденный уверенный вид или пустой
 * вид с пометкой, что агент определял и не определил (сомнение или признаков нет). `previous` -
 * то, что строка получила раньше в этом же шорт-листе (пул): если здесь вид не определялся,
 * найденный тогда вид или пометка остаются.
 */
export function shortlistRowKinds(
  card: Pick<SupplierCard, 'supplierKinds'>,
  outcome: ShortlistKindOutcome | undefined,
  previous?: { kinds?: SupplierKind[] | undefined; kindUndetermined?: true | undefined },
): ShortlistRowKinds {
  if (hasKinds(card)) return { kinds: [...(card.supplierKinds ?? [])] };
  if (outcome?.status === 'undetermined') return { kinds: [], kindUndetermined: true };
  if (outcome !== undefined) return { kinds: [...outcome.kinds] };
  if (previous?.kindUndetermined === true) return { kinds: [], kindUndetermined: true };
  return { kinds: [...(previous?.kinds ?? [])] };
}
