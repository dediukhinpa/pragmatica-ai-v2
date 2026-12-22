import {
  SHORTLIST_MAX_SIZE,
  mergeCandidates,
  normalizeSupplierName,
  type ShortlistEntry,
  type SourceResult,
} from '../../kit/domain/shortlist';
import { latestPerLine } from '../../kit/domain/latest-price';
import {
  productQueryWithoutPackaging,
  significantProductTokens,
  wordStartShare,
} from '../../kit/domain/product-search';
import { type MarketPriceSample } from '../../kit/domain/market-price';
import { type PriceItem } from '../../kit/domain/models';
import { type SupplierCard } from '../../kit/domain/supplier-card';
import { stableHash } from '@business-ai/core';
import { EXTERNAL_SUPPLIER_PREFIX, type OrderCalcDeps } from './deps';
import { articleSampleOf, candidateOfCard, priceSampleOf, stockArticlesOf } from './search-sources';
import { rateSupplierCards } from './supplier-rating';
import { cardsBySimilarName } from '../suppliers/supplier-near-name';
import { needsNameClarification, unclearNameText } from './suspicious-file-card';

/**
 * Поставщики, которых сотрудник явно назвал в заявке или сообщении («подготовь запрос ТЕСТ
 * Поставщик А»). Такие карточки базы добавляются в шорт-лист вне лимита ранжирования: иначе
 * дорогой поставщик вытеснялся дешёвыми, а выбрать можно только из шорт-листа (бой 29.10).
 * Ранжирование остальных не меняется.
 */

/** Сколько названных поставщиков принимается за одну сборку. */
export const NAMED_SUPPLIERS_MAX = SHORTLIST_MAX_SIZE;
/** Наибольшая длина одного названия или id (длиннее - не название, а текст). */
export const NAMED_SUPPLIER_MAX_LENGTH = 200;
/** Сколько карточек показывается модели для уточнения неоднозначного названия. */
export const NAMED_SUPPLIER_CANDIDATES_MAX = 10;
/** Оценка релевантности строки, добавленной не поиском: место ей даёт не оценка. */
const NAMED_CARD_SCORE = 0;

/** Итог по одному названию для модели. */
export interface NamedSupplierOutcome {
  /** Название или id, как передала модель. */
  name: string;
  /**
   * `added` - строка в шорт-листе; `not_found` - карточки нет; `ambiguous` - подходят
   * несколько карточек (см. `candidates`), не угадываем. Карточка «не работаем», названная
   * сотрудником, тоже `added`, но с `inactive: true` (решение владельца, этап 181).
   */
  status: 'added' | 'not_found' | 'ambiguous' | 'unclear_name';
  /** `unclear_name`: что сказать сотруднику - строка в шорт-лист не ставится. */
  message?: string | undefined;
  /** Карточка названного поставщика со статусом «не работаем»; строка всё равно добавлена. */
  inactive?: true | undefined;
  supplierId?: string | undefined;
  candidates?: Array<{ supplierId: string; name: string }> | undefined;
  /** `ambiguous` по похожему названию (опечатка): спроси «вы имели в виду …?» (patch-173). */
  nearName?: true | undefined;
}

/** Строки названных поставщиков и итоги по каждому названию. */
export interface NamedSuppliers {
  /** Строки в порядке названий, без повторов, с пометкой `namedByManager`. */
  entries: ShortlistEntry[];
  /** Сколько строк собрано не из результатов поиска (их не было среди найденных). */
  outsideResults: number;
  /**
   * Сколько названных «не работаем» автоматический отбор уже посчитал исключёнными: из
   * `excludedInactive` их надо вычесть (счётчик - только про автоматически исключённых).
   */
  inactiveInResults: number;
  outcomes: NamedSupplierOutcome[];
}

export type CardMatch =
  | { kind: 'card'; card: SupplierCard }
  | { kind: 'none' }
  | { kind: 'ambiguous'; cards: SupplierCard[]; near?: true };

/**
 * Совпадение для подбора: карточки с неуточнённым названием выбывают. Других нет - `unclear`
 * (сотруднику объясняют, что исправить); сам `findCard` их отдаёт, чтобы было что исправлять.
 */
export function clearMatch(
  match: CardMatch,
): CardMatch | { kind: 'unclear'; card: SupplierCard } {
  if (match.kind === 'none') return match;
  if (match.kind === 'card') {
    return needsNameClarification(match.card) ? { kind: 'unclear', card: match.card } : match;
  }
  const cards = match.cards.filter((card) => !needsNameClarification(card));
  if (cards.length === match.cards.length) return match;
  const [first] = cards;
  if (first === undefined) {
    // Похожее название сотрудник не называл: про чужую карточку не объясняем (пакет 86).
    if (match.near === true) return { kind: 'none' };
    const [hidden] = match.cards;
    return hidden === undefined ? { kind: 'none' } : { kind: 'unclear', card: hidden };
  }
  return cards.length === 1 && match.near !== true
    ? { kind: 'card', card: first }
    : { ...match, cards };
}

/** Карточки по подстроке названия: сначала как написано, затем без формы и кавычек. */
async function searchByName(
  deps: Pick<OrderCalcDeps, 'suppliers'>,
  name: string,
): Promise<SupplierCard[]> {
  // На один больше предела: так видно, что карточек больше, чем покажем.
  const limit = NAMED_SUPPLIER_CANDIDATES_MAX + 1;
  const found = await deps.suppliers.searchCards({ query: name, limit });
  if (found.length > 0) return found;
  // «ООО ТЕСТ Поставщик А» не входит подстрокой в «ООО «ТЕСТ Поставщик А»»: кавычки и
  // юридическая форма мешают, нормализованное название - входит.
  const normalized = normalizeSupplierName(name);
  if (normalized === '' || normalized === name.trim().toLowerCase()) return found;
  return deps.suppliers.searchCards({ query: normalized, limit });
}

/**
 * Ничего не нашлось по подстроке: похожие названия (опечатки, падежи, patch-173) - только
 * варианты «вы имели в виду …?» (`near`), ни один не берётся сам. Сбой обхода - как раньше.
 */
async function similarCards(
  deps: Pick<OrderCalcDeps, 'suppliers'>,
  name: string,
): Promise<CardMatch> {
  const cards = await cardsBySimilarName(deps.suppliers, name).catch(() => []);
  return cards.length === 0 ? { kind: 'none' } : { kind: 'ambiguous', cards, near: true };
}

/**
 * Карточка по id либо по названию существующим поиском карточек. Одна карточка с тем же
 * нормализованным названием - она; иначе единственная найденная; несколько - неоднозначно.
 */
// Нужны только карточки: общий поиск (suppliers/supplier-lookup.ts) зовёт без deps заказа.
export async function findCard(
  deps: Pick<OrderCalcDeps, 'suppliers'>,
  name: string,
  /** `suggest: false` - сверка кодом без вопроса сотруднику: похожие названия не нужны. */
  options: { suggest?: boolean } = {},
): Promise<CardMatch> {
  const byId = await deps.suppliers.getCard(name);
  if (byId !== null) return { kind: 'card', card: byId };
  const found = await searchByName(deps, name);
  const wanted = normalizeSupplierName(name);
  const exact = found.filter((card) => normalizeSupplierName(card.name) === wanted);
  const [onlyExact] = exact;
  if (exact.length === 1 && onlyExact !== undefined) return { kind: 'card', card: onlyExact };
  const [only] = found;
  if (found.length === 1 && only !== undefined) return { kind: 'card', card: only };
  if (found.length === 0) {
    return options.suggest === false ? { kind: 'none' } : similarCards(deps, name);
  }
  const cards = (exact.length > 1 ? exact : found).slice(0, NAMED_SUPPLIER_CANDIDATES_MAX);
  return { kind: 'ambiguous', cards };
}

/** Цены и артикулы одной карточки по позициям заявки. */
interface CardPrices {
  prices: MarketPriceSample[];
  articles: MarketPriceSample[];
}

/**
 * Цены поставщика по позициям заявки из его прайса: строки, где совпали ВСЕ значимые слова
 * позиции по началу слова (без тары), лучшая - самая дешёвая в каждой валюте. Нужны, когда
 * поиск по базе поставщика не вернул: он берёт по позиции только самых дешёвых. Все такие
 * строки идут ещё и артикулами.
 */
export async function pricesOfCard(
  deps: OrderCalcDeps,
  supplierId: string,
  positions: readonly string[],
): Promise<CardPrices> {
  const samples: MarketPriceSample[] = [];
  const articles: MarketPriceSample[] = [];
  if (positions.length === 0) return { prices: samples, articles };
  // Этап 161: по каждой позиции прайса - строка самого свежего прайса, не минимум по истории.
  const rows = latestPerLine(await deps.prices.listBySupplier(supplierId), (row) => row);
  for (const position of positions) {
    const tokens = significantProductTokens(productQueryWithoutPackaging(position));
    if (tokens.length === 0) continue;
    const best = new Map<string, PriceItem>();
    for (const row of rows) {
      if (wordStartShare(tokens, row.productName, row.sku) < 1) continue;
      articles.push(articleSampleOf(position, row, deps.clock.now()));
      const current = best.get(row.currency);
      if (current === undefined || row.price < current.price) best.set(row.currency, row);
    }
    for (const row of best.values()) samples.push(priceSampleOf(position, row, deps.clock.now()));
  }
  return { prices: samples, articles };
}

/**
 * Строка шорт-листа для карточки тем же слиянием, что и у остальных: кандидаты поиска этого
 * поставщика (и веб с тем же названием), а не найден поиском - кандидат из карточки с ценами
 * его прайса. Карточка «не работаем» названа сотрудником самим, поэтому слияние её не
 * исключает: статус кандидатов подменяется на действующий, строка получает `namedInactive`.
 */
async function entryOfCard(
  deps: OrderCalcDeps,
  card: SupplierCard,
  results: readonly SourceResult[],
  positions: readonly string[],
): Promise<{ entry: ShortlistEntry | null; inResults: boolean; countedInactive: boolean }> {
  const wanted = normalizeSupplierName(card.name);
  const isInactive = card.status === 'inactive';
  const own = results.map((result) => ({
    ...result,
    candidates: result.candidates
      .filter(
        (candidate) =>
          candidate.supplierId === card.id ||
          (candidate.supplierId === undefined && normalizeSupplierName(candidate.name) === wanted),
      )
      .map((candidate) =>
        isInactive && candidate.status === 'inactive'
          ? { ...candidate, status: 'active' as const }
          : candidate,
      ),
  }));
  const inResults = own.some((result) =>
    result.candidates.some((candidate) => candidate.supplierId === card.id),
  );
  // Автоотбор в `mergeCandidates` посчитал эту карточку исключённой, только если её кандидат
  // пришёл из успешного источника.
  const countedInactive =
    isInactive &&
    results.some(
      (result) =>
        result.status === 'ok' &&
        result.candidates.some((candidate) => candidate.supplierId === card.id),
    );
  const extra: SourceResult[] = [];
  if (!inResults) {
    const rating = (await rateSupplierCards(deps, [card])).get(card.id) ?? { value: null };
    const { prices, articles } = await pricesOfCard(deps, card.id, positions);
    extra.push({
      source: 'knowledge',
      status: 'ok',
      candidates: [candidateOfCard(
          card,
          NAMED_CARD_SCORE,
          rating,
          prices,
          undefined,
          deps.clock.now(),
          articles,
        )].map((candidate) =>
          isInactive ? { ...candidate, status: 'active' as const } : candidate,
        ),
    });
  }
  const merged = mergeCandidates([...extra, ...own], {
    limit: 1,
    externalId: (normalized) => `${EXTERNAL_SUPPLIER_PREFIX}${stableHash(normalized)}`,
  });
  const [entry] = merged.entries;
  if (entry === undefined) return { entry: null, inResults, countedInactive };
  // Найден, но без цены (через базу знаний или карточку, а не прайс): цены берутся из его
  // прайса. Иначе у «ТЕСТ Поставщик А» с прайсом 310 ₽ в шорт-листе было «нет данных» (29.10).
  const hasPrices = (entry.prices ?? []).length > 0;
  const found =
    inResults && !hasPrices ? await pricesOfCard(deps, card.id, positions) : undefined;
  const prices = found?.prices ?? [];
  // Артикулы, найденные поиском, не подменяются: строки прайса их только дополняют.
  const articles = stockArticlesOf(card, [...(entry.articles ?? []), ...(found?.articles ?? [])]);
  return {
    entry: {
      ...entry,
      ...(prices.length > 0 ? { prices } : {}),
      ...(articles.length > 0 ? { articles } : {}),
      namedByManager: true,
      ...(isInactive ? { namedInactive: true as const } : {}),
    },
    inResults,
    countedInactive,
  };
}

/**
 * Найти карточки названных сотрудником поставщиков и собрать их строки. Карточка «не работаем» тоже
 * добавляется, с пометкой. Названия без карточки
 * и неоднозначные не добавляются: модель уточняет у сотрудника по `outcomes`.
 */
export async function namedSupplierEntries(
  deps: OrderCalcDeps,
  names: readonly string[],
  results: readonly SourceResult[],
  positions: readonly string[],
): Promise<NamedSuppliers> {
  const entries: ShortlistEntry[] = [];
  const outcomes: NamedSupplierOutcome[] = [];
  let outsideResults = 0;
  let inactiveInResults = 0;
  const seen = new Set<string>();
  for (const raw of names) {
    const name = raw.trim();
    if (name === '') continue;
    const match = clearMatch(await findCard(deps, name));
    if (match.kind === 'unclear') {
      const { card } = match;
      const message = unclearNameText(card.name);
      outcomes.push({ name, status: 'unclear_name', supplierId: card.id, message });
      continue;
    }
    if (match.kind === 'none') {
      outcomes.push({ name, status: 'not_found' });
      continue;
    }
    if (match.kind === 'ambiguous') {
      const candidates = match.cards.map((card) => ({ supplierId: card.id, name: card.name }));
      outcomes.push({
        name,
        status: 'ambiguous',
        candidates,
        ...(match.near === true ? { nearName: true as const } : {}),
      });
      continue;
    }
    const { card } = match;
    if (seen.has(card.id)) {
      outcomes.push({ name, status: 'added', supplierId: card.id });
      continue;
    }
    seen.add(card.id);
    const { entry, inResults, countedInactive } = await entryOfCard(deps, card, results, positions);
    if (entry === null) {
      outcomes.push({ name, status: 'not_found', supplierId: card.id });
      continue;
    }
    entries.push(entry);
    if (!inResults) outsideResults += 1;
    if (countedInactive) inactiveInResults += 1;
    outcomes.push({
      name,
      status: 'added',
      supplierId: card.id,
      ...(entry.namedInactive === true ? { inactive: true as const } : {}),
    });
  }
  return { entries, outsideResults, inactiveInResults, outcomes };
}
