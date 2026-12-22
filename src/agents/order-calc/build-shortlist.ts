import { assertNoPendingAsk } from '../../ask-guard';
import { z } from 'zod';
import { withClarifiedCriteria } from './request-criteria-update';
import {
  SHORTLIST_MAX_SIZE,
  SUPPLIER_SOURCES,
  hasExactPrice,
  mergeCandidates,
  normalizeSupplierName,
  type ShortlistProposal,
  type SourceResult,
  type SourceStatus,
  type SupplierSource,
  webPricesOf,
} from '../../kit/domain/shortlist';
import {
  LOCATION_INPUT_MAX_LENGTH,
  assignedLocation,
  parseLocations,
} from '../../kit/domain/shortlist-location';
import {
  cardChangesFromEnrichment,
  type CardEditChanges,
} from '../../kit/domain/supplier-registry';
import {
  SHORTLIST_COMPARE_POOL,
  orderShortlistByRule,
  regroupByLocation,
} from '../../kit/domain/shortlist-compare';
import {
  CATEGORY_ONLY_DIFFERS,
  VERDICT_WIDE_POOL,
  applyCandidateVerdicts,
  applyVerdictRun,
  judgeSiteProducts,
  requestPhrasesOf,
  type AppliedVerdicts,
} from '../../candidate-verdict-apply';
import {
  logRecheckSkipped,
  overlayRecheckMemory,
  recheckEnabled,
  recheckNeedFor,
  recheckVerdicts,
} from '../../candidate-verdict-recheck';
import { isDomainError } from '@business-ai/core';
import type { ToolContext } from '@business-ai/core';
import { defineTool } from '@business-ai/core';
import { recordWorkOwner, resolveRecipientThread, stableHash } from '@business-ai/core';
import { workSubject } from '../shared/work-owner.owned';
import { EXTERNAL_SUPPLIER_PREFIX, type OrderCalcDeps } from './deps';
import {
  NAMED_SUPPLIERS_MAX,
  NAMED_SUPPLIER_MAX_LENGTH,
  namedSupplierEntries,
  type NamedSupplierOutcome,
} from './named-suppliers';
import {
  channelCardCandidates,
  webSiteCards,
  withChannelCards,
  withWebSiteCards,
} from '../../channel-cards';
import {
  loadMainWarehouseIds,
  missingMainWarehouseIds,
  wantsMainWarehouses,
} from '../../main-warehouses';
import { assertOrderOwner } from './order-access';
import {
  loadClarificationReadings,
  loadClarifications,
  loadRejectedSuppliers,
} from './request-clarifications';
import { wordInLastReply } from '../../reply-grounding';
import { sourceFromClarifications } from './supplier-source-intent';
import { orderShortlistPool, webShownCount } from './shortlist-compare';
import { loadCompleteness, loadSourceResult, saveProposal } from './state';
import { withoutUnclearResults } from './suspicious-file-card';
import { enrichWithinReserve, withWebDetails } from './web-details';
import { reserveSignal } from './turn-reserve';
import { checkShownSites } from './site-check';
import {
  offeringRequestOf,
  supplyTextOf,
  withPoolKinds,
  withSupplierProfiles,
} from './shortlist-profiles';
import {
  REQUEST_SUPPLY_KINDS,
  REQUEST_SUPPLY_KIND_BASES,
  decideRequestSupplyKind,
  type RequestSupplyKind,
  type RequestSupplyKindBasis,
} from '../../kit/domain/request-supply-kind';
import { withShortlistReasons } from '../../kit/domain/shortlist-reason';
import { isContractSelection } from './shortlist-message';
import {
  cityReleasedOf,
  madeToOrderOnlyOf,
  placeArranged,
  placeCheckOf,
  shortlistPlaceOf,
  readyOnlyGrounds,
  splitByMadeToOrder,
  splitByRequiredCity,
  withoutReadyRows,
  type PlaceCheck,
  type PlaceRequestSource,
  type RequiredPlace,
} from '../../shortlist-place';
import type { ShortlistEntry } from '../../kit/domain/shortlist';
import type { SupplierKind } from '../../kit/domain/supplier-card-full';

interface BuildShortlistInput {
  requestId: string;
  limit: number;
  /** Названия или id поставщиков, которых сотрудник явно назвал в заявке или сообщении. */
  namedSuppliers?: string[] | undefined;
  /** Город или регион, названный сотрудником (как он его написал); нет - без приоритета. */
  location?: string | undefined;
  /**
   * Подсказка модели о виде запроса (решение 08.12.2026). Вид решает код по словам заявки;
   * подсказка берётся, только если правило не нашло ни одного признака.
   */
  supplyKindHint?: RequestSupplyKind | undefined;
  /**
   * Только один источник (patch-155): «найди в тг-канале …» / «найди в интернете …» первым
   * запросом. Нет - все источники, как раньше.
   */
  source?: OnlySource | undefined;
  /**
   * Только поставщики, у которых есть компания в Битрикс24 (задача 201): «только из Битрикса».
   * Остальные кандидаты (без связи, из интернета и канала) в подбор не берутся.
   */
  bitrixOnly?: boolean | undefined;
}
/**
 * Источники, которыми сотрудник может ограничить первый поиск (patch-155). `base` - только
 * наша база («шорт-лист из базы», patch-171): без интернета и канала.
 */
const ONLY_SOURCES = ['telegram', 'web', 'base'] as const;
type OnlySource = (typeof ONLY_SOURCES)[number];

/** Источник поиска для ограничения шорт-листа: `base` - это база знаний. */
function supplierSourceOf(only: OnlySource): SupplierSource {
  return only === 'base' ? 'knowledge' : only;
}
/** F17: в первой десятке не «похожий» либо «похожий» только из интернета. */
function shownAmongSame(entry: ShortlistEntry): boolean {
  if (entry.verdict?.verdict !== 'similar') return true;
  // .84d (d): владелец - карточка базы с подтверждённой категорией выше интернет-похожих.
  if (entry.verdict.differs === CATEGORY_ONLY_DIFFERS) return true;
  return entry.sources.length > 0 && entry.sources.every((source) => source === 'web');
}

interface BuildShortlistOutput {
  requestId: string;
  version: string;
  /** Вид запроса, по которому построен список, и кто его решил (код, форма, подсказка). */
  supplyKind: { kind: RequestSupplyKind; basis: RequestSupplyKindBasis };
  empty: boolean;
  entries: Array<{
    supplierId: string;
    sources: SupplierSource[];
    score: number;
    hasEmail: boolean;
    /** Есть ли цена и рейтинг; сами значения и контакты модели не отдаются. */
    hasPrice: boolean;
    hasRating: boolean;
  }>;
  truncated: number;
  /**
   * Сколько поставщиков нашей базы в показанном шорт-листе, у скольких из них есть цена и
   * сколько документов-подсказок привязано к ним. Только числа: итоговое сообщение не должно
   * утверждать про базу больше этого.
   */
  baseSuppliersShown: number;
  baseSuppliersWithPrice: number;
  documentHints: number;
  /** Сколько поставщиков исключено из шорт-листа: у карточки статус «не работаем». */
  excludedInactive?: number | undefined;
  /** Названия поставщиков, исключённых отказами сотрудника по заявке («исключены: ...»). */
  excluded?: string[] | undefined;
  /**
   * Найденное в интернете для поставщиков базы, которое можно предложить сохранить в карточку
   * (совпало по ИНН или с сайта карточки). `changes` передаётся в `prepareSupplierCardEdit`
   * только после согласия сотрудника; сам код карточку не меняет.
   */
  cardSaveSuggestions?: Array<{ supplierId: string; changes: CardSaveChanges }> | undefined;
  /** Шорт-лист только из этого источника (patch-155); нет - из всех. */
  source?: OnlySource | undefined;
  /** Замечания к сборке (обрезанное название, ограничение «только из Битрикса»). */
  warnings?: string[] | undefined;
  /** Запрошенный источник не подключён или недоступен: честно сказать, предложить другие. */
  sourceUnavailable?: boolean | undefined;
  /** Пометки об источниках, которые не дали результата: недоступны или не запрашивались. */
  unavailableSources: Array<{
    source: SupplierSource;
    status: string;
    reason?: string | undefined;
  }>;
  /** Итог по каждому названию из `namedSuppliers`; нет поля - названий не передавали. */
  namedSuppliers?: NamedSupplierOutcome[] | undefined;
  /** Место названо: сколько показанных подтверждено в нём; нет поля - место не проверялось. */
  placeCheck?: PlaceCheck | undefined;
  /** Отказ от других регионов: сколько скрыто (другой город; город или товар не подтверждены). */
  hiddenOther?: number | undefined;
  hiddenUnknown?: number | undefined;
  /** Отказ от готового: сколько складских скрыто. */
  hiddenReady?: number | undefined;
  /** Поиск в интернете отверг все сайты: сказать «в интернете подходящих не нашли». */
  webAllRejected?: true | undefined;
  /** Проверка найденных сайтов не сработала: сказать «повторите запрос». */
  webCheckFailed?: true | undefined;
  /** F12: число «тех же» среди показанных (без названных сотрудником). */
  sameShown: number;
}

/** Правка карточки по найденному в интернете (форма входа `prepareSupplierCardEdit`). */
type CardSaveChanges = CardEditChanges;

/** Предложения сохранить найденное: только то, что совпало надёжно и есть что записать. */
function saveSuggestions(
  entries: ShortlistProposal['entries'],
): Array<{ supplierId: string; changes: CardSaveChanges }> {
  const result: Array<{ supplierId: string; changes: CardSaveChanges }> = [];
  for (const entry of entries) {
    if (entry.webEnrichment === undefined) continue;
    const changes = cardChangesFromEnrichment(entry.webEnrichment);
    if (Object.keys(changes).length > 0) result.push({ supplierId: entry.supplierId, changes });
  }
  return result;
}

/** Статусы источников: нет записи о поиске = «не запрашивался». */
async function sourceStatuses(
  deps: OrderCalcDeps,
  requestId: string,
  only?: OnlySource | undefined,
): Promise<{ statuses: SourceStatus[]; results: SourceResult[] }> {
  const statuses: SourceStatus[] = [];
  const results: SourceResult[] = [];
  for (const source of SUPPLIER_SOURCES) {
    // Поиск только в одном источнике (patch-155): остальные в сборку не идут и статусов не
    // дают - иначе база снова заняла бы все места, а «не проверялся» сбил бы модель.
    if (only !== undefined && source !== supplierSourceOf(only)) continue;
    // Флаг канала выключили после поиска: запись `telegram` остаётся в хранилище, но в новую
    // сборку не берётся (иначе «выключено» не вернуло бы прежний шорт-лист по заявкам, где
    // канал уже опрашивался). Включили снова - запись читается как была.
    if (source === 'telegram' && deps.telegramChannel === undefined) continue;
    const result = await loadSourceResult(deps, requestId, source);
    if (result === null) {
      // Канал опрашивается только при включённом флаге (этап 216): нет записи - источника в
      // этой сборке не было, и «не проверялся» про него не пишем (иначе выключенный флаг
      // менял бы статусы источников и отпечаток шорт-листа).
      if (source !== 'telegram') statuses.push({ source, status: 'not_searched' });
      continue;
    }
    results.push(result);
    statuses.push({
      source,
      status: result.status,
      ...(result.reason === undefined ? {} : { reason: result.reason }),
    });
  }
  // Последний рубеж: сохранённый раньше результат мог содержать карточку, помеченную позже.
  return { statuses, results: await withoutUnclearResults(deps.suppliers, results) };
}

/** Знаков после запятой у оценки в ответе модели. */
const SCORE_DECIMALS = 2;

/**
 * Оценка для модели: дробь без округления (`0.3333333333333333`) - это серия цифр, которую
 * проверки ПДн принимают за номер. В сохранённом шорт-листе оценка остаётся точной.
 */
function roundScore(score: number): number {
  return Number(score.toFixed(SCORE_DECIMALS));
}

/** Почта в строке контактов кандидата из интернета («тел. ..., zakaz@пример.рф, https://...»). */
const EMAIL_IN_CONTACTS = /[\p{L}\p{N}._%+-]+@[\p{L}\p{N}.-]+\.[\p{L}\p{N}-]{2,}/u;

/**
 * Есть ли у записи почта: в карточке, в обогащении или в строке контактов с сайта. Раньше
 * считалась только почта карточки, и агент писал «у кандидатов из интернета почты нет», хотя
 * в шорт-листе она показана (29.10).
 */
function entryHasEmail(entry: ShortlistProposal['entries'][number]): boolean {
  if (entry.email !== undefined || entry.webEnrichment?.email !== undefined) return true;
  return entry.contacts !== undefined && EMAIL_IN_CONTACTS.test(entry.contacts);
}

/** Ссылка на страницу сайта, а не на документ из базы. */
const WEB_REFERENCE = /^https?:\/\//i;

/**
 * Числа по базе для модели. Считаются по показанным строкам, а не по всем найденным: модель
 * не должна рассказывать про поставщиков, которых менеджер в списке не видит.
 */
function baseCounts(
  entries: ShortlistProposal['entries'],
): Pick<BuildShortlistOutput, 'baseSuppliersShown' | 'baseSuppliersWithPrice' | 'documentHints'> {
  const base = entries.filter((entry) => entry.sources.includes('knowledge'));
  return {
    baseSuppliersShown: base.length,
    baseSuppliersWithPrice: base.filter((entry) => hasExactPrice(entry.prices)).length,
    documentHints: base.reduce(
      (sum, entry) => sum + entry.references.filter((ref) => !WEB_REFERENCE.test(ref)).length,
      0,
    ),
  };
}

/**
 * Шорт-лист без LLM: объединение результатов источников, дедупликация по поставщику,
 * источники у каждой строки, ранжирование простым правилом, ограничение размера.
 * Предложение сохраняется в состоянии: менеджер выбирает именно из него.
 */
export const buildShortlist = defineTool<
  BuildShortlistInput,
  BuildShortlistOutput,
  OrderCalcDeps
>({
  name: 'buildShortlist',
  description:
    'Собрать шорт-лист по заявке из результатов searchKnowledgeSuppliers и searchWeb ' +
    '(запусти их перед этим). Возвращает supplierId, источники и оценку; цены, город, ' +
    'контакты, срок и рейтинг показывает менеджеру код, не пересказывай их; ' +
    'baseSuppliersShown/baseSuppliersWithPrice/documentHints - числа по нашей базе в показе ' +
    '(документы-подсказки - не найденные цены); про базу не утверждай больше этого. ' +
    `недоступные источники помечены. limit не больше ${SHORTLIST_MAX_SIZE}. ` +
    'namedSuppliers - названия (или supplierId) поставщиков, которых сотрудник сам назвал в ' +
    'заявке или сообщении: они идут в шорт-лист первыми вне limit с пометкой «вы указали». ' +
    'Итог по каждому - в ответе namedSuppliers: ambiguous - подходят несколько карточек ' +
    '(candidates; nearName - похожие названия, возможно опечатка: спроси «вы имели в виду ' +
    '…?»), не угадывай, уточни у сотрудника и пересобери с supplierId; not_found - ' +
    'карточки нет; added с inactive=true - у карточки статус «не работаем», но поставщик ' +
    'добавлен по указанию сотрудника (в списке пометка), письма ему готовятся как всем. ' +
    'location - город или регион, если сотрудник его назвал (как написал, несколько через «и» ' +
    'или запятую, в порядке упоминания): поставщики этой локации идут в шорт-листе первыми; ' +
    'передавай, но не уточняй локацию у сотрудника. ' +
    'Вид запроса (какие поставщики нужны) код определяет сам по словам заявки и форме: ' +
    'stock - готовый товар, contract - изготовить под заказ/по ТЗ/своя форма, branding - ' +
    'только нанесение, stock_branding/contract_branding - товар с логотипом; итог - в ответе ' +
    'supplyKind. supplyKindHint передавай, только если в заявке нет этих слов, а из разговора ' +
    'вид ясен: при найденных кодом признаках подсказка не берётся. ' +
    "source - только если сотрудник просит искать в одном источнике: 'telegram' («найди в " +
    "тг-канале …»), 'web' («найди в интернете …»), 'base' («шорт-лист из базы», «только по " +
    'базе» - без интернета и канала); тогда шорт-лист только из него. ' +
    'bitrixOnly=true - если сотрудник просит «только из Битрикса», «из Битрикс24», «компании ' +
    'из CRM»: в подбор берутся только поставщики базы, у которых есть компания в Битрикс24 ' +
    '(связь по ИНН); без неё, из интернета и канала - нет (в warnings сколько оставлено). ' +
    'sourceUnavailable=true - источник не подключён: скажи честно, предложи ' +
    'нашу базу или другой источник.',
  inputSchema: z.object({
    requestId: z.string().min(1),
    limit: z.number().int().positive().max(SHORTLIST_MAX_SIZE).default(SHORTLIST_MAX_SIZE),
    namedSuppliers: z
      // Длину названия не проверяем схемой (этап 177): код обрезает с предупреждением.
      .array(z.string().trim().min(1))
      .max(NAMED_SUPPLIERS_MAX)
      .optional(),
    location: z.string().trim().min(1).max(LOCATION_INPUT_MAX_LENGTH).optional(),
    supplyKindHint: z.enum(REQUEST_SUPPLY_KINDS).optional(),
    source: z.enum(ONLY_SOURCES).optional(),
    bitrixOnly: z.boolean().optional(),
  }),
  outputSchema: z.object({
    requestId: z.string(),
    version: z.string(),
    supplyKind: z.object({
      kind: z.enum(REQUEST_SUPPLY_KINDS),
      basis: z.enum(REQUEST_SUPPLY_KIND_BASES),
    }),
    empty: z.boolean(),
    entries: z.array(
      z.object({
        supplierId: z.string(),
        sources: z.array(z.enum(SUPPLIER_SOURCES)),
        score: z.number(),
        hasEmail: z.boolean(),
        hasPrice: z.boolean(),
        hasRating: z.boolean(),
      }),
    ),
    truncated: z.number().int().nonnegative(),
    baseSuppliersShown: z.number().int().nonnegative(),
    baseSuppliersWithPrice: z.number().int().nonnegative(),
    documentHints: z.number().int().nonnegative(),
    excludedInactive: z.number().int().positive().optional(),
    excluded: z.array(z.string()).optional(),
    cardSaveSuggestions: z
      .array(
        z.object({
          supplierId: z.string(),
          changes: z.object({
            website: z.string().optional(),
            productionCity: z.string().optional(),
            ogrn: z.string().optional(),
            contacts: z
              .array(z.object({ email: z.string().optional(), phone: z.string().optional() }))
              .optional(),
          }),
        }),
      )
      .optional(),
    source: z.enum(ONLY_SOURCES).optional(),
    sourceUnavailable: z.boolean().optional(),
    unavailableSources: z.array(
      z.object({
        source: z.enum(SUPPLIER_SOURCES),
        status: z.string(),
        reason: z.string().optional(),
      }),
    ),
    warnings: z.array(z.string()).optional(),
    hiddenOther: z.number().int().nonnegative().optional(),
    hiddenUnknown: z.number().int().nonnegative().optional(),
    hiddenReady: z.number().int().nonnegative().optional(),
    webAllRejected: z.literal(true).optional(),
    webCheckFailed: z.literal(true).optional(),
    /** F12: число «тех же» в показанном списке: по нему решается добор из интернета. */
    sameShown: z.number().int().nonnegative(),
    placeCheck: z
      .object({
        where: z.string(),
        confirmed: z.number().int().nonnegative(),
        shown: z.number().int().nonnegative(),
        note: z.string(),
      })
      .optional(),
    namedSuppliers: z
      .array(
        z.object({
          name: z.string(),
          status: z.enum(['added', 'not_found', 'ambiguous', 'unclear_name']),
          message: z.string().optional(),
          inactive: z.literal(true).optional(),
          supplierId: z.string().optional(),
          candidates: z
            .array(z.object({ supplierId: z.string(), name: z.string() }))
            .optional(),
          nearName: z.literal(true).optional(),
        }),
      )
      .optional(),
  }),
  async execute(input, deps, context) {
    // Ждёт ответа вопрос «по прежней заявке или новая?»: подбор не собираем.
    await assertNoPendingAsk(deps, context.threadId);
    await assertOrderOwner(deps, input.requestId, context);
    // Уточнения сотрудника хранятся отдельно от позиций: заявка не обновляется, а вид и
    // источник должны учитывать новые слова (жалоба order/60). Источник, названный словами
    // («из Битрикса» - наша база), берёт код; явный `source` от модели главнее.
    const clarifications = await loadClarifications(deps, input.requestId);
    const clarificationReadings = await loadClarificationReadings(deps, input.requestId);
    const stored = await deps.requests.get(input.requestId);
    const request = stored === null ? null : await withClarifiedCriteria(deps, stored);
    // R6: «ищи через интернет» - поле заявки `criteria.webOnly`: база и канал не берутся, в
    // списке только находки интернета. Явный `source` от модели главнее.
    const onlySource =
      input.source ??
      (requestAsksWebOnly(request)
        ? 'web'
        : sourceFromClarifications(clarifications, clarificationReadings));
    const { statuses, results: found } = await sourceStatuses(
      deps,
      input.requestId,
      onlySource,
    );
    // Карточки базы для строк канала, которых поиск по базе не вернул.
    const withChannel = withChannelCards(
      found,
      await channelCardCandidates(
        deps,
        found,
        request?.items.map((item) => item.name) ?? [],
      ),
    );
    // Находки интернета на сайте поставщика из базы сливаются с его карточкой по домену, даже
    // если поиск по базе её не вернул (карточка по товару пуста): без обращений в интернет.
    const siteCards = await webSiteCards(
      deps,
      withChannel,
      request?.items.map((item) => item.name) ?? [],
    );
    const results = withWebSiteCards(withChannel, siteCards);
    // Задача 201: «только из Битрикса» - кандидаты без связи с компанией отбрасываются до слияния
    // (иначе места шорт-листа заняли бы поставщики вне Битрикса). Названные сотрудником остаются.
    // Жалоба 12: «из Битрикса» в тексте заявки включает фильтр и без флага от модели.
    // .76, жалоба 10: флаг модели без слов сотрудника про Битрикс/CRM не принимается («из базы»
    // модель поняла как «из Битрикса»: в списке остались 2 из 10). Слова ищутся в заявке, в
    // уточнениях и в последней реплике сотрудника.
    const askedBitrix =
      requestAsksBitrix(request) ||
      clarifications.some((text) => BITRIX_ONLY_WORDS.test(text)) ||
      (await bitrixWordInReply(deps, context));
    if (input.bitrixOnly === true && !askedBitrix) {
      deps.log?.('shortlist_bitrix_flag_ignored', { requested: true });
    }
    const bitrixOnly = askedBitrix;
    const scoped = bitrixOnly ? await keepBitrixCandidates(deps, results) : undefined;
    // Поля формы нужны до слияния: «обязательно в X» из них задаёт локацию (order/2466).
    const completeness = await loadCompleteness(deps, input.requestId);
    const place = shortlistPlaceOf(
      request,
      completeness?.values,
      input.location,
      parseLocations(input.location),
    );
    const { locations } = place;
    // Отказы сотрудника по заявке («1, 3, 5 - нет вязаных»): отклонённые не попадают в отбор.
    // Названные сотрудником поставщики (`namedSuppliers`) идут отдельно и не отсеиваются.
    const rejectedList = await loadRejectedSuppliers(deps, input.requestId);
    const rejectedIds = new Set(rejectedList.map((item) => item.id));
    const externalId = (normalized: string): string =>
      `${EXTERNAL_SUPPLIER_PREFIX}${stableHash(normalized)}`;
    const inScope = scoped?.results ?? results;
    const allowed =
      rejectedIds.size === 0
        ? inScope
        : inScope.map((result) => ({
            ...result,
            candidates: result.candidates.filter(
              (candidate) =>
                !rejectedIds.has(
                  candidate.supplierId ?? externalId(normalizeSupplierName(candidate.name)),
                ),
            ),
          }));
    // Названные сотрудником поставщики - первыми и вне лимита: выбрать можно только из
    // шорт-листа, а ранжирование оставляло дешёвых и вытесняло названного (бой 29.10).
    // Порядок и состав остальных не меняются, только убирается повтор названного.
    const namedNames = (input.namedSuppliers ?? []).map((name) =>
      name.slice(0, NAMED_SUPPLIER_MAX_LENGTH).trim(),
    );
    const warnings = [
      ...(namedNames.some((name, index) => name !== input.namedSuppliers?.[index])
        ? [`название поставщика длиннее ${NAMED_SUPPLIER_MAX_LENGTH} знаков обрезано: проверьте`]
        : []),
      ...(scoped === undefined ? [] : [scoped.note]),
    ];
    const namedRaw =
      namedNames.length === 0
        ? undefined
        : await namedSupplierEntries(
            deps,
            namedNames,
            results,
            request?.items.map((item) => item.name) ?? [],
          );
    const namedIds = new Set((namedRaw?.entries ?? []).map((entry) => entry.supplierId));
    // Фильтры по отказам сотрудника (R16, R29): один общий шаг до сортировки и отсечения по
    // пределу. Названные сотрудником поставщики не режутся.
    const refusals = await refusalScreenOf(deps, request, place.required, allowed, namedIds);
    // .83 (E1): «тот же / похожий / чужой» решает модель. Пул собирается широким (город,
    // бюджет, тираж, источник уже применены), оценивается одним пачечным вызовом на позицию
    // (не больше N кандидатов на позицию), затем пул сужается до обычного размера без чужих.
    const wide = mergeCandidates(refusals.strip(allowed), {
      limit: input.limit,
      locations,
      externalId,
      sharedSiteDomains: siteCards.sharedDomains,
      screen: refusals.screen,
      poolSize: VERDICT_WIDE_POOL,
    });
    // Вид запроса решает код (решение 08.12.2026); виды поставщиков пула читаются до отбора,
    // чтобы места шорт-листа доставались нужному виду, а не только показ шёл по виду.
    const supplyKind = decideRequestSupplyKind(
      // Форма, угаданная кодом, вида не определяет: только выбранная моделью или сотрудником.
      supplyTextOf(
        request,
        completeness?.source === 'code_guess' ? null : completeness,
        clarifications,
        clarifications.some((text) => clarificationReadings(text)?.makerFor !== undefined),
      ),
      input.supplyKindHint,
    );
    deps.log?.('shortlist_supply_kind', {
      kind: supplyKind.kind,
      basis: supplyKind.basis,
      markers: supplyKind.markers.length,
      hint: input.supplyKindHint ?? 'none',
    });
    // R14: главные склады на складской запрос идут в пул ДО оценки, чтобы получить вердикт
    // (E7: список - настройка состояния; нет записи - главных нет, поведение прежнее).
    const mainIdsAll =
      wantsMainWarehouses(supplyKind.kind) && request !== undefined
        ? await loadMainWarehouseIds(deps.state, deps.log)
        : new Set<string>();
    const inPoolIds = new Set([
      ...namedIds,
      ...(wide.pool ?? []).map((entry) => entry.supplierId),
    ]);
    const mainRaw = missingMainWarehouseIds(mainIdsAll, inPoolIds, rejectedIds);
    const mainEntries =
      mainRaw.length === 0
        ? []
        : (
            await namedSupplierEntries(
              deps,
              mainRaw,
              results,
              request?.items.map((item) => item.name) ?? [],
            )
          ).entries.map(({ namedByManager: _named, namedInactive: _inactive, ...entry }) => entry);
    const mainRawIds = new Set(mainEntries.map((entry) => entry.supplierId));
    const phrases = await requestPhrasesOf(deps.state, context.threadId, request);
    const verdictDeps = {
      checker: deps.candidateVerdict,
      state: deps.state,
      clock: deps.clock,
      log: deps.log,
      // Вышло время хода - оценка прерывается, кандидаты `unknown` (Q3).
      signal: reserveSignal(deps.clock, context),
      // Общий счёт вызовов на подбор: основная пачка и карточки сайта - не больше четырёх.
      budget: { used: 0 },
    };
    // Порядок входа оценки: названные, главные склады, пул. В оценку идут первые 40 текстов
    // позиции: главные склады не должны вытесняться пулом за предел (находка D на бою).
    const rawEntries = [...(namedRaw?.entries ?? []), ...mainEntries, ...(wide.pool ?? [])];
    const recheckPort = deps.candidateVerdictRecheck;
    const recheckBase = { state: deps.state, clock: deps.clock, log: deps.log };
    // .84 (F1): вердикты повтора из памяти (уточнение того же подбора) берутся без вызова модели.
    let judged: AppliedVerdicts = await applyCandidateVerdicts(
      verdictDeps,
      request,
      rawEntries,
      namedIds,
      phrases,
      recheckPort === undefined
        ? undefined
        : (collected, run) =>
            overlayRecheckMemory({ ...recheckBase, recheck: recheckPort }, collected, run),
    );
    const namedCountRaw = namedRaw?.entries.length ?? 0;
    const stage = (applied: AppliedVerdicts, withoutSimilar = false) => {
      // Главные склады вне пула оценены, но в пул сравнения не входят: их место - `mainExtra`.
      const pool = applied.entries
        .slice(namedCountRaw)
        .filter((entry) => !mainRawIds.has(entry.supplierId))
        .filter((entry) => !withoutSimilar || shownAmongSame(entry))
        .slice(0, SHORTLIST_COMPARE_POOL);
      return {
        named:
          namedRaw === undefined
            ? undefined
            : { ...namedRaw, entries: applied.entries.slice(0, namedCountRaw) },
        judgedPool: pool,
        judgedKept: orderShortlistByRule(pool, input.limit, locations, SHORTLIST_COMPARE_POOL),
      };
    };
    let staged = stage(judged);
    // .84 (F1): после основной оценки и порядка модели - один повтор полного подбора сильной
    // моделью, если в первой десятке мало «тех же» и есть «похожие» (настройка повтора есть).
    const mainFailedAll =
      judged.run.summary.candidates > 0 &&
      judged.run.summary.unknownByFailure >= judged.run.summary.candidates;
    if (recheckPort === undefined || deps.candidateVerdict === undefined || mainFailedAll) {
      logRecheckSkipped(deps.log, 'no_setting');
    } else if (!(await recheckEnabled(recheckPort))) {
      logRecheckSkipped(deps.log, 'no_setting');
    } else {
      const need = recheckNeedFor(staged.judgedKept);
      if (need !== 'run') {
        logRecheckSkipped(deps.log, need);
      } else {
        const again = await recheckVerdicts(
          { ...recheckBase, signal: verdictDeps.signal, recheck: recheckPort },
          judged.collected,
          judged.run,
        );
        judged = {
          ...applyVerdictRun(again.run, request, rawEntries, namedIds),
          collected: judged.collected,
          run: again.run,
        };
        staged = stage(judged);
      }
    }
    // F12 (F11 для всех подборов): первая десятка - только «те же» (порядок модели), затем
    // unknown; «похожие» уходят в «ещё 10» с причиной. Нет ни одного same - показываются
    // ближайшие похожие с шапкой «Тех же нет...»: ответ не бывает пустым и не вопросом.
    const hasSame = staged.judgedPool.some((entry) => entry.verdict?.verdict === 'same');
    // F17: «похожие» из базы и канала идут в «ещё 10»; в десятке остаются same и «похожие»
    // из интернета. Нет ни same, ни показанных похожих - в десятку идут похожие базы и канала
    // (перед unknown), чтобы под шапкой «Тех же нет» было ближайшее, а не одни unknown.
    const before = staged.judgedPool.length;
    const narrowed = stage(judged, true);
    // Категорийные карточки базы (.84d) в десятке остаются, но «похожими из интернета» не
    // считаются: иначе настоящие похожие базы уходили бы в «ещё 10» без основания.
    const narrowedHasSimilar = narrowed.judgedKept.some(
      (entry) =>
        entry.verdict?.verdict === 'similar' && entry.verdict.differs !== CATEGORY_ONLY_DIFFERS,
    );
    if (hasSame || narrowedHasSimilar) {
      staged = narrowed;
      deps.log?.('shortlist_similar_moved', { moved: before - staged.judgedPool.length });
    }
    // Шапка «Тех же нет...» - всегда, когда среди показанных same нет.
    const noSameShown =
      staged.judgedKept.length > 0 &&
      !staged.judgedKept.some((entry) => entry.verdict?.verdict === 'same');
    const { named, judgedPool, judgedKept } = staged;
    // Чужие в «ещё N» не считаются; не вошедшие в предел входа оценки - считаются, не показаны.
    const merged = {
      ...wide,
      entries: judgedKept,
      pool: judgedPool.length === 0 ? undefined : judgedPool,
      truncated: Math.max(
        0,
        wide.truncated + wide.entries.length - judged.foreign - judgedKept.length,
      ),
    };
    const pool = merged.pool === undefined ? undefined : await withPoolKinds(deps, merged.pool);
    // Модель (с проверкой кодом) или правило упорядочивает пул: покрытие позиций ценами,
    // стоимость, контакты, город и срок, рейтинг; без пула (кандидатов нет) сравнивать нечего.
    const ordered =
      pool === undefined
        ? undefined
        : await orderShortlistPool(
            deps,
            pool,
            input.limit,
            // Вышло время - порядок даёт правило кода: сборка важнее ответа модели.
            reserveSignal(deps.clock, context),
            {
              positions: request?.items.map((item) => ({
                name: item.name,
                quantity: item.quantity,
                unit: item.unit,
                requirements: item.requirements,
              })),
              requirements: completeness?.values,
              locations,
              supplyKind: supplyKind.kind,
            },
          );
    const ranked = (ordered?.entries ?? merged.entries).filter(
      (entry) => !namedIds.has(entry.supplierId),
    );
    // Обогащение карточек базы через интернет: после отбора, только показанным (платный поиск).
    // R14: главные складские на складской запрос не пропадают молча - недостающие идут в конце
    // вне лимита, их сайт проверяет тот же шаг (`withWebDetails`), факт попадает в строку.
    // .83: главные склады оценены вместе с пулом (вердикт есть у каждого); чужие (foreign) и не
    // оценённые не показываются, как и остальные кандидаты.
    const mainMissing =
      mainIdsAll.size === 0
        ? []
        : missingMainWarehouseIds(
            mainIdsAll,
            new Set([...namedIds, ...ranked.map((entry) => entry.supplierId)]),
            rejectedIds,
          );
    const judgedById = new Map(judged.entries.map((entry) => [entry.supplierId, entry]));
    const mainExtra = mainMissing.flatMap((id) => {
      const entry = judgedById.get(id);
      if (entry === undefined) {
        // Главный склад без вердикта (сверх предела входа оценки) молча не пропадает.
        deps.log?.('main_stock_not_evaluated', { supplierId: id });
        return [];
      }
      const { namedByManager: _named, namedInactive: _inactive, ...rest } = entry;
      return [rest];
    });
    const forShow = [...(named?.entries ?? []), ...ranked, ...mainExtra];
    // Город, найденный в интернете, появляется только здесь (поиск платный и идёт по показанным),
    // поэтому группировка по локации повторяется после обогащения, а метка ставится по тем же
    // данным: иначе «Москва (из интернета)» стояла бы ниже поставщика другого города и без метки.
    // Названные сотрудником остаются первыми вне групп.
    const enriched = await enrichWithinReserve(deps, context, forShow);
    const namedCount = named?.entries.length ?? 0;
    const arranged = [
      ...enriched.slice(0, namedCount),
      ...regroupByLocation(enriched.slice(namedCount), locations, supplyKind.kind),
    ];
    const located = arranged.map((entry) => {
      const group = locations.length === 0 ? undefined : assignedLocation(entry, locations);
      return group === undefined ? entry : { ...entry, locationGroup: group };
    });
    // Сайт показывается, только если ссылка открывается; «Почему в списке» считает код по
    // итоговым данным - после поиска, обогащения и проверки сайтов (замечания 26.11.2026).
    const fields = (await loadCompleteness(deps, input.requestId))?.values;
    const wanted = offeringRequestOf(request, fields);
    // Названное место - требование: подтверждённые из любого источника первыми, у остальных
    // пометка «другой город»/«город не подтверждён» (order/2466).
    const placed = placeArranged(located, namedCount, place.required, supplyKind);
    const checked = await checkShownSites(deps, context, placed);
    const profiled = await withSupplierProfiles(deps, checked, wanted, context.signal);
    const contractSelection = isContractSelection(supplyKind.kind);
    // .83: карточки товара, найденные на сайте уже после оценки, идут второй пачкой в пределах
    // общего числа вызовов; чужая карточка из строки убирается.
    const webbed = await judgeSiteProducts(
      verdictDeps,
      request,
      await withWebDetails(deps, context, profiled, wanted),
      phrases,
    );
    const reasoned = withShortlistReasons(
      webbed,
      request?.items.length,
      contractSelection,
    );
    // Модель переписывает «Почему в списке» связным текстом; не подключена или не успела -
    // остаются строки кода.
    const shown =
      (await deps.shortlistReason?.write(
        reasoned,
        request?.items.length,
        reserveSignal(deps.clock, context),
        contractSelection,
      )) ?? reasoned;
    // Не показано: всё активное за вычетом показанных (пул сравнения - только его часть).
    // Названные не из результатов поиска в найденные не входили - их не вычитаем.
    const truncated = Math.max(
      0,
      merged.truncated +
        merged.entries.length -
        (shown.length - (named?.outsideResults ?? 0) - mainExtra.length),
    );
    if (named !== undefined) {
      const count = (status: NamedSupplierOutcome['status']): number =>
        named.outcomes.filter((outcome) => outcome.status === status).length;
      deps.log?.('shortlist_named_suppliers', {
        requested: named.outcomes.length,
        added: named.entries.length,
        outsideResults: named.outsideResults,
        notFound: count('not_found'),
        ambiguous: count('ambiguous'),
        inactive: named.outcomes.filter((outcome) => outcome.inactive === true).length,
      });
    }
    if (ordered !== undefined) {
      deps.log?.('shortlist_ranked', {
        method: ordered.method,
        compared: ordered.compared,
        shown: shown.length,
        webShown: webShownCount(shown),
        // Стадии отбора (.76, жалоба 10): где число поставщиков уменьшилось. Только числа.
        limit: input.limit,
        found: found.reduce((sum, result) => sum + result.candidates.length, 0),
        scoped: inScope.reduce((sum, result) => sum + result.candidates.length, 0),
        allowed: allowed.reduce((sum, result) => sum + result.candidates.length, 0),
        pool: pool?.length ?? 0,
        baseInPool: pool?.filter((entry) => entry.sources.includes('knowledge')).length ?? 0,
        uncheckedInPool: pool?.filter((entry) => entry.goodsUnchecked === true).length ?? 0,
        bitrixOnly: bitrixOnly,
        rejectedByEmployee: rejectedList.length,
        namedCount,
        onlySource: onlySource ?? 'none',
        sourcesOk: statuses.filter((status) => status.status === 'ok').length,
      });
    }
    // Только автоматически исключённые: названные сотрудником «не работаем» теперь в списке.
    const excludedInactive = Math.max(
      0,
      (merged.excludedInactive ?? 0) - (named?.inactiveInResults ?? 0),
    );
    const createdAt = deps.clock.now().toISOString();
    // Заявку ведёт сотрудник, собравший шорт-лист в чате (первый владелец сохраняется при
    // пересборке другим сотрудником). Из планового или дочернего хода владельца нет: тогда
    // тред менеджера по умолчанию, а не служебный тред запуска.
    const subject = workSubject.order(input.requestId);
    await recordWorkOwner(deps.state, subject, context);
    const managerThreadId = await resolveRecipientThread(deps.state, subject, deps.managerThreadId);
    const proposal: ShortlistProposal = {
      requestId: input.requestId,
      // Время в отпечатке: каждая пересборка — новый раунд вопроса менеджеру.
      version: stableHash({ entries: shown, statuses, createdAt }),
      createdAt,
      managerThreadId,
      entries: shown,
      truncated,
      sources: statuses,
      ...(ordered === undefined
        ? {}
        : { compared: ordered.compared, orderMethod: ordered.method }),
      supplyKind,
      ...(place.required === undefined ? {} : { placeWhere: place.required.target.where }),
      ...hiddenFieldsOf(refusals, merged.hidden),
      // Поиск ставит признак в результат веба: модель отвергла все сайты, повтор не помог.
      ...(found.some((result) => result.source === 'web' && result.webAllRejected === true)
        ? { webAllRejected: true as const }
        : {}),
      ...(found.some((result) => result.source === 'web' && result.webCheckFailed === true)
        ? { webCheckFailed: true as const }
        : {}),
      ...(noSameShown ? { noSame: true as const } : {}),
      ...(rejectedList.length === 0
        ? {}
        : {
            excludedNames: rejectedList.map((item) => item.name),
            excludedIds: rejectedList.map((item) => item.id),
          }),
    };
    await saveProposal(deps, proposal);
    return {
      requestId: proposal.requestId,
      version: proposal.version,
      supplyKind: { kind: supplyKind.kind, basis: supplyKind.basis },
      empty: proposal.entries.length === 0,
      entries: proposal.entries.map((entry) => ({
        supplierId: entry.supplierId,
        sources: entry.sources,
        score: roundScore(entry.score),
        hasEmail: entryHasEmail(entry),
        hasPrice: (entry.prices ?? []).length > 0 || webPricesOf(entry).length > 0,
        hasRating: typeof entry.rating === 'number',
      })),
      truncated: proposal.truncated,
      ...baseCounts(proposal.entries),
      ...(deps.supplierCards === undefined || saveSuggestions(proposal.entries).length === 0
        ? {}
        : { cardSaveSuggestions: saveSuggestions(proposal.entries) }),
      ...(excludedInactive === 0 ? {} : { excludedInactive }),
      ...(rejectedList.length === 0 ? {} : { excluded: rejectedList.map((item) => item.name) }),
      unavailableSources: statuses
        .filter((item) => item.status !== 'ok')
        .map((item) => ({
          source: item.source,
          status: item.status,
          ...(item.reason === undefined ? {} : { reason: item.reason }),
        })),
      ...(named === undefined ? {} : { namedSuppliers: named.outcomes }),
      ...(warnings.length === 0 ? {} : { warnings }),
      ...placeCheckOf(proposal.entries, place.required),
      // Скрытое фильтрами по отказам и честная первая строка пустого ответа (R16, R29).
      ...(proposal.hiddenOther === undefined ? {} : { hiddenOther: proposal.hiddenOther }),
      ...(proposal.hiddenUnknown === undefined ? {} : { hiddenUnknown: proposal.hiddenUnknown }),
      ...(proposal.hiddenReady === undefined ? {} : { hiddenReady: proposal.hiddenReady }),
      ...(proposal.webAllRejected === true ? { webAllRejected: true as const } : {}),
      ...(proposal.webCheckFailed === true ? { webCheckFailed: true as const } : {}),
      sameShown: proposal.entries.filter(
        (entry) => entry.namedByManager !== true && entry.verdict?.verdict === 'same',
      ).length,
      ...onlySourceFields(deps, onlySource, statuses),
    };
  },
});

/**
 * «Только из Битрикса» (задача 201): оставить кандидатов базы, у чьей карточки есть компания в
 * Битрикс24. Карточки читаются пачкой; сбой чтения - не отбрасывать всё молча, а оставить список
 * как есть с честным замечанием. Кандидаты без id базы (интернет, канал) отбрасываются.
 */
/** Слова сотрудника «из Битрикса», «из Битрикс24», «из CRM» в позициях заявки. */
const BITRIX_ONLY_WORDS = /(?:из|в)\s+(?:битрикс|bitrix|crm)/iu;

interface AskedItem {
  name: string;
  requirements?: string | undefined;
}

function requestAsksBitrix(
  request: { items: readonly AskedItem[] } | null | undefined,
): boolean {
  return (request?.items ?? []).some((item) =>
    BITRIX_ONLY_WORDS.test(`${item.name} ${item.requirements ?? ''}`),
  );
}

/** Назвал ли сотрудник Битрикс или CRM в последней реплике (слова реплик пишет хук входящих). */
async function bitrixWordInReply(deps: OrderCalcDeps, context: ToolContext): Promise<boolean> {
  const now = deps.clock.now();
  for (const word of ['битрикс', 'crm']) {
    if (await wordInLastReply(deps.state, context.threadId, now, word)) return true;
  }
  return false;
}

async function keepBitrixCandidates(
  deps: OrderCalcDeps,
  results: readonly SourceResult[],
): Promise<{ results: SourceResult[]; note: string }> {
  const ids = [
    ...new Set(
      results.flatMap((result) =>
        result.candidates
          .map((candidate) => candidate.supplierId)
          .filter((id): id is string => id !== undefined),
      ),
    ),
  ];
  let linked: ReadonlySet<string>;
  try {
    const cards = ids.length === 0 ? [] : await deps.suppliers.getCards(ids);
    linked = new Set(
      cards.filter((card) => card.bitrixCompanyId !== undefined).map((card) => card.id),
    );
  } catch (error) {
    deps.log?.('shortlist_bitrix_only_failed', {
      code: isDomainError(error) ? error.code : 'unexpected',
    });
    return {
      results: [...results],
      note: 'Связь с Битриксом проверить не удалось: список не ограничен Битриксом.',
    };
  }
  // Ни у одного кандидата базы нет связи: суточная привязка по ИНН ещё не прошла. Отбросить всех
  // значило бы выдать «в Битриксе никого нет» - вместо этого список как есть и честное замечание.
  if (ids.length > 0 && linked.size === 0) {
    return {
      results: [...results],
      note: 'Привязка к Битрикс24 ещё не выполнялась: список не ограничен Битриксом.',
    };
  }
  const before = results.reduce((sum, result) => sum + result.candidates.length, 0);
  const kept = results.map((result) => ({
    ...result,
    candidates: result.candidates.filter(
      (candidate) => candidate.supplierId !== undefined && linked.has(candidate.supplierId),
    ),
  }));
  const after = kept.reduce((sum, result) => sum + result.candidates.length, 0);
  return {
    results: kept,
    note: `Только из Битрикса: оставлено кандидатов ${after} из ${before}.`,
  };
}

/** Причины скрытия строки фильтром по отказам сотрудника (ключи `hidden` слияния). */
const HIDDEN_OTHER = 'other';
const HIDDEN_UNKNOWN = 'unknown';
const HIDDEN_READY = 'ready';

/** Фильтр по отказам сотрудника и признаки действующих отказов. */
export interface RefusalScreen {
  screen: ((entry: ShortlistEntry) => string | undefined) | undefined;
  /** Действует отказ от других регионов (место известно коду). */
  cityOnly: boolean;
  /** Действует отказ от готового складского. */
  madeToOrderOnly: boolean;
  /**
   * Результаты поиска без строк готового (R29): у поставщика «склад и изготовление» строки прайса
   * - готовые изделия, под отказ они не показываются. Звать до слияния; без отказа - как есть.
   */
  strip: (results: readonly SourceResult[]) => SourceResult[];
}

/** Результаты без изменений (нет отказа от готового). */
const keepResults = (results: readonly SourceResult[]): SourceResult[] => [...results];

/** Виды поставщиков кандидатов по карточкам базы (только для отказа от готового). */
async function candidateKindsOf(
  deps: OrderCalcDeps,
  results: readonly SourceResult[],
): Promise<Map<string, SupplierKind[]>> {
  const ids = new Set(
    results.flatMap((result) => result.candidates.map((candidate) => candidate.supplierId)),
  );
  const stubs = [...ids]
    .filter((id): id is string => id !== undefined)
    .map((supplierId) => ({
      supplierId,
      name: supplierId,
      sources: ['knowledge' as const],
      score: 0,
      references: [],
    }));
  const withKinds = await withPoolKinds(deps, stubs);
  return new Map(withKinds.map((entry) => [entry.supplierId, entry.kinds ?? []]));
}

/**
 * Общий шаг «фильтры по отказам сотрудника» (R16, R29): строка скрывается, если отказ от других
 * регионов и город не подтверждён, либо отказ от готового и вид известен только как склад.
 * Один поставщик считается один раз (город проверяется первым). Поставщики из `exempt`
 * (названные сотрудником) не режутся. Зовётся и первой выдачей, и страницами «ещё».
 */
export async function refusalScreenOf(
  deps: OrderCalcDeps,
  request: PlaceRequestSource | null | undefined,
  required: RequiredPlace | undefined,
  results: readonly SourceResult[],
  exempt: ReadonlySet<string>,
): Promise<RefusalScreen> {
  // F15: решение владельца 21.12 - город при любом упоминании; снято только явным «false».
  const cityRequired = cityReleasedOf(request) ? undefined : required;
  const madeToOrderOnly = madeToOrderOnlyOf(request);
  if (cityRequired === undefined && !madeToOrderOnly) {
    return { screen: undefined, cityOnly: false, madeToOrderOnly: false, strip: keepResults };
  }
  const kinds = madeToOrderOnly
    ? await candidateKindsOf(deps, results)
    : new Map<string, SupplierKind[]>();
  const screen = (entry: ShortlistEntry): string | undefined => {
    if (exempt.has(entry.supplierId)) return undefined;
    if (cityRequired !== undefined) {
      const split = splitByRequiredCity([entry], cityRequired);
      if (split.other.length > 0) return HIDDEN_OTHER;
      if (split.unknown.length > 0) return HIDDEN_UNKNOWN;
    }
    if (madeToOrderOnly) {
      const sorted = splitByMadeToOrder([{ kinds: kinds.get(entry.supplierId) }]);
      if (sorted.removed.length > 0) return HIDDEN_READY;
      // Строки готового сняты, других оснований держать поставщика в списке нет.
      const own = kinds.get(entry.supplierId);
      if (own !== undefined && readyOnlyGrounds(entry, own)) return HIDDEN_READY;
    }
    return undefined;
  };
  const strip = (all: readonly SourceResult[]): SourceResult[] =>
    !madeToOrderOnly
      ? keepResults(all)
      : all.map((result) => ({
          ...result,
          candidates: result.candidates.map((candidate) =>
            candidate.supplierId === undefined || exempt.has(candidate.supplierId)
              ? candidate
              : withoutReadyRows(candidate, kinds.get(candidate.supplierId)),
          ),
        }));
  return { screen, cityOnly: cityRequired !== undefined, madeToOrderOnly, strip };
}

/** Поля шорт-листа о скрытом фильтрами: поле есть, если соответствующий отказ действовал. */
export function hiddenFieldsOf(
  refusals: Pick<RefusalScreen, 'cityOnly' | 'madeToOrderOnly'>,
  hidden: Record<string, number> | undefined,
): Pick<ShortlistProposal, 'hiddenOther' | 'hiddenUnknown' | 'hiddenReady'> {
  return {
    ...(refusals.cityOnly
      ? {
          hiddenOther: hidden?.[HIDDEN_OTHER] ?? 0,
          hiddenUnknown: hidden?.[HIDDEN_UNKNOWN] ?? 0,
        }
      : {}),
    ...(refusals.madeToOrderOnly ? { hiddenReady: hidden?.[HIDDEN_READY] ?? 0 } : {}),
  };
}

/** Сотрудник просил искать только в интернете: поле `criteria.webOnly` любой позиции заявки. */
export function requestAsksWebOnly(
  request: { items: ReadonlyArray<{ criteria?: unknown }> } | null | undefined,
): boolean {
  return (
    request?.items.some((item) => {
      const criteria = item.criteria;
      return (
        typeof criteria === 'object' &&
        criteria !== null &&
        (criteria as { webOnly?: unknown }).webOnly === true
      );
    }) ?? false
  );
}

/**
 * Поля ответа для шорт-листа одного источника (patch-155). Источник не подключён (канал
 * выключен, поиск в интернете не настроен) или недоступен - `sourceUnavailable`: модель честно
 * говорит об этом и предлагает базу или другой источник, а не выдаёт пустоту за «не нашлось».
 */
function onlySourceFields(
  deps: OrderCalcDeps,
  only: OnlySource | undefined,
  statuses: readonly SourceStatus[],
): { source?: OnlySource; sourceUnavailable?: boolean } {
  if (only === undefined) return {};
  const channelOff = only === 'telegram' && deps.telegramChannel === undefined;
  const status = statuses.find((item) => item.source === supplierSourceOf(only));
  const failed = status !== undefined && status.status === 'unavailable';
  return channelOff || failed ? { source: only, sourceUnavailable: true } : { source: only };
}
