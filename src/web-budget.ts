import type { PurchaseRequest } from './kit/domain/models';
import type { MarketPriceSample } from './kit/domain/market-price';
import type { SupplierCandidate } from './kit/domain/shortlist';

/**
 * Бюджет заявки для цен из интернета (.83, блокер S3). Строки прайса базы бюджетом отсекает
 * `withCriteria` в поиске по базе; цены веб-кандидатов (`webPrices`, `webPrice`) этот путь не
 * проходили, и в списке стояли цены выше «не дороже N». Условие числовое, без слов и модели:
 * цена в рублях, самая низкая (основная или ступень тиража) выше `maxPrice` - цена снимается.
 */

/** Валюты, в которых бюджет сравнивается (как в `rowCriteriaVerdict`). */
const BUDGET_CURRENCIES: ReadonlySet<string> = new Set(['RUB', 'RUR']);
/** Сколько ближайших по цене кандидатов остаётся, когда все дороже бюджета (как у базы). */
const OVER_BUDGET_KEPT = 5;

/** Бюджет позиции по названию цены; нет названия или позиции - единственный бюджет заявки. */
function budgetOf(request: PurchaseRequest, item: string | undefined): number | undefined {
  const priced = request.items.filter((entry) => entry.criteria?.maxPrice !== undefined);
  const named = item === undefined
    ? undefined
    : priced.find((entry) => entry.name.trim().toLowerCase() === item.trim().toLowerCase());
  const own = named ?? (priced.length === 1 ? priced[0] : undefined);
  return own?.criteria?.maxPrice;
}

/** Самая низкая цена: основная и ступени по количеству (ступени по сумме заказа - не цены). */
function lowestOf(price: Pick<MarketPriceSample, 'amount' | 'tiers' | 'tierBasis'>): number {
  const tiers = price.tierBasis === 'order_sum' ? [] : (price.tiers ?? []);
  return Math.min(price.amount, ...tiers.map((tier) => tier.price));
}

/** Цена в рублях дороже бюджета позиции. */
function isOver(request: PurchaseRequest, price: MarketPriceSample): boolean {
  const budget = budgetOf(request, price.item);
  if (budget === undefined || !BUDGET_CURRENCIES.has(price.currency.trim().toUpperCase())) {
    return false;
  }
  return lowestOf(price) > budget;
}

/** Цены кандидата: массив по позициям либо единственная цена прежней записи. */
function pricesOf(candidate: SupplierCandidate): MarketPriceSample[] {
  if (candidate.webPrices !== undefined && candidate.webPrices.length > 0) {
    return [...candidate.webPrices];
  }
  const single = candidate.webPrice;
  return single === undefined ? [] : [{ ...single }];
}

/**
 * Снять цены интернета дороже бюджета. Кандидат, у которого сняты все цены, не показывается.
 * Если дороже бюджета все кандидаты с ценой, молча не прячем (как у базы): остаются ближайшие
 * по цене с пометкой «дороже бюджета N ₽». Кандидат без цен остаётся как был.
 */
export function withWebBudget(
  request: PurchaseRequest,
  candidates: readonly SupplierCandidate[],
): SupplierCandidate[] {
  const hasBudget = request.items.some((item) => item.criteria?.maxPrice !== undefined);
  if (!hasBudget) return [...candidates];
  const judged = candidates.map((candidate) => {
    const prices = pricesOf(candidate);
    const within = prices.filter((price) => !isOver(request, price));
    return { candidate, prices, within };
  });
  const priced = judged.filter(({ prices }) => prices.length > 0);
  const anyWithin = priced.some(({ within }) => within.length > 0);
  if (priced.length > 0 && !anyWithin) {
    const nearest = [...priced]
      .sort((a, b) => lowestOf(a.prices[0] as MarketPriceSample)
        - lowestOf(b.prices[0] as MarketPriceSample))
      .slice(0, OVER_BUDGET_KEPT);
    const kept = new Set(nearest.map(({ candidate }) => candidate));
    return judged.flatMap(({ candidate, prices }) => {
      if (prices.length === 0) return [candidate];
      if (!kept.has(candidate)) return [];
      const budget = budgetOf(request, prices[0]?.item);
      const gradeReason = `дороже бюджета ${budget ?? ''} ₽`.trim();
      return [{
        ...candidate,
        webPrices: prices.map((price) => ({
          ...price,
          approximate: true as const,
          similar: true as const,
          gradeReason,
        })),
        webPrice: undefined,
      }];
    });
  }
  return judged.flatMap(({ candidate, prices, within }) => {
    if (prices.length === 0) return [candidate];
    if (within.length === 0) return [];
    if (within.length === prices.length) return [candidate];
    const { webPrice: _single, ...rest } = candidate;
    return [{ ...rest, webPrices: within }];
  });
}
