import { z } from 'zod';
import { DomainError, isDomainError, stableHash } from '@business-ai/core';
import {
  CARD_WEB_MARK_FIELDS,
  SUPPLIER_SOURCES,
  UNCHECKED_GOODS_POLICY,
  type CardWebMarkField,
  normalizeSupplierName,
  type SourceResult,
  type FileOrigin,
  type SupplierCandidate,
  type SupplierSource,
} from '../../kit/domain/shortlist';
import { isStalePrice, latestPerLine } from '../../kit/domain/latest-price';
import { leadTimeOrUndefined, priceDateNotInFuture } from '../../kit/domain/lead-time';
import { supplierFromCard, webMarkOf, type SupplierCard } from '../../kit/domain/supplier-card';
import { contactsLineOf } from '../../kit/domain/contact-phone';
import { cardPlace } from '../../kit/domain/supplier-card-extra';
import {
  cardInCategoryGroup,
  categoryGroupOf,
  categoryGroupSentence,
  matchedCategoryGroupLabels,
  shortWordList,
  type CategoryGroup,
} from '../../kit/domain/category-groups';
import {
  productQueryWithoutPackaging,
  pathTokensOf,
  significantProductTokens,
  splitProductParts,
  wordStartMatches,
  wordStartShare,
} from '../../kit/domain/product-search';
import { type PriceItem, type PriceTier, type PurchaseRequest } from '../../kit/domain/models';
import {
  PRICE_FILE_LABEL_MAX_CHARS,
  formatPriceAmount,
  type MarketPriceSample,
} from '../../kit/domain/market-price';
import { pickStockFields } from '../../kit/domain/price-stock';
import { articleDescription, pickArticles } from '../../kit/domain/shortlist-articles';
import { articleLinkOnSite, linkInPriceRow } from '../../kit/domain/article-link';
import type { KnowledgeScope } from '../../kit/ports/knowledge-search.owned';
import type {
  SemanticSupplierSearch,
  SupplierCardQuery,
} from '../../kit/ports/repositories.owned';
import {
  POSITION_POOL_MAX,
  REGION_ONLY_MAX,
  SEMANTIC_LIST_MAX,
  SEMANTIC_POOL_MAX,
  fuseRanked,
} from '../../kit/domain/semantic-suppliers';
import { entryPlaceVerdict, shortlistPlaceOf } from '../../shortlist-place';
import { defineTool } from '@business-ai/core';
import type { ToolContext } from '@business-ai/core';
import { similarSupplyValues } from '../suppliers/supplier-near-name';
import { KNOWLEDGE_REFERENCE_LIMIT, SOURCE_RESULT_LIMIT, type OrderCalcDeps } from './deps';
import {
  assertExternalQuery,
  externalQueryProblem,
  requirementsForModel,
  WEB_SEARCH_MAX_PER_TURN,
  webSearchLimitReason,
  mapPool,
  runAuditedWebSearch,
} from '@business-ai/core';
import { saveSourceResult } from './state';
import { loadClarificationReadings, loadClarifications } from './request-clarifications';
import { sourceFromClarifications } from './supplier-source-intent';
import {
  findUnconfirmedPrice,
  formatUnconfirmedPrice,
  listProposals,
  type PriceProposal,
} from '../prices/price-proposals';
import { rateSupplierCards, type CardRating } from './supplier-rating';
import { traitsOfItem } from '../../candidate-verdict-apply';
import { VERDICT_POSITION_MAX } from '../../candidate-verdict';
import {
  markWebFields,
  planRetryWebQueries,
  planWebQueries,
  webProductName,
  type WebFound,
} from './web-enrichment';
import { enrichCandidatesWithinReserve } from './web-details';
import { TIME_RESERVE_REASON } from './turn-reserve';
import { refineWebHits, type RefinedWebHits } from './web-hits';
import type { GradedPriceRow } from './price-relevance';
import { sharesProductWord } from '../../kit/domain/product-related';
import { runTelegramSource } from './telegram-source';
import {
  RARE_DEFINITION_MAX_CARDS,
  cardFit,
  definitionProbes,
  itemSubjects,
  namesDefinition,
  probeRootOf,
  rareDefinitions,
  sameRowsFirst,
  type CardFit,
} from '../../product-phrase';
import {
  criteriaForItemName,
  positionForItemName,
  withAccuracy,
  withClarifiedCriteria,
} from './request-criteria-update';
import {
  CRITERIA_FIT_RANK,
  rowCriteriaVerdict,
  type RequestCriteria,
} from '../../request-criteria';
import { runTurnWebSearch } from '../../web-search-turn';
import { withWebBudget } from '../../web-budget';
import { wordInLastReply } from '../../reply-grounding';
import { confirmCardsOnSite } from '../../card-site-proof';
import {
  needsNameClarification,
  unclearSupplierIds,
  withoutUnclearRows,
} from './suspicious-file-card';
import { sectionOfFile } from '../../file-origin-note';
import { isFolderSectionCard, loadFileSupplier } from '../../price-file-supplier';

/** Код причины недоступности, если ошибка не доменная. */
const UNEXPECTED_REASON = 'unexpected';
/** Причина неполной выдачи: часть запросов пропущена из-за предела запросов за вызов. */
const QUERIES_CAPPED_REASON = 'queries_capped';

/** Сколько позиций заявки обходятся одновременно: пул соединений с БД всего из 4. */
const KNOWLEDGE_SEARCH_CONCURRENCY = 3;
/** Адрес электронной почты в тексте подсказки (письма из почты лежат в базе знаний как есть). */
const HINT_EMAIL = /[\p{L}\p{N}._%+-]+@[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)+/gu;
/** Заменитель адреса в подсказке. */
const HINT_EMAIL_MASK = '[почта]';
/** Подсказка без адресов почты: находка из письма остаётся, адрес сотруднику и модели не идёт. */
function hintWithoutMail(snippet: string): string {
  return snippet.replace(HINT_EMAIL, HINT_EMAIL_MASK);
}

/** Порядок идентификаторов по возрастанию (для устойчивой сортировки). */
function compareIds(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Код ошибки для лога: код доменной ошибки либо имя класса, без текста сообщения. */
function failureCode(error: unknown): string {
  if (isDomainError(error)) return error.code;
  return error instanceof Error ? error.name : UNEXPECTED_REASON;
}

/** Результат поиска по источнику: кандидаты и, если выдача неполная, код причины. */
interface PartialFind {
  candidates: SupplierCandidate[];
  reason?: string | undefined;
  /** Модель отвергла все найденные сайты, повтор поиска тоже ничего не дал (R7). */
  webAllRejected?: true | undefined;
  /** Проверка найденных сайтов моделью не сработала: сайты не показаны, повтор не нужен. */
  webCheckFailed?: true | undefined;
}

/** Хост ссылки без `www.`: по нему повтор отличает сайты, уже отвергнутые первой выдачей. */
function hostKeyOf(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase().replace(/^www\./, '');
  } catch {
    return url;
  }
}

/**
 * Ход отменён. Отдельная функция: отмена приходит во время `await`, а повторная проверка поля
 * в одной функции сужается компилятором до `false`.
 */
function isAborted(context: ToolContext): boolean {
  return context.signal?.aborted === true;
}

/**
 * Повтор веб-поиска другими словами (R7), когда модель отвергла все сайты первой выдачи. Запросы
 * строит `planRetryWebQueries` (прежние ей показаны), число поисков не больше остатка лимита хода
 * (`room`), находки проверяет тот же `refineWebHits`. Отмена хода, исчерпанный лимит, отсутствие
 * новых слов - повтора нет (`null`): вызывающий код отвечает «подходящих не нашли».
 */
async function retryRejectedWebSearch(
  deps: OrderCalcDeps,
  context: ToolContext,
  request: PurchaseRequest,
  tried: readonly WebFound[],
  usedQueries: readonly string[],
  room: number,
): Promise<RefinedWebHits | null> {
  if (room <= 0 || isAborted(context)) return null;
  const planned = await planRetryWebQueries(deps, request, usedQueries, context.signal);
  if (planned === null || isAborted(context)) return null;
  const seen = new Set(tried.map(({ hit }) => hostKeyOf(hit.url)));
  const again: WebFound[] = [];
  for (const query of withRequestCity(request, planned).slice(0, room)) {
    if (isAborted(context)) return null;
    let hits: Awaited<ReturnType<typeof runAuditedWebSearch>>['hits'];
    try {
      // F25: плановый запрос повтора просит широкую выдачу.
      ({ hits } = await runTurnWebSearch(deps, context, query, {
        limit: SOURCE_RESULT_LIMIT,
        wide: true,
      }));
    } catch (error) {
      // Лимит или сбой посреди повтора: что набрано - проверяется, дальше не ищем.
      deps.log?.('web_retry_search_stopped', { code: webSearchLimitReason(error) ?? 'error' });
      break;
    }
    hits.forEach((hit, index) => {
      const host = hostKeyOf(hit.url);
      if (hit.title.trim() === '' || seen.has(host)) return;
      seen.add(host);
      again.push({
        candidate: { name: hit.title, reference: hit.url, score: rankScore(index, hits.length) },
        hit,
      });
    });
  }
  if (again.length === 0 || isAborted(context)) return null;
  return refineWebHits(deps, context, request, again);
}

/** Код причины недоступности источника: лимит веб-поиска назван своим кодом. */
function failureReason(error: unknown): string {
  // Исчерпанная квота Яндекса получает свой код: по нему ответ покажет одну понятную строку.
  const limit = webSearchLimitReason(error);
  if (limit !== undefined) return limit;
  return isDomainError(error) ? error.code : UNEXPECTED_REASON;
}

/** Что агент видит после поиска по источнику: счётчики и статус, без названий и контактов. */
interface SearchOutput {
  source: SupplierSource;
  status: 'ok' | 'unavailable';
  reason?: string | undefined;
  found: number;
  /** Сколько найденных поставщиков исключено из шорт-листа: у карточки «не работаем». */
  excludedInactive?: number | undefined;
  references: Array<{ documentId: string; snippet: string }>;
  /**
   * Позиция - общая товарная группа: карточки искались и по её видам. «Товарная группа «…» -
   * искала: …» - слова словаря, без значений базы.
   */
  searchedWords?: string | undefined;
  /** Запрос модели не использован: поиск шёл по названиям позиций (жалоба 10, ревью .72). */
  queryNote?: string | undefined;
  /** Ничего не найдено: в базе есть похожие категории - возможно опечатка (patch-178). */
  didYouMeanValues?: string[] | undefined;
  /** Все цены выше бюджета сотрудника: показаны ближайшие, об этом надо сказать (ревью п.6). */
  budgetNote?: string | undefined;
}

const searchOutputSchema = z.object({
  source: z.enum(SUPPLIER_SOURCES),
  status: z.enum(['ok', 'unavailable']),
  reason: z.string().optional(),
  found: z.number().int().nonnegative(),
  excludedInactive: z.number().int().positive().optional(),
  references: z.array(z.object({ documentId: z.string(), snippet: z.string() })),
  searchedWords: z.string().optional(),
  queryNote: z.string().optional(),
  didYouMeanValues: z.array(z.string()).optional(),
  budgetNote: z.string().optional(),
});

interface SearchInput {
  requestId: string;
  /** Внутренний признак (не из схемы): query дополняет названия позиций, а не заменяет их. */
  withNames?: boolean | undefined;
  /** Свой запрос вместо названий позиций заявки (например, после уточнения менеджера). */
  query?: string | undefined;
}
const searchInputSchema = z.object({
  requestId: z.string().min(1),
  query: z.string().min(1).optional(),
});

/** Раздел базы знаний, которым можно ограничить подсказки-документы. */
const KNOWLEDGE_SECTIONS = ['suppliers'] as const;

interface KnowledgeSearchInput extends SearchInput {
  /** `suppliers` - подсказки только из раздела поставщиков (файлы и заметки карточек). */
  section?: (typeof KNOWLEDGE_SECTIONS)[number] | undefined;
  /** Подсказки только из документов одного поставщика (включает раздел поставщиков). */
  supplierId?: string | undefined;
}

/**
 * Условия внутреннего запуска поиска по базе («ещё 10», этап 8z). Не часть схемы инструмента:
 * модель их не задаёт. Без них поиск прежний: предел `SOURCE_RESULT_LIMIT`, результат
 * сохраняется в состоянии заявки, закрытый канал Telegram опрашивается.
 */
export interface KnowledgeSearchOptions {
  /** Предел кандидатов на позицию вместо `SOURCE_RESULT_LIMIT`. */
  resultLimit?: number | undefined;
  /**
   * Забрать результат вызывающему: в `order-calc:source` он не пишется (сохранённая первая
   * выдача не затирается), канал Telegram не опрашивается.
   */
  capture?: ((result: SourceResult) => void) | undefined;
}
const knowledgeSearchInputSchema = searchInputSchema.extend({
  section: z.enum(KNOWLEDGE_SECTIONS).optional(),
  supplierId: z.string().min(1).optional(),
});

/** Область поиска подсказок; undefined - вся база знаний, как раньше. */
function knowledgeScopeOf(input: KnowledgeSearchInput): KnowledgeScope | undefined {
  if (input.supplierId !== undefined) return { supplierId: input.supplierId };
  return input.section === 'suppliers' ? { suppliersOnly: true } : undefined;
}

/** Вес оценки кандидата, найденного только по карточке: слабее, чем совпадение по прайсу. */
const CARD_MATCH_WEIGHT = 0.5;
/** Вес оценки поставщика, найденного только по документу-подсказке: слабее карточки. */
const DOCUMENT_MATCH_WEIGHT = 0.25;
/** Сколько документов раздела поставщиков берётся по каждому запросу в кандидаты. */
const DOCUMENT_CANDIDATES_PER_QUERY = 5;
/** Сколько поставщиков, найденных ТОЛЬКО по документам, попадает в результат (против шума). */
const DOCUMENT_ONLY_MAX = 5;
/** Сколько карточек берёт каждый запрос поиска по карточкам (до отбора по товару и оценке). */
const CARD_SEARCH_LIMIT = 60;
/** Сколько значимых слов одного запроса используется для поиска по карточкам. */
const CARD_TOKENS_PER_QUERY = 4;

/**
 * Слова запроса для поиска по карточкам: только значимые (без предлогов, упаковки и чисел),
 * в виде основ без «ё». Короткие товары («мёд», «чай», «сыр») не теряются, но ищутся по началу
 * слова (`wordStart`), а не подстрокой.
 */
function cardTokens(query: string): string[] {
  return significantProductTokens(query).slice(0, CARD_TOKENS_PER_QUERY);
}

/** Сколько значимых слов позиции должно найтись у карточки, если слово не одно. */
const CARD_MIN_MATCHED_TOKENS = 2;

/** От этой длины токен сравнивается с допуском на окончание («чайна» ~ «чайные»). */
const CARD_LOOSE_TOKEN_MIN = 4;
/** Слово карточки при таком допуске не длиннее токена больше чем на столько знаков. */
const CARD_LOOSE_EXTRA_CHARS = 1;
const WORD_SPLIT = /[^\p{L}\p{N}]+/u;

/** Длина общего начала двух строк. */
function commonPrefixLength(a: string, b: string): number {
  let length = 0;
  while (length < a.length && length < b.length && a[length] === b[length]) length += 1;
  return length;
}

/**
 * Слово карточки соответствует токену запроса: по началу слова либо, для длинных токенов, с
 * допуском на окончание (основа «чайна» от «чайная» не начало слова «чайные»). Токены короче
 * четырёх знаков («мёд», «чай») идут только по строгому правилу, иначе «мед» нашёл бы «медаль».
 */
function cardTokenMatches(token: string, text: string): boolean {
  if (wordStartMatches(token, text)) return true;
  if (token.length < CARD_LOOSE_TOKEN_MIN) return false;
  const need = token.length - 1;
  return text
    .toLowerCase()
    .replaceAll('ё', 'е')
    .split(WORD_SPLIT)
    .some(
      (word) =>
        word.length <= token.length + CARD_LOOSE_EXTRA_CHARS &&
        commonPrefixLength(token, word) >= need,
    );
}

/**
 * Карточка подходит по товару, а не по одному слову признака (разбор 29.10: «Златоустовский
 * клинок» нашёлся на «ароматическая свеча» по слову «ароматический», РЧК - на «чайная пара»).
 * Подходит, если все значимые слова фразы (название позиции или короткий запрос) есть в названии
 * или категориях карточки - «категория/название целиком», либо в названии, категориях и брендах
 * совпало не меньше двух значимых слов позиции. Позиция из одного слова ищется по этому слову.
 */
function cardMatchesProduct(card: SupplierCard, phrases: readonly string[]): boolean {
  const title = [card.name, ...card.supplies.categories].join(' ');
  const whole = [title, ...card.supplies.brands].join(' ');
  // Перечень («подвесы и обвесы»): карточке достаточно подойти хотя бы одному предмету.
  const subjects = [...new Set(phrases.flatMap((phrase) => [phrase, ...itemSubjects(phrase)]))];
  return subjects.some((phrase) => {
    const tokens = significantProductTokens(phrase);
    if (tokens.length === 0) return false;
    if (tokens.every((token) => cardTokenMatches(token, title))) return true;
    const matched = tokens.filter((token) => cardTokenMatches(token, whole)).length;
    return matched >= Math.min(CARD_MIN_MATCHED_TOKENS, tokens.length);
  });
}

/** Карточка, подошедшая позиции; `group` - подошла только по товарной группе позиции. */
interface CardMatch {
  card: SupplierCard;
  group?: CategoryGroup | undefined;
  /** Спорные записи карточки: тот ли это товар, решает модель (`card-fit-check`). */
  disputed?: readonly string[] | undefined;
  /** Группа спорной карточки: по ней она остаётся, если модель отсеет по товару. */
  groupIfRejected?: CategoryGroup | undefined;
  /** Карточка подошла только по редкому определению позиции (предмет в записях не назван). */
  byDefinition?: true | undefined;
  /**
   * Бесспорно подошла по предмету, и записи называют редкое определение позиции (жалоба 10, D12):
   * подтверждены оба. Решение о подъёме принимается по всем позициям заявки (`confirmedEverywhere`).
   */
  confirmed?: true | undefined;
}

/** Бесспорное совпадение по предмету с названным редким определением. */
function confirmedOf(fit: CardFit): { confirmed?: true } {
  const sure = fit.fits && fit.disputed.length === 0 && fit.byDefinition !== true;
  return sure && fit.confirmed !== undefined ? { confirmed: true } : {};
}

/** Убрать карточки, отсеянные моделью; подходящие по товарной группе остаются по ней. */
function withoutRejected(
  cards: ReadonlyMap<string, CardMatch>,
  rejected: ReadonlySet<string>,
): Map<string, CardMatch> {
  const kept = new Map<string, CardMatch>();
  for (const [id, match] of cards) {
    if (!rejected.has(id)) kept.set(id, match);
    else if (match.groupIfRejected !== undefined) {
      kept.set(id, { card: match.card, group: match.groupIfRejected });
    }
  }
  return kept;
}

/** «Группа» карточки, найденной по смыслу заметок (строка «почему в списке»). */
const SEMANTIC_NOTE_GROUP: CategoryGroup = {
  id: 'semantic_note',
  name: 'по заметкам карточки',
  triggers: [],
  members: [],
};
/** «Группа» карточки, взятой в пул только по городу из заявки. */
const REGION_CARD_GROUP: CategoryGroup = {
  id: 'region_card',
  name: 'город из заявки',
  triggers: [],
  members: [],
};

/** Место из заявки для позиции: цель проверки города или `undefined`. */
function placeTargetOf(request: PurchaseRequest, query: string) {
  const item = positionForItemName(request, query);
  if (item === undefined) return undefined;
  return shortlistPlaceOf({ items: [item] }, undefined, undefined, []).required?.target;
}
type PositionPlace = NonNullable<ReturnType<typeof placeTargetOf>>;

/** Названия, по которым карточки города ищутся в `regions` и городе производства. */
function regionTermsOf(target: PositionPlace): string[] {
  const names =
    target.cities.length > 0
      ? target.cities.map((city) => city.name)
      : target.regions.flatMap((region) => [region.name, ...(region.aliases ?? [])]);
  return [...new Set(names)];
}

/** Карточка в городе из заявки по той же проверке места, что у шорт-листа (cityOnly, R16). */
function cardInPlace(card: SupplierCard, target: PositionPlace): boolean {
  return (
    entryPlaceVerdict(
      {
        ...(card.productionCity === undefined ? {} : { city: card.productionCity }),
        address: card.supplies.regions.join(', '),
      },
      target,
    ).status === 'local'
  );
}

/**
 * Смысловой поиск карточек для позиции (.84, Q3). Сбой не бросается: событие в журнал и пул
 * остаётся прежним. Нет метода у репозитория - поиска нет.
 */
async function semanticSuppliersOf(
  deps: OrderCalcDeps,
  query: string,
  target: PositionPlace | undefined,
): Promise<SemanticSupplierSearch | null> {
  const search = deps.suppliers.searchSuppliersSemantic?.bind(deps.suppliers);
  if (search === undefined) return null;
  try {
    const found = await search(query, SEMANTIC_LIST_MAX, {
      ...(target === undefined ? {} : { regionTerms: regionTermsOf(target) }),
      regionOnlyMax: REGION_ONLY_MAX,
    });
    if (found.embedFailed) deps.log?.('supplier_semantic_degraded', { reason: 'embed_failed' });
    return found;
  } catch (error: unknown) {
    deps.log?.('supplier_semantic_degraded', { reason: 'search_failed', code: failureCode(error) });
    return null;
  }
}

/** Что пул позиции читает и меняет в результате поиска по позиции. */
interface PoolFound<I, A> {
  query: string;
  items: I[];
  articles: A[];
  cards: Map<string, CardMatch>;
  documents: Map<string, string>;
  semantic: SemanticSupplierSearch | null;
}

/**
 * Пул кандидатов позиции до оценки (.84, Q3): слияние RRF источников (строки прайса в порядке
 * поиска, карточки и документы, смысловой поиск по заметкам и категориям), не больше
 * `POSITION_POOL_MAX` поставщиков. Город из заявки - жёсткая группа выше RRF: карточки в городе
 * идут первыми (в малом городе входят в пул и без слов товара), остальные после. Без смыслового
 * поиска (нет метода, сбой) пул остаётся прежним. Поставщик, не вошедший в пул позиции, снимается
 * с неё: цены, артикулы, карточка и документ этой позиции. Второй результат - карточки города,
 * они идут первыми и в общем списке кандидатов.
 */
async function poolPositions<I extends { supplierId: string }, A extends { row: { supplierId: string } }>(
  deps: OrderCalcDeps,
  request: PurchaseRequest,
  found: ReadonlyArray<PoolFound<I, A>>,
): Promise<{
  patches: Array<Pick<PoolFound<I, A>, 'items' | 'articles' | 'cards' | 'documents'>>;
  inPlace: Set<string>;
}> {
  const inPlace = new Set<string>();
  const patches: Array<Pick<PoolFound<I, A>, 'items' | 'articles' | 'cards' | 'documents'>> = [];
  for (const position of found) {
    const unchanged = {
      items: position.items,
      articles: position.articles,
      cards: position.cards,
      documents: position.documents,
    };
    const { semantic } = position;
    if (semantic === null) {
      patches.push(unchanged);
      continue;
    }
    const target = placeTargetOf(request, position.query);
    // Карточки, которых у позиции ещё нет: смысловые находки и (ниже) прайсовые.
    const cards = new Map<string, SupplierCard>(
      [...position.cards].map(([id, match]) => [id, match.card]),
    );
    const unloaded = semantic.hits.map((hit) => hit.supplierId).filter((id) => !cards.has(id));
    if (unloaded.length > 0) {
      for (const card of await deps.suppliers.getCards(unloaded)) cards.set(card.id, card);
    }
    // Обрывки из файлов смысловой поиск отдаёт: снимаются до отбора пула.
    const hits = semantic.hits.filter((hit) => {
      const card = cards.get(hit.supplierId);
      return card === undefined || !needsNameClarification(card);
    });
    const priceIds = [...new Set(position.items.map((item) => item.supplierId))];
    // Сначала карточки, найденные по товару, затем найденные по группе: порядок поиска карточек.
    const cardIds = [
      ...[...position.cards].filter(([, match]) => match.group === undefined).map(([id]) => id),
      ...[...position.cards].filter(([, match]) => match.group !== undefined).map(([id]) => id),
      ...position.documents.values(),
    ];
    const semanticIds = hits
      .filter((hit) => hit.via.length > 0)
      .map((hit) => hit.supplierId)
      .slice(0, SEMANTIC_POOL_MAX);
    const fused = [...fuseRanked([priceIds, cardIds, semanticIds]).keys()];
    const wanted = (target === undefined ? [] : fused).filter((id) => !cards.has(id));
    if (wanted.length > 0) {
      for (const card of await deps.suppliers.getCards(wanted)) cards.set(card.id, card);
    }
    const local = (id: string): boolean => {
      const card = cards.get(id);
      return target !== undefined && card !== undefined && cardInPlace(card, target);
    };
    // Новая карточка в пул входит по заметкам (вектор, слова): список категорий только поднимает
    // уже найденных, а чужой предмет карточки с общим словом в категории решает оценка модели
    // и прежний отбор по товару (`cardMatchesProduct`), а не пополнение пула.
    const legacy = new Set([...priceIds, ...cardIds]);
    const byNotes = new Set(
      hits
        .filter((hit) => hit.via.some((source) => source !== 'category'))
        .map((hit) => hit.supplierId),
    );
    // Карточки города без совпадения по заметкам: только подтверждённые кодом (малый город).
    const regionOnly = hits
      .filter((hit) => hit.region && !legacy.has(hit.supplierId) && !byNotes.has(hit.supplierId))
      .map((hit) => hit.supplierId)
      .filter(local);
    const universe = [...fused.filter((id) => legacy.has(id) || byNotes.has(id)), ...regionOnly];
    const ordered = [...universe.filter(local), ...universe.filter((id) => !local(id))];
    const kept = new Set(ordered.slice(0, POSITION_POOL_MAX));
    for (const id of kept) if (local(id)) inPlace.add(id);
    const known = new Set([...priceIds, ...position.cards.keys()]);
    const added = new Map<string, CardMatch>();
    for (const id of kept) {
      const card = cards.get(id);
      if (known.has(id) || card === undefined) continue;
      added.set(id, { card, group: regionOnly.includes(id) ? REGION_CARD_GROUP : SEMANTIC_NOTE_GROUP });
    }
    const cut = universe.length > POSITION_POOL_MAX;
    const keep = (id: string): boolean => !cut || kept.has(id);
    patches.push({
      items: position.items.filter((item) => keep(item.supplierId)),
      articles: position.articles.filter((article) => keep(article.row.supplierId)),
      cards: new Map([...position.cards].filter(([id]) => keep(id)).concat([...added])),
      documents: new Map([...position.documents].filter(([, id]) => keep(id))),
    });
  }
  return { patches, inPlace };
}

/**
 * Товарные группы фраз позиции (название и короткие запросы), по одной на группу. Фраза
 * попадает в группу, только если она целиком из слов группы («нанесение логотипа»): отдельные
 * слова позиции не расширяются, иначе «персонализация обуви» привела бы всех граверов базы.
 */
function phraseGroups(phrases: readonly string[]): Array<{ phrase: string; group: CategoryGroup }> {
  const found = new Map<string, { phrase: string; group: CategoryGroup }>();
  for (const phrase of phrases) {
    const group = categoryGroupOf(phrase);
    if (group !== undefined && !found.has(group.id)) found.set(group.id, { phrase, group });
  }
  return [...found.values()];
}

/** Сколько совпавших слов группы называть в строке «почему в списке». */
const CARD_GROUP_SHOWN_WORDS = 3;

/** ««персонализация»: гравировка, вышивка» - группа и совпавшие слова словаря карточки. */
function cardGroupText(group: CategoryGroup, card: SupplierCard): string {
  const words = shortWordList(matchedCategoryGroupLabels(group, card), CARD_GROUP_SHOWN_WORDS);
  return words === '' ? `«${group.name}»` : `«${group.name}»: ${words}`;
}

/** Составное слово («термокружка») делится на начало и конец, если оно не короче. */
export const COMPOUND_MIN_CHARS = 9;
/** Длина начала составного слова для поиска близкой категории. */
const COMPOUND_HEAD_CHARS = 5;
/** Основа конца не длиннее этого (окончание отбрасывается: «сумка» и «сумки» - «сумк»). */
const COMPOUND_TAIL_MAX_CHARS = 5;
/** Конец составного слова короче этого не берётся. */
const COMPOUND_TAIL_MIN_CHARS = 4;
/**
 * Балл карточки близкой категории: ниже любого настоящего совпадения (у него не меньше
 * 0.5 / число позиций), чтобы при обрезке пула такие карточки не вытесняли найденных по товару.
 */
export const CLOSE_CATEGORY_SCORE = 0.001;
/** Название «группы» для карточки, найденной по близкой категории (строка «почему в списке»). */
const CLOSE_CATEGORY_GROUP: CategoryGroup = {
  id: 'close_category',
  name: 'близкая категория',
  triggers: [],
  members: [],
};

/**
 * Части составного слова позиции: основы начала и конца («термокружки» - «термо»,
 * «кружк»; «термосумка» - «термо», «сумк»). Короткое слово или слишком короткая часть - пусто.
 */
export function compoundParts(token: string): { head: string; tail: string } | undefined {
  if (token.length < COMPOUND_MIN_CHARS) return undefined;
  const head = token.slice(0, COMPOUND_HEAD_CHARS);
  // Гласное окончание отбрасывается («сумка», «сумки» - «сумк»); у основы без окончания его нет.
  const rest = token.slice(COMPOUND_HEAD_CHARS).replace(/[аяуюыиеоэ]$/u, '');
  const tail = rest.slice(0, COMPOUND_TAIL_MAX_CHARS);
  return tail.length < COMPOUND_TAIL_MIN_CHARS ? undefined : { head, tail };
}

/** Слова текста в нижнем регистре без «ё». */
function wordsOf(text: string): string[] {
  return text.toLowerCase().replaceAll('ё', 'е').split(WORD_SPLIT).filter((word) => word !== '');
}

/** Есть слово, начинающееся с основы. */
function hasStem(words: readonly string[], stem: string): boolean {
  return words.some((word) => word.startsWith(stem));
}

/** Сила близости карточки: обе основы в одной категории - 2, у одной карточки врозь - 1, иначе 0. */
export const CLOSE_BOTH_IN_CATEGORY = 2;
export function closeCategoryStrength(
  card: { name: string; categories: readonly string[]; brands?: readonly string[] | undefined },
  parts: { head: string; tail: string },
): number {
  const inOne = card.categories.some((category) => {
    const words = wordsOf(category);
    return hasStem(words, parts.head) && hasStem(words, parts.tail);
  });
  if (inOne) return CLOSE_BOTH_IN_CATEGORY;
  const all = wordsOf([card.name, ...card.categories, ...(card.brands ?? [])].join(' '));
  return hasStem(all, parts.head) && hasStem(all, parts.tail) ? 1 : 0;
}

/** Поиск карточек подбора: карточки, чьё название надо уточнить, не отдаются. */
async function searchClearCards(
  deps: OrderCalcDeps,
  query: SupplierCardQuery,
): Promise<SupplierCard[]> {
  const cards = await deps.suppliers.searchCards({ ...query, excludeUnclear: true });
  return cards.filter((card) => !needsNameClarification(card));
}

/**
 * Карточки с близкой категорией: у товара-составного слова («термокружки») обе основы
 * («термо», «кружк») должны найтись у ОДНОЙ карточки, в категориях, названии или брендах:
 * «термосы и фляги» + «кружки и стаканы» у склада. Основы по отдельности у разных карточек
 * составным слово не делают. Карточки идут по силе совпадения (обе основы в одной категории
 * выше), затем по id; берётся не больше `room`. Только запросы к базе, без интернета.
 */
async function closeCategoryCards(
  deps: OrderCalcDeps,
  tokens: readonly string[],
  limit: number,
  room: number,
): Promise<SupplierCard[]> {
  const found = new Map<string, { card: SupplierCard; strength: number }>();
  for (const token of tokens) {
    const parts = compoundParts(token);
    if (parts === undefined) continue;
    const lists = await Promise.all(
      [parts.head, parts.tail].map((part) => searchClearCards(deps, { category: part, limit })),
    );
    for (const card of lists.flat()) {
      const strength = closeCategoryStrength(
        { name: card.name, categories: card.supplies.categories, brands: card.supplies.brands },
        parts,
      );
      if (strength === 0) continue;
      const known = found.get(card.id);
      if (known === undefined || strength > known.strength) found.set(card.id, { card, strength });
    }
  }
  return [...found.values()]
    .sort((a, b) => b.strength - a.strength || compareIds(a.card.id, b.card.id))
    .slice(0, room)
    .map(({ card }) => card);
}

/**
 * Карточки, подходящие запросу: по названию (весь запрос и его слова), категории и бренду
 * (слова запроса) и по коротким запросам модели. Найденное отсеивается `cardMatchesProduct`:
 * поиск по одному слову приносит карточки, у которых это слово - лишь признак. Региона в
 * условиях `searchCards` нет, поэтому по региону поиска нет. Фраза целиком из слов товарной
 * группы ищется ещё и по членам группы (`phraseGroups`); такие карточки помечены группой.
 */
async function findCards(
  deps: OrderCalcDeps,
  query: string,
  shortQueries: readonly string[] = [],
  resultLimit: number = SOURCE_RESULT_LIMIT,
): Promise<{ cards: Map<string, CardMatch>; rare: string[] }> {
  // Жалоба 10в (18.12): `searchCards` отдаёт карточки по алфавиту, и предел 10 резал выдачу по
  // букве названия, а не по близости (чужой предмет не попадал). Берём шире: лишнее отсекают
  // `cardMatchesProduct` и `cardFit`. Поздней отсечки по оценке нет: все подошедшие карточки
  // становятся кандидатами (число выросло, лишних отсекает проверка пригодности), а спорные
  // сверх `CARD_FIT_MAX_PAIRS` остаются непроверенными.
  const limit = Math.max(resultLimit, CARD_SEARCH_LIMIT);
  const calls: Array<Promise<SupplierCard[]>> = [searchClearCards(deps, { query, limit })];
  // Определения позиции («объёмные») сверяются с базой на редкость: корень основы ищется в
  // категориях и брендах (корень шире основы, так что счёт - верхний: «шоколадные» считает и
  // «шоколад»), предел на одну больше порога. Счёт, упёршийся в предел, - «не редкое». Только
  // слова сотрудника (название позиции), а не синонимы модели.
  const probes = definitionProbes(query);
  const probeCalls = probes.map(async (stem) => {
    const lists = await Promise.all(
      (['category', 'brand'] as const).map((field) =>
        searchClearCards(deps, {
          [field]: probeRootOf(stem),
          wordStart: true,
          limit: RARE_DEFINITION_MAX_CARDS + 1,
        }),
      ),
    );
    return { stem, cards: lists.flat() };
  });
  for (const token of cardTokens(query)) {
    calls.push(searchClearCards(deps, { category: token, wordStart: true, limit }));
    calls.push(searchClearCards(deps, { brand: token, wordStart: true, limit }));
    calls.push(searchClearCards(deps, { query: token, wordStart: true, limit }));
  }
  for (const short of shortQueries) {
    calls.push(searchClearCards(deps, { query: short, limit }));
    calls.push(searchClearCards(deps, { category: short, limit }));
  }
  const phrases = [query, ...shortQueries];
  const groups = phraseGroups(phrases);
  for (const { phrase } of groups) {
    calls.push(searchClearCards(deps, { category: phrase, categoryGroups: true, limit }));
  }
  const found = new Map<string, CardMatch>();
  const [lists, probed] = await Promise.all([
    Promise.all(calls),
    // Сбой проверки редкости не должен убрать найденное: определение считается частым.
    Promise.all(probeCalls.map((call) => call.catch(() => ({ stem: '', cards: [] })))),
  ]);
  const counts = new Map<string, number>();
  for (const { stem, cards } of probed) {
    if (stem === '') continue;
    const ids = new Set(cards.map((card) => card.id));
    // Каждый из двух запросов брал не больше предела: больше порога - частое определение.
    counts.set(stem, ids.size);
  }
  const rare = rareDefinitions(counts);
  const rareCards = new Map<string, SupplierCard>();
  for (const { stem, cards } of probed) {
    if (rare.includes(stem)) for (const card of cards) rareCards.set(card.id, card);
  }
  for (const card of [...lists.flat(), ...rareCards.values()]) {
    // Слово совпало - нужен ещё предмет позиции с его определениями (разбор order/2466:
    // «наполнители для диффузоров» нашлись на «бумажный наполнитель для упаковки»). Запросы
    // поиска позиции - её синонимы («худи» к «толстовкам»): сверяются тоже (разбор e7aa359).
    // Карточка с редким определением позиции идёт в проверку и без второго слова товара, но
    // только как карточка по определению: прочие решения кода для неё прежние (отказ).
    const matches = cardMatchesProduct(card, phrases);
    const checked =
      matches || rareCards.has(card.id) ? cardFit(card, query, shortQueries, rare) : undefined;
    const fit = matches || checked?.byDefinition === true ? checked : undefined;
    if (fit?.fits === true && fit.disputed.length === 0) {
      found.set(card.id, { card, ...confirmedOf(fit) });
      continue;
    }
    // Не подошла по товару - может подойти по товарной группе фразы (только такой фразы).
    const group = groups.find((item) => cardInCategoryGroup(item.group, card))?.group;
    if (fit?.fits === true) {
      found.set(card.id, {
        card,
        disputed: fit.disputed,
        groupIfRejected: group,
        ...(fit.byDefinition === true ? { byDefinition: true as const } : {}),
      });
      continue;
    }
    if (group !== undefined && !found.has(card.id)) found.set(card.id, { card, group });
  }
  // Складам без слова товара в категориях место остаётся, только пока основной поиск не набрал
  // предел позиции: уже найденное не вытесняется, обращений в интернет это не добавляет.
  const room = resultLimit - found.size;
  if (room > 0) {
    const tokens = [query, ...shortQueries].flatMap((phrase) => cardTokens(phrase));
    for (const card of await closeCategoryCards(deps, tokens, limit, room)) {
      if (!found.has(card.id)) found.set(card.id, { card, group: CLOSE_CATEGORY_GROUP });
    }
  }
  return { cards: found, rare };
}

/** Самая длинная специализация поставщика, сохраняемая в кандидате (знаки). */
const SPECIALIZATION_MAX_CHARS = 300;

/** Чем занимается поставщик: категории и бренды карточки одной строкой; пусто - undefined. */
function specializationOf(card: SupplierCard): string | undefined {
  const text = [...card.supplies.categories, ...card.supplies.brands].join(', ').trim();
  return text === '' ? undefined : Array.from(text).slice(0, SPECIALIZATION_MAX_CHARS).join('');
}

/**
 * Краткая строка контактов карточки: основной контакт (ФИО, телефон, email) и, если у него нет
 * телефона, телефон следующего контакта с ФИО (patch-158, `contactsLineOf`) - только то, что
 * записано в карточке, без домыслов. Нет ни одного сведения - undefined.
 */
function contactsLine(card: SupplierCard): string | undefined {
  return contactsLineOf(card.contacts);
}

/**
 * Ступень цены для тиража заявки: самая высокая ступень, порог которой не больше тиража. Нет
 * тиража, нет ступеней, порог по сумме заказа или тираж ниже первой ступени - `undefined`: цена
 * остаётся основной ценой строки (цена минимального тиража).
 */
export function tierForQuantity(price: PriceItem, quantity: number | undefined): PriceTier | undefined {
  if (quantity === undefined || price.priceTiers === undefined) return undefined;
  if (price.priceTierBasis === 'order_sum') return undefined;
  let found: PriceTier | undefined;
  for (const tier of price.priceTiers) {
    if (tier.minQuantity <= quantity && (found === undefined || tier.minQuantity > found.minQuantity)) {
      found = tier;
    }
  }
  return found;
}

/** Имя файла прайса для контекста оценки: без каталога и расширения, не длиннее предела. */
function priceFileOf(sourceFile: string | undefined): { priceFile?: string } {
  const base = (sourceFile ?? '').split(/[\\/]/u).pop() ?? '';
  const name = base.replace(/\.[A-Za-z0-9]{1,5}$/u, '').trim().slice(0, PRICE_FILE_LABEL_MAX_CHARS);
  return name === '' ? {} : { priceFile: name };
}

/** Цена строки прайса в форме шорт-листа (общая для поиска и названных поставщиков). */
export function priceSampleOf(
  item: string,
  price: PriceItem,
  now: Date,
  quantity?: number,
): MarketPriceSample {
  const tier = tierForQuantity(price, quantity);
  return {
    item,
    // Товар, как он назван в прайсе: показывается вместо позиции заявки
    offer: price.productName,
    ...priceFileOf(price.sourceFile),
    // Цена ступени тиража заявки; без тиража или ниже первой ступени - основная цена строки.
    amount: tier?.price ?? price.price,
    currency: price.currency,
    ...(price.priceTiers === undefined ? {} : { tiers: price.priceTiers }),
    ...(price.priceTierBasis === undefined ? {} : { tierBasis: price.priceTierBasis }),
    ...(price.priceVat === undefined ? {} : { vat: price.priceVat }),
    ...(tier !== undefined
      ? {
          ...(tier.qualifier === undefined ? {} : { qualifier: tier.qualifier }),
          ...(tier.max === undefined ? {} : { max: tier.max }),
        }
      : {
          ...(price.priceQualifier === undefined ? {} : { qualifier: price.priceQualifier }),
          ...(price.priceMax === undefined ? {} : { max: price.priceMax }),
        }),
    // Дата прайса из будущего (ошибка разбора) не показывается как «прайс от ...».
    ...(priceDateNotInFuture(price.date, now) === undefined ? {} : { priceDate: price.date }),
    ...(isStalePrice(price.date, now) ? { priceStale: true as const } : {}),
    // Файла прайса нет на диске: пометку у цены ставит код (шорт-лист, Excel, ответ о ценах).
    ...(price.sourceState === undefined ? {} : { sourceState: price.sourceState }),
  };
}

/**
 * Артикул из строки прайса: цена, номер, остаток с его датой и краткое описание. Дата остатка -
 * только своя: дата прайса её не заменяет (см. `price-stock`).
 */
export function articleSampleOf(
  item: string,
  price: PriceItem,
  now: Date,
  similar = false,
  quantity?: number,
): MarketPriceSample {
  const { description: full, ...stock } = pickStockFields(price);
  const sku = (price.sku ?? '').trim();
  const description = articleDescription(full);
  // Адрес из строки прайса (patch-145 п.7) - по полному описанию, до обрезки: домен сайта
  // поставщика сверяет `stockArticlesOf`, когда известна карточка.
  const link = linkInPriceRow([full, price.productName, price.sku]);
  return {
    ...priceSampleOf(item, price, now, quantity),
    ...(sku === '' ? {} : { sku }),
    ...(link === undefined ? {} : { link }),
    ...stock,
    ...(description === undefined ? {} : { description }),
    ...(similar ? { approximate: true as const, similar: true as const } : {}),
  };
}

/** Ссылка артикула остаётся, только если она на домене сайта из карточки (patch-145 п.7). */
function withSiteLink(article: MarketPriceSample, website: string | undefined): MarketPriceSample {
  if (article.link === undefined) return article;
  const link = articleLinkOnSite(article.link, website);
  if (link !== undefined) return { ...article, link };
  const { link: _foreign, ...rest } = article;
  return rest;
}

/**
 * Артикулы показываются только у готовой продукции: вид берётся из карточки, не угадывается.
 * Ссылка из строки прайса на чужом домене снимается: сайт поставщика - только из карточки.
 */
export function stockArticlesOf(
  card: SupplierCard,
  articles: readonly MarketPriceSample[],
): MarketPriceSample[] {
  if (card.supplierKinds?.includes('stock') !== true) return [];
  return pickArticles(articles).map((article) => withSiteLink(article, card.website));
}

/**
 * Кандидат из карточки: адрес основного контакта (иначе первого с адресом), статус, а также
 * сведения для строки шорт-листа: место, контакты, срок, рейтинг (оценка модели по фактам
 * карточки либо запасное правило; считается до вызова) и цены поставщика из прайса.
 */
export function candidateOfCard(
  card: SupplierCard,
  score: number,
  rating: CardRating,
  prices: readonly MarketPriceSample[] = [],
  reference: string | undefined,
  now: Date,
  articles: readonly MarketPriceSample[] = [],
  cardGroup?: string | undefined,
): SupplierCandidate {
  const own = stockArticlesOf(card, articles);
  const email = supplierFromCard(card).email;
  const contacts = contactsLine(card);
  const specialization = specializationOf(card);
  // Срок в карточке - свободный текст: заметка про другой товар сроком не показывается.
  const leadTime = leadTimeOrUndefined(card.terms.leadTime, now);
  // patch-172: сайт и срок, записанные из интернета и не исправленные человеком, - с пометкой.
  const shown: Record<CardWebMarkField, boolean> = {
    website: card.website !== undefined,
    leadTime: leadTime !== undefined,
  };
  const cardWebMarks = CARD_WEB_MARK_FIELDS.filter(
    (field) => shown[field] && webMarkOf(card, field) !== undefined,
  );
  return {
    name: card.name,
    supplierId: card.id,
    email,
    status: card.status,
    score,
    // Документ-подсказка, по которому найден поставщик: id документа, без текста.
    ...(reference === undefined ? {} : { reference }),
    ...cardPlace(card),
    ...(contacts === undefined ? {} : { contacts }),
    ...(leadTime === undefined ? {} : { leadTime }),
    ...(card.website === undefined ? {} : { website: card.website }),
    ...(specialization === undefined ? {} : { specialization }),
    ...(cardGroup === undefined ? {} : { cardGroup }),
    ...(prices.length === 0 ? {} : { prices: [...prices] }),
    ...(own.length === 0 ? {} : { articles: own }),
    rating: rating.value,
    // Пометка нужна только оценке модели; по правилу её нет (так считались и прежние записи).
    ...(rating.source === 'model' ? { ratingSource: rating.source } : {}),
    ...(rating.rationale === undefined ? {} : { ratingRationale: rating.rationale }),
    ...(cardWebMarks.length === 0 ? {} : { cardWebMarks }),
  };
}

/** Поставщики из прайса по одному запросу: позиции и доля совпавших слов у каждого. */
interface PriceFind {
  items: PriceItem[];
  /** Доля слов запроса (0..1), совпавшая в лучшей позиции поставщика; у строгого поиска 1. */
  share: Map<string, number>;
  /** Позиции, найденные ослабленным поиском не по всем значимым словам (доля < 1). */
  approximate: ReadonlySet<PriceItem>;
  /** Позиции, которые модель признала близким, но не тем же товаром (`analog`), и причина. */
  analogs: ReadonlyMap<PriceItem, string | undefined>;
  /** Причина оценки модели по позиции (для ранжирования); у запасного поиска её нет. */
  reasons: ReadonlyMap<PriceItem, string>;
}

/** Сколько строк прайсов берётся на позицию заявки до проверки моделью. */
const PRICE_ROWS_PER_ITEM = 100;
/** Сколько строк запрашивается у поиска, чтобы из них отобрать `PRICE_ROWS_PER_ITEM` своих. */
const PRICE_ROWS_FETCHED_PER_ITEM = 300;
/** Запас выборки строк прайса: часть поставщиков в подбор не идёт (название уточняется). */
const UNCLEAR_OVERFETCH = 3;
/** Строк по пути файла-источника на часть запроса (R27). */
const PATH_ROWS_PER_ITEM = 40;

/** Поиск по прайсам для одной позиции: строки гибридного поиска либо запасной результат. */
interface PriceSearch {
  /** Строки гибридного поиска в порядке убывания близости (ещё не проверены моделью). */
  ranked: PriceItem[];
  /** Запасной результат, когда гибридный поиск ничего не нашёл. */
  fallback: PriceFind;
}

/** Ключ строки прайса для склейки одинаковых строк из разных частей позиции. */
function priceRowKey(item: PriceItem): string {
  const parts = [item.supplierId, item.productName, item.sku ?? '', item.price, item.currency];
  return parts.join('\u0000');
}

/** Место оценки при выборе строки поставщика: точный товар раньше близкого. */
function gradeRank(grade: GradedPriceRow['grade']): number {
  return grade === 'exact' ? 0 : 1;
}

/** Место по критериям сотрудника: подтверждённые раньше неизвестных и несовпавших. */
function fitRank({ fit }: GradedPriceRow): number {
  return fit === undefined ? 0 : CRITERIA_FIT_RANK[fit];
}

/** Сколько ближайших по цене строк остаётся, когда все дороже бюджета. */
const OVER_BUDGET_KEPT = 5;

/** Самая низкая цена строки: основная и ступени тиража (бюджет сравнивается с ней). */
function lowestPriceOf(row: GradedPriceRow['row']): number {
  return Math.min(row.price, ...(row.priceTiers ?? []).map((tier) => tier.price));
}

/** Строки с пометкой по критериям сотрудника и признак «все дороже бюджета». */
interface CriteriaApplied {
  rows: GradedPriceRow[];
  allOverBudget: boolean;
  /** Строки, отсечённые бюджетом (есть подходящие по бюджету), и сам бюджет. */
  droppedOverBudget: GradedPriceRow[];
  budget?: number | undefined;
}

/**
 * Пометка строк по критериям сотрудника (цвет, объём, бюджет). Дороже бюджета - строка не берётся
 * (жалоба 2); если дороже все, молча не прячем: остаются ближайшие по цене с пометкой «дороже
 * бюджета N ₽» (ревью 18.12, п.6).
 */
function withCriteria(
  criteria: RequestCriteria | undefined,
  rows: readonly GradedPriceRow[],
): CriteriaApplied {
  if (criteria === undefined) {
    return { rows: [...rows], allOverBudget: false, droppedOverBudget: [] };
  }
  const judged = rows.map((entry) => ({
    entry,
    // Обычная цена и ступени передаются как есть: бюджет, который проходит только ступень
    // тиража или суммы заказа, остаётся в строке с условием, а не считается точным.
    verdict: rowCriteriaVerdict(criteria, {
      productName: entry.row.productName,
      sku: entry.row.sku,
      price: entry.row.price,
      currency: entry.row.currency,
      tiers: entry.row.priceTiers,
      tierBasis: entry.row.priceTierBasis,
      // «От N» в прайсе бюджет не подтверждает: итоговая цена может быть выше.
      qualified: entry.row.priceQualifier !== undefined,
    }),
  }));
  const within = judged.filter(({ verdict }) => !verdict.overBudget);
  const allOverBudget = within.length === 0 && judged.length > 0;
  const kept = allOverBudget
    ? [...judged]
        .sort((a, b) => lowestPriceOf(a.entry.row) - lowestPriceOf(b.entry.row))
        .slice(0, OVER_BUDGET_KEPT)
    : within;
  const result = kept.map(({ entry, verdict }): GradedPriceRow => {
    const budgetNote = allOverBudget ? `дороже бюджета ${criteria.maxPrice} ₽` : undefined;
    if (verdict.fit === 'confirmed' && budgetNote === undefined) {
      return { ...entry, fit: 'confirmed' };
    }
    // Бюджет сходится только от тиража/суммы заказа, а товар тот же: строка остаётся с пометкой
    // условия, оценка товара не меняется; она ниже строк без условия (место по `fit`).
    if (!allOverBudget && verdict.fit === 'unknown' && verdict.note === verdict.budgetCondition) {
      const reason = [entry.reason, verdict.note].filter(Boolean).join('; ');
      return { ...entry, fit: 'unknown', reason };
    }
    // Строка без названного цвета или объёма не «тот же товар»: идёт ниже подтверждённых как
    // «похожий» с пометкой, что уточнить (жалоба 1: «любые цвет и объём» выдавались как точные).
    const condition =
      verdict.budgetCondition === verdict.note ? undefined : verdict.budgetCondition;
    const reason = [entry.reason, verdict.note, condition, budgetNote].filter(Boolean).join('; ');
    return { ...entry, grade: 'analog', fit: allOverBudget ? 'conflict' : verdict.fit, reason };
  });
  const droppedOverBudget = allOverBudget
    ? []
    : judged.filter(({ verdict }) => verdict.overBudget).map(({ entry }) => entry);
  return { rows: result, allOverBudget, droppedOverBudget, budget: criteria.maxPrice };
}

/**
 * Лучшая строка каждого поставщика в каждой валюте: по оценке (`exact` раньше `analog`), затем
 * дешевле; при равенстве - выше в выдаче. Прежнее «самая дешёвая из подходящих» ставило на
 * первое место самую непохожую строку (аккумулятор 2500 мА·ч за 229 ₽ при заявке на 10000).
 * Порядок поставщиков - по месту внутри валюты (точные раньше близких): USD и RUB по числу цены
 * не сравниваются, лимит режет поставщиков, а не строки.
 */
function bestPerSupplier(
  rows: readonly GradedPriceRow[],
  limit: number,
  query = '',
  keep: ReadonlySet<string> = new Set(),
): GradedPriceRow[] {
  const parts = splitProductParts(productQueryWithoutPackaging(query)).map((part) =>
    significantProductTokens(part),
  );
  // Доля слов позиции, покрытых названием строки (лучшая по частям перечня): точное название
  // выше случайного слова; цена решает лишь при равном покрытии (приёмка .82, D3).
  const coverage = ({ row }: GradedPriceRow): number =>
    Math.max(0, ...parts.map((tokens) => wordStartShare(tokens, row.productName, row.sku)));
  const best = new Map<string, GradedPriceRow>();
  // Этап 161: прежде чем выбирать лучшую позицию поставщика, по каждой позиции остаётся строка
  // самого свежего прайса. Иначе старая дешёвая строка выигрывала у актуальной цены того же
  // товара (Политехнология: 79 ₽ от 31.03.2025 вместо 81,37 ₽ от 03.10.2025). Цена, лестница
  // тиражей и диапазон берутся из одной строки, поэтому не смешиваются.
  for (const graded of latestPerLine(rows, ({ row }) => row)) {
    const key = `${graded.row.supplierId}\u0000${graded.row.currency}`;
    const current = best.get(key);
    if (
      current === undefined ||
      gradeRank(graded.grade) < gradeRank(current.grade) ||
      (graded.grade === current.grade && fitRank(graded) < fitRank(current)) ||
      (graded.grade === current.grade &&
        fitRank(graded) === fitRank(current) &&
        coverage(graded) > coverage(current)) ||
      (graded.grade === current.grade &&
        fitRank(graded) === fitRank(current) &&
        coverage(graded) === coverage(current) &&
        graded.row.price < current.row.price)
    ) {
      best.set(key, graded);
    }
  }
  const byCurrency = new Map<string, GradedPriceRow[]>();
  for (const graded of best.values()) {
    const list = byCurrency.get(graded.row.currency) ?? [];
    list.push(graded);
    byCurrency.set(graded.row.currency, list);
  }
  const placed: Array<{ place: number; graded: GradedPriceRow }> = [];
  for (const list of byCurrency.values()) {
    list.sort(
      (a, b) =>
        gradeRank(a.grade) - gradeRank(b.grade) ||
        // Жалоба 1/2: сначала точность по критериям, потом цена («10 самых дешёвых» ставили
        // выше строки с чужим цветом и объёмом).
        fitRank(a) - fitRank(b) ||
        coverage(b) - coverage(a) ||
        a.row.price - b.row.price ||
        compareIds(a.row.supplierId, b.row.supplierId),
    );
    list.forEach((graded, place) => placed.push({ place, graded }));
  }
  placed.sort(
    (a, b) =>
      a.place - b.place ||
      compareIds(a.graded.row.currency, b.graded.row.currency) ||
      compareIds(a.graded.row.supplierId, b.graded.row.supplierId),
  );
  const shown = placed.slice(0, limit).map(({ graded }) => graded);
  // Поставщик, найденный и по карточке, лучшей строкой не теряется из-за предела: иначе его
  // карточка шла бы с подписью «цены нет» при загруженной цене (приёмка .82, D3).
  const cut = placed
    .slice(limit)
    .map(({ graded }) => graded)
    .filter(({ row }) => keep.has(row.supplierId));
  return [...shown, ...cut];
}

/**
 * Первый шаг поиска по прайсам для позиции заявки (этап 121). Из позиции убирается уточнение о
 * таре («мёд в стеклянных банках» - товар «мёд»), несколько товаров («мёд и орехи») ищутся по
 * отдельности. Гибридный поиск (слова, начало слова, смысл) отдаёт строки; проверка моделью и
 * выбор лучшей строки поставщика - вторым шагом (`settlePrices`). Нашлось пусто - запасной
 * ослабленный поиск по значимым словам, каждому по началу слова (не подстрокой).
 */
async function searchPrices(
  deps: OrderCalcDeps,
  query: string,
  shortQueries: readonly string[] = [],
  limit: number = SOURCE_RESULT_LIMIT,
): Promise<PriceSearch> {
  const parts = splitProductParts(productQueryWithoutPackaging(query));
  const seen = new Set<string>();
  const ranked: PriceItem[] = [];
  // Короткие запросы модели - добавка к полному названию: длинное название в векторном поиске
  // даёт лишь часть поставщиков. Объединение строк по ключу; заявки без запросов идут как прежде.
  for (const part of [...parts, ...shortQueries]) {
    // Берётся шире предела, затем свои по предмету строки идут первыми: чужие («с лентой»,
    // названия коллекций) не съедают предел, а подходящие не вытесняются ими (R15, .82).
    const wide = await withoutUnclearRows(
      deps.suppliers,
      await deps.prices.searchRankedProducts(part, PRICE_ROWS_FETCHED_PER_ITEM),
    );
    for (const item of sameRowsFirst(part, wide).slice(0, PRICE_ROWS_PER_ITEM)) {
      const key = priceRowKey(item);
      if (seen.has(key)) continue;
      seen.add(key);
      ranked.push(item);
    }
  }
  // R27: слова товара названы в папке или имени файла-источника, а в названиях строк их нет.
  for (const item of await rowsByPath(deps, parts, ranked)) {
    const key = priceRowKey(item);
    if (seen.has(key)) continue;
    seen.add(key);
    ranked.push(item);
  }
  if (ranked.length > 0) return { ranked, fallback: emptyPriceFind() };
  return { ranked, fallback: await findPricesByWordStart(deps, query, limit) };
}

/**
 * Строки, найденные по пути файла-источника, когда ни одна найденная строка не называет все слова
 * части запроса в своём названии. Общее правило: слова папки и файла - тоже слова прайса.
 */
async function rowsByPath(
  deps: OrderCalcDeps,
  parts: readonly string[],
  ranked: readonly PriceItem[],
): Promise<PriceItem[]> {
  const search = deps.prices.searchProductsBySourcePath?.bind(deps.prices);
  if (search === undefined) return [];
  const found: PriceItem[] = [];
  for (const part of parts) {
    const tokens = pathTokensOf(part);
    if (tokens.length === 0) continue;
    const named = ranked.some((item) =>
      tokens.every((token) => wordStartMatches(token, item.productName, item.sku)),
    );
    if (named) continue;
    // С запасом: строки скрытых карточек не занимают мест в пределе.
    const rows = await search(part, PATH_ROWS_PER_ITEM * UNCLEAR_OVERFETCH).catch(() => []);
    found.push(...(await withoutUnclearRows(deps.suppliers, rows)).slice(0, PATH_ROWS_PER_ITEM));
  }
  return found;
}

function emptyPriceFind(): PriceFind {
  return {
    items: [],
    share: new Map(),
    approximate: new Set(),
    analogs: new Map(),
    reasons: new Map(),
  };
}

/**
 * Строки позиции, которые уходят на проверку моделью: гибридного поиска, а если он пуст - запасного
 * поиска по началу слов. Запасной поиск без проверки не возвращается (п.3 A142): по слову
 * «гравировка» в заявку на кружки попадала «Гравировка визитки».
 */
function rowsToCheck(search: PriceSearch): PriceItem[] {
  return search.ranked.length > 0 ? search.ranked : search.fallback.items;
}

/**
 * Запасной результат после проверки моделью: остаются строки, которые модель не отвергла и
 * проверка которых не сорвалась; сорвалась - строк нет, поставщик идёт с пометкой «товары не
 * проверены» (`unverified`). Без проверяющего оценки - `exact` без `checked`, итог прежний.
 * Близкий товар по оценке модели помечается приблизительной ценой, как у гибридного поиска.
 */
function checkedFallback(fallback: PriceFind, graded: readonly GradedPriceRow[]): PriceFind {
  const kept = new Map(
    graded.filter((entry) => entry.unverified !== true).map((entry) => [entry.row, entry]),
  );
  const items = fallback.items.filter((row) => kept.has(row));
  const analogs = new Map<PriceItem, string | undefined>();
  const reasons = new Map<PriceItem, string>();
  for (const row of items) {
    const entry = kept.get(row);
    if (entry?.grade === 'analog') analogs.set(row, entry.reason);
    if (entry?.reason !== undefined) reasons.set(row, entry.reason);
  }
  return {
    items,
    share: new Map(
      [...fallback.share].filter(([id]) => items.some((row) => row.supplierId === id)),
    ),
    approximate: new Set([
      ...items.filter((row) => fallback.approximate.has(row)),
      ...analogs.keys(),
    ]),
    analogs,
    reasons,
  };
}

/** Итог поиска: оценённые строки гибридного поиска либо запасной результат. */
function settlePrices(
  search: PriceSearch,
  allGraded: readonly GradedPriceRow[],
  limit: number = SOURCE_RESULT_LIMIT,
  query = '',
  keep: ReadonlySet<string> = new Set(),
): PriceFind {
  if (search.ranked.length === 0) return checkedFallback(search.fallback, allGraded);
  // Строки, проверка которых не удалась (patch-142), ценами не становятся.
  const graded = allGraded.filter((entry) => entry.unverified !== true);
  const best = bestPerSupplier(graded, limit, query, keep);
  const items = best.map(({ row }) => row);
  const analogs = new Map(
    best.filter(({ grade }) => grade === 'analog').map(({ row, reason }) => [row, reason]),
  );
  const reasons = new Map(
    best.flatMap(({ row, reason }) => (reason === undefined ? [] : [[row, reason] as const])),
  );
  return {
    items,
    share: new Map(items.map((item) => [item.supplierId, 1])),
    // Близкий товар помечается приблизительной ценой: точной ценой он не считается.
    approximate: new Set(analogs.keys()),
    analogs,
    reasons,
  };
}

/**
 * Строки прайса, которые можно показать артикулами позиции: только подходящие запросу. Строку,
 * проверенную моделью, решает её оценка. Непроверенная `exact` значит лишь «проверять нечем»
 * (нет проверяющего, сбой), поэтому в ней должны совпасть все значимые слова товара: иначе сбой
 * модели показал бы артикулами любые строки выдачи. Непроверенный `analog` не берётся.
 */
function articleRowsOf(
  query: string,
  search: PriceSearch,
  graded: readonly GradedPriceRow[],
): GradedPriceRow[] {
  if (search.ranked.length === 0) {
    const { items, approximate } = checkedFallback(search.fallback, graded);
    return items
      .filter((row) => !approximate.has(row))
      .map((row) => ({ row, grade: 'exact' as const }));
  }
  const parts = splitProductParts(productQueryWithoutPackaging(query))
    .map((part) => significantProductTokens(part))
    .filter((tokens) => tokens.length > 0);
  const matches = (row: PriceItem): boolean =>
    parts.some((tokens) => wordStartShare(tokens, row.productName, row.sku) === 1);
  // Строка, проверка которой не удалась (patch-142), артикулом не бывает: подбор по словам
  // вместо модели вернул бы визитки на «кружки» (живой ход 08.12).
  return latestPerLine(graded, ({ row }) => row).filter(
    ({ row, grade, checked, unverified }) =>
      unverified !== true && (checked === true || (grade === 'exact' && matches(row))),
  );
}

/**
 * Запасной ослабленный поиск: значимые слова-товар без предлогов и упаковки, каждое по началу
 * слова, поставщик ранжируется по доле совпавших слов. Нет ни одного значимого слова - пусто
 * (не «всё подряд»).
 */
async function findPricesByWordStart(
  deps: OrderCalcDeps,
  query: string,
  limit: number = SOURCE_RESULT_LIMIT,
): Promise<PriceFind> {
  const tokens = significantProductTokens(query);
  if (tokens.length === 0) return emptyPriceFind();
  // Лучшая позиция поставщика в каждой валюте: больше совпавших слов, при равенстве - дешевле.
  const best = new Map<string, { item: PriceItem; share: number }>();
  for (const token of tokens) {
    const rows = await withoutUnclearRows(
      deps.suppliers,
      await deps.prices.searchSuppliersByProduct(token, limit * UNCLEAR_OVERFETCH, {
        wordStart: true,
      }),
    );
    for (const item of rows) {
      const share = wordStartShare(tokens, item.productName, item.sku);
      const key = `${item.supplierId}\u0000${item.currency}`;
      const current = best.get(key);
      if (
        current === undefined ||
        share > current.share ||
        (share === current.share && item.price < current.item.price)
      ) {
        best.set(key, { item, share });
      }
    }
  }
  const ranked = [...best.values()].sort(
    (a, b) =>
      b.share - a.share ||
      a.item.price - b.item.price ||
      compareIds(a.item.supplierId, b.item.supplierId),
  );
  const share = new Map<string, number>();
  for (const entry of ranked) {
    share.set(entry.item.supplierId, Math.max(share.get(entry.item.supplierId) ?? 0, entry.share));
  }
  // Лимит режет поставщиков, а не позиции: как у строгого поиска.
  const suppliers = new Set([...share.keys()].slice(0, limit));
  const kept = ranked.filter((entry) => suppliers.has(entry.item.supplierId));
  return {
    items: kept.map((entry) => entry.item),
    share: new Map([...share].filter(([id]) => suppliers.has(id))),
    // Неполное совпадение: цена возможно другого товара, точной она не считается.
    approximate: new Set(kept.filter((entry) => entry.share < 1).map((entry) => entry.item)),
    analogs: new Map(),
    reasons: new Map(),
  };
}

/**
 * Документы из выдачи подсказок, однозначно привязанные к поставщику: id документа -> id
 * поставщика. Порт без `supplierIdsOf` (старые заглушки) - пусто. Отдельного поиска нет: те же
 * результаты, что и подсказки, иначе удвоились бы вызовы эмбеддера и гибридного поиска.
 */
async function supplierIdsOfHits(
  deps: OrderCalcDeps,
  hits: ReadonlyArray<{ documentId: string }>,
): Promise<Map<string, string>> {
  if (deps.knowledge.supplierIdsOf === undefined || hits.length === 0) return new Map();
  return deps.knowledge.supplierIdsOf(hits.map((hit) => hit.documentId));
}

/** Черновик кандидата из карточки до оценки модели (см. `searchKnowledgeSuppliers`). */
interface CardDraft {
  card: SupplierCard;
  score: number;
  prices?: MarketPriceSample[] | undefined;
  articles?: MarketPriceSample[] | undefined;
  reference?: string | undefined;
  /** Найден только по товарной группе позиции (см. `cardGroupText`). */
  cardGroup?: string | undefined;
  /** Подтверждены предмет и редкое определение по всем позициям, где оно названо (D12). */
  definitionConfirmed?: true | undefined;
  /** Строки прайса есть, но модель их не проверила (patch-142): без цен, с пометкой. */
  goodsUnchecked?: true | undefined;
}

/** Ключ цены для склейки одинаковых цен дублей карточки. */
function samplePriceKey(price: MarketPriceSample): string {
  return JSON.stringify([price.item, price.offer, price.amount, price.currency, price.unit]);
}

/**
 * Склеить дубли карточек одного поставщика (More Choice ×2, Рубин ×2): одно название после
 * нормализации - один кандидат. Остаётся черновик с большим числом цен, затем с лучшей оценкой;
 * цены и документ-подсказка дополняются у второго. Статус «не работаем» у любого из дублей
 * сохраняется: исключённый поставщик не должен вернуться через дубль.
 */
function mergeDuplicateDrafts(drafts: readonly CardDraft[]): CardDraft[] {
  const result: CardDraft[] = [];
  const byName = new Map<string, number>();
  for (const draft of drafts) {
    const key = normalizeSupplierName(draft.card.name);
    const at = key === '' ? undefined : byName.get(key);
    const kept = at === undefined ? undefined : result[at];
    if (at === undefined || kept === undefined) {
      if (key !== '') byName.set(key, result.length);
      result.push({ ...draft });
      continue;
    }
    const draftWins =
      (draft.prices?.length ?? 0) > (kept.prices?.length ?? 0) ||
      ((draft.prices?.length ?? 0) === (kept.prices?.length ?? 0) && draft.score > kept.score);
    const winner = draftWins ? { ...draft } : kept;
    const other = draftWins ? kept : draft;
    const prices = new Map<string, MarketPriceSample>();
    for (const price of [...(winner.prices ?? []), ...(other.prices ?? [])]) {
      if (!prices.has(samplePriceKey(price))) prices.set(samplePriceKey(price), price);
    }
    winner.prices = prices.size === 0 ? undefined : [...prices.values()];
    winner.articles = [...(winner.articles ?? []), ...(other.articles ?? [])];
    winner.score = Math.max(winner.score, other.score);
    winner.reference ??= other.reference;
    // Пометка группы остаётся, только если и дубль нашёлся лишь по группе.
    if (other.cardGroup === undefined) winner.cardGroup = undefined;
    // Пометка «товары не проверены» - только если ни у одного дубля нет проверенных цен.
    if (other.goodsUnchecked !== true || winner.prices !== undefined) {
      winner.goodsUnchecked = undefined;
    }
    winner.definitionConfirmed =
      winner.definitionConfirmed === true || other.definitionConfirmed === true ? true : undefined;
    if (other.card.status === 'inactive' && winner.card.status !== 'inactive') {
      winner.card = { ...winner.card, status: 'inactive' };
    }
    result[at] = winner;
  }
  return result;
}

/** Короткие запросы позиции заявки с таким названием; нет позиции или запросов - пусто. */
function shortQueriesForItem(request: PurchaseRequest, name: string): readonly string[] {
  const wanted = name.trim().toLowerCase();
  const item = request.items.find((entry) => entry.name.trim().toLowerCase() === wanted);
  return item?.searchQueries ?? [];
}

/** Требования позиции по её названию (запрос поиска совпадает с названием позиции заявки). */
function requirementsForItem(request: PurchaseRequest, name: string): string | undefined {
  const wanted = name.trim().toLowerCase();
  const item = request.items.find((entry) => entry.name.trim().toLowerCase() === wanted);
  return requirementsForModel(item?.requirements);
}

/** Запросы поиска: переданный агентом либо названия позиций заявки. */
function queriesOf(request: PurchaseRequest, input: SearchInput): string[] {
  const names = request.items.map((item) => item.name);
  const queries =
    input.query === undefined
      ? names
      : input.withNames === true
        ? [...names, input.query]
        : [input.query];
  // Пустой запрос совпал бы со всем прайсом и записал в кандидаты всех поставщиков (R4-ALG-5).
  return queries.filter((query) => query.trim() !== '');
}

/** Сколько знаков начала названия города проверяем: «Челябинск» ~ «в Челябинске». */
const CITY_STEM_LENGTH = 6;

/**
 * Город сотрудника - в каждый веб-запрос (жалоба 3, 18.12): модель его не передавала, и из
 * интернета приходили не из этого города. Город из справочника, ПДн в нём нет.
 */
function withRequestCity(request: PurchaseRequest, queries: readonly string[]): string[] {
  const city = request.items.find((item) => item.criteria?.city !== undefined)?.criteria?.city;
  if (city === undefined) return [...queries];
  const stem = city.toLowerCase().replaceAll('ё', 'е').slice(0, CITY_STEM_LENGTH);
  return queries.map((query) => {
    if (query.toLowerCase().replaceAll('ё', 'е').includes(stem)) return query;
    const withCity = `${query} ${city}`;
    // Предел длины запроса во внешний сервис (120 знаков): длинный запрос остаётся как был.
    return externalQueryProblem(withCity) === null ? withCity : query;
  });
}

/**
 * Запросы во ВНЕШНИЕ сервисы (веб): 1-3 запроса модели, прошедшие проверку кода (длина, нет
 * ПДн и токенов), а без модели - названия позиций заявки без ПДн (R3-SEC-3). Свой `query`
 * принимается, только если он совпадает с названием позиции заявки и сам чист; иначе вызов
 * отклоняется. Позиции с подозрительным названием пропускаются.
 */
async function externalQueriesOf(
  request: PurchaseRequest,
  input: SearchInput,
  deps: OrderCalcDeps,
  signal: AbortSignal | undefined,
): Promise<string[]> {
  if (input.query !== undefined) {
    assertExternalQuery(input.query);
    const wanted = input.query.trim().toLowerCase();
    const known = request.items.some((item) => item.name.trim().toLowerCase() === wanted);
    if (!known) {
      throw new DomainError(
        'validation_failed',
        'Запрос во внешний поиск должен совпадать с названием позиции заявки.',
      );
    }
    return withRequestCity(request, [input.query]);
  }
  // Запросы строит модель по заявке и полям формы, код их проверил (ТЗ, разд. 3). Нет
  // составителя, сбой или ни один запрос не прошёл проверку - прежние названия позиций.
  const planned = await planWebQueries(deps, request, signal);
  if (planned !== null) return withRequestCity(request, planned);
  const names = request.items.map((item) => item.name);
  return withRequestCity(
    request,
    names.filter((name) => externalQueryProblem(name) === null),
  );
}

/** Оценка по месту в выдаче: первый результат = 1, дальше убывает. */
function rankScore(index: number, total: number): number {
  return total <= 0 ? 0 : (total - index) / total;
}

/**
 * Явный запрос поиска относится к товару заявки: делит значимое слово-товар с одной из позиций
 * (в любую сторону, по основе слова). Заявка без позиций ничего не ограничивает.
 */
function queryFitsRequest(request: PurchaseRequest, query: string): boolean {
  if (request.items.length === 0) return true;
  return request.items.some(
    (item) => sharesProductWord(item.name, query) || sharesProductWord(query, item.name),
  );
}

/**
 * Бой 16.12 (order/2508): «найди поставщиков вязаных изделий» искали под старой заявкой «фарфоровые
 * вазы», а «собери ещё раз» пересобрало шорт-лист по вазам и выгрузило файл с их названием. Тема
 * поиска - это позиции заявки: другой товар - новая заявка, прежняя не меняется.
 */
function assertQueryFitsRequest(request: PurchaseRequest, query: string): void {
  if (queryFitsRequest(request, query)) return;
  const names = request.items.map((item) => item.name).join('; ');
  throw new DomainError(
    'conflict',
    `Запрос «${query}» не относится к позициям этой заявки (${names}): это другой товар. ` +
      'Заведи НОВУЮ заявку через saveIntakeRequest (source=text, items - этот товар) без ' +
      'вопроса сотруднику, прежнюю заявку не меняй, и повтори поиск и buildShortlist с ' +
      'requestId новой заявки.',
  );
}

async function loadRequest(deps: OrderCalcDeps, requestId: string): Promise<PurchaseRequest> {
  const request = await deps.requests.get(requestId);
  if (request === null) throw new DomainError('not_found', `Заявка ${requestId} не найдена.`);
  return withClarifiedCriteria(deps, request);
}

/**
 * Выполнить поиск по одному источнику независимо от остальных: сбой источника не бросается,
 * а записывается как «недоступен» (в шорт-лист пойдёт пометка). Результат сохраняется в
 * состоянии, чтобы кандидаты не гонялись через модель.
 */
async function searchSource(
  source: SupplierSource,
  input: SearchInput,
  deps: OrderCalcDeps,
  find: (
    queries: string[],
    request: PurchaseRequest,
  ) => Promise<SupplierCandidate[] | PartialFind>,
  references: () => SearchOutput['references'] = () => [],
  external = false,
  signal?: AbortSignal | undefined,
  capture?: ((result: SourceResult) => void) | undefined,
): Promise<SearchOutput> {
  const request = await loadRequest(deps, input.requestId);
  if (input.query !== undefined && input.query.trim() === '') {
    throw new DomainError('validation_failed', 'Поисковый запрос пуст: укажите название позиции.');
  }
  // Внешний поиск проверяет запрос сам (`externalQueriesOf`: только название позиции).
  if (input.query !== undefined && !external) assertQueryFitsRequest(request, input.query);
  // Небезопасный запрос во внешний сервис отклоняется до любых обращений наружу.
  const queries = external
    ? await externalQueriesOf(request, input, deps, signal)
    : queriesOf(request, input);
  let result: SourceResult;
  try {
    if (external && queries.length === 0) {
      throw new DomainError('validation_failed', 'Нет безопасного запроса для внешнего поиска.');
    }
    const found = await find(queries, request);
    // Точность по критериям запроса (D5) ставится каждой находке по её данным, в любом источнике.
    result = Array.isArray(found)
      ? { source, status: 'ok', candidates: withAccuracy(request, found) }
      : {
          source,
          status: 'ok',
          ...(found.reason === undefined ? {} : { reason: found.reason }),
          ...(found.webAllRejected === true ? { webAllRejected: true as const } : {}),
          ...(found.webCheckFailed === true ? { webCheckFailed: true as const } : {}),
          candidates: withAccuracy(request, found.candidates),
        };
  } catch (error) {
    const reason = failureReason(error);
    result = { source, status: 'unavailable', reason, candidates: [] };
  }
  // Внутренний запуск («ещё 10», этап 8z) забирает результат себе: состояние заявки не пишется.
  if (capture === undefined) await saveSourceResult(deps, input.requestId, result);
  else capture(result);
  const excludedInactive = result.candidates.filter((c) => c.status === 'inactive').length;
  return {
    source,
    status: result.status,
    ...(result.reason === undefined ? {} : { reason: result.reason }),
    found: result.candidates.length - excludedInactive,
    ...(excludedInactive === 0 ? {} : { excludedInactive }),
    references: references(),
  };
}

/**
 * Поиск в базе знаний: поставщики, у которых в прайсах есть позиции заявки (оценка — доля
 * покрытых позиций), поставщики с карточкой по названию, категории и бренду (оценка вдвое
 * слабее) и документы базы знаний как подсказки. Поставщик со статусом «не работаем»
 * сохраняется в результате с этим статусом (шорт-лист его исключит), в ответе - счётчик.
 */
/** Сокращение или код с цифрой, которое значимым словом не считается: ПНД, LED, А4, 3D. */
const SHORT_CODE = /^(?:[\p{Lu}]{2,5}|(?=.*\d)(?=.*\p{L})[\p{L}\p{N}]{2,5})$/u;

/**
 * Слова запроса, которых нет ни в одной позиции заявки (значимые, по основе слова). Короткие
 * сокращения и коды (ПНД, LED, А4) тоже считаются: слово короче значимого теряться не должно.
 */
function newQueryWords(request: PurchaseRequest, query: string): string[] {
  return query
    .split(/[^\p{L}\p{N}]+/u)
    .filter((word) => significantProductTokens(word).length > 0 || SHORT_CODE.test(word))
    .filter((word) => !request.items.some((item) => sharesProductWord(item.name, word)));
}

/** Запрос модели не использован: сообщает инструмент, чтобы ответ не ссылался на запрос. */
const QUERY_NOT_USED_NOTE =
  'Запрос модели не использован: поиск шёл по названиям позиций заявки. В ответе не пиши ' +
  '«искал по вашему запросу».';

/**
 * Жалоба 10 (.72): состав кандидатов не должен зависеть от запроса модели. Первый поиск идёт
 * только по названиям позиций: query без новых значимых слов игнорируется. Query с новыми
 * словами учитывается, только если эти слова сказал сам сотрудник (последняя реплика или
 * уточнение): тогда он ДОПОЛНЯЕТ названия. Чужие слова не берутся; в журнал идёт счётчик.
 */
async function withEmployeeWordsOnly(
  input: KnowledgeSearchInput,
  deps: OrderCalcDeps,
  context: ToolContext,
  note: { ignored: boolean; newWords?: number },
): Promise<KnowledgeSearchInput> {
  if (input.query === undefined || input.query.trim() === '') return input;
  const request = await deps.requests.get(input.requestId);
  if (request === null) return input;
  // В названиях нет значимых слов («пакеты»: тара): без запроса искать нечего, он остаётся.
  if (request.items.every((item) => significantProductTokens(item.name).length === 0)) return input;
  const fresh = newQueryWords(request, input.query);
  note.newWords = fresh.length;
  const said: string[] = [];
  for (const word of fresh) {
    if (await wordInLastReply(deps.state, context.threadId, deps.clock.now(), word)) {
      said.push(word);
    }
  }
  if (said.length > 0) return { ...input, withNames: true };
  deps.log?.('search_query_ignored', { newWords: fresh.length, said: said.length });
  note.ignored = true;
  const { query: _ignored, ...rest } = input;
  return rest;
}

/** Длина короткого хэша заявки в событии журнала. */
const REQUEST_HASH_CHARS = 12;

/** Происхождение строки из карточки-раздела и проверка «эта цена из того же файла». */
interface SectionView {
  origin: FileOrigin;
  /** Цена показана под поставщиком этого файла: чужие файлы раздела не показываются. */
  owns: (sample: MarketPriceSample) => boolean;
}

/**
 * R18 (D23): происхождение строки из карточки-раздела диска К. Раздел - карточка из файла без
 * следов компании, у которой есть цены с путём файла (`isFolderSectionCard`). В разделе лежат
 * файлы разных поставщиков, поэтому строка показывается от ОДНОГО файла: того, из которого взято
 * больше показанных цен (при равенстве - первой по порядку), иначе самого большого. Цены других
 * файлов раздела под его поставщиком не показываются (`owns`). Поставщика файла назвала запись
 * `loadFileSupplier`; нет записи - поставщик не указан.
 */
async function sectionViewOf(
  deps: OrderCalcDeps,
  card: SupplierCard,
  shown: readonly MarketPriceSample[] | undefined,
): Promise<SectionView | undefined> {
  if (!isFolderSectionCard(card, true)) return undefined;
  let rows: Awaited<ReturnType<OrderCalcDeps['prices']['listBySupplier']>>;
  try {
    rows = await deps.prices.listBySupplier(card.id);
  } catch {
    return undefined;
  }
  const sizes = new Map<string, number>();
  const filesOf = new Map<string, Set<string>>();
  for (const row of rows) {
    if (row.sourceFile === undefined) continue;
    sizes.set(row.sourceFile, (sizes.get(row.sourceFile) ?? 0) + 1);
    const files = filesOf.get(row.productName) ?? new Set<string>();
    files.add(row.sourceFile);
    filesOf.set(row.productName, files);
  }
  if (sizes.size === 0) return undefined;
  const votes = new Map<string, number>();
  for (const price of shown ?? []) {
    for (const file of filesOf.get(price.offer ?? '') ?? []) {
      votes.set(file, (votes.get(file) ?? 0) + 1);
    }
  }
  const best = [...votes.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
  const largest = [...sizes.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
  const file = best ?? largest;
  if (file === undefined) return undefined;
  const record = await loadFileSupplier(deps.state, file);
  const single = sizes.size === 1;
  return {
    origin: {
      file,
      section: sectionOfFile(file, card.name),
      ...(record === null ? {} : { supplier: record }),
    },
    owns: (sample) => single || (filesOf.get(sample.offer ?? '')?.has(file) ?? false),
  };
}

export const knowledgeSearch = {
  async run(
    input: KnowledgeSearchInput,
    deps: OrderCalcDeps,
    context: ToolContext,
    options: KnowledgeSearchOptions = {},
  ): Promise<SearchOutput> {
    const queryUse: { ignored: boolean; newWords?: number } = { ignored: false };
    const hadQuery = input.query !== undefined;
    input = await withEmployeeWordsOnly(input, deps, context, queryUse);
    // Счётчики стадий для события knowledge_search_done: только числа, слов запроса нет.
    const stages = {
      cardsFound: 0,
      cardsKept: 0,
      priceSuppliers: 0,
      priceKept: 0,
      shortQueries: 0,
      budgetNote: undefined as string | undefined,
    };
    const resultLimit = options.resultLimit ?? SOURCE_RESULT_LIMIT;
    const hints = new Map<string, string>();
    // Закрытый Telegram-канал опрашивается параллельно с базой (этап 216) и пишет свою запись
    // источника; сбой канала не бросается и поиск по базе не затрагивает. Источник выключен -
    // runTelegramSource ничего не делает, и поведение поиска прежнее.
    const telegram =
      options.capture === undefined
        ? runTelegramSource(deps, input, context)
        : Promise.resolve();
    // Заполняет поиск ниже, когда позиция - общая товарная группа; иначе ответ прежний.
    const groupNote: { searchedWords?: string | undefined } = {};
    const knowledge = searchSource(
      'knowledge',
      input,
      deps,
      async (queries, request) => {
        if (queries.length === 0) {
          throw new DomainError('validation_failed', 'Нет непустого запроса для поиска.');
        }
        const shortQueriesOf = (query: string): readonly string[] =>
          shortQueriesForItem(request, query);
        // Поставщик -> позиция заявки -> доля совпавших слов (1 у строгого совпадения).
        const covered = new Map<string, Map<string, number>>();
        // Цены прайса по поставщикам и позициям заявки (для строки шорт-листа).
        const pricesOf = new Map<string, MarketPriceSample[]>();
        // Артикулы прайса по поставщикам: в цены и их выбор не входят (п.9).
        const articlesOf = new Map<string, MarketPriceSample[]>();
        const cardsMatched = new Map<
          string,
          {
            card: SupplierCard;
            queries: Set<string>;
            group?: CategoryGroup | undefined;
          }
        >();
        // Товарные группы позиций: по ним карточки искались шире (строка «искала: ...»).
        const searchedGroups = phraseGroups(
          queries.flatMap((query) => [query, ...shortQueriesOf(query)]),
        );
        groupNote.searchedWords =
          searchedGroups.length === 0
            ? undefined
            : searchedGroups.map(({ group }) => categoryGroupSentence(group)).join(' ');
        const scope = knowledgeScopeOf(input);
        // Подсказок в выдаче максимум KNOWLEDGE_REFERENCE_LIMIT, поэтому гибридный поиск по
        // следующим позициям после них впустую. Пропуск разрешён, только когда все ПРЕДЫДУЩИЕ
        // позиции уже отработали и дали достаточно подсказок: так выбор подсказок не зависит
        // от того, какая из параллельных задач закончилась раньше.
        const hintsOf: Array<Array<{ documentId: string; snippet: string }> | undefined> = [];
        const enoughHintsBefore = (index: number): boolean => {
          const ids = new Set<string>();
          for (let i = 0; i < index; i += 1) {
            const earlier = hintsOf[i];
            if (earlier === undefined) return false;
            for (const hit of earlier) ids.add(hit.documentId);
          }
          return ids.size >= KNOWLEDGE_REFERENCE_LIMIT;
        };
        // Пул БД мал (4 соединения), поэтому позиции обходятся небольшим пулом, не разом.
        const perQuery = await mapPool(
          queries,
          KNOWLEDGE_SEARCH_CONCURRENCY,
          async (query, index) => {
            let hits: Array<{ documentId: string; snippet: string }> = [];
            if (!enoughHintsBefore(index)) {
              // Берём с запасом: подсказок моделям по-прежнему не больше KNOWLEDGE_REFERENCE_LIMIT,
              // а из остальных документов раздела поставщиков получаются кандидаты.
              hits =
                scope === undefined
                  ? await deps.knowledge.search(query, DOCUMENT_CANDIDATES_PER_QUERY)
                  : await deps.knowledge.search(query, DOCUMENT_CANDIDATES_PER_QUERY, scope);
            }
            hintsOf[index] = hits.slice(0, KNOWLEDGE_REFERENCE_LIMIT);
            const priceSearch = await searchPrices(deps, query, shortQueriesOf(query), resultLimit);
            // Карточки - дополнительный источник: сбой не должен убрать результаты по прайсам.
            const shorts = shortQueriesOf(query);
            const { cards, rare } = await findCards(deps, query, shorts, resultLimit).catch(
              (error: unknown) => {
                deps.log?.('order_calc_card_search_failed', {
                  code: failureCode(error),
                });
                return { cards: new Map<string, CardMatch>(), rare: [] as string[] };
              },
            );
            const documents = await supplierIdsOfHits(deps, hits).catch(
              (error: unknown) => {
                // Документы - дополнительный источник: сбой не убирает остальные результаты.
                deps.log?.('order_calc_document_search_failed', { code: failureCode(error) });
                return new Map<string, string>();
              },
            );
            // Документы и подсказки карточек с неуточнённым названием не идут ни в кандидаты,
            // ни в ответ модели.
            const hidden = await unclearSupplierIds(deps.suppliers, documents.values());
            if (hidden.size > 0) {
              const shown = hits.filter((hit) => !hidden.has(documents.get(hit.documentId) ?? ''));
              hintsOf[index] = shown.slice(0, KNOWLEDGE_REFERENCE_LIMIT);
              for (const [documentId, supplierId] of documents) {
                if (hidden.has(supplierId)) documents.delete(documentId);
              }
            }
            // Смысловой поиск по заметкам и категориям карточек (.84, Q3): для карточек без
            // прайса, у которых слов позиции в названии нет. Сбой - прежний пул и событие.
            const semantic = await semanticSuppliersOf(
              deps,
              query,
              placeTargetOf(request, query),
            );
            return { query, priceSearch, cards, rare, documents, semantic };
          },
        );
        // Одна проверка моделью на всю сборку: какие найденные строки - тот же товар. Код после
        // неё строки по словам, материалу и категориям не снимает (.83, Q1).
        // Спорные карточки всех позиций - одним вызовом, рядом с проверкой строк.
        const awaitingSite: Set<string>[] = perQuery.map(() => new Set<string>());
        const siteProofs = new Map<string, 'exact' | 'similar'>();
        // .83 (E1): отдельной проверки строк и спорных карточек моделью здесь больше нет. Поиск
        // только отбирает кандидатов (свои строки первыми - порядок входа), а «тот же / похожий /
        // чужой» говорит единая оценка кандидатов в `buildShortlist` после жёстких условий.
        const checked: GradedPriceRow[][] = perQuery.map((found) =>
          sameRowsFirst(found.query, rowsToCheck(found.priceSearch)).map((row) => ({
            row,
            grade: 'exact' as const,
          })),
        );
        const rejected: Set<string>[] = perQuery.map(() => new Set<string>());
        // D22: карточка по редкому определению с сайтом не вычёркивается сразу, а проверяется по
        // страницам своего сайта ДО показа (после отбора страницы проверять поздно: она уже
        // собрана). Подтверждена - идёт кандидатом с пометкой siteProof; не открылся сайт, товара
        // на нём нет или не хватило лимита и времени хода - вычёркивается, как и раньше.
        const siteTargets = new Map<string, { website: string; positions: string[] }>();
        awaitingSite.forEach((ids, index) =>
          ids.forEach((cardId) => {
            const website = perQuery[index]?.cards.get(cardId)?.card.website;
            const query = perQuery[index]?.query;
            if (website === undefined || query === undefined) return;
            const target = siteTargets.get(cardId) ?? { website, positions: [] };
            target.positions.push(query);
            siteTargets.set(cardId, target);
          }),
        );
        if (siteTargets.size > 0) {
          const confirmed = await confirmCardsOnSite(
            deps,
            context,
            [...siteTargets].map(([cardId, target]) => ({ cardId, ...target })),
          );
          for (const [cardId, proof] of confirmed) siteProofs.set(cardId, proof.proof);
          awaitingSite.forEach((ids, index) =>
            ids.forEach((cardId) => {
              if (!confirmed.has(cardId)) rejected[index]?.add(cardId);
            }),
          );
        }
        stages.cardsFound = new Set(perQuery.flatMap((found) => [...found.cards.keys()])).size;
        stages.priceSuppliers = new Set(
          perQuery.flatMap((found) =>
            rowsToCheck(found.priceSearch).map((row) => row.supplierId),
          ),
        ).size;
        stages.shortQueries = perQuery.reduce(
          (sum, found) => sum + shortQueriesOf(found.query).length,
          0,
        );
        // .83: «тот же / похожий / чужой» для строк решает модель. Сверок предмета, вида
        // изделия и материала кодом после неё нет: строка не снимается и не поднимается.
        // Критерии сотрудника (цвет, объём, бюджет): строка с другим или неназванным признаком
        // идёт ниже подтверждённых, дороже бюджета - не берётся.
        const criteriaApplied = checked.map((graded, index) =>
          withCriteria(criteriaForItemName(request, perQuery[index]?.query ?? ''), graded),
        );
        const byCriteria = criteriaApplied.map((applied) => applied.rows);
        // Строка поставщика отсечена бюджетом: подпись карточки без цены называет эту причину, а не
        // «цены нет» (приёмка .82, дополнение к D3). Берётся самая дешёвая отсечённая строка.
        const overBudgetNotes = new Map<string, { price: number; note: string }>();
        for (const applied of criteriaApplied) {
          for (const { row } of applied.droppedOverBudget) {
            const known = overBudgetNotes.get(row.supplierId);
            if (known !== undefined && known.price <= row.price) continue;
            const currency = row.currency === 'RUB' ? '₽' : row.currency;
            overBudgetNotes.set(row.supplierId, {
              price: row.price,
              note: `цена ${formatPriceAmount(row.price)} ${currency} - выше бюджета ${applied.budget ?? ''} ₽`,
            });
          }
        }
        const overBudget = criteriaApplied.some((applied) => applied.allOverBudget);
        const budget = request.items.find((item) => item.criteria?.maxPrice !== undefined)
          ?.criteria?.maxPrice;
        if (overBudget && budget !== undefined) {
          stages.budgetNote =
            `Все найденные цены выше бюджета ${budget} ₽: показаны ближайшие по цене с пометкой ` +
            '«дороже бюджета». Скажи об этом сотруднику.';
        }
        const settledBeforePool = perQuery.map((found, index) => ({
          ...found,
          ...settlePrices(
            found.priceSearch,
            byCriteria[index] ?? [],
            resultLimit,
            found.query,
            new Set(found.cards.keys()),
          ),
          cards: withoutRejected(found.cards, rejected[index] ?? new Set<string>()),
          articles: articleRowsOf(found.query, found.priceSearch, byCriteria[index] ?? []),
        }));
        // .84 (Q3): пул позиции - RRF прежнего поиска и смыслового, город из заявки выше RRF.
        const pooled = await poolPositions(deps, request, settledBeforePool);
        const settled = settledBeforePool.map((found, index) => ({
          ...found,
          ...(pooled.patches[index] ?? {}),
        }));
        stages.cardsKept = new Set(settled.flatMap((found) => [...found.cards.keys()])).size;
        stages.priceKept = new Set(
          settled.flatMap((found) => found.items.map((price) => price.supplierId)),
        ).size;
        // Неподтверждённые предложения цен (не с диска) по поставщику: только справка.
        const proposalsOf = new Map<string, PriceProposal[]>();
        for (const { items: prices } of settled) {
          for (const price of prices) {
            if (proposalsOf.has(price.supplierId)) continue;
            proposalsOf.set(price.supplierId, await listProposals(deps.state, price.supplierId));
          }
        }
        // Тираж позиции заявки: цена в списке - ступень этого тиража (приёмка .82, D3).
        const quantityOf = (query: string): number | undefined =>
          positionForItemName(request, query)?.quantity;
        // Слияние строго в порядке позиций заявки: результат не зависит от гонки задач.
        // Поставщик -> позиции заявки и документ-подсказка (первый по порядку позиций).
        const documentsOf = new Map<string, { queries: Set<string>; documentId: string }>();
        for (const [index, found] of settled.entries()) {
          const {
            query,
            items: prices,
            share,
            approximate,
            analogs,
            reasons,
            cards,
            documents,
            articles,
          } = found;
          for (const { row, grade } of articles) {
            const list = articlesOf.get(row.supplierId) ?? [];
            list.push(
              articleSampleOf(query, row, deps.clock.now(), grade === 'analog', quantityOf(query)),
            );
            articlesOf.set(row.supplierId, list);
          }
          // Строка прайса, ставшая ценой, - тоже артикул (п.9, patch-142): цена по части слов
          // или без проверки моделью в артикулы не попадала, и у готовой продукции рядом с ценой
          // стояло «Артикулы: нет данных». Пометки «приблизительно» и «похожий» сохраняются;
          // повтор той же строки `pickArticles` схлопывает.
          const articleRows = new Set(articles.map(({ row }) => row));
          for (const price of prices) {
            if (articleRows.has(price)) continue;
            const list = articlesOf.get(price.supplierId) ?? [];
            list.push({
              ...articleSampleOf(query, price, deps.clock.now(), analogs.has(price), quantityOf(query)),
              ...(approximate.has(price) ? { approximate: true as const } : {}),
            });
            articlesOf.set(price.supplierId, list);
          }
          for (const [documentId, supplierId] of documents) {
            const entry = documentsOf.get(supplierId) ?? { queries: new Set(), documentId };
            entry.queries.add(query);
            documentsOf.set(supplierId, entry);
          }
          for (const price of prices) {
            const set = covered.get(price.supplierId) ?? new Map<string, number>();
            set.set(query, share.get(price.supplierId) ?? 1);
            covered.set(price.supplierId, set);
            const own = pricesOf.get(price.supplierId) ?? [];
            const ref = findUnconfirmedPrice(proposalsOf.get(price.supplierId) ?? [], price);
            own.push({
              ...priceSampleOf(query, price, deps.clock.now(), quantityOf(query)),
              ...(approximate.has(price) ? { approximate: true as const } : {}),
              // Пометка «похожий товар» - только у оценки модели `analog`, не у запасного поиска.
              ...(analogs.has(price) ? { similar: true as const } : {}),
              ...(reasons.has(price) ? { gradeReason: reasons.get(price) } : {}),
              ...(ref === null ? {} : { unconfirmed: formatUnconfirmedPrice(ref) }),
            });
            pricesOf.set(price.supplierId, own);
          }
          for (const hit of hintsOf[index] ?? []) {
            if (!hints.has(hit.documentId)) hints.set(hit.documentId, hintWithoutMail(hit.snippet));
          }
          for (const [cardId, { card, group }] of cards) {
            const entry = cardsMatched.get(cardId) ?? {
              card,
              queries: new Set<string>(),
              group,
            };
            // Подошла по товару хоть одной позиции - пометка группы не нужна.
            if (group === undefined) entry.group = undefined;
            entry.queries.add(query);
            cardsMatched.set(cardId, entry);
          }
        }
        const documentSuppliers = [...documentsOf.keys()].filter(
          (id) => !covered.has(id) && !cardsMatched.has(id),
        );
        // Поставщики, строки которых модель не проверила (аварийная страховка patch-142): без
        // проверенных цен они идут отдельным черновиком с пометкой, ниже проверенных.
        const unverifiedIds =
          UNCHECKED_GOODS_POLICY === 'mark_below_checked'
            ? new Set(
                checked.flat().flatMap(({ row, unverified }) =>
                  unverified === true ? [row.supplierId] : [],
                ),
              )
            : new Set<string>();
        const uncheckedSuppliers = [...unverifiedIds].filter(
          (id) => !covered.has(id) && !cardsMatched.has(id),
        );
        const missingCards = [
          ...new Set([...covered.keys(), ...documentSuppliers, ...uncheckedSuppliers]),
        ];
        const priceCards = new Map<string, SupplierCard>();
        if (missingCards.length > 0) {
          for (const card of await deps.suppliers.getCards(missingCards)) {
            priceCards.set(card.id, card);
          }
        }
        // Кандидаты из карточек без оценки: сначала поставщики с ценами прайса, затем
        // поставщики только с карточкой (слабее, чем покрытие позиций прайсом).
        // Подтверждены предмет и редкое определение у поставщика по КАЖДОЙ позиции, где такое
        // определение есть: карточкой (предмет бесспорен, записи называют определение) либо
        // строкой прайса с определением в названии товара. Подтверждение по одной позиции другую
        // не поднимает; позиции без редкого определения ничего не требуют.
        const confirmedEverywhere = (supplierId: string): boolean => {
          let any = false;
          for (const found of settled) {
            if (found.rare.length === 0) continue;
            const byCard = found.cards.get(supplierId)?.confirmed === true;
            const byRows = (pricesOf.get(supplierId) ?? []).some(
              (price) => price.item === found.query && namesDefinition(found.rare, price.offer ?? ''),
            );
            if (!byCard && !byRows) return false;
            any = true;
          }
          return any;
        };
        const rawDrafts: CardDraft[] = [];
        const added = new Set<string>();
        for (const [supplierId, matched] of covered) {
          const card = priceCards.get(supplierId);
          if (card === undefined) continue;
          const cardScore = (cardsMatched.get(supplierId)?.queries.size ?? 0) / queries.length;
          const priceScore = [...matched.values()].reduce((sum, v) => sum + v, 0) / queries.length;
          rawDrafts.push({
            card,
            score: Math.max(priceScore, cardScore * CARD_MATCH_WEIGHT),
            prices: pricesOf.get(supplierId),
            articles: articlesOf.get(supplierId),
            reference: documentsOf.get(supplierId)?.documentId,
            ...(confirmedEverywhere(supplierId) ? { definitionConfirmed: true as const } : {}),
          });
          added.add(supplierId);
        }
        for (const [supplierId, { card, queries: matched, group }] of cardsMatched) {
          if (added.has(supplierId)) continue;
          rawDrafts.push({
            card,
            score:
              group === CLOSE_CATEGORY_GROUP
                ? CLOSE_CATEGORY_SCORE
                : (matched.size / queries.length) * CARD_MATCH_WEIGHT,
            reference: documentsOf.get(supplierId)?.documentId,
            ...(group === undefined && confirmedEverywhere(supplierId)
              ? { definitionConfirmed: true as const }
              : {}),
            ...(group === undefined ? {} : { cardGroup: cardGroupText(group, card) }),
            // Найден по карточке, а строки его прайса модель не проверила (patch-142, приёмка
            // строк п.9): без пометки строка говорила бы «подходящих строк в прайсе нет».
            ...(unverifiedIds.has(supplierId) ? { goodsUnchecked: true as const } : {}),
          });
          added.add(supplierId);
        }
        // Поставщики, найденные только по документу (прайс, презентация из его папки): слабее
        // карточки, с id документа в ссылке; их число ограничено, чтобы не шуметь.
        let documentOnly = 0;
        for (const [supplierId, { queries: matched, documentId }] of documentsOf) {
          if (added.has(supplierId) || documentOnly >= DOCUMENT_ONLY_MAX) continue;
          const card = priceCards.get(supplierId);
          if (card === undefined || needsNameClarification(card)) continue;
          documentOnly += 1;
          rawDrafts.push({
            card,
            score: (matched.size / queries.length) * DOCUMENT_MATCH_WEIGHT,
            reference: documentId,
          });
          added.add(supplierId);
        }
        for (const supplierId of uncheckedSuppliers) {
          const card = priceCards.get(supplierId);
          if (added.has(supplierId) || card === undefined) continue;
          rawDrafts.push({
            card,
            score: 0,
            reference: documentsOf.get(supplierId)?.documentId,
            goodsUnchecked: true,
          });
          added.add(supplierId);
        }
        // Карточки с неуточнённым названием (и обрывки из файлов, задача 207) выбывают до
        // слияния дублей: мест и вызовов модели не занимают, настоящую карточку не подменяют.
        const drafts = mergeDuplicateDrafts(
          rawDrafts.filter((draft) => !needsNameClarification(draft.card)),
        );
        // Вызовы модели идут сначала самым релевантным (при равенстве - по id): так выбор
        // не зависит от порядка обхода и лимит достаётся тем, кто чаще попадёт в шорт-лист.
        const byPriority = [...drafts].sort(
          (a, b) => b.score - a.score || compareIds(a.card.id, b.card.id),
        );
        const ratings = await rateSupplierCards(
          deps,
          byPriority.map((draft) => draft.card),
        );
        const candidates: SupplierCandidate[] = drafts.map((draft) => ({
          ...candidateOfCard(
            draft.card,
            draft.score,
            ratings.get(draft.card.id) ?? { value: null },
            draft.prices,
            draft.reference,
            deps.clock.now(),
            draft.articles,
            draft.cardGroup,
          ),
          ...(draft.goodsUnchecked === true ? { goodsUnchecked: true as const } : {}),
          ...((draft.prices?.length ?? 0) === 0 && overBudgetNotes.has(draft.card.id)
            ? { priceNote: overBudgetNotes.get(draft.card.id)?.note }
            : {}),
          ...(draft.definitionConfirmed === true ? { definitionConfirmed: true as const } : {}),
          // D22: товар подтверждён страницами сайта самой карточки (ссылка - её сайт в причине).
          ...(siteProofs.has(draft.card.id) ? { siteProof: siteProofs.get(draft.card.id) } : {}),
        }));
        // R18: карточка-раздел диска К не называется поставщиком; кто он - по записи файла.
        const views = await Promise.all(
          drafts.map((draft) => sectionViewOf(deps, draft.card, draft.prices)),
        );
        const viewed = candidates.map((candidate, at) => {
          const view = views[at];
          if (view === undefined) return candidate;
          const { prices, articles, ...rest } = candidate;
          const ownPrices = (prices ?? []).filter(view.owns);
          const ownArticles = (articles ?? []).filter(view.owns);
          return {
            ...rest,
            ...(ownPrices.length === 0 ? {} : { prices: ownPrices }),
            ...(ownArticles.length === 0 ? {} : { articles: ownArticles }),
            fileOrigin: view.origin,
          };
        });
        // Город из заявки - группа выше остальных и в списке кандидатов (порядок прочих прежний).
        return [
          ...viewed.filter((candidate) => pooled.inPlace.has(candidate.supplierId ?? '')),
          ...viewed.filter((candidate) => !pooled.inPlace.has(candidate.supplierId ?? '')),
        ];
      },
      () => [...hints].slice(0, KNOWLEDGE_REFERENCE_LIMIT).map(([documentId, snippet]) => ({
        documentId,
        snippet,
      })),
      false,
      undefined,
      options.capture,
    );
    try {
      const output = await withSimilarCategories(await knowledge, input, deps);
      const { searchedWords } = groupNote;
      const named = sourceFromClarifications(
        await loadClarifications(deps, input.requestId),
        await loadClarificationReadings(deps, input.requestId),
      );
      deps.log?.('knowledge_search_done', {
        request: stableHash(input.requestId).slice(0, REQUEST_HASH_CHARS),
        hadQuery,
        queryDropped: queryUse.ignored,
        newWords: queryUse.newWords ?? 0,
        withNames: input.withNames === true,
        cardsFound: stages.cardsFound,
        cardsKept: stages.cardsKept,
        priceSuppliers: stages.priceSuppliers,
        priceKept: stages.priceKept,
        shortQueries: stages.shortQueries,
        candidates: output.found,
        onlySource: named ?? 'none',
      });
      const budgeted =
        stages.budgetNote === undefined ? output : { ...output, budgetNote: stages.budgetNote };
      const noted = queryUse.ignored
        ? { ...budgeted, queryNote: QUERY_NOT_USED_NOTE }
        : budgeted;
      return searchedWords === undefined ? noted : { ...noted, searchedWords };
    } finally {
      await telegram;
    }
  },
};

/** Сколько позиций заявки проверяется на опечатку при пустой выдаче. */
const SIMILAR_ITEMS_MAX = 3;

/**
 * Ничего не найдено в базе (patch-178): похожие категории карточек. Свой запрос сотрудника
 * проверяется как есть; если запрос отброшен (17.12: слова те же, что в позициях заявки),
 * проверяются названия позиций - опечатку в них сотрудник набрал сам.
 */
async function withSimilarCategories(
  output: SearchOutput,
  input: KnowledgeSearchInput,
  deps: OrderCalcDeps,
): Promise<SearchOutput> {
  if (output.status !== 'ok' || output.found > 0) return output;
  // Запрос не использован (слова те же, что в позициях заявки): опечатку в самой позиции
  // сотрудник набрал сам, поэтому подсказка нужна и здесь («мармилад» - «мармелад»).
  const request = input.query === undefined ? await deps.requests.get(input.requestId) : null;
  const queries =
    input.query !== undefined
      ? [input.query]
      : (request?.items ?? []).slice(0, SIMILAR_ITEMS_MAX).map((item) => item.name);
  const found: string[] = [];
  for (const query of queries) {
    const values = await similarSupplyValues(deps.suppliers, query, 'categories').catch(() => []);
    for (const value of values) if (!found.includes(value)) found.push(value);
  }
  return found.length === 0 ? output : { ...output, didYouMeanValues: found };
}

/** Поиск в базе знаний как инструмент агента; тело - `knowledgeSearch.run`. */
export const searchKnowledgeSuppliers = defineTool<
  KnowledgeSearchInput,
  SearchOutput,
  OrderCalcDeps
>({
  name: 'searchKnowledgeSuppliers',
  description:
    'Найти поставщиков в базе знаний по позициям заявки requestId (или по своему query): по ' +
    'прайсам и по карточкам (название, категории, бренды). Результат сохраняется; ' +
    'возвращаются статус, число найденных (поставщики «не работаем» не считаются, их число ' +
    'в excludedInactive) и документы-подсказки. section=suppliers или supplierId ограничивают ' +
    'подсказки разделом поставщиков / одним поставщиком. Позиция - общая товарная группа ' +
    '(«персонализация», «сладости»): карточки ищутся и по её видам, searchedWords - по каким ' +
    'словам искала; скажи это сотруднику. didYouMeanValues - ничего нет, но есть похожие ' +
    'категории: спроси «вы имели в виду …?», сам по ним не ищи.',
  inputSchema: knowledgeSearchInputSchema,
  outputSchema: searchOutputSchema,
  // .83 (E23): первая выдача берёт из базы до N поставщиков (как пачка оценки), показ остаётся
  // прежним: чужой по вердикту заменяется следующим. Поиск в интернете этим не затрагивается.
  execute: (input, deps, context) =>
    knowledgeSearch.run(input, deps, context, { resultLimit: VERDICT_POSITION_MAX }),
});

/** Веб-поиск: один сайт = один кандидат (название компании), адреса страниц — ссылки. */
export const searchWeb = defineTool<SearchInput, SearchOutput, OrderCalcDeps>({
  name: 'searchWeb',
  description:
    'Найти поставщиков на сайтах по заявке requestId. Запросы строит модель по позициям и ' +
    'полям формы, код их проверяет (без модели - названия позиций); кандидаты обогащаются ' +
    'городом, контактами, ценой и сроком со страницы. query допустим только как точное ' +
    'название позиции заявки. ' +
    'Если источник недоступен, статус unavailable; остальные источники это не затрагивает.',
  inputSchema: searchInputSchema,
  outputSchema: searchOutputSchema,
  async execute(input, deps, context) {
    return searchSource(
      'web',
      input,
      deps,
      async (queries, request) => {
        const found: WebFound[] = [];
        // Каждый запрос списывается отдельно: число обращений наружу равно числу списаний,
        // и заявка из 40 позиций не обходит лимит одним вызовом. Запросов за вызов не больше
        // WEB_SEARCH_MAX_PER_TURN (бюджет хода); лишние пропускаются, первые остаются.
        // Исчерпанный лимит посреди вызова не отбрасывает уже найденное: источник остаётся
        // `ok` с кодом причины `rate_limited`/`queries_capped` (без ПДн), а если не прошёл
        // даже первый запрос - обычный `unavailable: rate_limited` из catch выше.
        const planned = queries.slice(0, WEB_SEARCH_MAX_PER_TURN);
        let partialReason: string | undefined =
          planned.length < queries.length ? QUERIES_CAPPED_REASON : undefined;
        for (const query of planned) {
          let hits: Awaited<ReturnType<typeof runAuditedWebSearch>>['hits'];
          try {
            // Лимитер и аудит платного поиска - общие с searchInternet.
            // F25: плановые запросы F20 просят широкую выдачу (`wide`), прочие поиски узкие.
            ({ hits } = await runTurnWebSearch(deps, context, query, {
              limit: SOURCE_RESULT_LIMIT,
              wide: true,
            }));
          } catch (error) {
            const limitReason = webSearchLimitReason(error);
            if (limitReason === undefined || found.length === 0) throw error;
            partialReason = limitReason;
            break;
          }
          hits.forEach((hit, index) => {
            if (hit.title.trim() === '') return;
            found.push({
              candidate: {
                name: hit.title,
                reference: hit.url,
                score: rankScore(index, hits.length),
              },
              hit,
            });
          });
        }
        // Хиты -> компании: отсев площадок и тары, склейка по сайту, название компании.
        let refined = await refineWebHits(deps, context, request, found);
        // R7: модель отвергла все сайты - один повтор другими словами в пределах лимита хода;
        // снова ничего - источник помечается, ответ скажет «в интернете подходящих не нашли».
        // Сбой проверки сайтов моделью (нет вердиктов) - не отказ: повтор поиска не поможет.
        let allRejected = false;
        let checkFailed = refined.checkFailed;
        if (!checkFailed && refined.allRejected) {
          const again = await retryRejectedWebSearch(
            deps,
            context,
            request,
            found,
            planned,
            WEB_SEARCH_MAX_PER_TURN - planned.length,
          );
          if (again?.checkFailed === true) checkFailed = true;
          else if (again !== null && again.primary.length > 0) refined = again;
          else allRejected = true;
        }
        // Город, контакты, цена и срок со страницы лучших кандидатов (ТЗ, разд. 4); прочие
        // ссылки сайтов добавляются после, чтобы не занимать места обогащения.
        const enriched = await enrichCandidatesWithinReserve(
          deps,
          context,
          refined.primary,
          request.items.map((item) => item.name),
          request.items.map((item) => ({
            name: item.name,
            requirements: requirementsForModel(item.requirements) ?? '',
            traits: traitsOfItem(item),
          })),
        );
        // .83: «тот же / похожий / чужой» по странице даёт вердикт извлечения (`siteVerdict`), а
        // не заголовок, название или определения позиции: код этих вердиктов не выносит.
        // Бюджет заявки: цены интернета дороже `maxPrice` снимаются, как строки прайса базы.
        const candidates = withWebBudget(
          request,
          [...enriched.candidates, ...refined.extras].map(markWebFields),
        );
        // Время вышло раньше, чем прочитаны все сайты: менеджер увидит это под списком.
        // Признаки взаимоисключающие; сбой проверки сильнее (сайты не видны, а не отвергнуты).
        const rejectedMark = checkFailed
          ? { webCheckFailed: true as const }
          : allRejected
            ? { webAllRejected: true as const }
            : {};
        if (enriched.pending.size > 0) {
          return { candidates, reason: TIME_RESERVE_REASON, ...rejectedMark };
        }
        if (partialReason !== undefined || allRejected || checkFailed) {
          return { candidates, reason: partialReason, ...rejectedMark };
        }
        return candidates;
      },
      undefined,
      true,
      context.signal,
    );
  },
});
