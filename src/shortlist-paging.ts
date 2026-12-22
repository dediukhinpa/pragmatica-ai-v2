import { z } from 'zod';
import {
  DomainError,
  WEB_SEARCH_MAX_RESULTS,
  defineTool,
  externalQueryProblem,
  mapPool,
  requirementsForModel,
  runAuditedWebSearch,
  stableHash,
  turnPredecessor,
  webSearchLimitReason,
} from '@business-ai/core';
import type { ToolContext, WebSearchHit } from '@business-ai/core';
import { EXTERNAL_SUPPLIER_PREFIX, type OrderCalcDeps } from './agents/order-calc/deps';
import { checkShownSites } from './agents/order-calc/site-check';
import {
  channelCardCandidates,
  webSiteCards,
  webSiteDomains,
  withChannelCards,
  withWebSiteCards,
  type WebSiteCards,
} from './channel-cards';
import { ownSiteDomain } from './kit/domain/shortlist';
import { withShortlistReasons } from './kit/domain/shortlist-reason';
import { knowledgeSearch } from './agents/order-calc/search-sources';
import { loadChoiceConfirmation, saveChoiceAsk } from './agents/order-calc/choice-confirmation';
import { findCard } from './agents/order-calc/named-suppliers';
import { assertOrderOwner } from './agents/order-calc/order-access';
import { rejectByNumbers } from './agents/order-calc/request-clarifications';
import { requestLabel } from './agents/order-calc/request-title';
import {
  CARDS_FILE_PROMISE,
  isCardsFilePlanned,
  offerShortlistCards,
} from './agents/order-calc/shortlist-cards-file';
import { refusalScreenOf } from './agents/order-calc/build-shortlist';
import { orderShortlistPool } from './agents/order-calc/shortlist-compare';
import { withClarifiedCriteria } from './agents/order-calc/request-criteria-update';
import {
  madeToOrderLine,
  otherPlacesLine,
  placeArranged,
  shortlistPlaceOf,
  type ShortlistPlace,
} from './shortlist-place';
import {
  excludedLine,
  isContractSelection,
  shortlistTitleLines,
  showSuppliers,
  siteBlockedNotes,
  uncheckedNotes,
  unknownVerdictLines,
} from './agents/order-calc/shortlist-message';
import {
  offeringRequestOf,
  withPoolKinds,
  withSupplierProfiles,
} from './agents/order-calc/shortlist-profiles';
import type {
  RequestSupplyKind,
  RequestSupplyKindBasis,
} from './kit/domain/request-supply-kind';
import {
  XLSX_NOT_SENT_NOTE,
  isXlsxPlanned,
  sendShortlistXlsx,
} from './agents/order-calc/shortlist-xlsx';
import {
  loadCompleteness,
  loadProposal,
  loadSourceResult,
  saveProposal,
} from './agents/order-calc/state';
import {
  SEARCH_TIME_RESERVE_MS,
  SHORTLIST_TIME_RESERVE_MS,
  reserveLeftMs,
  reserveSignal,
  withinTurnReserve,
} from './agents/order-calc/turn-reserve';
import {
  enrichCandidatesWithinReserve,
  enrichWithinReserve,
  withWebDetails,
} from './agents/order-calc/web-details';
import {
  applyCandidateVerdicts,
  judgeSiteProducts,
  requestPhrasesOf,
  traitsOfItem,
} from './candidate-verdict-apply';
import { overlayRecheckMemory } from './candidate-verdict-recheck';
import { searchChannelMore } from './agents/order-calc/telegram-source';
import { refineWebHits } from './agents/order-calc/web-hits';
import {
  markWebFields,
  planWebQueries,
  type WebFound,
} from './agents/order-calc/web-enrichment';
import {
  isBaseEntry,
  isChannelEntry,
  isWebOnlyEntry,
  regroupByLocation,
} from './kit/domain/shortlist-compare';
import {
  LOCATION_INPUT_MAX_LENGTH,
  assignedLocation,
  parseLocations,
} from './kit/domain/shortlist-location';
import {
  SHORTLIST_MAX_SIZE,
  mergeCandidates,
  normalizeSupplierName,
  webPricesOf,
  type MergeOutcome,
  type ShortlistEntry,
  type ShortlistProposal,
  type SourceResult,
  type SupplierCandidate,
  type SupplierSource,
} from './kit/domain/shortlist';
import type { PurchaseRequest } from './kit/domain/models';
import { TELEGRAM_SOURCE_MARK } from './kit/domain/telegram-source';
import type { SupplierCard } from './kit/domain/supplier-card';
import type { ChatMessage } from '@business-ai/core';
import {
  SHORTLIST_BASE_RESEARCH_LIMIT,
  SHORTLIST_CACHE_MAX,
  SHORTLIST_PAGES_MAX,
  SHORTLIST_PAGE_SIZE,
  SHORTLIST_WEB_QUERIES_PER_STEP,
  SHORTLIST_WEB_QUERY_SUFFIXES,
  SHORTLIST_WEB_SEARCHES_MAX,
  SHORTLIST_WEB_STEPS_PER_CALL,
  criteriaKeyOf,
  deletePageState,
  isPageStateAlive,
  loadPageState,
  pageStateExpiry,
  savePageState,
  type ShortlistPageState,
} from './shortlist-paging-state';
import { SupplierIdentitySet, type SupplierIdentityInput } from './supplier-identity';
import {
  DEFAULT_PAGING_SOURCE,
  PAGING_SOURCES,
  WEB_NOT_CONFIGURED,
  isPoolResultOf,
  sourceExhausted,
  sourceExhaustedNote,
  sourceNoNewMessage,
  sourceUnavailableMessage,
  usesSource,
  webFailureReason,
  type PagingSource,
} from './shortlist-paging-source';
import {
  needsNameClarification,
  withoutUnclearResults,
  withoutUnclearRows,
} from './agents/order-calc/suspicious-file-card';

/**
 * «Ещё 10» (этап 8z): следующая страница шорт-листа без повторов.
 *
 * Правило каждой страницы: невыданные подходящие поставщики из базы в порядке ранжирования
 * (то же ранжирование, что у первой выдачи: `mergeCandidates` + `orderShortlistPool`), остаток
 * до `count` добирает закрытый Telegram-канал (уже найденные посты и один дополнительный
 * запрос к каналу на состояние), а после него интернет. Как только в какой-то выдаче база
 * не заполнила `count` мест, `baseExhausted` становится истиной навсегда для этого
 * состояния: база больше не запрашивается, страницы идут из остатка канала и интернета.
 * Заполнила все места - следующая страница снова начинается с остатка базы.
 *
 * Первая выдача считается по сохранённому шорт-листу: «база» - строки с источником `knowledge`
 * (`isBaseEntry`; строка только из канала базой не считается). Поставщики, названные
 * сотрудником (`namedByManager`), идут вне лимита ранжирования и места базы не занимают: их
 * учёт сломал бы правило («10 из базы» превратилось бы в «9 из базы + 1 названный»).
 *
 * Откуда берутся кандидаты страницы: (1) сохранённые результаты источников заявки
 * (`order-calc:source`): в первой выдаче показана лишь часть найденного; (2) повторный поиск по
 * базе с большим пределом БЕЗ записи в `order-calc:source` (первая выдача не затирается),
 * один раз на состояние, результат кэшируется; (3) один запрос к каналу, если базы и уже
 * найденных постов на страницу не хватает (п.14, 01.12.2026): он идёт раньше интернета, и
 * его находки встают выше уже найденных веб-кандидатов; (4) свежий поиск в интернете другой
 * формулировкой (платформа отдаёт не больше десяти хитов на поиск), домены показанных и
 * карточек базы отсеиваются ДО классификации и чтения страниц; найденное, но не показанное,
 * кэшируется. Страницы сайтов читает обогащение только у тех, кто вошёл в показ.
 *
 * Выбор менеджера: после страницы N+1 `order-calc:proposal` содержит ВСЕ показанные строки
 * (страницы 1..N+1, новая версия), вопрос выбора (`saveChoiceAsk`) переоткрыт на новой версии,
 * поэтому `recordManagerChoice` принимает номера сквозной нумерации, а `recordSelection` и
 * `validateShortlistSelection` видят всех. Менеджеру показывается ТОЛЬКО новая страница, номера
 * продолжаются (11-20). После страницы уходит файл Excel со всеми показанными строками: на
 * него ссылается сокращённая страница. Прежнее подтверждение выбора относится к прежней
 * версии и не действует: `choiceNeedsRepeat` просит спросить выбор заново.
 */

/** Сколько кандидатов базы проверяется за одно сопоставление веб-кандидата с карточками. */
const CARD_LOOKUP_CONCURRENCY = 3;
/** Ссылка на страницу сайта (а не идентификатор документа из базы знаний). */
const HTTP_URL = /^https?:\/\//i;

/** Тексты сообщений: код показывает их сотруднику, модель пересказывает коротко. */
const NO_SHORTLIST_MESSAGE =
  'Шорт-лист по заявке ещё не собран: сначала searchKnowledgeSuppliers, searchWeb и ' +
  'buildShortlist, затем askManagerToChoose.';
const CRITERIA_CHANGED_MESSAGE =
  'Критерии заявки изменились после последней выдачи: прежний шорт-лист устарел. Соберите ' +
  'его заново (searchKnowledgeSuppliers, searchWeb, buildShortlist), затем askManagerToChoose.';
const NO_NEW_MESSAGE =
  'Новых подходящих поставщиков нет: все найденные уже показаны. Можно уточнить запрос ' +
  '(другие названия, артикулы, город) и собрать шорт-лист заново.';
const NOT_FOUND_YET_MESSAGE =
  'Новых поставщиков пока не нашлось, но поиск ещё не исчерпан: можно повторить «ещё».';
/** Слов о лимите запросов в чате нет (владелец 08.12, patch-142): поиск просто не закончен. */
const WEB_LIMITED_MESSAGE =
  'Поиск в интернете сейчас не закончен, поэтому найдено меньше. Повторите «ещё» позже.';
const PAGES_LIMIT_MESSAGE =
  `Достигнут предел выдачи (страниц: ${SHORTLIST_PAGES_MAX}). Чтобы увидеть других ` +
  'поставщиков, уточните запрос и соберите шорт-лист заново.';
const SHOWN_MESSAGE = 'Новая страница показана менеджеру кодом; не пересказывай её.';
/** Строки закрывающего сообщения под страницей. */
const NOTE_EXHAUSTED = 'Это все подходящие поставщики: новых больше нет.';
const NOTE_PARTIAL = 'Нашлось меньше, чем просили: можно написать «ещё», поиск продолжится.';
const NOTE_PAGES_LIMIT = 'Достигнут предел выдачи: чтобы увидеть других, уточните запрос.';
const NOTE_MORE = 'Чтобы увидеть ещё вариантов, напишите «ещё».';
const PAGE_CHOICE_PROMPT =
  '[B]Кому готовить запросы?[/B] Можно выбрать из любого показанного списка по номеру ' +
  'или названию, например: «берём 3 и 12».';
const CARDS_SEPARATOR = '──── карточки поставщиков ────';

/** Промпт агента: когда вызывать `showMoreSuppliers` (подключает исполнитель под флагом). */
export const SHORTLIST_PAGING_PROMPT =
  '\n\n## Следующие поставщики («ещё»)\n' +
  '- Если после шорт-листа сотрудник просит «ещё», «ещё 10», «покажи следующих», «есть ещё ' +
  'варианты?», вызови showMoreSuppliers (requestId - заявка, по которой показан шорт-лист; ' +
  'count - сколько показать, по умолчанию 10; location - только если сотрудник называл ' +
  'город). Не собирай шорт-лист заново и не вызывай buildShortlist ради этого.\n' +
  '- «1 и 2 не подходят, найди ещё» (отказ и «ещё» в одной реплике): один вызов ' +
  'showMoreSuppliers с rejectedNumbers - номера строк последнего показанного списка. Код ' +
  'запишет отказ, исключённых не покажет ни в списке, ни в файле карточек и добавит строку ' +
  '«Учёл: ... исключены». Какая заявка - не спрашивай, это заявка последнего списка.\n' +
  '- Без source порядок выбирает код: сначала невыданные подходящие поставщики из базы, ' +
  'затем из Telegram-канала (если он подключён), остаток добирает интернет; показанные раньше не ' +
  'повторяются, номера продолжаются (11, 12...). Любое соотношение источников нормально, ' +
  'не объясняй его и не обещай больше, чем нашёл код.\n' +
  '- Источник (patch-155): «ещё в интернете», «найди в интернете», «поищи ещё в сети» - ' +
  "source='web'; «ещё из канала», «что есть в Telegram» - source='telegram'; «ещё из базы» - " +
  "source='base'. Тогда страница только из этого источника, база не подставляется. Просто " +
  '«ещё» - source не задавай (как раньше). Не вызывай ради этого searchWeb и buildShortlist.\n' +
  '- status=source_unavailable: источник не подключён - так и скажи, предложи «ещё» из других ' +
  'источников; не выдавай поставщиков из базы за найденных в интернете.\n' +
  '- status=shown: страницу и вопрос «кому готовить запросы» уже отправил код, ход закончен: ' +
  'ничего не пересказывай и не добавляй. Выбор из любой страницы записывай ' +
  'recordManagerChoice по сквозному номеру или названию.\n' +
  '- status=no_new (exhausted=true): честно скажи «новых подходящих поставщиков нет» и ' +
  'предложи уточнить запрос; не придумывай поставщиков и не показывай прежних как новых. ' +
  'При exhausted=false скажи, что поиск не исчерпан, и предложи написать «ещё» ещё раз.\n' +
  '- status=pages_limit: скажи, что предел выдачи достигнут, и предложи уточнить запрос.\n' +
  '- status=no_shortlist или criteria_changed: сначала searchKnowledgeSuppliers, searchWeb, ' +
  'buildShortlist, askManagerToChoose, потом снова showMoreSuppliers по просьбе.\n' +
  '- choiceNeedsRepeat=true: сотрудник выбирал поставщиков до «ещё»; прежний выбор не ' +
  'действует, после списка попроси назвать выбор заново из всех показанных.\n';

/** Статусы ответа инструмента. */
const PAGING_STATUSES = [
  'shown',
  'no_new',
  'pages_limit',
  'no_shortlist',
  'criteria_changed',
  // patch-155: запрошенный источник (интернет, канал) не подключён - страницы нет.
  'source_unavailable',
] as const;
type PagingStatus = (typeof PAGING_STATUSES)[number];

interface ShowMoreInput {
  requestId: string;
  /** Сколько поставщиков показать; не больше размера первой выдачи. */
  count: number;
  /** Город или регион, как в `buildShortlist` (повторно называть не нужно: помнится). */
  location?: string | undefined;
  /** Источник страницы (patch-155): `any` - прежнее «база -> канал -> интернет». */
  source: PagingSource;
  /** Отказ сотрудника в той же реплике: номера строк последнего показанного списка. */
  rejectedNumbers?: number[] | undefined;
}

/** Ответ модели: числа и статус, без контактов и цен. */
interface ShowMoreOutput {
  status: PagingStatus;
  requestId: string;
  /** Номер показанной страницы (первая выдача - 1); без показа - последняя показанная. */
  page: number;
  /** Сколько новых поставщиков показано на этой странице. */
  shown: number;
  fromBase: number;
  /** Из закрытого Telegram-канала; нет поля - таких строк на странице нет. */
  fromTelegram?: number | undefined;
  fromWeb: number;
  /** Всего показано менеджеру по заявке (все страницы). */
  totalShown: number;
  /** Подходящих больше нет (или достигнут предел страниц). */
  exhausted: boolean;
  /** Новая версия шорт-листа (все показанные строки); нет - страница не показывалась. */
  version?: string | undefined;
  /** Прежний выбор менеджера не действует: после новой страницы спросить заново. */
  choiceNeedsRepeat?: boolean | undefined;
  /** Поиск в интернете ограничен лимитом: найдено меньше возможного. */
  webLimited?: boolean | undefined;
  /** Источник страницы, если просили один (`any` в ответе не пишется: ответ прежний). */
  source?: Exclude<PagingSource, 'any'> | undefined;
  message: string;
}

const showMoreInputSchema = z.object({
  requestId: z.string().min(1),
  count: z.number().int().positive().max(SHORTLIST_PAGE_SIZE).default(SHORTLIST_PAGE_SIZE),
  location: z.string().trim().min(1).max(LOCATION_INPUT_MAX_LENGTH).optional(),
  source: z.enum(PAGING_SOURCES).default(DEFAULT_PAGING_SOURCE),
  // «1 и 2 не подходят, найди ещё»: номера строк последнего показанного списка. Код записывает
  // отказ тем же путём, что saveIntakeRequest, и исключённых в следующем списке и файле нет.
  rejectedNumbers: z.array(z.number().int().positive()).max(50).optional(),
});
const showMoreOutputSchema = z.object({
  status: z.enum(PAGING_STATUSES),
  requestId: z.string(),
  page: z.number().int().nonnegative(),
  shown: z.number().int().nonnegative(),
  fromBase: z.number().int().nonnegative(),
  fromTelegram: z.number().int().positive().optional(),
  fromWeb: z.number().int().nonnegative(),
  totalShown: z.number().int().nonnegative(),
  exhausted: z.boolean(),
  version: z.string().optional(),
  choiceNeedsRepeat: z.boolean().optional(),
  webLimited: z.boolean().optional(),
  source: z.enum(['base', 'telegram', 'web']).optional(),
  message: z.string(),
});

/** Локации и проверяемое место страницы - тем же правилом, что у первой выдачи. */
function placeOfWork(
  request: PurchaseRequest,
  fields: Record<string, string>,
  location: string | undefined,
): { locations: string[]; place: ShortlistPlace } {
  const place = shortlistPlaceOf(request, fields, location, parseLocations(location));
  return { locations: place.locations, place };
}

/** Рабочий контекст одного вызова «ещё». */
interface Work {
  deps: OrderCalcDeps;
  context: ToolContext;
  request: PurchaseRequest;
  /** Изменяемая копия состояния: записывается в конце вызова. */
  state: ShortlistPageState;
  count: number;
  locations: string[];
  /** Проверяемое место (локация или «обязательно в X» из заявки), как у первой выдачи. */
  place: ShortlistPlace;
  /** Поля формы заявки: модель сравнения видит, что нужно заказчику. */
  fields: Record<string, string>;
  /** Сохранённые результаты источников первой выдачи. */
  stored: SourceResult[];
  /** Карточки базы для строк канала, которых поиск по базе не вернул. */
  channelCards: SupplierCandidate[];
  /** Карточки базы по сайту веб-находок и домены для слияния (см. `webSiteCards`). */
  webCards: WebSiteCards;
  /** Домены веб-находок, для которых `webCards` уже посчитаны: повторный обход базы не нужен. */
  webCardsFor: string;
  shown: SupplierIdentitySet;
  shownIds: Set<string>;
  /**
   * Вид запроса первой выдачи (решение 08.12.2026): следующие страницы строятся по нему же.
   * Нет у шорт-листа, сохранённого раньше: тогда только «без вида - в конце».
   */
  supplyKind?: RequestSupplyKind | undefined;
  /** Кто решил вид: от этого зависит, что важнее при порядке мест, вид или город. */
  supplyBasis?: RequestSupplyKindBasis | undefined;
  /** Источник страницы: `any` - смешанная, иначе только этот (patch-155). */
  source: PagingSource;
}

/** Идентичность кандидата поиска: название, сайт карточки и страницы-ссылки. */
function candidateIdentity(candidate: SupplierCandidate): SupplierIdentityInput {
  const reference = candidate.reference;
  return {
    name: candidate.name,
    url: candidate.website,
    extraUrls: reference !== undefined && HTTP_URL.test(reference) ? [reference] : [],
  };
}

/** Идентичность строки шорт-листа. */
function entryIdentity(entry: ShortlistEntry): SupplierIdentityInput {
  return {
    name: entry.name,
    url: entry.website,
    extraUrls: entry.references.filter((reference) => HTTP_URL.test(reference)),
  };
}

/** Идентичность карточки базы: название, сайт и ИНН (с проверкой контрольной суммы). */
function cardIdentity(card: SupplierCard): SupplierIdentityInput {
  return { name: card.name, url: card.website, inn: card.inn };
}

/** Запомнить показанные строки: их ключи и ключи их карточек базы (сайт, ИНН). */
async function rememberShown(
  deps: OrderCalcDeps,
  shown: SupplierIdentitySet,
  shownIds: Set<string>,
  entries: readonly ShortlistEntry[],
): Promise<void> {
  for (const entry of entries) {
    shownIds.add(entry.supplierId);
    shown.add(entryIdentity(entry));
  }
  const baseIds = entries
    .map((entry) => entry.supplierId)
    .filter((id) => !id.startsWith(EXTERNAL_SUPPLIER_PREFIX));
  if (baseIds.length === 0) return;
  for (const card of await deps.suppliers.getCards(baseIds)) shown.add(cardIdentity(card));
}

/** Шорт-лист построен лимитом меньше размера страницы: по числу строк исчерпание не видно. */
function builtWithSmallerLimit(proposal: ShortlistProposal, ranked: number): boolean {
  return ranked < SHORTLIST_MAX_SIZE && proposal.truncated > 0;
}

/** Сколько строк занимает база (источник `knowledge`); канал и интернет не в счёт. */
function baseCountOf(entries: readonly ShortlistEntry[]): number {
  return entries.filter(isBaseEntry).length;
}

/** Сколько строк каждого источника на странице: база, Telegram-канал, интернет. */
function sourceCounts(page: readonly ShortlistEntry[]): {
  fromBase: number;
  fromTelegram: number;
  fromWeb: number;
} {
  const fromBase = baseCountOf(page);
  const fromTelegram = page.filter(isChannelEntry).length;
  return { fromBase, fromTelegram, fromWeb: page.length - fromBase - fromTelegram };
}

/**
 * Состояние по сохранённому шорт-листу (первая выдача = страница 1). База считается
 * исчерпанной, если не заполнила страницу; названные сотрудником строки в расчёт не входят.
 */
async function initialState(
  deps: OrderCalcDeps,
  proposal: ShortlistProposal,
  criteriaKey: string,
  location: string | undefined,
): Promise<ShortlistPageState> {
  const shown = new SupplierIdentitySet();
  const shownIds = new Set<string>();
  await rememberShown(deps, shown, shownIds, proposal.entries);
  const ranked = proposal.entries.filter((entry) => entry.namedByManager !== true);
  const now = deps.clock.now();
  return {
    requestId: proposal.requestId,
    proposalVersion: proposal.version,
    criteriaKey,
    shownKeys: shown.toKeys(),
    shownIds: [...shownIds],
    page: 1,
    // Шорт-лист одного источника (patch-155, «найди в тг-канале …»): базу не спрашивали, и её
    // пустота в списке не значит, что она исчерпана - «ещё из базы» должно её найти.
    baseExhausted:
      proposal.sources.some((status) => status.source === 'knowledge') &&
      baseCountOf(ranked) < SHORTLIST_MAX_SIZE &&
      !builtWithSmallerLimit(proposal, ranked.length),
    webExhausted: false,
    webSearchesDone: 0,
    webStep: 0,
    ...(location === undefined ? {} : { location }),
    webCache: { source: 'web', status: 'ok', candidates: [] },
    createdAt: now.toISOString(),
    expiresAt: pageStateExpiry(now),
  };
}

/** Сохранённые результаты источников заявки (канал Telegram - только при включённом флаге). */
async function loadStoredResults(deps: OrderCalcDeps, requestId: string): Promise<SourceResult[]> {
  const sources: SupplierSource[] = ['knowledge', 'web'];
  if (deps.telegramChannel !== undefined) sources.push('telegram');
  const results: SourceResult[] = [];
  for (const source of sources) {
    const result = await loadSourceResult(deps, requestId, source);
    if (result !== null) results.push(result);
  }
  return withoutUnclearResults(deps.suppliers, results);
}

/** Кандидат уже показан: по идентификатору строки либо по ключу идентичности. */
function isShown(work: Work, candidate: SupplierCandidate): boolean {
  if (candidate.supplierId !== undefined && work.shownIds.has(candidate.supplierId)) return true;
  return work.shown.has(candidateIdentity(candidate));
}

/**
 * Веб-находка на сайте карточки, которая уже показана: слияние по домену отнесло бы её к этой
 * карточке, а карточку из пула убрали как показанную, - находка не должна вернуться строкой.
 */
function isOfShownSite(work: Work, candidate: SupplierCandidate): boolean {
  if (candidate.supplierId !== undefined || candidate.reference === undefined) return false;
  const owner = work.webCards.owners.get(ownSiteDomain(candidate.reference) ?? '');
  return owner !== undefined && work.shownIds.has(owner);
}

/** Находки дополнительного запроса к каналу. Канал выключили посреди выдачи - их нет. */
function channelExtra(work: Work): SourceResult[] {
  const extra = work.state.telegramExtra;
  return extra === undefined || work.deps.telegramChannel === undefined ? [] : [extra];
}

/** Все результаты пула без показанных: сохранённые, повторные запросы, кэш интернета. */
function poolResults(work: Work): SourceResult[] {
  const all = [...work.stored, ...channelExtra(work)];
  if (work.state.baseExtra !== undefined) all.push(work.state.baseExtra);
  if (work.state.webCache.candidates.length > 0) all.push(work.state.webCache);
  // Страница одного источника (patch-155): остальные в пул не входят и мест не занимают.
  const own = all.filter((result) => isPoolResultOf(work.source, result));
  const withCards = withWebSiteCards(withChannelCards(own, work.channelCards), work.webCards);
  return withCards.map((result) => ({
    ...result,
    candidates: result.candidates.filter(
      (candidate) => !isShown(work, candidate) && !isOfShownSite(work, candidate),
    ),
  }));
}

/** Карточки строк канала по всему, что найдено: сохранённому и дополнительному запросу. */
async function loadChannelCards(work: Work): Promise<void> {
  work.channelCards = await channelCardCandidates(
    work.deps,
    [...work.stored, ...channelExtra(work)],
    work.request.items.map((item) => item.name),
  );
}

/** Карточки базы по сайту веб-находок пула; обход базы - только когда домены новые. */
async function loadWebCards(work: Work): Promise<void> {
  const results = [...work.stored, ...channelExtra(work)];
  if (work.state.baseExtra !== undefined) results.push(work.state.baseExtra);
  if (work.state.webCache.candidates.length > 0) results.push(work.state.webCache);
  const key = [...webSiteDomains(results)].sort().join(' ');
  if (key === work.webCardsFor) return;
  work.webCards = await webSiteCards(
    work.deps,
    withChannelCards(results, work.channelCards),
    work.request.items.map((item) => item.name),
  );
  work.webCardsFor = key;
}

/** Слияние пула тем же правилом, что у первой выдачи: база, затем канал, затем интернет. */
async function mergePool(work: Work, results: readonly SourceResult[]): Promise<MergeOutcome> {
  // Те же отказы сотрудника, что у первой выдачи (R16, R29): скрытые не возвращаются по «ещё».
  // Показанные ранее (в том числе названные) в `results` уже не входят.
  const refusals = await refusalScreenOf(
    work.deps,
    work.request,
    work.place.required,
    results,
    new Set(),
  );
  // Кэш состояния мог накопить карточки, помеченные позже.
  const clear = await withoutUnclearResults(work.deps.suppliers, results);
  return mergeCandidates(refusals.strip(clear), {
    limit: work.count,
    locations: work.locations,
    screen: refusals.screen,
    sharedSiteDomains: work.webCards.sharedDomains,
    externalId: (normalized) => `${EXTERNAL_SUPPLIER_PREFIX}${stableHash(normalized)}`,
  });
}

/**
 * Повторный поиск по базе с большим пределом (один раз на состояние). Результат в состояние
 * заявки не пишется, канал Telegram не опрашивается. `false` - база недоступна (не кэшируем:
 * вывод «база исчерпана» по сбою был бы ложным).
 */
async function researchBase(work: Work): Promise<boolean> {
  const box: { result?: SourceResult } = {};
  await knowledgeSearch.run({ requestId: work.request.id }, work.deps, work.context, {
    resultLimit: SHORTLIST_BASE_RESEARCH_LIMIT,
    capture: (result) => {
      box.result = result;
    },
  });
  const result = box.result;
  if (result === undefined || result.status !== 'ok') {
    work.deps.log?.('shortlist_paging_base_unavailable', { found: 0 });
    return false;
  }
  const best = [...result.candidates].sort((a, b) => b.score - a.score);
  work.state.baseExtra = { ...result, candidates: best.slice(0, SHORTLIST_CACHE_MAX) };
  work.deps.log?.('shortlist_paging_base_research', { found: result.candidates.length });
  return true;
}

/**
 * Один дополнительный запрос к каналу (п.14, 01.12.2026). Неудача тоже записывается: иначе
 * недоступный канал задерживал бы каждую страницу. На запрос не осталось времени - он не
 * начинается и достаётся следующей странице. Время хода вышло посреди запроса - тоже: это не
 * ответ канала, и запись «недоступен» закрыла бы его до конца выдачи.
 */
async function askChannelOnce(work: Work): Promise<void> {
  const { deps, context, state } = work;
  if (reserveLeftMs(deps.clock, context, SEARCH_TIME_RESERVE_MS) <= 0) return;
  const known = new Set(
    work.stored.flatMap((result) => result.candidates.map((found) => found.reference ?? '')),
  );
  const outcome = await withinTurnReserve(
    deps.clock,
    context,
    (bounded) => searchChannelMore(deps, bounded, work.request, known),
    SEARCH_TIME_RESERVE_MS,
  );
  // Отменённый ход ничего не записывает: это не ответ канала.
  context.signal?.throwIfAborted();
  // `null` без отмены хода - запрос оборвал запас времени (его сигнал гасит и сам запрос).
  const result = outcome.done ? outcome.value : null;
  if (result === null) {
    deps.log?.('shortlist_paging_channel', { ok: false, found: 0, deferred: true });
    return;
  }
  state.telegramExtra = result;
  deps.log?.('shortlist_paging_channel', {
    ok: result.status === 'ok',
    found: result.candidates.length,
  });
}

/** Базовые веб-запросы по заявке: план модели с проверкой кода, иначе названия позиций. */
async function planBaseQueries(work: Work): Promise<string[]> {
  const planned = await planWebQueries(work.deps, work.request, work.context.signal);
  if (planned !== null) return planned;
  return work.request.items
    .map((item) => item.name)
    .filter((name) => externalQueryProblem(name) === null);
}

/** Оценка по месту в выдаче: первый результат = 1, дальше убывает (как у `searchWeb`). */
function rankScore(index: number, total: number): number {
  return total <= 0 ? 0 : (total - index) / total;
}

/** Все известные идентичности: показанные, найденные в базе и всё, что уже есть в пуле. */
function knownIdentities(work: Work): SupplierIdentitySet {
  const known = SupplierIdentitySet.fromKeys(work.shown.toKeys());
  const results = [...work.stored, ...channelExtra(work)];
  if (work.state.baseExtra !== undefined) results.push(work.state.baseExtra);
  results.push(work.state.webCache);
  results.push({ source: 'knowledge', status: 'ok', candidates: work.channelCards });
  for (const result of results) {
    for (const candidate of result.candidates) known.add(candidateIdentity(candidate));
  }
  return known;
}

/** Веб-кандидат совпал с карточкой базы по названию, сайту или ИНН (сбой поиска - не совпал). */
async function matchesBaseCard(work: Work, candidate: SupplierCandidate): Promise<boolean> {
  try {
    // patch-178: сверка кодом, вопроса сотруднику здесь нет - похожие названия не ищутся.
    const match = await findCard(work.deps, candidate.name, { suggest: false });
    const all =
      match.kind === 'card' ? [match.card] : match.kind === 'ambiguous' ? match.cards : [];
    const wanted = normalizeSupplierName(candidate.name);
    const cards = all.filter(
      (card) => !needsNameClarification(card) || normalizeSupplierName(card.name) === wanted,
    );
    if (cards.length === 0) return false;
    const base = new SupplierIdentitySet();
    for (const card of cards) base.add(cardIdentity(card));
    return base.has(candidateIdentity(candidate));
  } catch (error) {
    work.deps.log?.('shortlist_paging_card_lookup_failed', {
      code: error instanceof Error ? error.name : 'unexpected',
    });
    return false;
  }
}

/**
 * Новые веб-кандидаты: без показанных, уже имеющихся в пуле и совпавших с карточкой базы
 * (такой поставщик не выдаётся «из интернета»). Сопоставление с базой - один поиск на название.
 */
async function newWebCandidates(
  work: Work,
  candidates: readonly SupplierCandidate[],
): Promise<SupplierCandidate[]> {
  const known = knownIdentities(work);
  const fresh = candidates.filter((candidate) => !known.has(candidateIdentity(candidate)));
  const names = [...new Set(fresh.map((candidate) => normalizeSupplierName(candidate.name)))];
  const representative = names.flatMap((name) => {
    const first = fresh.find((candidate) => normalizeSupplierName(candidate.name) === name);
    return first === undefined ? [] : [first];
  });
  const inBase = new Set<string>();
  await mapPool(representative, CARD_LOOKUP_CONCURRENCY, async (candidate) => {
    if (await matchesBaseCard(work, candidate)) inBase.add(normalizeSupplierName(candidate.name));
  });
  return fresh.filter((candidate) => !inBase.has(normalizeSupplierName(candidate.name)));
}

/** Можно ли ещё искать в интернете: формулировки и бюджет поисков не вышли. */
function canSearchWeb(state: ShortlistPageState): boolean {
  return (
    !state.webExhausted &&
    state.webStep < SHORTLIST_WEB_QUERY_SUFFIXES.length &&
    state.webSearchesDone < SHORTLIST_WEB_SEARCHES_MAX
  );
}

/** Итог шага свежего поиска. */
interface WebStepOutcome {
  /** Код причины, если поиск ограничен лимитом (повторять в этом вызове бессмысленно). */
  limited?: string | undefined;
}

/**
 * Один шаг свежего поиска: до `SHORTLIST_WEB_QUERIES_PER_STEP` запросов с очередным
 * суффиксом. Каждый запрос идёт через `runAuditedWebSearch` (лимитер хода и сотрудника,
 * аудит, ограничитель частоты адаптера). Домены показанных и уже известных отсеиваются ДО
 * классификации и платного чтения страниц; найденное попадает в кэш состояния.
 */
async function freshWebStep(work: Work): Promise<WebStepOutcome> {
  const { deps, context, state } = work;
  state.webQueries ??= await planBaseQueries(work);
  const suffix = SHORTLIST_WEB_QUERY_SUFFIXES[state.webStep];
  if (suffix === undefined || state.webQueries.length === 0) {
    state.webExhausted = true;
    return {};
  }
  state.webStep += 1;
  const queries = state.webQueries
    .slice(0, SHORTLIST_WEB_QUERIES_PER_STEP)
    .map((query) => `${query} ${suffix}`)
    .filter((query) => externalQueryProblem(query) === null)
    .slice(0, Math.max(0, SHORTLIST_WEB_SEARCHES_MAX - state.webSearchesDone));
  const known = knownIdentities(work);
  const found: WebFound[] = [];
  let limited: string | undefined;
  for (const query of queries) {
    // Списываем до обращения: сбой платного поиска тоже расходует бюджет состояния.
    state.webSearchesDone += 1;
    let hits: WebSearchHit[];
    try {
      ({ hits } = await runAuditedWebSearch(deps, context, query, {
        limit: WEB_SEARCH_MAX_RESULTS,
      }));
    } catch (error) {
      limited = webFailureReason(error, webSearchLimitReason(error));
      deps.log?.('shortlist_paging_web_failed', {
        code: error instanceof Error ? error.name : 'unexpected',
      });
      break;
    }
    hits.forEach((hit, index) => {
      if (hit.title.trim() === '' || known.has({ url: hit.url })) return;
      found.push({
        candidate: { name: hit.title, reference: hit.url, score: rankScore(index, hits.length) },
        hit,
      });
    });
  }
  if (found.length > 0) {
    const refined = await refineWebHits(deps, context, work.request, found);
    const candidates = [...refined.primary.map((item) => item.candidate), ...refined.extras];
    const added = await newWebCandidates(work, candidates);
    const cache = state.webCache.candidates;
    for (const candidate of added.map(markWebFields)) {
      const duplicate = cache.some(
        (item) => item.name === candidate.name && item.reference === candidate.reference,
      );
      if (!duplicate && cache.length < SHORTLIST_CACHE_MAX) cache.push(candidate);
    }
  }
  deps.log?.('shortlist_paging_web_step', {
    step: state.webStep,
    queries: queries.length,
    hits: found.length,
    cached: state.webCache.candidates.length,
  });
  return { limited };
}

/** Уже есть сведения со страницы (город, контакты, срок, цена): повторно не обогащать. */
function isWebEnriched(entry: ShortlistEntry): boolean {
  const fields = entry.webFields ?? [];
  const facts = fields.some((field) => field !== 'site');
  return facts || webPricesOf(entry).length > 0;
}

/** Первая ссылка на страницу сайта у строки. */
function siteOfEntry(entry: ShortlistEntry): string | undefined {
  return entry.references.find((reference) => HTTP_URL.test(reference));
}

/**
 * Обогащение показанных веб-кандидатов (город, контакты, цена, срок со страницы сайта): только
 * тем, кто вошёл в страницу, - чтение страниц и модель платные. Строка пересобирается тем же
 * слиянием, что у первой выдачи; порядок, причина выбора и группа локации сохраняются. Чей
 * сайт не успели прочитать до запаса времени, та строка помечена.
 */
async function enrichWebEntries(
  work: Work,
  entries: readonly ShortlistEntry[],
): Promise<ShortlistEntry[]> {
  const targets = entries.filter(
    (entry) => isWebOnlyEntry(entry) && !isWebEnriched(entry) && siteOfEntry(entry) !== undefined,
  );
  if (targets.length === 0 || work.deps.webEnricher === undefined) return [...entries];
  const found: WebFound[] = targets.flatMap((entry) => {
    const url = siteOfEntry(entry);
    if (url === undefined) return [];
    const candidate: SupplierCandidate = { name: entry.name, reference: url, score: entry.score };
    return [{ candidate, hit: { title: entry.name, url, snippet: '' } }];
  });
  const items = work.request.items;
  const { candidates, pending } = await enrichCandidatesWithinReserve(
    work.deps,
    work.context,
    found,
    items.map((item) => item.name),
    items.map((item) => ({
      name: item.name,
      requirements: requirementsForModel(item.requirements) ?? '',
      traits: traitsOfItem(item),
    })),
    SHORTLIST_TIME_RESERVE_MS,
  );
  const rebuilt = new Map<string, ShortlistEntry>();
  targets.forEach((entry, index) => {
    const main = candidates[index];
    if (main === undefined) return;
    const others = entry.references
      .filter((reference) => reference !== main.reference)
      .map((reference): SupplierCandidate => ({ name: entry.name, reference, score: entry.score }));
    const merged = mergeCandidates(
      [{ source: 'web', status: 'ok', candidates: [markWebFields(main), ...others] }],
      {
        limit: 1,
        externalId: (normalized) => `${EXTERNAL_SUPPLIER_PREFIX}${stableHash(normalized)}`,
      },
    );
    const [entryRebuilt] = merged.entries;
    if (entryRebuilt === undefined) return;
    rebuilt.set(entry.supplierId, {
      ...entryRebuilt,
      supplierId: entry.supplierId,
      ...(entry.rankReason === undefined ? {} : { rankReason: entry.rankReason }),
      ...(pending.has(siteOfEntry(entry) ?? '') ? { unchecked: 'time' as const } : {}),
    });
  });
  return entries.map((entry) => rebuilt.get(entry.supplierId) ?? entry);
}

/** Итог построения страницы. */
interface PageBuild {
  /** Строки страницы в порядке показа. */
  page: ShortlistEntry[];
  /** Сколько подходящих осталось в пуле после страницы. */
  remaining: number;
  /** Поиск в интернете ограничен лимитом. */
  webLimited: boolean;
  /** Поиск в интернете не подключён (код сбоя `not_configured`). */
  webNotConfigured: boolean;
}

/**
 * Построить страницу: слияние пула, при нехватке базы - повторный поиск по ней (один раз),
 * при нехватке всего - до `SHORTLIST_WEB_STEPS_PER_CALL` шагов свежего поиска; затем то же
 * упорядочение, что у первой выдачи, обогащение показанных и группировка по локации.
 */
async function buildPage(work: Work): Promise<PageBuild> {
  const { state, count } = work;
  let merged = await mergePool(work, poolResults(work));
  let baseUnavailable = false;
  const baseShort = baseCountOf(merged.entries) < count;
  const wantsBase = usesSource(work.source, 'base');
  if (wantsBase && !state.baseExhausted && state.baseExtra === undefined && baseShort) {
    baseUnavailable = !(await researchBase(work));
    merged = await mergePool(work, poolResults(work));
  }
  // Веб-кандидаты в счёт не идут: у канала приоритет и над уже найденным в интернете.
  const beforeWeb = merged.entries.filter((entry) => !isWebOnlyEntry(entry)).length;
  const channelIsOn = work.deps.telegramChannel !== undefined;
  const wantsChannel = channelIsOn && usesSource(work.source, 'telegram');
  if (wantsChannel && state.telegramExtra === undefined && beforeWeb < count) {
    await askChannelOnce(work);
    await loadChannelCards(work);
    merged = await mergePool(work, poolResults(work));
  }
  let steps = 0;
  let limited: string | undefined;
  while (
    usesSource(work.source, 'web') &&
    merged.entries.length < count &&
    canSearchWeb(state) &&
    steps < SHORTLIST_WEB_STEPS_PER_CALL &&
    limited === undefined &&
    // Времени мало: найденное показывается сейчас, а поиск продолжит следующее «ещё».
    reserveLeftMs(work.deps.clock, work.context, SEARCH_TIME_RESERVE_MS) > 0
  ) {
    steps += 1;
    limited = (await freshWebStep(work)).limited;
    await loadWebCards(work);
    merged = await mergePool(work, poolResults(work));
  }
  if (merged.entries.length < count && limited === undefined && !canSearchWeb(state)) {
    state.webExhausted = true;
  }
  const request = work.request;
  const signal = reserveSignal(work.deps.clock, work.context);
  // .83: следующие страницы показывают только оценённых кандидатов - те же вердикты, что у
  // первой выдачи (память делает повторную оценку дешёвой): чужие не показываются, не
  // определённые идут ниже.
  const verdictDeps = {
    checker: work.deps.candidateVerdict,
    state: work.deps.state,
    clock: work.deps.clock,
    log: work.deps.log,
    signal,
    budget: { used: 0 },
  };
  const phrases = await requestPhrasesOf(work.deps.state, work.context.threadId, request);
  const recheckPort = work.deps.candidateVerdictRecheck;
  if (merged.pool !== undefined) {
    const judged = await applyCandidateVerdicts(
      verdictDeps,
      request,
      merged.pool,
      new Set(),
      phrases,
      // .84 (F1): сначала память повтора сильной моделью (без вызова), потом основной.
      recheckPort === undefined
        ? undefined
        : (collected, run) =>
            overlayRecheckMemory(
              {
                state: work.deps.state,
                clock: work.deps.clock,
                log: work.deps.log,
                recheck: recheckPort,
              },
              collected,
              run,
            ),
    );
    const keptIds = new Set(judged.entries.map((entry) => entry.supplierId));
    merged = {
      ...merged,
      entries: merged.entries.filter((entry) => keptIds.has(entry.supplierId)),
      pool: judged.entries.length === 0 ? undefined : judged.entries,
    };
  }
  // Виды поставщиков пула - до отбора, как у первой выдачи: места достаются нужному виду.
  const pool = merged.pool === undefined ? undefined : await withPoolKinds(work.deps, merged.pool);
  const ordered =
    pool === undefined
      ? []
      : (
          await orderShortlistPool(work.deps, pool, count, signal, {
            positions: request.items.map((item) => ({
              name: item.name,
              quantity: item.quantity,
              unit: item.unit,
              requirements: item.requirements,
            })),
            requirements: work.fields,
            locations: work.locations,
            supplyKind: work.supplyKind,
          })
        ).entries;
  // База не заполнила страницу - она исчерпана навсегда (сбой базы вывода не даёт).
  // Страница без базы (интернет, канал) об исчерпании базы ничего не говорит.
  if (wantsBase && !state.baseExhausted && !baseUnavailable && baseCountOf(ordered) < count) {
    state.baseExhausted = true;
  }
  const withWeb = await enrichWebEntries(work, ordered);
  const wanted = offeringRequestOf(request, work.fields);
  const checked = await checkShownSites(
    work.deps,
    work.context,
    await enrichWithinReserve(work.deps, work.context, withWeb),
  );
  const profiled = await withSupplierProfiles(work.deps, checked, wanted, work.context.signal);
  const enriched = await judgeSiteProducts(
    verdictDeps,
    request,
    await withWebDetails(work.deps, work.context, profiled, wanted),
    phrases,
  );
  const located = regroupByLocation(enriched, work.locations, work.supplyKind).map((entry) => {
    const group = work.locations.length === 0 ? undefined : assignedLocation(entry, work.locations);
    return group === undefined ? entry : { ...entry, locationGroup: group };
  });
  // Названное место - требование и на следующих страницах (order/2466).
  const arranged = placeArranged(
    located,
    0,
    work.place.required,
    work.supplyKind === undefined || work.supplyBasis === undefined
      ? undefined
      : { kind: work.supplyKind, basis: work.supplyBasis },
  );
  return {
    page: arranged,
    remaining: merged.truncated,
    webLimited: limited !== undefined,
    webNotConfigured: limited === WEB_NOT_CONFIGURED,
  };
}

/** Новая версия шорт-листа: все показанные строки (страницы 1..N+1). */
function extendedProposal(
  proposal: ShortlistProposal,
  page: readonly ShortlistEntry[],
  remaining: number,
  createdAt: string,
): ShortlistProposal {
  const entries = [...proposal.entries, ...page];
  return {
    requestId: proposal.requestId,
    version: stableHash({ entries, statuses: proposal.sources, createdAt }),
    createdAt,
    managerThreadId: proposal.managerThreadId,
    entries,
    truncated: remaining,
    sources: proposal.sources,
    ...(proposal.supplyKind === undefined ? {} : { supplyKind: proposal.supplyKind }),
    ...(proposal.placeWhere === undefined ? {} : { placeWhere: proposal.placeWhere }),
    // Скрытое по отказам сотрудника остаётся скрытым и на следующих страницах.
    ...(proposal.hiddenOther === undefined ? {} : { hiddenOther: proposal.hiddenOther }),
    ...(proposal.hiddenUnknown === undefined ? {} : { hiddenUnknown: proposal.hiddenUnknown }),
    ...(proposal.hiddenReady === undefined ? {} : { hiddenReady: proposal.hiddenReady }),
    ...(proposal.webAllRejected === undefined ? {} : { webAllRejected: proposal.webAllRejected }),
    ...(proposal.webCheckFailed === undefined ? {} : { webCheckFailed: proposal.webCheckFailed }),
    // Отказы сотрудника переносятся: без них строка «Учёл: ... исключены» пропадала после «ещё».
    ...(proposal.excludedNames === undefined ? {} : { excludedNames: proposal.excludedNames }),
    ...(proposal.excludedIds === undefined ? {} : { excludedIds: proposal.excludedIds }),
    // `compared` и `orderMethod` описывают только первую выдачу: на расширенном списке строка
    // «сравнено N из M» вводила бы в заблуждение, поэтому поля не переносятся.
  };
}

/** Что сообщение говорит о результате страницы. */
interface PageNotes {
  exhausted: boolean;
  partial: boolean;
  pagesLimit: boolean;
  webLimited: boolean;
  /** Файл с карточками будет отправлен после страницы: об этом строка в конце. */
  cardsFile?: boolean | undefined;
  /** Строка «это все» для страницы одного источника (вместо общей). */
  exhaustedText?: string | undefined;
}

/** Строки о скрытом по отказам сотрудника (R16, R29); скрытого нет - пусто. */
function hiddenNotesOf(proposal: ShortlistProposal): string[] {
  const other = otherPlacesLine({
    other: proposal.hiddenOther ?? 0,
    unknown: proposal.hiddenUnknown ?? 0,
  });
  const ready = madeToOrderLine(proposal.hiddenReady ?? 0);
  // Строка стоит отдельно в шапке: с заглавной буквы.
  const capital = (line: string): string => `${line.charAt(0).toUpperCase()}${line.slice(1)}`;
  return [other, ready].filter((line): line is string => line !== undefined).map(capital);
}

/** Сообщения страницы и текст карточек для истории модели (чужие тексты замаскированы). */
interface PageMessage {
  cards: ChatMessage;
  modelText: string;
  closing: string;
  /** Показано не всё: остальное - в файле Excel, если он будет. */
  shortened: boolean;
}

/** Сообщение менеджеру: только новая страница с продолжением номеров и закрывающий абзац. */
async function pageMessage(
  deps: OrderCalcDeps,
  proposal: ShortlistProposal,
  page: readonly ShortlistEntry[],
  offset: number,
  pageNumber: number,
  notes: PageNotes,
): Promise<PageMessage> {
  const label = await requestLabel(deps, proposal.requestId);
  const { fromBase, fromTelegram, fromWeb } = sourceCounts(page);
  const telegramPart = fromTelegram === 0 ? '' : ` ${TELEGRAM_SOURCE_MARK}: ${fromTelegram},`;
  const header = [
    ...shortlistTitleLines(label),
    // Отказы сотрудника по заявке видны и на следующих страницах («найди ещё» после отказа).
    ...(proposal.excludedNames === undefined || proposal.excludedNames.length === 0
      ? []
      : [excludedLine(proposal.excludedNames)]),
    // Скрытые отказом сотрудника напоминаются и на следующих страницах.
    ...hiddenNotesOf(proposal),
    `Следующие поставщики: №${offset + 1}–${offset + page.length} (страница ${pageNumber}).`,
    `Из базы знаний: ${fromBase},${telegramPart} из интернета: ${fromWeb}.`,
    // E9: строки без определённого вердикта стоят ниже, и об этом сказано на странице.
    ...unknownVerdictLines({ ...proposal, entries: [...page] }),
  ];
  const shown = showSuppliers(page, offset, isXlsxPlanned(deps), proposal.supplyKind?.kind);
  // Пустая строка после шапки и между поставщиками: по ней портал режет длинный текст.
  const lead = [...header, CARDS_SEPARATOR].join('\n');
  const text = `${lead}\n\n${shown.text}`;
  const modelText = `${lead}\n\n${shown.modelText}`;
  const closingLines = [
    ...uncheckedNotes(page, offset),
    // patch-147: сайт строки отдал заглушку защиты от роботов - сотрудник смотрит сам.
    ...siteBlockedNotes(page, offset),
    ...(notes.webLimited ? [WEB_LIMITED_MESSAGE] : []),
    ...(notes.pagesLimit ? [NOTE_PAGES_LIMIT] : []),
    ...(notes.exhausted && !notes.pagesLimit ? [notes.exhaustedText ?? NOTE_EXHAUSTED] : []),
    ...(notes.partial ? [NOTE_PARTIAL] : []),
    ...(notes.cardsFile === true ? [CARDS_FILE_PROMISE] : []),
    PAGE_CHOICE_PROMPT,
    ...(notes.exhausted || notes.pagesLimit ? [] : [NOTE_MORE]),
  ];
  const closing = closingLines.join('\n\n');
  const rest = { modelText, closing, shortened: shown.shortened };
  if (deps.shortlistAttachEnabled === false) return { cards: { text }, ...rest };
  return { cards: { text, blocks: shown.blocks, blocksLead: header.join('\n') }, ...rest };
}

/** Ключи повторной отправки сообщений страницы: одна страница - одна пара сообщений. */
const cardsKey = (proposal: ShortlistProposal): string =>
  `order-more:${proposal.requestId}:${proposal.version}`;
const closingKey = (proposal: ShortlistProposal): string =>
  `order-more-closing:${proposal.requestId}:${proposal.version}`;

/** Ответ без показа страницы. */
function refusal(
  status: Exclude<PagingStatus, 'shown'>,
  requestId: string,
  message: string,
  extra: Partial<ShowMoreOutput> = {},
): ShowMoreOutput {
  return {
    status,
    requestId,
    page: 0,
    shown: 0,
    fromBase: 0,
    fromWeb: 0,
    totalShown: 0,
    exhausted: false,
    message,
    ...extra,
  };
}

/**
 * «Ещё 10»: следующая страница шорт-листа по заявке без повторов (описание правил - в шапке
 * модуля). Модели отдаются числа и статус; список и вопрос выбора показывает код.
 */
export const showMoreSuppliers = defineTool<ShowMoreInput, ShowMoreOutput, OrderCalcDeps>({
  name: 'showMoreSuppliers',
  description:
    'Показать следующих поставщиков по заявке requestId, когда сотрудник просит «ещё», ' +
    '«ещё 10», «покажи следующих» после шорт-листа. Код сам берёт сначала невыданных ' +
    'подходящих из нашей базы, затем из Telegram-канала (если он подключён), остаток ' +
    'добирает из интернета, показанных раньше не повторяет и продолжает нумерацию; ' +
    'rejectedNumbers - номера строк показанного списка, если в той же реплике сотрудник ' +
    'отказал («1 и 2 не подходят, найди ещё»): код запишет отказ и покажет «Учёл». ' +
    "source: 'web' - «ещё в интернете», «найди в интернете»; 'telegram' - «ещё из канала»; " +
    "'base' - «ещё из базы»: тогда страница только из этого источника; без просьбы об " +
    "источнике source не задавай. source_unavailable: источник не подключён (скажи честно); " +
    'страницу и вопрос «кому готовить запросы» отправляет менеджеру ' +
    'сам (status=shown - ход закончен). count не больше ' +
    `${SHORTLIST_PAGE_SIZE}; location - город, если сотрудник его называл. no_new: новых ` +
    'подходящих нет (скажи честно, ничего не выдумывай); pages_limit: предел выдачи; ' +
    'no_shortlist или criteria_changed: шорт-лист нужно собрать заново. Ответ - числа и ' +
    'статус: страницу не пересказывай.',
  sideEffect: true,
  // Страницу и вопрос выбора отправляет код: шаг модели с итогом после показа не нужен.
  endsTurn: true,
  endsTurnWhen: (output) => output.status === 'shown',
  inputSchema: showMoreInputSchema,
  outputSchema: showMoreOutputSchema,
  // Источник в ключе только у страницы одного источника: ключи прежних вызовов не меняются.
  idempotencyKey: (input) =>
    `order-more:${input.requestId}:${input.count}` +
    (input.source === DEFAULT_PAGING_SOURCE ? '' : `:${input.source}`),
  // Ключ «на ход»: повтор того же хода не задваивает страницу, а следующая просьба «ещё» в
  // другой реплике сотрудника - новая операция.
  idempotencyPredecessor: async (_input, _deps, threadId, turnNumber) =>
    turnPredecessor(threadId, turnNumber),
  async execute(input, deps, context): Promise<ShowMoreOutput> {
    await assertOrderOwner(deps, input.requestId, context);
    const saved = await loadProposal(deps, input.requestId);
    const stored =
      saved === null
        ? null
        : { ...saved, entries: await withoutUnclearRows(deps.suppliers, saved.entries) };
    if (stored === null) return refusal('no_shortlist', input.requestId, NO_SHORTLIST_MESSAGE);
    // Отказ записывается до показа и не зависит от того, нашлись ли новые: он общий с
    // saveIntakeRequest (`rejectByNumbers`), номера - строки последнего показанного списка.
    const { rejected } = await rejectByNumbers(deps, input.requestId, input.rejectedNumbers ?? []);
    const proposal: ShortlistProposal =
      rejected.length === 0
        ? stored
        : {
            ...stored,
            excludedNames: rejected.map((item) => item.name),
            excludedIds: rejected.map((item) => item.id),
          };
    const storedRequest = await deps.requests.get(input.requestId);
    if (storedRequest === null) {
      throw new DomainError('not_found', `Заявка ${input.requestId} не найдена.`);
    }
    const request = await withClarifiedCriteria(deps, storedRequest);
    const now = deps.clock.now();
    const fields = (await loadCompleteness(deps, input.requestId))?.values ?? {};
    const criteriaKey = criteriaKeyOf(request, fields);
    const loaded = await loadPageState(deps.state, input.requestId);
    const resumed =
      loaded !== null &&
      isPageStateAlive(loaded, now) &&
      loaded.proposalVersion === proposal.version;
    if (resumed && loaded.criteriaKey !== criteriaKey) {
      // Выдача построена по другим критериям: продолжать её нельзя, состояние забывается.
      await deletePageState(deps.state, input.requestId);
      return refusal('criteria_changed', input.requestId, CRITERIA_CHANGED_MESSAGE);
    }
    const location = input.location ?? (resumed ? loaded.location : undefined);
    const state: ShortlistPageState = resumed
      ? structuredClone(loaded)
      : await initialState(deps, proposal, criteriaKey, location);
    if (location !== undefined) state.location = location;
    const totalShown = proposal.entries.length;
    if (state.page >= SHORTLIST_PAGES_MAX) {
      return refusal('pages_limit', input.requestId, PAGES_LIMIT_MESSAGE, {
        page: state.page,
        totalShown,
        exhausted: true,
      });
    }
    const source = input.source;
    // Канал не подключён: честный ответ, а не страница из базы (интернет проверяет сам поиск).
    if (source === 'telegram' && deps.telegramChannel === undefined) {
      return refusal('source_unavailable', input.requestId, sourceUnavailableMessage(source), {
        page: state.page,
        totalShown,
        source,
      });
    }
    const shown = SupplierIdentitySet.fromKeys(state.shownKeys);
    const work: Work = {
      deps,
      context,
      request,
      state,
      count: input.count,
      ...placeOfWork(request, fields, state.location),
      fields,
      stored: await loadStoredResults(deps, input.requestId),
      channelCards: [],
      webCards: { cards: [], sharedDomains: new Set(), owners: new Map() },
      webCardsFor: '',
      shown,
      shownIds: new Set(state.shownIds),
      supplyKind: proposal.supplyKind?.kind,
      supplyBasis: proposal.supplyKind?.basis,
      source,
    };
    await loadChannelCards(work);
    await loadWebCards(work);
    const built = await buildPage(work);
    // «Почему в списке» - по итоговым данным страницы, тем же правилом, что у первой выдачи.
    const contractSelection = isContractSelection(proposal.supplyKind?.kind);
    const reasoned = withShortlistReasons(built.page, request.items.length, contractSelection);
    // Модель переписывает «Почему в списке» связным текстом - один вызов на страницу.
    const page =
      (await deps.shortlistReason?.write(
        reasoned,
        request.items.length,
        reserveSignal(deps.clock, context),
        contractSelection,
      )) ?? reasoned;
    const bothExhausted = state.baseExhausted && state.webExhausted && !built.webLimited;
    const single = source === 'any' ? undefined : source;
    const sourceDone =
      single === undefined ? bothExhausted : sourceExhausted(single, state, built.webLimited);
    const exhausted = page.length < input.count && sourceDone;
    // Источник в ответе и журнале - только у страницы одного источника: прежние ответы те же.
    const sourceField = single === undefined ? {} : { source: single };
    state.expiresAt = pageStateExpiry(now);
    const { fromBase, fromTelegram, fromWeb } = sourceCounts(page);
    // Без строк канала поля нет: ответ модели и журнал при выключенном источнике прежние.
    const telegramCount = fromTelegram === 0 ? {} : { fromTelegram };
    const counts = { page: state.page, totalShown, fromBase, ...telegramCount, fromWeb };
    deps.log?.('shortlist_paging', {
      page: state.page + (page.length > 0 ? 1 : 0),
      shown: page.length,
      fromBase,
      ...telegramCount,
      fromWeb,
      searches: state.webSearchesDone,
      baseExhausted: state.baseExhausted,
      webExhausted: state.webExhausted,
      ...sourceField,
    });
    if (page.length === 0) {
      await savePageState(deps.state, state);
      if (single === 'web' && built.webNotConfigured) {
        return refusal('source_unavailable', input.requestId, sourceUnavailableMessage(single), {
          ...counts,
          ...sourceField,
        });
      }
      const noNew =
        single !== undefined && !built.webLimited
          ? sourceNoNewMessage(single, exhausted)
          : exhausted
            ? NO_NEW_MESSAGE
            : built.webLimited
              ? WEB_LIMITED_MESSAGE
              : NOT_FOUND_YET_MESSAGE;
      return refusal('no_new', input.requestId, noNew, {
        ...counts,
        exhausted,
        webLimited: built.webLimited || undefined,
        ...sourceField,
      });
    }
    // Показанное запоминается ДО сохранения: даже при сбое отправки повтор не вернёт эти строки.
    await rememberShown(deps, shown, work.shownIds, page);
    const next = extendedProposal(proposal, page, built.remaining, now.toISOString());
    const nextState: ShortlistPageState = {
      ...state,
      proposalVersion: next.version,
      shownKeys: shown.toKeys(),
      shownIds: [...work.shownIds],
      page: state.page + 1,
    };
    const pagesLimit = nextState.page >= SHORTLIST_PAGES_MAX;
    const notes: PageNotes = {
      exhausted: exhausted || pagesLimit,
      partial: page.length < input.count && !exhausted && !built.webLimited,
      pagesLimit,
      webLimited: built.webLimited,
      cardsFile: await isCardsFilePlanned(deps, context, next),
      ...(single === undefined ? {} : { exhaustedText: sourceExhaustedNote(single) }),
    };
    const previousChoice = await loadChoiceConfirmation(deps.state, input.requestId);
    // Нумерация сквозная: новая страница продолжает прежний список, и выбор принимается по любой.
    await saveProposal(deps, next);
    await saveChoiceAsk(deps.state, deps.clock, context.threadId, next);
    await savePageState(deps.state, nextState);
    let shortened = false;
    try {
      const message = await pageMessage(
        deps,
        next,
        page,
        proposal.entries.length,
        nextState.page,
        notes,
      );
      await deps.chat.reply(context.threadId, message.cards, cardsKey(next));
      context.noteShown?.(message.modelText);
      shortened = message.shortened;
      await deps.chat.reply(context.threadId, { text: message.closing }, closingKey(next));
      context.noteShown?.(message.closing);
    } catch (error) {
      // Страница не дошла до менеджера: возвращаем прежнее состояние, чтобы повтор показал её.
      await saveProposal(deps, proposal);
      await saveChoiceAsk(deps.state, deps.clock, context.threadId, proposal);
      if (loaded !== null && resumed) await savePageState(deps.state, loaded);
      else await deletePageState(deps.state, input.requestId);
      throw error;
    }
    // Файл со всем списком, как у первой выдачи: на него ссылается сокращённая страница. Он
    // дополнение, и его сбой показанную страницу не отменяет.
    const file = await sendShortlistXlsx(deps, context.threadId, next, cardsKey(next));
    if (isXlsxPlanned(deps) && shortened && file !== 'sent') {
      await deps.chat
        .reply(context.threadId, { text: XLSX_NOT_SENT_NOTE }, `${cardsKey(next)}:xlsx-failed`)
        .catch((error: unknown) => {
          deps.log?.('shortlist_xlsx_note_failed', {
            code: error instanceof DomainError ? error.code : 'error',
          });
        });
    }
    // Карточки всех показанных страниц: право и файл - только после показа.
    await offerShortlistCards(deps, context, next);
    return {
      status: 'shown',
      requestId: input.requestId,
      page: nextState.page,
      shown: page.length,
      fromBase,
      ...telegramCount,
      fromWeb,
      totalShown: next.entries.length,
      exhausted: notes.exhausted,
      version: next.version,
      ...(previousChoice === null ? {} : { choiceNeedsRepeat: true }),
      ...(built.webLimited ? { webLimited: true } : {}),
      ...sourceField,
      message: SHOWN_MESSAGE,
    };
  },
});
