import type { ModelGateway, PlatformServices } from '@business-ai/core';
import { ModelIntakeVerifier } from '../intake-verify';
import type { ProductionConfig } from '@business-ai/core/compose';
import type { OrderCalcDeps } from '../agents/order-calc';
import type { IndustrySitesSettings } from '../agents/order-calc/deps';
import { TelegramPostCache } from '../agents/order-calc/telegram-source';
import { ModelCardFitChecker } from '../card-fit-check';
import { ModelIncomingReader, setIncomingReader } from '../incoming-reading-model';
import { ModelShortlistReasonWriter } from '../shortlist-reason-model';
import type { PricesDeps } from '../agents/prices';
import type { SiteExportDeps } from '../agents/site-export';
import type { PragmatikaConfig } from '../config';
import { HttpTelegramChannelSource } from '../kit/adapters/http/http-telegram-channel-source';
import { callThreadIdsOf } from '../kit/adapters/litellm/call-thread';
import { ModelPriceFileDateFallback } from '../kit/adapters/litellm/price-file-date-model-fallback';
import {
  ModelPriceFileSupplierJudge,
} from '../kit/adapters/litellm/price-file-supplier-model-judge';
import { ModelPriceMailAssessor } from '../kit/adapters/litellm/price-mail-model-assessor';
import {
  CONTRACT_OFFER_KIND_TEMPERATURE,
  CONTRACT_OFFER_KIND_THREAD_ID,
  ModelContractOfferKindChecker,
} from '../kit/adapters/litellm/contract-offer-kind-model';
import {
  CANDIDATE_VERDICT_THREAD_ID,
  ModelCandidateVerdictChecker,
} from '../kit/adapters/litellm/candidate-verdict-model';
import {
  ModelPriceRelevanceChecker,
  PRICE_RELEVANCE_THREAD_ID,
} from '../kit/adapters/litellm/price-relevance-model';
import {
  ModelShortlistComparer,
  SHORTLIST_COMPARE_THREAD_ID,
} from '../kit/adapters/litellm/shortlist-model-comparer';
import { ModelSiteTextEditor } from '../kit/adapters/litellm/site-text-model-editor';
import { ModelSupplierRater } from '../kit/adapters/litellm/supplier-model-rater';
import { ModelSupplierReplyMatcher } from '../kit/adapters/litellm/supplier-reply-model-matcher';
import { ModelTelegramPostExtractor } from '../kit/adapters/litellm/telegram-post-extractor';
import {
  ModelSitePagePicker,
  ModelSupplierDigester,
  ModelSupplierSiteChooser,
  ModelWebCandidateEnricher,
  ModelWebHitClassifier,
  ModelWebAggregator,
  ModelWebQueryPlanner,
  WEB_HIT_CLASSIFY_THREAD_ID,
  WEB_QUERY_PLAN_THREAD_ID,
} from '../kit/adapters/litellm/web-candidate-model';
import { projectSitemapReader } from '../adapters/decoding-web-page-reader';
import type { PragmatikaPorts } from '../ports';
import { createShortlistWebDetails } from '../shortlist-web-details';
import { createSupplierListFill } from '../supplier-list-fill';
import { repositorySiteOwners } from '../supplier-site-owners';
import { setThreadTemperature } from './answer-limits';
import {
  DIRECT_ROUTE_TEMPERATURE,
  DIRECT_ROUTE_THREADS,
  DirectRouteGateway,
  SITE_TEXT_EDIT_THREAD_ID,
  type DirectRouteThread,
} from './direct-route-threads';
import { parseIndustryDomains } from '../supplier-industry-sites';
import { digestSchemeFor } from './supplier-digest-scheme';

/** Всё, что нужно подключению адаптеров на модели. */
export interface ModelAdapterInput {
  /** Шлюз модели с псевдонимизацией: наружу без неё модель не выдаётся. */
  models: ModelGateway;
  config: ProductionConfig<PragmatikaConfig>;
  services: PlatformServices;
  ports: PragmatikaPorts;
  /** Алиасы моделей агентов (id агента -> алиас). */
  modelOf(agentId: string): string;
  /** Почта подключена по-настоящему (не заглушка): без неё оценка писем не создаётся. */
  mailConnected: boolean;
  /** Есть Яндекс-поиск и прямой читатель страниц: нужен обогащению карточек базы. */
  yandexReady: boolean;
  prices: PricesDeps;
  orderCalc: OrderCalcDeps;
  siteExport: SiteExportDeps;
}

/**
 * Подключить адаптеры, которые ходят в модель вне агентского цикла. Все идут через переданный
 * шлюз с псевдонимизацией и алиас агента-владельца; отдельных алиасов нет. Исключения - прямые
 * маршруты (проверка строк прайсов, подбор по виду, треды `MODEL_DIRECT_ROUTE_THREADS`): шлюз
 * страниц сайтов с локальной очисткой от ПДн. Условия те же, что были в сборке до манифеста:
 * флаг выключен - порта нет, поведение прежнее.
 */
export function attachModelAdapters(input: ModelAdapterInput): void {
  const { models, services, modelOf, prices, orderCalc, siteExport } = input;
  const project = input.config.project;
  const pricesModel = modelOf('prices');
  const orderCalcModel = modelOf('order-calc');
  // Свой тред псевдонимизатора на вызов (patch-145) у рейтинга, прайсов и почтовых тредов;
  // без переменной - прежние постоянные треды байт в байт.
  const threadIds = callThreadIdsOf(project.PSEUDONYMIZER_THREAD_PER_CALL === 'true');
  // Температуры тредов прямого маршрута ставит `threadModels`; таблица общая на процесс.
  for (const thread of DIRECT_ROUTE_THREADS) setThreadTemperature(thread, undefined);
  // Сжатие и орфография описаний сайта.
  if (project.SITE_TEXT_EDITOR_ENABLED === 'true') {
    siteExport.textEditor = new ModelSiteTextEditor(
      threadModels(input, SITE_TEXT_EDIT_THREAD_ID),
      modelOf('site-export'),
    );
  }
  // Запасной разбор даты из названия прайса.
  if (project.PRICE_FILE_DATE_MODEL_FALLBACK === 'true') {
    prices.priceDateFallback = new ModelPriceFileDateFallback(models, pricesModel, threadIds);
  }
  // Сверка неточного названия поставщика из имени файла прайса (проверка диска, п.4 от 07.12).
  if (project.PRICE_DISK_SUPPLIER_MODEL_ENABLED === 'true') {
    prices.supplierNameJudge = new ModelPriceFileSupplierJudge(models, pricesModel, threadIds);
    prices.supplierNameJudgeMaxCalls = project.PRICE_DISK_SUPPLIER_MODEL_MAX_CALLS;
  }
  // Привязка ответа поставщика по смыслу, когда заголовков нет, а заявок у отправителя несколько
  // (метки в письме нет, решение владельца 08.12): только при реально подключённой почте. Флага
  // нет: поведение решено владельцем; без порта такой ответ сразу уходит сотруднику.
  if (input.mailConnected) {
    orderCalc.replyMatcher = new ModelSupplierReplyMatcher(models, orderCalcModel, threadIds);
  }
  // Оценка прайс-писем: только при реально подключённой почте.
  if (input.mailConnected && project.PRICE_MAIL_ASSESSOR_ENABLED === 'true') {
    prices.mailAssessor = new ModelPriceMailAssessor(models, pricesModel, threadIds);
  }
  // Рейтинг и сравнение кандидатов шорт-листа.
  if (project.SUPPLIER_RATING_MODEL_ENABLED === 'true') {
    orderCalc.supplierRating = {
      rater: new ModelSupplierRater(models, orderCalcModel, threadIds),
      cache: input.ports.ratingCache,
    };
    orderCalc.shortlistCompare = {
      comparer: new ModelShortlistComparer(
        threadModels(input, SHORTLIST_COMPARE_THREAD_ID),
        orderCalcModel,
      ),
    };
  }
  // Спорные карточки подбора из базы; через тот же шлюз с псевдонимизацией.
  if (project.SUPPLIER_CARD_FIT_MODEL_ENABLED === 'true') {
    orderCalc.cardFit = new ModelCardFitChecker(models, orderCalcModel, threadIds);
  }
  // «Почему в списке» словами модели с проверкой по полям строки; тот же шлюз.
  if (project.SHORTLIST_REASON_MODEL_ENABLED === 'true') {
    orderCalc.shortlistReason = new ModelShortlistReasonWriter(
      models,
      orderCalcModel,
      input.services.log,
      threadIds,
    );
  }
  // D19: чтение реплики сотрудника моделью; флага нет, поведение решено владельцем. Тот же шлюз
  // с псевдонимизацией и алиас агента заказов; сбой - запасной путь словарных правил.
  setIncomingReader(
    new ModelIncomingReader(models, orderCalcModel, input.services.log, threadIds),
  );
  // Проверка строк прайсов моделью.
  if (project.PRICE_RELEVANCE_ENABLED === 'true') {
    attachPriceRelevanceChecker(input, orderCalcModel);
    orderCalc.priceRelevanceMaxNames = project.PRICE_RELEVANCE_MAX_NAMES;
    // Повтор по отсеянным строкам (patch-144): без переменной - прежнее поведение.
    if (project.PRICE_RELEVANCE_RECHECK_DROPPED === 'true') {
      orderCalc.priceRelevanceRecheckDropped = true;
    }
  }
  // Температура только треда проверки строк (patch-144): не задана - тело запроса прежнее.
  setThreadTemperature(
    PRICE_RELEVANCE_THREAD_ID,
    project.PRICE_RELEVANCE_ENABLED === 'true' ? project.PRICE_RELEVANCE_TEMPERATURE : undefined,
  );
  // Оценка кандидатов (.83): тот же флаг, тот же маршрут и та же температура, что у проверки строк.
  setThreadTemperature(
    CANDIDATE_VERDICT_THREAD_ID,
    project.PRICE_RELEVANCE_ENABLED === 'true' ? project.PRICE_RELEVANCE_TEMPERATURE : undefined,
  );
  // Подбор контрактных предложений по виду (patch-145): без переменной - только правило слов,
  // запросов треда нет и температура ему не ставится.
  const offerKind = project.CONTRACT_OFFER_KIND_MATCH === 'true';
  if (offerKind) attachContractOfferKind(input, orderCalcModel);
  setThreadTemperature(
    CONTRACT_OFFER_KIND_THREAD_ID,
    offerKind ? CONTRACT_OFFER_KIND_TEMPERATURE : undefined,
  );
  const industry = industrySettingsOf(input);
  if (project.WEB_SEARCH_MODEL_ENABLED === 'true') {
    attachWebModels(input, orderCalcModel, industry);
  }
  // Дополнению шорт-листа модель не нужна: цитаты выбирает код.
  if (project.SHORTLIST_WEB_DETAILS_ENABLED === 'true') {
    // patch-147: сайт строки - схемой v2 сводки (тот же экземпляр и кэш сайта), если она собрана.
    const siteScheme =
      project.SUPPLIER_DIGEST_SHORTLIST === 'true' ? orderCalc.supplierDigestScheme : undefined;
    if (project.SUPPLIER_DIGEST_SHORTLIST === 'true' && siteScheme === undefined) {
      services.log('shortlist_site_scheme_missing', {});
    }
    orderCalc.webDetails = createShortlistWebDetails(orderCalc, {
      industry,
      siteScheme,
      // Карты сайта (в том числе объявленные в robots.txt): по ним ищется карточка товара.
      sitemapReader: projectSitemapReader(services.webPageReader, input.config.webPageFetch),
    });
  }
  // patch-167: дозаполнение показанного списка для файла карточек и досье - один порт, один
  // общий срок и один итог на заявку (повторный файл и досье сайты заново не читают).
  if (project.SUPPLIER_LIST_FILL_ENABLED === 'true') {
    // patch-171: найденное пишется в пустые поля карточек (телефон, почта) с аудитом и
    // откатом; SUPPLIER_CARD_FILL_WRITE_ENABLED=false - только показ, как в patch-167.
    const writer =
      project.SUPPLIER_CARD_FILL_WRITE_ENABLED === 'true'
        ? {
            suppliers: orderCalc.suppliers,
            siteOwners:
              input.ports.supplierSiteOwners ?? repositorySiteOwners(orderCalc.suppliers),
            state: orderCalc.state,
            clock: orderCalc.clock,
            audit: input.services.audit,
            log: (event: string, fields?: Record<string, string | number>) =>
              input.services.log(event, fields ?? {}),
          }
        : undefined;
    orderCalc.supplierListFill = createSupplierListFill(orderCalc, undefined, writer);
  }
  if (project.TELEGRAM_CHANNEL_SOURCE_ENABLED === 'true') attachTelegram(input, orderCalcModel);
}

/**
 * Проверяющий строк прайсов и его маршрут. Без `PRICE_RELEVANCE_DIRECT_ROUTE` - основной шлюз с
 * псевдонимизатором, как прежде. С ним - маршрут страниц сайтов (тот же шлюз, что у извлечения
 * со страниц при `WEB_PAGE_MODEL_ROUTE`): псевдонимизатор менял в названиях вид товара на
 * токены `[PERSON_...]` (бой 09.12), поэтому вход идёт без него, но с очисткой от ПДн, как
 * страницы. Маршрута страниц нет - основной шлюз и предупреждение в журнал.
 */
function attachPriceRelevanceChecker(input: ModelAdapterInput, orderCalcModel: string): void {
  const { models, services, orderCalc, config } = input;
  const wanted = config.project.PRICE_RELEVANCE_DIRECT_ROUTE === 'true';
  const pageModels = config.agents.webPageModelRoute ? services.webPageModels : undefined;
  // E26: модель оценки можно сменить записью в данных; нет записи - `ORDER_CALC_MODEL`.
  const verdictModelSetting = {
    state: orderCalc.state,
    log: (event: string, fields: Record<string, string | number>) => services.log(event, fields),
  };
  if (wanted && pageModels === undefined) {
    services.log('price_relevance_direct_route_unavailable', { route: 'main' });
  }
  if (wanted && pageModels !== undefined) {
    orderCalc.priceRelevance = new ModelPriceRelevanceChecker(pageModels, orderCalcModel, {
      strip: services.webPagePiiStrip,
    });
    orderCalc.candidateVerdict = new ModelCandidateVerdictChecker(pageModels, orderCalcModel, {
      strip: services.webPagePiiStrip,
      setting: verdictModelSetting,
    });
    // .84 (F1): повтор сильной моделью - тот же маршрут страниц, своя настройка модели.
    orderCalc.candidateVerdictRecheck = new ModelCandidateVerdictChecker(
      pageModels,
      orderCalcModel,
      { strip: services.webPagePiiStrip, setting: verdictModelSetting, recheck: true },
    );
    // .85 (F21): проверяющий заявку - тот же маршрут и та же запись модели, что у повтора.
    orderCalc.intakeVerifier = new ModelIntakeVerifier(
      pageModels,
      orderCalc.candidateVerdictRecheck,
    );
    orderCalc.priceRelevanceRoute = 'direct';
    return;
  }
  orderCalc.priceRelevance = new ModelPriceRelevanceChecker(models, orderCalcModel);
  orderCalc.candidateVerdict = new ModelCandidateVerdictChecker(models, orderCalcModel, {
    setting: verdictModelSetting,
  });
  orderCalc.candidateVerdictRecheck = new ModelCandidateVerdictChecker(models, orderCalcModel, {
    setting: verdictModelSetting,
    recheck: true,
  });
  orderCalc.intakeVerifier = new ModelIntakeVerifier(models, orderCalc.candidateVerdictRecheck);
  orderCalc.priceRelevanceRoute = 'main';
}

/**
 * Шлюз треда по `MODEL_DIRECT_ROUTE_THREADS` (patch-145). Треда нет в списке - основной шлюз с
 * псевдонимизатором, как прежде (тот же объект: тело запроса не меняется). Есть - маршрут
 * страниц сайтов в обёртке прямого маршрута: очистка от ПДн всегда `enforce`, эхо там, где ответ
 * по ключам, температура 0; маршрут треда - в журнал каждого вызова (`model_direct_route`).
 * Маршрута страниц нет - основной шлюз и предупреждение (не отказ).
 */
function threadModels(input: ModelAdapterInput, thread: DirectRouteThread): ModelGateway {
  const { models, services, config } = input;
  if (!(config.project.MODEL_DIRECT_ROUTE_THREADS ?? []).includes(thread)) return models;
  const pageModels = config.agents.webPageModelRoute ? services.webPageModels : undefined;
  if (pageModels === undefined) {
    services.log('model_direct_route_unavailable', { thread, route: 'main' });
    return models;
  }
  setThreadTemperature(thread, DIRECT_ROUTE_TEMPERATURE);
  return new DirectRouteGateway(pageModels, {
    thread,
    strip: { mode: 'enforce', onReport: services.webPagePiiStrip.onReport },
    log: (event, fields) => services.log(event, fields),
  });
}

/**
 * Подбор контрактных предложений по виду (patch-145) - только прямым маршрутом страниц сайтов
 * (`WEB_PAGE_MODEL_ROUTE`), как проверка строк прайсов на прямом маршруте: псевдонимизатор
 * менял в названиях вид товара на токены (бой 09.12). Вход очищается от ПДн всегда в режиме
 * `enforce` (`sanitizeWebPageText`), отчёт - тем же путём, что у страниц. Маршрута нет -
 * модель не подключается: только прежнее правило слов и предупреждение (не отказ).
 */
function attachContractOfferKind(input: ModelAdapterInput, orderCalcModel: string): void {
  const { services, orderCalc, config } = input;
  const pageModels = config.agents.webPageModelRoute ? services.webPageModels : undefined;
  if (pageModels === undefined) {
    services.log('contract_offer_kind_route_unavailable', { rule: 'words' });
    return;
  }
  orderCalc.contractOfferKind = new ModelContractOfferKindChecker(pageModels, orderCalcModel, {
    strip: { mode: 'enforce', onReport: services.webPagePiiStrip.onReport },
  });
}

/**
 * Отраслевые сайты и их пределы. Флаг выключен или функций, которым они нужны, нет -
 * `undefined`: тогда ничего не тратится.
 */
function industrySettingsOf(input: ModelAdapterInput): IndustrySitesSettings | undefined {
  const project = input.config.project;
  const needed =
    digestEnabled(project) || project.SHORTLIST_WEB_DETAILS_ENABLED === 'true';
  if (project.WEB_INDUSTRY_SITES_ENABLED !== 'true' || !needed) return undefined;
  const { domains, rejected } = parseIndustryDomains(project.WEB_INDUSTRY_SITES ?? []);
  // Только числа: список задаёт владелец, но в журнал его не пишем.
  if (rejected > 0) {
    input.services.log('industry_sites_rejected', { rejected, kept: domains.length });
  }
  return {
    domains,
    searchesPerSupplier: project.WEB_INDUSTRY_SEARCHES_PER_SUPPLIER,
    searchesPerCall: project.WEB_INDUSTRY_SEARCHES_PER_CALL,
    pagesPerSupplier: project.WEB_INDUSTRY_PAGES_PER_SUPPLIER,
  };
}

/** Сводка работает только вместе с моделью веб-поиска. */
function digestEnabled(project: PragmatikaConfig): boolean {
  return (
    project.WEB_SEARCH_MODEL_ENABLED === 'true' &&
    project.SUPPLIER_DIGEST_ENABLED === 'true'
  );
}

/** Веб-поиск поставщиков с моделью: запросы, обогащение кандидатов, выбор сайтов. */
function attachWebModels(
  input: ModelAdapterInput,
  orderCalcModel: string,
  industry: IndustrySitesSettings | undefined,
): void {
  const { models, services, orderCalc, config } = input;
  const project = config.project;
  const plannerGateway = threadModels(input, WEB_QUERY_PLAN_THREAD_ID);
  // .84 (F20): составитель запросов - на сильной модели из настройки повтора подбора
  // (`candidate-verdict:recheck-model`), тем же загрузчиком; нет записи - прежняя модель.
  const strongSetting = {
    state: orderCalc.state,
    log: (event: string, fields: Record<string, string | number>) => services.log(event, fields),
  };
  orderCalc.webQueryPlanner = new ModelWebQueryPlanner(plannerGateway, orderCalcModel, {
    chooser: new ModelCandidateVerdictChecker(plannerGateway, orderCalcModel, {
      setting: strongSetting,
      recheck: true,
    }),
    log: strongSetting.log,
  });
  orderCalc.webEnrichBudget = {
    maxCandidates: project.WEB_ENRICH_MAX_CANDIDATES,
    maxQueries: project.WEB_ENRICH_MAX_QUERIES,
    concurrency: project.WEB_ENRICH_CONCURRENCY,
  };
  if (project.WEB_ENRICH_SUPPLIERS_ENABLED === 'true' && input.yandexReady) {
    orderCalc.supplierEnrich = { concurrency: project.WEB_ENRICH_CONCURRENCY };
  }
  // Страницы сайтов поставщиков - публичные данные: при отдельном маршруте шлюза извлечение
  // идёт мимо псевдонимизации, а при отказе шлюза - разбором кодом.
  const routed = config.agents.webPageModelRoute && services.webPageModels !== undefined;
  const pageModels =
    routed && services.webPageModels !== undefined ? services.webPageModels : models;
  const strip = services.webPagePiiStrip;
  orderCalc.webEnricher = routed
    ? new ModelWebCandidateEnricher(pageModels, orderCalcModel, {
        ...strip,
        codeFallback: true,
        // У негодного ответа модели - точный код отказа (`reason`), причина остановки, длина и
        // путь ошибки схемы (patch-142); `code` прежний (`answer_cut`, `answer_unparsed`).
        onFallback: (code, fields) =>
          services.log('web_enrich_page_fallback', {
            ...fields,
            code,
            ...(fields?.['code'] === undefined ? {} : { reason: fields['code'] }),
          }),
      })
    : new ModelWebCandidateEnricher(models, orderCalcModel, strip);
  if (project.SUPPLIER_SITE_MODEL_ENABLED === 'true') {
    orderCalc.supplierSiteChooser = new ModelSupplierSiteChooser(pageModels, orderCalcModel, strip);
    orderCalc.sitePagePicker = new ModelSitePagePicker(pageModels, orderCalcModel, strip);
  }
  if (project.WEB_HIT_CLASSIFY_ENABLED === 'true') {
    const classifyGateway = threadModels(input, WEB_HIT_CLASSIFY_THREAD_ID);
    orderCalc.webClassifier = new ModelWebHitClassifier(classifyGateway, orderCalcModel);
    // .84 (F22): сводка выдачи сильной моделью перед этим отбором (тот же шлюз и загрузчик
    // модели, что у составителя запросов); нет настройки или сбой - отбор классификатором.
    orderCalc.webAggregator = new ModelWebAggregator(
      classifyGateway,
      new ModelCandidateVerdictChecker(plannerGateway, orderCalcModel, {
        setting: strongSetting,
        recheck: true,
      }),
    );
  }
  if (project.SUPPLIER_DIGEST_ENABLED === 'true') {
    orderCalc.supplierDigester = new ModelSupplierDigester(pageModels, orderCalcModel);
    // Схема чтения сайтов для сводки (patch-140): при `current` порта нет, путь прежний.
    const scheme = digestSchemeFor({
      scheme: project.SUPPLIER_DIGEST_SCHEME,
      agentic: project.SUPPLIER_DIGEST_AGENTIC === 'true',
      platformReader: services.webPageReader,
      pageFetch: config.webPageFetch,
      models: pageModels,
      model: orderCalcModel,
      embeddings: config.embeddings,
      log: (event, fields) => services.log(event, fields),
    });
    if (scheme !== undefined) orderCalc.supplierDigestScheme = scheme;
    // Пополнению базы отраслевые сайты нужны только для сводки: без неё они не читаются.
    if (industry !== undefined) orderCalc.industrySites = industry;
  }
}

/** Закрытый Telegram-канал как источник шорт-листа. */
function attachTelegram(input: ModelAdapterInput, orderCalcModel: string): void {
  const { models, services, orderCalc, config } = input;
  const project = config.project;
  if (project.TELEGRAM_READER_TOKEN === undefined) return;
  orderCalc.telegramChannel = {
    source: new HttpTelegramChannelSource({
      baseUrl: project.TELEGRAM_READER_BASE_URL ?? config.model.baseUrl,
      timeoutMs: project.TELEGRAM_SEARCH_TIMEOUT_MS,
      channels: project.TELEGRAM_CHANNELS ?? [],
      token: project.TELEGRAM_READER_TOKEN,
      telemetry: services.telemetry,
    }),
    // Текст постов до модели очищается всегда; модель идёт через шлюз с псевдонимизацией.
    extractor: new ModelTelegramPostExtractor(models, orderCalcModel, {
      onReport: services.webPagePiiStrip.onReport,
    }),
    maxPosts: project.TELEGRAM_SEARCH_MAX_POSTS,
    // Кэш разбора постов живёт в памяти процесса.
    cache: new TelegramPostCache(),
  };
}
