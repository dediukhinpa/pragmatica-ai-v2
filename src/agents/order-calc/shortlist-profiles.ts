import { isDomainError } from '@business-ai/core';
import type { PurchaseRequest } from '../../kit/domain/models';
import { TASK_LINK_FIELD_KEY, type RequestKind } from '../../kit/domain/request-forms';
import type { RequestSupplyText } from '../../kit/domain/request-supply-kind';
import type { ShortlistEntry } from '../../kit/domain/shortlist';
import {
  matchOfferings,
  technologiesOf,
  type OfferingRequest,
} from '../../kit/domain/shortlist-profile';
import type { SupplierCard } from '../../kit/domain/supplier-card';
import { offerKindFit, type OfferKindPair } from './contract-offer-kind';
import { bitrixCompanyUrl } from '../shared/bitrix-link';
import { EXTERNAL_SUPPLIER_PREFIX, type OrderCalcDeps } from './deps';
import { detectShortlistKinds, shortlistRowKinds } from '../../shortlist-supplier-kinds';

/**
 * Сведения карточки для показанных строк (п.9, 01.12.2026): виды поставщика и предложения по
 * запросу. Читаются только показанные карточки, одним вызовом, после обогащения из интернета.
 */

/**
 * Что нужно, чтобы определять вид карточек без вида (Z6): прайсы, часы и журнал аудита карточек.
 * Нет прайсов или часов - вид не определяется, всё как раньше.
 */
type KindDetectDeps = Partial<Pick<OrderCalcDeps, 'prices' | 'clock' | 'supplierCards'>>;

/** Модель подбора контрактных предложений по виду (patch-145); нет - только правило слов. */
type OfferKindDeps = Partial<Pick<OrderCalcDeps, 'contractOfferKind' | 'bitrixPortalUrl'>>;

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
 * полей, и показ пишет «нет данных», а не «вид не указан». Вид карточки без вида, которой не было
 * в пуле (названные сотрудником), определяется здесь так же, как у пула (`withPoolKinds`);
 * найденное в пуле (вид или пометка «вид не определён») остаётся у строки.
 */
export async function withSupplierProfiles(
  deps: Pick<OrderCalcDeps, 'suppliers' | 'log'> & KindDetectDeps & OfferKindDeps,
  entries: readonly ShortlistEntry[],
  wanted: OfferingRequest,
  /** Отмена хода: подбор по виду (patch-145) ответа модели после неё не ждёт. */
  signal?: AbortSignal,
): Promise<ShortlistEntry[]> {
  const ids = entries
    .map((entry) => entry.supplierId)
    .filter((id) => !id.startsWith(EXTERNAL_SUPPLIER_PREFIX));
  try {
    const list = ids.length === 0 ? [] : await deps.suppliers.getCards(ids);
    const cards = new Map(list.map((card) => [card.id, card]));
    // Пока ни у одной прочитанной карточки нет связи (суточная привязка по ИНН ещё не прошла),
    // метка «нет в Битрикс24» была бы ложью у каждой строки: метку печатаем только со связью.
    const anyLinked = list.some((card) => card.bitrixCompanyId !== undefined);
    const outsidePool = new Set(
      entries.filter((entry) => entry.kinds === undefined).map((entry) => entry.supplierId),
    );
    const found = await detectShortlistKinds(
      deps,
      list.filter((card) => outsidePool.has(card.id)),
    );
    const technologyKnown = technologiesOf(wanted.technology).size > 0;
    const rows = entries.map((entry) => {
      const card = cards.get(entry.supplierId);
      return card === undefined
        ? { kinds: [] }
        : shortlistRowKinds(card, found.get(card.id), entry);
    });
    // Подбор контрактных предложений по виду (patch-145): без модели - только правило слов.
    const kindFit =
      deps.contractOfferKind === undefined
        ? undefined
        : await offerKindFit(deps, contractPairs(entries, rows, cards, wanted), signal);
    return entries.map((entry, index) => {
      const card = cards.get(entry.supplierId);
      const { kindUndetermined: _previous, ...rest } = entry;
      const row = rows[index] ?? { kinds: [] };
      const kinds = row.kinds;
      // Предложение показывается, только если карточка относит поставщика к этому виду.
      const offerings = matchOfferings(card?.offerings ?? [], wanted, kindFit).filter(
        (offering) => kinds.includes(offering.kind),
      );
      // Задача 201: метка Битрикса только у тех, чью карточку прочитали (нет id - «нет в Битриксе»).
      const bitrixUrl = bitrixCompanyUrl(deps.bitrixPortalUrl, card?.bitrixCompanyId);
      return {
        ...rest,
        ...row,
        ...(card === undefined || !anyLinked
          ? {}
          : {
              inBitrix: card.bitrixCompanyId !== undefined,
              ...(card.bitrixCompanyId === undefined
                ? {}
                : { bitrixCompanyId: card.bitrixCompanyId }),
              ...(bitrixUrl === undefined ? {} : { bitrixUrl }),
            }),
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

/**
 * Пары на подбор по виду (patch-145): контрактные предложения показанных карточек, которые
 * относят поставщика к контрактной продукции (иначе предложение всё равно не показывается), на
 * каждый товар заявки.
 */
function contractPairs(
  entries: readonly ShortlistEntry[],
  rows: ReadonlyArray<{ kinds: readonly string[] }>,
  cards: ReadonlyMap<string, SupplierCard>,
  wanted: OfferingRequest,
): OfferKindPair[] {
  const pairs: OfferKindPair[] = [];
  for (const [index, entry] of entries.entries()) {
    const card = cards.get(entry.supplierId);
    if (card === undefined || rows[index]?.kinds.includes('contract') !== true) continue;
    for (const offering of card.offerings ?? []) {
      if (offering.kind !== 'contract') continue;
      for (const product of wanted.products) pairs.push({ product, offering });
    }
  }
  return pairs;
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
  /** Уточнения сотрудника к заявке (`request-clarifications`): слова вида идут в «прочее». */
  clarifications: readonly string[] = [],
  /** Чтение уточнений моделью: в них просят найти изготовителя (D19, R2). */
  makerAskRead = false,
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
      ...clarifications,
    ],
    ...(form === null ? {} : { formKind: form.kind }),
    // Просьба найти изготовителя из слов сотрудника, записанная кодом при приёме заявки.
    ...(makerAskRead || items.some((item) => item.makerAsk === true) ? { makerAsk: true } : {}),
  };
}

/**
 * Виды поставщика у строк пула до отбора (решение 08.12.2026: шорт-лист строится по видам).
 * Карточки читаются одним вызовом. У карточки без вида код определяет вид по данным базы и
 * уверенный сразу пишет в карточку (patch-143, Z6): он учитывается в порядке этого же списка,
 * сомнение не пишется и помечается. Кандидат без карточки получает пустой список (вид не
 * угадывается) и идёт в конец. Сбой чтения отбор не роняет: строки остаются без поля, и порядок
 * выходит прежний, без группировки по виду.
 */
export async function withPoolKinds(
  deps: Pick<OrderCalcDeps, 'suppliers' | 'log'> & KindDetectDeps,
  pool: readonly ShortlistEntry[],
): Promise<ShortlistEntry[]> {
  const ids = pool
    .map((entry) => entry.supplierId)
    .filter((id) => !id.startsWith(EXTERNAL_SUPPLIER_PREFIX));
  try {
    const cards = ids.length === 0 ? [] : await deps.suppliers.getCards(ids);
    const found = await detectShortlistKinds(deps, cards);
    const rows = new Map(
      cards.map((card) => [card.id, shortlistRowKinds(card, found.get(card.id))]),
    );
    return pool.map((entry) => ({ ...entry, ...(rows.get(entry.supplierId) ?? { kinds: [] }) }));
  } catch (error) {
    deps.log?.('shortlist_pool_kinds_failed', {
      code: isDomainError(error) ? error.code : error instanceof Error ? error.name : 'unexpected',
    });
    return [...pool];
  }
}
