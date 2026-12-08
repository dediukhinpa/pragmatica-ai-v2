import { isDomainError } from '@business-ai/core';
import type { PurchaseRequest } from '../../kit/domain/models';
import { TASK_LINK_FIELD_KEY, type RequestKind } from '../../kit/domain/request-forms';
import type { RequestSupplyText } from '../../kit/domain/request-supply-kind';
import type { ShortlistEntry } from '../../kit/domain/shortlist';
import type { SupplierKind } from '../../kit/domain/supplier-card-full';
import {
  matchOfferings,
  technologiesOf,
  type OfferingRequest,
} from '../../kit/domain/shortlist-profile';
import { EXTERNAL_SUPPLIER_PREFIX, type OrderCalcDeps } from './deps';

/**
 * Сведения карточки для показанных строк (п.9, 01.12.2026): виды поставщика и предложения по
 * запросу. Читаются только показанные карточки, одним вызовом, после обогащения из интернета.
 */

/** Поля формы заявки, в которых названа технология нанесения (по видам заявок). */
const TECHNOLOGY_FIELDS = ['personalization_tech', 'application_method', 'tech_colors'] as const;

/**
 * Что искать в предложениях. Технология берётся из полей формы; если там её нет - из названий и
 * требований позиций («футболка с вышивкой»).
 */
export function offeringRequestOf(
  request: Pick<PurchaseRequest, 'items'> | null,
  fields: Readonly<Record<string, string>> | undefined,
): OfferingRequest {
  const items = request?.items ?? [];
  const fromFields = TECHNOLOGY_FIELDS.map((key) => fields?.[key] ?? '').join('; ');
  const fromItems = items.map((item) => `${item.name}; ${item.requirements ?? ''}`).join('; ');
  return {
    products: items.map((item) => item.name),
    technology: technologiesOf(fromFields).size > 0 ? fromFields : fromItems,
  };
}

/**
 * Добавить строкам виды и подходящие предложения карточек. Кандидат без карточки получает пустой
 * список видов: вид не угадывается. Сбой чтения шорт-лист не роняет: строки остаются без этих
 * полей, и показ пишет «нет данных», а не «вид не указан».
 */
export async function withSupplierProfiles(
  deps: Pick<OrderCalcDeps, 'suppliers' | 'log'>,
  entries: readonly ShortlistEntry[],
  wanted: OfferingRequest,
): Promise<ShortlistEntry[]> {
  const ids = entries
    .map((entry) => entry.supplierId)
    .filter((id) => !id.startsWith(EXTERNAL_SUPPLIER_PREFIX));
  try {
    const cards = new Map(
      (ids.length === 0 ? [] : await deps.suppliers.getCards(ids)).map((card) => [card.id, card]),
    );
    const technologyKnown = technologiesOf(wanted.technology).size > 0;
    return entries.map((entry) => {
      const card = cards.get(entry.supplierId);
      const kinds = card?.supplierKinds ?? [];
      // Предложение показывается, только если карточка относит поставщика к этому виду.
      const offerings = matchOfferings(card?.offerings ?? [], wanted).filter((offering) =>
        kinds.includes(offering.kind),
      );
      return {
        ...entry,
        kinds: [...kinds],
        ...(offerings.length === 0 ? {} : { offerings }),
        ...(kinds.includes('branding') && !technologyKnown
          ? { technologyMissing: true as const }
          : {}),
      };
    });
  } catch (error) {
    deps.log?.('shortlist_profiles_failed', {
      code: isDomainError(error) ? error.code : error instanceof Error ? error.name : 'unexpected',
    });
    return [...entries];
  }
}

/** Поля форм 11.x, в которых сотрудник называет сам товар («что нужно»). */
const PRODUCT_FIELDS: ReadonlySet<string> = new Set(['product', 'item_name', 'name']);

/**
 * Текст заявки для определения вида запроса (решение 08.12.2026): товары - названия позиций и
 * поля «что нужно» формы, остальное - требования позиций и прочие поля формы. Ссылка на задачу
 * не берётся: это адрес портала, а не сведения о заказе.
 */
export function supplyTextOf(
  request: Pick<PurchaseRequest, 'items'> | null,
  form: { kind: RequestKind; values: Readonly<Record<string, string>> } | null,
): RequestSupplyText {
  const items = request?.items ?? [];
  const fields = Object.entries(form?.values ?? {}).filter(
    ([key, value]) => key !== TASK_LINK_FIELD_KEY && value.trim() !== '',
  );
  return {
    products: [
      ...items.map((item) => item.name),
      ...fields.filter(([key]) => PRODUCT_FIELDS.has(key)).map(([, value]) => value),
    ],
    details: [
      ...items.flatMap((item) => (item.requirements === undefined ? [] : [item.requirements])),
      ...fields.filter(([key]) => !PRODUCT_FIELDS.has(key)).map(([, value]) => value),
    ],
    ...(form === null ? {} : { formKind: form.kind }),
  };
}

/**
 * Виды поставщика у строк пула до отбора (решение 08.12.2026: шорт-лист строится по видам).
 * Карточки читаются одним вызовом. Кандидат без карточки получает пустой список (вид не
 * угадывается) и идёт в конец. Сбой чтения отбор не роняет: строки остаются без поля, и порядок
 * выходит прежний, без группировки по виду.
 */
export async function withPoolKinds(
  deps: Pick<OrderCalcDeps, 'suppliers' | 'log'>,
  pool: readonly ShortlistEntry[],
): Promise<ShortlistEntry[]> {
  const ids = pool
    .map((entry) => entry.supplierId)
    .filter((id) => !id.startsWith(EXTERNAL_SUPPLIER_PREFIX));
  try {
    const kinds = new Map<string, SupplierKind[]>(
      (ids.length === 0 ? [] : await deps.suppliers.getCards(ids)).map((card) => [
        card.id,
        [...(card.supplierKinds ?? [])],
      ]),
    );
    return pool.map((entry) => ({ ...entry, kinds: kinds.get(entry.supplierId) ?? [] }));
  } catch (error) {
    deps.log?.('shortlist_pool_kinds_failed', {
      code: isDomainError(error) ? error.code : error instanceof Error ? error.name : 'unexpected',
    });
    return [...pool];
  }
}
