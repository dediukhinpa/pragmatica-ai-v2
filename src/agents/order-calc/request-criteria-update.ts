import type { PurchaseRequest, RequestCriteria } from '../../kit/domain/models';
import type { MarketPriceSample } from '../../kit/domain/market-price';
import { sharesProductWord } from '../../kit/domain/product-related';
import type { SupplierCandidate } from '../../kit/domain/shortlist';
import { matchesLocation } from '../../kit/domain/shortlist-location';
import { criteriaForItem } from '../../request-intake-grounding';
import {
  ACCURACY_RANKS,
  betterAccuracy,
  bareBudgetIn,
  extractRequestCriteria,
  sampleAccuracy,
  type CandidateAccuracy,
} from '../../request-criteria';
import type { OrderCalcDeps } from './deps';
import { patchedItem } from '../../intake-verify-patch';
import {
  loadClarificationReadings,
  loadClarifications,
  loadIntakePatch,
} from './request-clarifications';

/**
 * Критерии заявки с уточнениями сотрудника (ревью 18.12, п.7): «нет, не дороже 800 руб» после
 * принятия заявки заменяет прежний бюджет. Заявка не перезаписывается (id не меняется), уточнения
 * лежат отдельно, поэтому актуальные критерии считаются на чтении: поле из более позднего
 * уточнения заменяет поле заявки.
 */
function overridden(
  base: RequestCriteria | undefined,
  update: RequestCriteria,
): RequestCriteria {
  return { ...(base ?? {}), ...update };
}

/** Реплика называет товар позиции (общее слово-товар в любую сторону). */
function namesItem(text: string, itemName: string): boolean {
  return sharesProductWord(itemName, text) || sharesProductWord(text, itemName);
}

/** Голый бюджет уточнения для этой позиции; `undefined` - к ней не относится. */
function bareBudgetFor(
  items: PurchaseRequest['items'],
  item: PurchaseRequest['items'][number],
  text: string,
  criteria: RequestCriteria | undefined,
): number | undefined {
  const value = bareBudgetIn(text);
  if (value === undefined || criteria?.maxPrice === undefined) return undefined;
  if (items.length === 1) return value;
  const named = items.filter((other) => namesItem(text, other.name));
  return named.length > 0 ? (named.includes(item) ? value : undefined) : value;
}

/** Заявка с критериями, обновлёнными уточнениями; без уточнений - та же заявка. */
export async function withClarifiedCriteria(
  deps: Pick<OrderCalcDeps, 'state'>,
  request: PurchaseRequest,
): Promise<PurchaseRequest> {
  const clarifications = await loadClarifications(deps, request.id);
  // F21: правки проверяющего вызова ложатся последними и перекрывают слова уточнений.
  const patch = await loadIntakePatch(deps, request.id);
  if (clarifications.length === 0 && patch === undefined) return request;
  const readingOf = await loadClarificationReadings(deps, request.id);
  const names = request.items.map((item) => item.name);
  const items = request.items.map((item) => {
    let criteria = item.criteria;
    for (const text of clarifications) {
      const found =
        names.length === 1
          ? extractRequestCriteria(text, readingOf(text))
          : criteriaForItem(item.name, names, [text], readingOf);
      // «нет, до 800» без валюты: бюджет уже есть у заявки, реплика - его уточнение. При
      // нескольких позициях: если реплика называет позицию - её; иначе позиция с бюджетом
      // (единственная или все, у кого он есть: «нет, до 800» к позиции без бюджета не относится).
      const bare = bareBudgetFor(request.items, item, text, criteria);
      const update = bare === undefined ? found : { ...(found ?? {}), maxPrice: bare };
      if (update !== undefined) criteria = overridden(criteria, update);
    }
    const clarified = criteria === undefined ? item : { ...item, criteria };
    return patch === undefined ? clarified : patchedItem(clarified, patch, names.length === 1);
  });
  return { ...request, items };
}

/**
 * Критерии позиции по запросу поиска. Запрос совпадает с названием позиции - её критерии. Свой
 * запрос модели («термокружка 700 мл чёрная») ищет позицию по общему слову-товару; позиция одна
 * - её критерии; несколько подходящих - критерии не применяются (ревью 18.12, п.2).
 */
export function criteriaForItemName(
  request: PurchaseRequest,
  name: string,
): RequestCriteria | undefined {
  return positionForItemName(request, name)?.criteria;
}

/** Позиция заявки по названию товара находки; не определена (пусто, несколько) - `undefined`. */
export function positionForItemName(
  request: PurchaseRequest,
  name: string,
): PurchaseRequest['items'][number] | undefined {
  const wanted = name.trim().toLowerCase();
  const exact = request.items.find((entry) => entry.name.trim().toLowerCase() === wanted);
  if (exact !== undefined) return exact;
  if (request.items.length === 1) return request.items[0];
  const related = request.items.filter(
    (item) => sharesProductWord(item.name, name) || sharesProductWord(name, item.name),
  );
  return related.length === 1 ? related[0] : undefined;
}

/**
 * Точность цены, чью позицию заявки определить нельзя (пустое название, несколько позиций) или
 * у позиции нет критериев в заявке, где они у других есть: «неизвестно», а не «точно». Цена выше
 * любого названного в заявке бюджета - конфликт при любой позиции.
 */
function undeterminedAccuracy(
  request: PurchaseRequest,
  sample: Parameters<typeof sampleAccuracy>[1],
): CandidateAccuracy {
  const budgets = request.items.flatMap((item) => item.criteria?.maxPrice ?? []);
  const everyBudgeted = budgets.length === request.items.length && budgets.length > 0;
  if (everyBudgeted) {
    const widest = sampleAccuracy({ maxPrice: Math.max(...budgets) }, sample);
    if (widest.rank === ACCURACY_RANKS.conflict) return widest;
  }
  return { rank: ACCURACY_RANKS.unknown };
}

/**
 * В позициях названы критерии самого товара (цвет, объём, бюджет, свойство). Город, «только
 * в городе», «только в интернете», «только под заказ» критериями товара не считаются.
 */
function hasProductCriteria(request: PurchaseRequest): boolean {
  return request.items.some((item) => {
    const criteria = item.criteria;
    return (
      item.requirements !== undefined ||
      (criteria?.colors?.length ?? 0) > 0 ||
      (criteria?.volumesMl?.length ?? 0) > 0 ||
      criteria?.maxPrice !== undefined
    );
  });
}

/**
 * Точность по товару у кандидата без цены (D17, ключ 1): критериев товара в заявке нет - точная
 * категория карточки тоже точное, и тонкий ключ равен «тому же товару», иначе город и вид не
 * сработают; критерии есть, а у карточки они неизвестны - «неизвестно». Группу и случайное слово
 * сюда не пускает полоса точности: она смотрит на ярус кандидата раньше этого ранга.
 */
function withoutPriceAccuracy(request: PurchaseRequest): CandidateAccuracy {
  return { rank: hasProductCriteria(request) ? ACCURACY_RANKS.unknown : ACCURACY_RANKS.exact };
}

/** Цена кандидата в виде для оценки точности: товар, цена, ступени, признаки неточности. */
function accuracySampleOf(price: MarketPriceSample): Parameters<typeof sampleAccuracy>[1] {
  return {
    offer: price.offer,
    amount: price.amount,
    currency: price.currency,
    tiers: price.tiers,
    tierBasis: price.tierBasis,
    inexact: price.similar === true || price.approximate === true,
    qualified: price.qualifier !== undefined,
  };
}

/** Точность места поставщика: город назван, а у находки его нет - неизвестно, другой - конфликт. */
function placeAccuracy(
  city: string,
  place: { city?: string | undefined; address?: string | undefined },
): CandidateAccuracy {
  const known = (place.city ?? '').trim() !== '' || (place.address ?? '').trim() !== '';
  if (!known) return { rank: ACCURACY_RANKS.unknown };
  return { rank: matchesLocation(place, city) ? ACCURACY_RANKS.exact : ACCURACY_RANKS.conflict };
}

/**
 * Точность кандидата по критериям запроса (D5, 19.12): «точное» - только когда ВСЕ критерии
 * (товар, цвет, объём, бюджет, город) подтверждены данными самой находки; неизвестный признак -
 * не точное, конфликт ниже неизвестного. Одно правило для базы, канала и интернета: каждая
 * находка сверяется по своим данным (название товара у источника, цена и её ступени, город).
 * У поставщика несколько цен - берётся лучшая. Без цены (одна карточка) товар не подтверждён.
 * Критериев в запросе нет - кандидат остаётся как был, порядок прежний.
 */
export function withAccuracy(
  request: PurchaseRequest,
  candidates: readonly SupplierCandidate[],
): SupplierCandidate[] {
  if (request.items.every((item) => item.criteria === undefined)) return [...candidates];
  const city = request.items.find((item) => item.criteria?.city !== undefined)?.criteria?.city;
  return candidates.map((candidate) => {
    const samples: MarketPriceSample[] = [
      ...(candidate.prices ?? []),
      ...(candidate.webPrices ?? []),
      ...(candidate.webPrice === undefined
        ? []
        : [{ amount: candidate.webPrice.amount, currency: candidate.webPrice.currency }]),
    ];
    const byPrice = samples
      .map((price) => {
        const sample = accuracySampleOf(price);
        const criteria = positionForItemName(request, price.item ?? '')?.criteria;
        return criteria === undefined
          ? undeterminedAccuracy(request, sample)
          : sampleAccuracy(criteria, sample);
      })
      .reduce<CandidateAccuracy | undefined>(
        (best, next) => (best === undefined ? next : betterAccuracy(best, next)),
        undefined,
      ) ?? withoutPriceAccuracy(request);
    const place = city === undefined ? undefined : placeAccuracy(city, candidate);
    const rank = Math.max(byPrice.rank, place?.rank ?? ACCURACY_RANKS.exact);
    const gap = rank === byPrice.rank ? byPrice.gap : undefined;
    return {
      ...candidate,
      accuracy: rank,
      ...(gap === undefined ? {} : { accuracyGap: gap }),
      // Город поднял ранг: порядок отбора берёт ранг без него.
      ...(rank > byPrice.rank ? { accuracyByGoods: byPrice.rank } : {}),
    };
  });
}
