import type { ShortlistEntry } from '../../kit/domain/shortlist';
import type { OfferingRequest } from '../../kit/domain/shortlist-profile';
import type { ContactRole, SupplierCard } from '../../kit/domain/supplier-card';
import type { DiskFileSendDeps } from '../../disk-file-send';
import type { SupplierCardsDeps } from '../suppliers/deps';
import type { SupplierMailProposalsDeps } from '../suppliers/mail-proposal-store';
import type { ShortlistCompareDeps } from './shortlist-compare';
import type { SupplierEnrichSettings } from './supplier-enrich';
import type { SupplierRatingDeps } from './supplier-rating';
import type { TelegramChannelDeps } from './telegram-source';
import type { AgentCallCapable, AgentCallDeps } from '@business-ai/core';
import type { HandoffCapable, HandoffDeps, ToolContext } from '@business-ai/core';
import type { MailSenderTrustSettings } from '@business-ai/core';
import type { ConversationHistoryHost } from '@business-ai/core';
import type { CreateFileHost } from '@business-ai/core';
import type { DataScriptHost } from '@business-ai/core';
import type { WebPageReadHost } from '@business-ai/core';
import type { WebSearchHost } from '@business-ai/core';
import type {
  AccessPolicy,
  BitrixAttachmentReader,
  ChatChannel,
  Clock,
  DocumentParser,
  FileSource,
  BotFileRegistry,
  ImageReader,
  IntakeStore,
  MailboxDirectory,
  PortalLinks,
  Scheduler,
  TableExporter,
  TaskReader,
  WebSearch,
  WorkflowStateStore,
} from '@business-ai/core';
import type { Crm } from '../../kit/ports/crm.owned';
import type { KnowledgeSearch } from '../../kit/ports/knowledge-search.owned';
import type { PriceRelevanceChecker } from '../../kit/ports/price-relevance';
import type { IntakeVerifier } from '../../intake-verify';
import type { CandidateVerdictChecker } from '../../kit/ports/candidate-verdict';
import type { ContractOfferKindChecker } from '../../kit/ports/contract-offer-kind';
import type { SupplierReplyMatcher } from '../../kit/ports/supplier-reply-matcher';
import type {
  PriceRepository,
  PurchaseRequestRepository,
  SupplierRepository,
} from '../../kit/ports/repositories.owned';
import type { SupplierQuoteRepository } from '../../kit/ports/supplier-quote-repository';
import type {
  SitePagePicker,
  SupplierDigester,
  SupplierSiteChooser,
  WebAggregator,
  WebCandidateEnricher,
  WebHitClassifier,
  WebQueryPlanner,
} from '../../kit/ports/web-candidate-model';
import type { SupplierDigestScheme } from '../../kit/ports/supplier-digest-scheme';
import type { CardFitChecker } from '../../card-fit-check';
import type { ShortlistReasonWriter } from '../../shortlist-reason-model';

/** Идентификатор агента «Поиск поставщика (ИИ агент)». */
export const ORDER_CALC_AGENT_ID = 'order-calc';

/**
 * Тип отложенной задачи запуска агента. Совпадает с `AGENT_RUN_JOB` службы (app); значение
 * продублировано, потому что application не знает слой app. Совпадение проверяет тест.
 */
export const AGENT_RUN_TASK_NAME = 'agent.run';

/**
 * Зависимости инструментов агента «Поиск поставщика (ИИ агент)» (приходят в рантайм как
 * `toolDeps`).
 */
export interface OrderCalcDeps extends HandoffCapable,
    AgentCallCapable,
    WebSearchHost,
    WebPageReadHost,
    ConversationHistoryHost,
    DataScriptHost,
    CreateFileHost {
  requests: PurchaseRequestRepository;
  suppliers: SupplierRepository;
  /**
   * Модель доверия к отправителям писем (этап 233, `MAIL_SENDER_TRUST_ENABLED`). Не задана -
   * как раньше: подтверждает только проверка отправителя.
   */
  senderTrust?: MailSenderTrustSettings | undefined;
  prices: PriceRepository;
  /** База знаний: подсказки-документы к поиску поставщиков. */
  knowledge: KnowledgeSearch;
  /** Веб-поиск (в этой сборке всегда есть: заглушка «не настроено» либо адаптер). */
  web: WebSearch;
  scheduler: Scheduler;
  chat: ChatChannel;
  clock: Clock;
  /** Результаты поиска, предложенный и выбранный шорт-листы, тексты ответов. */
  state: WorkflowStateStore;
  /** Разобранные КП поставщиков (их читает и «Подготовка документов (ИИ агент)»). */
  quotes: SupplierQuoteRepository;
  /** Тред менеджера по закупу по умолчанию (для напоминаний, если в заявке не сохранён). */
  managerThreadId: string;
  /**
   * Ящики сотрудников (только чтение): ответы поставщиков читаются из ящика сотрудника,
   * отправившего запрос. Агент письма НЕ отправляет (ТЗ, разд. 5): текст запроса показывается
   * сотруднику, отправляет он сам. Нет порта - почта выключена (`EMPLOYEE_MAILBOX_ENABLED` не
   * задан): инструментов чтения ответов у агента нет, плановые разборы почты ничего не читают.
   */
  mailboxes?: MailboxDirectory | undefined;
  /**
   * Хранилище приёма файлов сотрудников. Письма агент не отправляет (текст запроса показывается
   * в чате), поэтому вложений к письмам поставщикам он не готовит.
   */
  intake?: IntakeStore | undefined;
  /**
   * Журнал служебных событий (только коды и числа, без текстов, адресов и имён). Без него
   * события не пишутся.
   */
  log?: ((event: string, fields?: Record<string, string | number | boolean>) => void) | undefined;
  /** Файл-таблица сводки по КП. Без неё sendQuoteSummary отвечает not_configured. */
  tableExporter?: TableExporter | undefined;
  /**
   * Дозаполнение показанного списка из интернета (patch-167): строки по `supplierId` для файла
   * карточек и досье. Нет порта - файл без дозаполнения, как раньше.
   */
  supplierListFill?: SupplierListFillPort | undefined;
  /** Предел ожидания дозаполнения перед файлом, мс; нет - `CARDS_FILL_WAIT_MS` (тесты - меньше). */
  supplierListFillWaitMs?: number | undefined;
  /**
   * Разбор вложений ответов (xlsx, xls, docx, doc, pptx, rtf, pdf). Без него - not_configured.
   * Им же читаются вложения задач и сделок при приёме заявки (`attachments`): отдельного
   * парсера для них нет.
   */
  parser?: DocumentParser | undefined;
  /**
   * Скачивание вложений задачи, сделки и чатов Bitrix24 для приёма заявки. Без него
   * содержимое файлов не читается, остаются только имена вложений.
   */
  attachments?: BitrixAttachmentReader | undefined;
  /**
   * Суммарный лимит текста вложений на заявку, символов (`B24_ATTACHMENT_MAX_CHARS`). Нет -
   * {@link DEFAULT_ATTACHMENT_CONTEXT_MAX_CHARS}.
   */
  attachmentMaxChars?: number | undefined;
  /**
   * Предел размера одного вложения у читателя `attachments`, байт (`B24_ATTACHMENT_MAX_BYTES`).
   * По нему растёт срок чтения вложений сверх 100 МиБ (п.11 от 08.12); нет - прежние 60 с.
   */
  attachmentMaxFileBytes?: number | undefined;
  /**
   * Распознавание изображений-вложений и сканов PDF. Нет порта - изображения помечаются
   * «распознавание изображений не настроено».
   */
  imageReader?: ImageReader | undefined;
  /**
   * Файлы и фото из личного чата с ботом (ссылки в памяти). Нет реестра - инструмент
   * readChatAttachments ничего не читает.
   */
  botFiles?: BotFileRegistry | undefined;
  /**
   * Диск с файлами поставщиков, только чтение (задача 206): инструмент findSupplierFiles ищет
   * по имени и пути, содержимое не читает. Нет источника - инструмент отвечает unavailable.
   */
  diskFiles?: FileSource | undefined;
  /** Как называется диск в ответе сотруднику («K:»); нет - «K:». */
  diskLabel?: string | undefined;
  /**
   * Отправка найденных файлов диска в чат по кнопке или просьбе (.79): идентификаторы файлам,
   * постоянные связи, проверка прав в момент нажатия. Нет - файлы остаются путём текстом.
   */
  diskFileLinks?: DiskFileSendDeps | undefined;
  /** Передача задач другим агентам; подключается только при включённом флаге. */
  handoff?: HandoffDeps | undefined;
  /** Синхронный вызов других агентов; подключается только при `AGENT_CALL_ENABLED`. */
  agentCall?: AgentCallDeps | undefined;
  /** CRM: заявка из сделки. Без неё приём из сделки отвечает not_configured. */
  crm?: Crm | undefined;
  /** Задачи портала: заявка из задачи. Без них - not_configured. */
  tasks?: TaskReader | undefined;
  /** Разбор ссылок портала. Без него любая ссылка отклоняется («пришлите текстом»). */
  links?: PortalLinks | undefined;
  /**
   * Карточки поставщиков (зависимости модуля `suppliers`). Без них инструменты модуля
   * отвечают not_configured; без опции фабрики `supplierCards` инструментов нет вовсе.
   */
  supplierCards?: SupplierCardsDeps | undefined;
  /**
   * Политика доступа для заведения карточек по ходу заявки (этап 234): черновик в общей базе
   * создаётся только руководителем отдела (`suppliers.confirm_card`). Нет политики - карточки
   * агент не заводит, а вопрос про создание не задаёт.
   */
  access?: AccessPolicy | undefined;
  /**
   * Обзор почты сотрудников (этап 222): зависимости инструмента ответа на предложение завести
   * карточки по письмам. Нет - инструмента у агента нет (флаг `SUPPLIER_MAIL_PROPOSALS_ENABLED`).
   */
  mailProposals?: SupplierMailProposalsDeps | undefined;
  /**
   * Оценка рейтинга поставщиков моделью (оценщик + кэш по хэшу фактов). Без неё рейтинг
   * считает запасное правило по карточке; в боевой сборке подключается флагом
   * `SUPPLIER_RATING_MODEL_ENABLED` (по умолчанию включён).
   */
  supplierRating?: SupplierRatingDeps | undefined;
  /**
   * Сравнение кандидатов шорт-листа моделью (срок, стоимость, рейтинг). Без него порядок даёт
   * правило кода; в боевой сборке подключается вместе с оценкой рейтинга
   * (`SUPPLIER_RATING_MODEL_ENABLED`).
   */
  shortlistCompare?: ShortlistCompareDeps | undefined;
  /**
   * Шорт-лист карточками-вложениями (`SHORTLIST_ATTACH_ENABLED`). Не задано - включено; `false` -
   * менеджер получает только текст.
   */
  shortlistAttachEnabled?: boolean | undefined;
  /**
   * Файл Excel с шорт-листом (`SHORTLIST_XLSX_ENABLED`). Не задано - включено; `false` - файла нет.
   * Без порта выгрузки (`tableExporter`) файл тоже не отправляется, в журнал идёт событие.
   */
  shortlistXlsxEnabled?: boolean | undefined;
  /**
   * Составитель веб-запросов (модель через шлюз псевдонимизации, ТЗ разд. 3). Без него
   * веб-запросом остаются названия позиций заявки; в боевой сборке подключается флагом
   * `WEB_SEARCH_MODEL_ENABLED`.
   */
  webQueryPlanner?: WebQueryPlanner | undefined;
  /**
   * Обогащение веб-кандидатов по странице (город, контакты, цена, срок). Без него кандидат -
   * заголовок и адрес страницы, как раньше.
   */
  webEnricher?: WebCandidateEnricher | undefined;
  /**
   * Выбор официального сайта и проверка названия карточек базы моделью (этап 125). Без него сайт
   * из выдачи выбирает правило по словам названия. В боевой сборке - `SUPPLIER_SITE_MODEL_ENABLED`.
   */
  supplierSiteChooser?: SupplierSiteChooser | undefined;
  /**
   * Выбор моделью 1-2 страниц сайта по ссылкам главной, когда на прочитанных нет контактов или
   * цен. Без него читаются только главная, контакты по обычным адресам и каталог по словам.
   * В боевой сборке - тем же флагом `SUPPLIER_SITE_MODEL_ENABLED`.
   */
  sitePagePicker?: SitePagePicker | undefined;
  /**
   * Классификатор хитов выдачи (один вызов модели на весь список: релевантность, тип и
   * название компании). Без него хиты склеиваются и фильтруются только кодом, названием
   * становится домен. В боевой сборке - флаг `WEB_HIT_CLASSIFY_ENABLED`.
   */
  webClassifier?: WebHitClassifier | undefined;
  /**
   * Сводка выдачи сильной моделью (.84, F22): сначала она, при отсутствии настройки или сбое -
   * прежний `webClassifier`.
   */
  webAggregator?: WebAggregator | undefined;
  /**
   * Проверка строк прайсов моделью: один вызов на сборку отвечает, какие найденные строки - тот
   * же товар, что в позиции заявки (этап 121). Без неё найденные строки принимаются как есть. В
   * боевой сборке - флаг `PRICE_RELEVANCE_ENABLED` (по умолчанию включён).
   */
  priceRelevance?: PriceRelevanceChecker | undefined;
  /** Сколько названий строк уходит модели за один вызов проверки (`PRICE_RELEVANCE_MAX_NAMES`). */
  priceRelevanceMaxNames?: number | undefined;
  /**
   * Повторная проверка отсеянных строк (patch-144, `PRICE_RELEVANCE_RECHECK_DROPPED`): строки
   * `wrong` идут модели ещё раз коротким вопросом, и строка остаётся (`analog`), если повтор не
   * подтвердил отсев. Не задано - повтора нет, поведение прежнее.
   */
  priceRelevanceRecheckDropped?: boolean | undefined;
  /**
   * Маршрут проверки строк (patch-144, `PRICE_RELEVANCE_DIRECT_ROUTE`): `main` - шлюз с
   * псевдонимизатором, `direct` - маршрут страниц сайтов без него. Только для журнала пачек.
   */
  priceRelevanceRoute?: 'main' | 'direct' | undefined;
  /**
   * Оценка кандидатов моделью «тот же / похожий / чужой» (.83, E1): единственный источник
   * вердикта. Включена тем же `PRICE_RELEVANCE_ENABLED`, маршрут и очистка ПДн те же. Не
   * задано - все кандидаты `unknown` (Q3).
   */
  candidateVerdict?: CandidateVerdictChecker | undefined;
  /**
   * Повтор полного подбора сильной моделью (.84, F1): тот же адаптер со своей настройкой
   * `candidate-verdict:recheck-model`. Нет записи настройки или порта - повтора нет.
   */
  candidateVerdictRecheck?: CandidateVerdictChecker | undefined;
  /**
   * Проверяющий вызов сильной модели после сохранения заявки (.85, F21): правки признаков по
   * словам сотрудника. Нет порта или записи настройки - заявка остаётся как есть.
   */
  intakeVerifier?: IntakeVerifier | undefined;
  /**
   * Проверка спорных карточек подбора моделью (`SUPPLIER_CARD_FIT_MODEL_ENABLED`): у записи
   * карточки есть назначение или материал, а в позиции их нет. Не задано - такие карточки
   * остаются, как прежде.
   */
  cardFit?: CardFitChecker | undefined;
  /**
   * «Почему в списке» словами модели с проверкой по полям строки
   * (`SHORTLIST_REASON_MODEL_ENABLED`). Не задано - строка, собранная кодом.
   */
  shortlistReason?: ShortlistReasonWriter | undefined;
  /**
   * Подбор контрактных предложений карточек по виду товара (patch-145,
   * `CONTRACT_OFFER_KIND_MATCH`, только прямой маршрут): предложение, не подошедшее по прежнему
   * правилу слов, решает модель. Не задано - только правило слов, поведение прежнее.
   */
  contractOfferKind?: ContractOfferKindChecker | undefined;
  /**
   * Адрес портала Битрикс24 (origin хоста `BITRIX24_WEBHOOK_URL`) для ссылок на компании в
   * шорт-листе (задача 201). Нет - метка «в Битрикс24» без ссылки.
   */
  bitrixPortalUrl?: string | undefined;
  /**
   * Сопоставление ответа поставщика с отправленными запросами по смыслу (метки заявки в письме
   * нет, решение владельца 08.12). Нужен, только когда заголовки ответа и адрес отправителя не
   * дали одной заявки. Нет порта - такой ответ сразу уходит сотруднику на разнесение.
   */
  replyMatcher?: SupplierReplyMatcher | undefined;
  /**
   * Бюджет обогащения веб-кандидатов (каждый запрос - платный поиск). Нет - значения по
   * умолчанию из `web-enrichment.ts`. В боевой сборке - `WEB_ENRICH_*`.
   */
  webEnrichBudget?: WebEnrichBudget | undefined;
  /**
   * Сводка о поставщике при пополнении базы (`SUPPLIER_DIGEST_ENABLED`): цитаты со страниц по
   * разделам. Нет - сводки нет.
   */
  supplierDigester?: SupplierDigester | undefined;
  /**
   * Отраслевые сайты как второй источник сводки (`WEB_INDUSTRY_SITES_ENABLED`). Нет - читается
   * только сайт самого поставщика, дополнительных платных поисков нет.
   */
  industrySites?: IndustrySitesSettings | undefined;
  /**
   * Новая схема чтения сайта для сводки (`SUPPLIER_DIGEST_SCHEME=v2`, patch-140): карта сайта,
   * выбор страниц, вырезка шаблонного текста, куски по разделам. Нет - текущая схема.
   */
  supplierDigestScheme?: SupplierDigestScheme | undefined;
  /**
   * Недостающие сведения показанных поставщиков с их сайтов и отраслевых сайтов
   * (`SHORTLIST_WEB_DETAILS_ENABLED`, п.9 и п.4). Нет - сайты для этого не читаются.
   */
  webDetails?: ShortlistWebDetails | undefined;
  /**
   * Запись найденных контактов в карточку без ответа сотрудника
   * (`SUPPLIER_CONTACTS_AUTOSAVE_ENABLED`). Нет - люди на страницах реестров не разбираются и
   * в карточку ничего не пишется.
   */
  contactAutosave?: ContactAutosave | undefined;
  /**
   * robots.txt реестров юрлиц (patch-143, решение 22): страница реестра из выдачи читается,
   * только если её путь разрешён. Нет - проверки нет (тесты и сборки без обогащения).
   */
  registryRobots?: RegistryRobotsCheck | undefined;
  /**
   * Обогащение карточек поставщиков базы через интернет (этап 121): бюджет на сборку и сутки
   * (`WEB_ENRICH_SUPPLIERS_*`). Нет - обогащения нет. Нужен также читатель страниц с `readUrl`.
   */
  supplierEnrich?: SupplierEnrichSettings | undefined;
  /**
   * Ответ на утреннее напоминание (`ORDER_REMINDER_REPLY_ENABLED`, этап 226): сводка запоминает
   * показанные заявки, агент получает справку и инструмент `answerOrderReminder`, сводка
   * пропускает отложенные заявки. Нет - всё прежнее. Пояс - тот же, что у сводки
   * (`BUSINESS_TIMEZONE`): отложенный день считается по нему.
   */
  reminderReply?: ReminderReplySettings | undefined;
  /**
   * Закрытый Telegram-канал как источник шорт-листа (этап 216, `TELEGRAM_CHANNEL_SOURCE_ENABLED`).
   * Нет поля - источника нет: записей `telegram` не создаётся, статусов источников и поведения
   * поиска это не меняет.
   */
  telegramChannel?: TelegramChannelDeps | undefined;
}

/** Настройки ответа на напоминание. */
interface ReminderReplySettings {
  timezone: string;
}

/** Проверка адреса реестра по его robots.txt; сбой проверки - `false`. */
export interface RegistryRobotsCheck {
  allows(url: string, signal?: AbortSignal): Promise<boolean>;
}

/**
 * Роли, которые берутся из реестров юрлиц (ЕГРЮЛ и запасные): директор и владельцы. Один
 * список для обогащения и записи контактов; ответственного за Прагматику назначает сотрудник.
 */
export const REGISTRY_PERSON_ROLES = [
  'director',
  'owner',
] as const satisfies readonly ContactRole[];
export type RegistryPersonRole = (typeof REGISTRY_PERSON_ROLES)[number];

/** Страницы, прочитанные обогащением одного поставщика; что из них взять, решает запись. */
export interface ContactAutosaveEvidence {
  supplierId: string;
  /** Страницы реестров, совпавшие с поставщиком (по ИНН или по названию). */
  registryPages: Array<{ url: string; html: string }>;
  /** Страницы сайта. Сайт поставщика это или нет, запись проверяет сама. */
  sitePages: Array<{ url: string; text: string }>;
}

/** Запись контактов в одном ходе, право сотрудника уже проверено. */
export interface ContactAutosaveSession {
  save(evidence: ContactAutosaveEvidence): Promise<void>;
  /**
   * Роли, которые запись взяла бы с этих страниц реестров (только роли, без имён). По ним
   * обогащение решает, читать ли следующую страницу реестра. Нет метода - роли неизвестны, и
   * читаются все страницы в пределе.
   */
  registryRoles?(
    card: SupplierCard,
    pages: ContactAutosaveEvidence['registryPages'],
  ): readonly ContactRole[];
}

export interface ContactAutosave {
  /** `null` - писать нельзя: ход начал не сотрудник, права нет или его не удалось проверить. */
  start(context: ToolContext): Promise<ContactAutosaveSession | null>;
}

/** Дополнение показанных строк шорт-листа; строки возвращаются в прежнем порядке. */
export interface ShortlistWebDetails {
  /** Отраслевые сайты списка: сайтом поставщика и кандидатом они не бывают. */
  readonly industryDomains: readonly string[];
  add(
    context: ToolContext,
    entries: readonly ShortlistEntry[],
    wanted: OfferingRequest,
  ): Promise<ShortlistEntry[]>;
}

/**
 * Отраслевые сайты из списка: они служат источником сведений, но сайтом поставщика и
 * кандидатом быть не могут. Все функции с этим списком выключены - список пуст.
 */
export function industryDomainsOf(
  deps: Pick<OrderCalcDeps, 'industrySites' | 'webDetails'>,
): readonly string[] {
  return deps.industrySites?.domains ?? deps.webDetails?.industryDomains ?? [];
}

/** Отраслевые сайты: список Прагматики и пределы расхода (их соблюдает код). */
export interface IndustrySitesSettings {
  /** Проверенные регистрируемые домены списка; пустой список - только выбор из выдачи. */
  domains: readonly string[];
  /** Платных поисков на одного поставщика. */
  searchesPerSupplier: number;
  /** Платных поисков на один вызов инструмента (на всех поставщиков вместе). */
  searchesPerCall: number;
  /** Страниц, читаемых на одного поставщика. */
  pagesPerSupplier: number;
}

/** Бюджет обогащения веб-кандидатов на одну заявку. */
export interface WebEnrichBudget {
  /** Скольких лучших кандидатов обогащать (по умолчанию - весь показ). */
  maxCandidates: number;
  /** Сколько платных поисков `site:` потратить на заявку. */
  maxQueries: number;
  /** Сколько кандидатов обогащается одновременно. */
  concurrency: number;
}

/** Лимит текста вложений на заявку по умолчанию (дефолт `B24_ATTACHMENT_MAX_CHARS`). */
export const DEFAULT_ATTACHMENT_CONTEXT_MAX_CHARS = 20_000;

/** Сколько результатов просим у каждого источника на одну позицию заявки. */
export const SOURCE_RESULT_LIMIT = 10;
/** Сколько документов базы знаний возвращаем агенту как подсказки. */
export const KNOWLEDGE_REFERENCE_LIMIT = 3;

/** Пространства имён состояния. */
export const SOURCE_NAMESPACE = 'order-calc:source';
export const PROPOSAL_NAMESPACE = 'order-calc:proposal';
export const SELECTION_NAMESPACE = 'order-calc:selection';
export const SENT_NAMESPACE = 'order-calc:sent';
/**
 * Устаревшее пространство прежней отправки черновиком (ключ - заявка, значение - id сотрудника).
 * Новых записей нет; константа нужна, чтобы ретенция убирала уже записанные.
 */
export const SUPPLIER_DRAFT_OWNER_NAMESPACE = 'order-calc:draft-owner';
/**
 * Полнота запроса по заявке (ключ - заявка): вид запроса, известные характеристики заказа и
 * отказ сотрудника дополнять. Читается перед поиском поставщиков.
 */
export const COMPLETENESS_NAMESPACE = 'order-calc:completeness';
/**
 * Счётчик повторных показов текста запроса по заявке (ключ - заявка): нужен, чтобы «покажи ещё
 * раз» получал новый ключ идемпотентности и новые ключи сообщений. Только число, без текстов.
 */
export const REQUEST_TEXT_RESHOW_NAMESPACE = 'order-calc:request-text-reshow';
/**
 * Индекс открытых выборов (ключ - заявка, значение - копия выбора): выбор попадает сюда при
 * записи и снимается, когда запрос ушёл всем выбранным поставщикам либо вышло окно ответов.
 * Обход идёт по этому небольшому пространству, а не по всем выборам с хэш-ключами.
 */
export const OPEN_SELECTION_NAMESPACE = 'order-calc:selection-open';
/** Отметка «выборы, сделанные до появления индекса, однократно внесены в него». */
export const OPEN_SELECTION_BACKFILL_NAMESPACE = 'order-calc:selection-open-backfill';
/** Отметка однократного внесения в индекс писем без привязки и ожидающих писем. */
export const MAIL_INDEX_BACKFILL_NAMESPACE = 'order-calc:mail-index-backfill';
/** Вопросы менеджеру (ключ - тред, внутри по заявкам) и подтверждённый им набор (ключ - заявка). */
export const CHOICE_ASK_NAMESPACE = 'order-calc:choice-ask';
export const CHOICE_CONFIRM_NAMESPACE = 'order-calc:choice-confirm';
/** Предложение создать карточку названного поставщика, которого нет в базе (этап 163): тред. */
export const SUPPLIER_CARD_OFFER_NAMESPACE = 'order-calc:card-offer';

/**
 * Пространства имён чтения ответов: тексты и вложения по заявке; курсор почты ОДИН на весь
 * сценарий (не по заявке: иначе каждая новая заявка читала бы ящик с начала).
 */
export const REPLIES_NAMESPACE_PREFIX = 'order-calc:reply:';
/**
 * Вложения ответов лежат отдельно от записей ответов (R5-CORE-7): base64-тело до 5 МБ не
 * должно читаться и разбираться при каждом `list` ответов. Записи, сохранённые раньше в
 * `REPLIES_NAMESPACE_PREFIX`, читаются как запасной путь.
 */
export const REPLY_FILES_NAMESPACE_PREFIX = 'order-calc:reply-file:';
export const INBOX_CURSOR_NAMESPACE = 'order-calc:inbox-cursor';
/**
 * Замена КП поставщика новым ответом: предложения менеджеру (ключ - отпечаток предложения) и
 * его решения (ключ - заявка и поставщик).
 */
export const QUOTE_REPLACE_OFFER_NAMESPACE = 'order-calc:quote-replace-offer';
export const QUOTE_REPLACE_NAMESPACE = 'order-calc:quote-replace';
/** Сколько часов действует предложение замены и решение менеджера по нему. */
export const QUOTE_REPLACE_TTL_HOURS = 24;
/**
 * Ответ поставщика вне почты (телефон, мессенджер), показанный сотруднику и ждущий его «да»
 * (ключ - заявка и поставщик). Только текст, который сотрудник сам продиктовал.
 */
export const REPLY_PENDING_NAMESPACE = 'order-calc:reply-pending';
/** Сколько часов действует показанный ответ поставщика, ждущий подтверждения сотрудника. */
export const REPLY_PENDING_TTL_HOURS = 24;
/**
 * Заказ закрыт сотрудником (ключ - заявка): утренняя сводка его больше не показывает. Запись
 * открытого заказа не требуется: нет записи - заказ открыт, пока по поставщикам нет КП/отказа.
 */
export const ORDER_CLOSED_NAMESPACE = 'order-calc:order-closed';
/** Показанное сотруднику закрытие заказа, ждущее его «да» (ключ - заявка). */
export const ORDER_CLOSE_PENDING_NAMESPACE = 'order-calc:order-close-pending';
/**
 * Что показала утренняя сводка в треде сотрудника (ключ - тред): время, текст и заявки. Нужно,
 * чтобы ответ на напоминание («да, ответили») можно было связать с заявками из сводки.
 */
export const ORDER_DIGEST_SHOWN_NAMESPACE = 'order-calc:digest-shown';
/**
 * Заявка отложена до даты (ключ - заявка): сводка её пропускает, пока локальная дата меньше
 * `untilDate`. Закрытие заказа (`ORDER_CLOSED_NAMESPACE`) отдельное и окончательное.
 */
export const ORDER_REMINDER_SNOOZE_NAMESPACE = 'order-calc:reminder-snooze';
/** Письма без однозначной привязки к заявке: ждут разнесения менеджером. */
export const UNASSIGNED_MAIL_NAMESPACE = 'order-calc:unassigned-mail';
/** Вложения писем на разнесении отдельно от самих писем (читаются как запасной путь из старого). */
export const UNASSIGNED_FILES_NAMESPACE = 'order-calc:unassigned-file';
/** Сколько дней после отправки запроса письмо поставщика считается возможным ответом. */
export const REPLY_WINDOW_DAYS = 60;
/** Сколько записей состояния читаем за запрос и предел запросов при обходе пространства. */
export const STATE_SCAN_PAGE = 200;
export const STATE_SCAN_MAX_PAGES = 50;
/** Письма за один запрос к почте и предел страниц за один вызов readSupplierReplies. */
export const INBOX_PAGE_SIZE = 50;
export const INBOX_MAX_PAGES = 20;
/**
 * Вложение крупнее не сохраняется (в ответе - пометка); текст ответа обрезается до лимита.
 * 20 МиБ (этап 231, было 5 МБ): как предел вложений заявки из Bitrix24
 * (`B24_ATTACHMENT_MAX_BYTES`), чтобы КП поставщика читалось тем же размером, каким бы путём ни
 * пришло. Выше не поднято: ответ хранится в состоянии вместе с base64 и целиком читается при
 * каждом просмотре.
 */
export const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;
export const MAX_REPLY_TEXT_CHARS = 8_000;
export const MAX_ATTACHMENT_TEXT_CHARS = 12_000;
/** Сколько замечаний выводим в сообщении менеджеру; остальные сводятся в одну строку. */
export const SUMMARY_MAX_FLAGS = 15;
/** Формат файла сводки по КП. */
export const SUMMARY_FILE_FORMAT = 'xlsx';

/** Префикс id поставщиков, найденных вне базы (веб); дальше отпечаток названия. */
export const EXTERNAL_SUPPLIER_PREFIX = 'ext-';
/** Префикс id кнопки выбора поставщика в сообщении менеджеру. */
export const PICK_BUTTON_PREFIX = 'pick:';
/** Префикс id кнопки «Готово»: выбор поставщиков завершён. */
export const PICK_DONE_BUTTON_PREFIX = 'pickdone:';

/** Тред отдельного запуска агента с напоминанием по заявке. */
export function reminderThreadId(requestId: string): string {
  return `${ORDER_CALC_AGENT_ID}-reminder:${requestId}`;
}

/**
 * Порт дозаполнения списка (patch-167): по строкам показанного списка заявки - строки «сведение:
 * значение - из интернета, не проверено (адрес, дата)» по `supplierId`. Реализация - в сборке.
 */
export interface SupplierListFillPort {
  linesFor(
    context: ToolContext,
    requestId: string,
    entries: readonly ShortlistEntry[],
  ): Promise<ReadonlyMap<string, readonly string[]>>;
  /**
   * Сводка записи найденного в карточки (patch-172) по тому же итогу, что `linesFor`: «у N из M
   * записано, у K нет - причины в файле». Записи не было (выключено) - undefined.
   */
  summaryFor?(
    context: ToolContext,
    requestId: string,
    entries: readonly ShortlistEntry[],
  ): Promise<string | undefined>;
}
