import { realpath } from 'node:fs/promises';
import { join } from 'node:path';
import {
  FileShareGuard,
  createBitrix24PortalClient,
  HttpPseudonymizer,
  LocalFileSource,
  StaffEmployeeIdentity,
  HttpTemplateWorkbook,
  turnScope,
  YandexWebSearch,
} from '@business-ai/adapters';
import {
  DomainError,
  WebSearchLimiter,
  createDurableSteps,
  isValidBotId,
  parseBindingThread,
  type AgentDeclaration,
  type FileChange,
  type FileEntry,
  type FileSource,
  type ProjectAgents,
  type ProjectContext,
} from '@business-ai/core';
import { ORDER_CALC_AGENT_ID } from '../agents/order-calc';
import { createOrderCalcAgent } from '../agents/order-calc/declaration';
import type { OrderCalcDeps } from '../agents/order-calc';
import { createDocumentsAgent } from '../agents/documents/declaration';
import { parseContractRegistryPath } from '../agents/documents/contract-registry';
import { guardOutgoingFiles } from '../outgoing-guard';
import { WEB_SEARCH_CORE_LIMIT, WideWebSearch, searchGroupsOf } from '../wide-web-search';
import {
  closeFilesForSupplierSearch,
  closeKnowledgeForSupplierSearch,
} from '../supplier-search-closed';
import { BitrixMaterialsDisk } from '../portfolio-disk';
import {
  REPLY_FINAL_ONLY_PROMPT_RULE,
  REPLY_LANGUAGE_PROMPT_RULE,
  guardReplyLanguage,
} from '../reply-language';
import { DOCUMENTS_AGENT_ID, type DocumentsDeps } from '../agents/documents/deps';
import { ownRequisitesFromRepository } from '../agents/documents/own-requisites';
import { PRICES_AGENT_ID, type PricesDeps } from '../agents/prices/deps';
import { createPricesAgent } from '../agents/prices/declaration';
import { createSiteExportAgent } from '../agents/site-export/declaration';
import { PLACEHOLDER_EXPORT_TEMPLATE } from '../agents/site-export/default-template';
import { SITE_EXPORT_AGENT_ID, type SiteExportDeps } from '../agents/site-export/deps';
import { createSupplierCardService } from '../agents/suppliers/card-approval';
import type { SupplierCardsDeps } from '../agents/suppliers/deps';
import type { SupplierCardsAgentOptions } from '../agents/suppliers/tools';
import type {
  InfoMailSource,
  SupplierMailProposalsDeps,
} from '../agents/suppliers/mail-proposal-store';
import { createInfoMailReader } from '../info-mail-reader';
import { buildBackgroundCommands, buildCrmRunner } from '../background-wiring';
import { HttpSignatoryInflector } from '../adapters/http-signatory-inflector';
import { dealRequestsOf } from '../adapters/deal-request-ports';
import { diskFileLinkStoreOf } from '../adapters/disk-file-link-store';
import { BitrixEmployeeStatus } from '../adapters/employee-status-bitrix';
import { DEFAULT_DISK_LABEL } from '../agents/order-calc/find-supplier-files';
import type { DiskFileSendDeps } from '../disk-file-send';
import { assertDiskFileButtonsSupported } from '../disk-file-tool';
import { contractorsOf } from '../adapters/contractor-ports';
import { crmSupplierPortsOf } from '../adapters/crm-supplier-ports';
import { newSupplierCardsOf } from '../adapters/supplier-new-cards';
import { bitrixPortalOrigin } from '../agents/shared/bitrix-link';
import { PlatformBackedCrm } from '../adapters/platform-crm';
import { XlsxFormWorkbook } from '../adapters/xlsx-form-workbook';
import { createSitePhotoFetcher } from '../site-photo';
import { projectWebPageReader } from '../adapters/decoding-web-page-reader';
import { projectTableExporter } from '../adapters/styled-table-exporter';
import { assertCrossChecks, type PragmatikaConfig } from '../config';
import { restoreLegacyTools } from '../legacy-tools';
import { HttpContractAmender } from '../kit/adapters/http/http-contract-amender';
import { HttpPriceFileEditor } from '../kit/adapters/http/http-price-file-editor';
import {
  HttpDocxLayoutClient,
  docxPagesEventOf,
  type DocxLayoutClient,
} from '../docx-pages-client';
import { installAnswerLimits } from './answer-limits';
import { installModelFormatRetry } from './model-format-retry';
import { installToolChoice } from './model-tool-choice';
import { installModelCancelQuiet } from './model-cancel-quiet';
import { setModelStreamDiagLog } from './model-stream-diag';
import { configureModelFailureSalvage, withWorkbookNotes } from './model-failure-salvage';
import { createBookRows, createBudgetFinal, createFailureSalvage } from './site-failure-salvage';
import { SITE_EXTRA_COLUMNS_PROMPT, withSiteBudgetTools } from './site-budget-guard';
import { installModelUsageAccounting } from './model-usage';
import { applyChatDraftStreaming } from './chat-draft-streaming';
import { applyChatReplyRedelivery } from './chat-reply-redelivery';
import { applyPathItalicGuard } from '../reply-path-italic';
import { configureModelBusyRetry, installModelBusyRetry } from './model-busy-retry';
import { HttpDocumentFormsClient } from '../document-forms-client';
import { configureEmptyReplyGuard } from './empty-reply-guard';
import { configureSuspendedRelease } from './suspended-thread-release';
import { installVoiceIncoming } from './voice-incoming';
import { createSheetModeChooser } from '../price-sheet-mode';
import { withPriceRecap } from '../price-turn-recap';
import { watchChatFailures } from '../chat-failure-watch';
import { configureFillReportGuard } from './fill-report-guard';
import { withPriceCopyTools } from './price-copy-tools';
import { RepeatCallGuard } from './repeat-call-guard';
import { configureInterruptedTurn } from './interrupted-turn-wrap';
import { configureFinalNumbersGuard } from './final-numbers-guard';
import { configureToolSummaryGuard, withToolCallNotes } from './tool-summary-guard';
import {
  ACTIVE_REQUEST_NAMESPACE,
  activeRequestId,
  markTurnInterrupted,
} from '../agents/order-calc/active-request';
import { discoveryCallRequired } from '../supplier-discovery-intent';
import { REFINE_FAMILY_ID, directRefinePlan, refineRebuildRequired } from './refine-rebuild';
import { configureDirectToolCall } from './direct-tool-call';
import { directDiscoveryPlan } from './direct-discovery-plan';
import { directFormPlan, withFormArgsMemory } from './direct-form-plan';
import { directLetterPlan } from './direct-letter-plan';
import { directCardsPlan } from './direct-cards-plan';
import { withSupplierContactsTool } from '../supplier-contacts-show';
import { withSupplierDiskMaterials } from '../supplier-disk-materials';
import { withSupplierDossierTool } from '../supplier-dossier';
import { directDossierPlan } from './direct-dossier-plan';
import { directLookupPlan } from './direct-lookup-plan';
import { withShortlistLookupTool } from '../shortlist-supplier-lookup';
import { clearReshow, withShortlistReshow } from '../shortlist-reshow';
import { withWholeFileReading } from '../whole-file-reading';
import { rememberToolNames } from '../tool-name-scrub';
import { directShortlistPlan, type ShortlistSource } from './direct-shortlist-plan';
import {
  directShortlistBasePlan,
  updatedAtOf,
  type ShortlistBaseSource,
} from './direct-shortlist-base-plan';
import { withBaseSearchMemory } from '../shortlist-base';
import { loadProposal } from '../agents/order-calc/state';
import { directConfirmPlan, withThreadCardConfirm } from './direct-confirm-plan';
import { HttpMinpromtorgClient } from '../minpromtorg-client';
import { HttpXlsConverter } from '../xls-convert-client';
import { withMinpromtorgTools } from '../minpromtorg-tools';
import { PRICE_SHEET_PROMPT } from '../price-sheet-tool';
import { configureTurnRuntimeWrap, installSiteFilesWrap } from './turn-runtime-wrap';
import { configureSiteFilesFirst, observeSiteIncoming } from '../site-files-first';
import { configureSiteFalseDone } from './site-false-done-guard';
import { configureSystemBlockPii } from './system-block-pii';
import { hasOpenSiteTask, sendSignature } from '../site-open-task';
import { CONTACT_VALUES_PROMPT } from '../contact-values-prompt';
import { IMAGE_CAPABILITY_PROMPT } from './image-capability-prompt';
import { REPLY_LAYOUT_PROMPT } from './reply-layout-prompt';
import { IMAGE_WARNINGS_PROMPT } from '../image-warnings-prompt';
import { ORDINAL_CONFIRM_PROMPT } from '../ordinal-confirm-prompt';
import { PDF_PRICE_FALLBACK_PROMPT } from '../pdf-price-fallback-prompt';
import { PRICE_FILE_ONCE_PROMPT } from '../price-edit-prompt';
import { PRICES_SCAN_FLOW_PROMPT, withScanFlowTools } from '../scan-price-flow';
import { turnFileChat } from '../turn-file-buffer';
import { HttpPriceSpotReader, type PriceSpotReader } from '../price-spots-client';
import { DOCX_PAGES_PROMPT } from '../docx-pages-prompt';
import {
  ModelSupplierMailClassifier,
} from '../kit/adapters/litellm/supplier-mail-model-classifier';
import { callThreadIdsOf } from '../kit/adapters/litellm/call-thread';
import {
  DEFAULT_PRICE_STALE_EXCLUDE_PATTERN as DEFAULT_STALE_EXCLUDE,
} from '../kit/domain/price-stale-scope';
import { pragmatikaPortsOf } from '../ports';
import { createContactAutosave } from '../supplier-contact-autosave';
import { EgrulClient } from '../egrul-client';
import { createRegistryRobots } from '../registry-robots';
import type { AutoEnrichDeps } from '../supplier-auto-enrich';
import {
  AUTO_ENRICH_NIGHT_LIMITS,
  SwitchableRequestBudget,
} from '../supplier-auto-enrich-store';
import {
  setPragmatikaRuntime,
  type PortfolioRuntime,
  type MailProposalsRuntime,
  type SupplierCardsRuntime,
} from '../runtime';
import { wireChatAttachments } from './chat-attachments';
import { cropByCaptionsOf } from './catalog-photo-cropper';
import { buildDocumentParsers, catalogImageReaderOf } from './document-parsers';
import { HttpPdfLayoutClient } from './pdf-layout-client';
import { attachModelAdapters } from './model-adapters';
import { supplierTemplateLoader } from './supplier-template-loader';
import { blankWorkbookReads } from '../template-blank';

/** Контекст сборки Прагматики (типизирован предметными переменными проекта). */
type Context = ProjectContext<PragmatikaConfig>;

/** Миллисекунд в минуте: окно лимита поиска на сотрудника задаётся в минутах. */
const MS_PER_MINUTE = 60_000;
/*
 * Пределы чтения страниц (решение владельца 14.12: x10 от платформенных 12 и 60). Это защита
 * от цикла, а не бюджет.
 */
/** Страниц по точному адресу за ход и за окно лимитера. */
const URL_READS_PER_TURN = 120;
const URL_READS_PER_WINDOW = 600;
/** Чтений сайтов за ход без раздела `webFetch` (с ним - `WEB_FETCH_MAX_PER_TURN`) и за окно. */
const SITE_READS_PER_TURN = 600;
const SITE_READS_PER_WINDOW = 600;

/** Источники файлов: прайсы/диск К и шаблоны, под одним сторожем шары. */
interface ProjectFiles {
  prices: FileSource;
  templates: FileSource;
  /** Только папка `CONTRACT_REGISTRY_PATH`; не задана - нет. */
  registry?: FileSource;
}

/**
 * Одна подпапка корня как источник файлов: обходится только она, а не весь диск (холодный обход
 * шары не укладывается в таймаут поиска реестра). Пути записей - от корня, с префиксом папки.
 * Папка, которая через симлинк ведёт не туда, отклоняется; `..` внутри пути отклоняет сам
 * `LocalFileSource`.
 */
export class RegistryFolderSource implements FileSource {
  private readonly inner: LocalFileSource;

  constructor(
    private readonly root: string,
    private readonly dir: string,
    options: Omit<ConstructorParameters<typeof LocalFileSource>[0], 'root'>,
  ) {
    this.inner = new LocalFileSource({ ...options, root: join(root, dir) });
  }

  async list(): Promise<FileEntry[]> {
    await this.assertInside();
    return (await this.inner.list()).map((entry) => this.outer(entry));
  }

  async stat(path: string): Promise<FileEntry | null> {
    const rest = this.relative(path);
    await this.assertInside();
    const entry = await this.inner.stat(rest);
    return entry === null ? null : this.outer(entry);
  }

  async read(path: string): Promise<Uint8Array> {
    const rest = this.relative(path);
    await this.assertInside();
    return this.inner.read(rest);
  }

  async changesSince(known: FileEntry[]): Promise<FileChange[]> {
    await this.assertInside();
    const inner = known.map((entry) => ({ ...entry, path: this.relative(entry.path) }));
    const changes = await this.inner.changesSince(inner);
    return changes.map((change) => ({ ...change, entry: this.outer(change.entry) }));
  }

  private outer(entry: FileEntry): FileEntry {
    return { ...entry, path: `${this.dir}/${entry.path}` };
  }

  private relative(path: string): string {
    const prefix = `${this.dir}/`;
    if (!path.startsWith(prefix)) {
      throw new DomainError('access_denied', 'Путь вне папки реестров.');
    }
    return path.slice(prefix.length);
  }

  /** Настоящий путь папки совпадает с заданным под корнем. Нет папки - ошибка ENOENT. */
  private async assertInside(): Promise<void> {
    const expected = join(await realpath(this.root), this.dir);
    if ((await realpath(join(this.root, this.dir))) !== expected) {
      throw new DomainError('access_denied', 'Папка реестров ведёт через симлинк.');
    }
  }
}

/** Файлы Прагматики: два корня, лимит параллелизма и выключатель шары общие (как раньше). */
function buildFiles(ctx: Context): ProjectFiles {
  const guard = new FileShareGuard();
  const common = { stableSeconds: ctx.config.files.stableSeconds, guard };
  const roots = {
    files: ctx.project.PRICES_FILES_ROOT,
    templates: ctx.project.TEMPLATES_FILES_ROOT,
  };
  const folder = parseContractRegistryPath(ctx.project.CONTRACT_REGISTRY_PATH);
  return {
    prices: new LocalFileSource({ root: roots.files, ...common }),
    templates: new LocalFileSource({ root: roots.templates, ...common }),
    ...(folder === undefined
      ? {}
      : { registry: new RegistryFolderSource(roots[folder.root], folder.dir, common) }),
  };
}

/** Бот агента для адресата подтверждений: единственный бот агента в `CHAT_BOTS`. */
/**
 * Предел одного вложения для срока чтения: больший из общего (`B24_ATTACHMENT_MAX_BYTES`) и
 * предела таблиц (`B24_ATTACHMENT_MAX_TABLE_BYTES`, платформа 1.3.3), если он задан. Общего нет -
 * читателя вложений нет, предела тоже.
 *
 * @param general Общий предел вложения у читателя, байт.
 * @param table Предел таблиц через спул, байт.
 */
export function attachmentReadLimit(
  general: number | undefined,
  table: number | undefined,
): number | undefined {
  if (general === undefined) return undefined;
  return table === undefined ? general : Math.max(general, table);
}

function botOf(ctx: Context, agentId: string): string | undefined {
  const bots = Object.entries(ctx.config.service.chatBots ?? {}).filter(([, id]) => id === agentId);
  const [only] = bots;
  return bots.length === 1 && only !== undefined ? only[0] : undefined;
}

/** Тред оператора: прежний `MANAGER_THREAD_ID`, иначе `OWNER_THREAD_ID` платформы. */
export function managerThreadOf(ctx: Context): string {
  return ctx.project.MANAGER_THREAD_ID ?? ctx.config.agents.ownerThreadId;
}

/**
 * Собрать зависимости и декларации четырёх агентов Прагматики из контекста сборки. Условия
 * подключения инструментов (флаги и порты) те же, что были в `composeProduction` до манифеста.
 */
export function assemblePragmatikaAgents(ctx: Context): ProjectAgents {
  const { config, project, services, ports: external } = ctx;
  assertCrossChecks(project, {
    employeeMailboxEnabled: config.agents.employeeMailboxEnabled,
    bitrix24Configured: config.bitrix24 !== undefined,
  });
  // .79: кнопки файлов без патча платформы не показываются; лучше остановить старт.
  assertDiskFileButtonsSupported(project.DISK_FILE_BUTTONS_ENABLED === 'true');
  // prices/2508: имя в сводке прошлых сессий, заметках или блоках состояния давало отказ ПДн на
  // каждом ходу (шлюз системные сообщения не перемаскирует). Блоки проверяются сервисом шлюза.
  // Ставится первой: остальные обёртки рантайма внешние, и их блоки тоже проходят проверку.
  configureSystemBlockPii({
    pseudonymizer: new HttpPseudonymizer({
      baseUrl: ctx.config.pseudonymizer.baseUrl,
      timeoutMs: ctx.config.pseudonymizer.timeoutMs,
      apiToken: ctx.config.pseudonymizer.apiToken,
      telemetry: services.telemetry,
    }),
    log: services.log,
  });
  // Пустой итог хода сотрудника не уходит «Готово.»: сообщение об ошибке и событие в журнал
  // (этап 9t). Обёртки рантайма ставятся здесь: до его создания сборка доходит именно через эту
  // функцию, а флаг читается при каждом вызове (false - прежнее поведение платформы).
  installAnswerLimits();
  // Учёт расхода модели за OpenRouter (10.12.2026): входные токены потока и стоимость обычных
  // ответов поправляются в сети клиента модели, до разбора платформой (см. model-usage.ts).
  installModelUsageAccounting(config.modelPrices);
  // Занятый шлюз модели (429) пережидается по подсказке сервера (patch-186, model-busy-retry.ts).
  installModelBusyRetry();
  configureModelBusyRetry({ log: services.log });
  // Ответ без потокового черновика (patch-147): `services.chat` - тот же объект, что канал насоса
  // чата; снимаем у него `updateMessage` до обёрток каналов инструментов ниже. Выключает только
  // явное `false`: без значения черновик как прежде.
  const draftStreaming = project.CHAT_DRAFT_STREAMING !== 'false';
  applyChatDraftStreaming(services.chat, draftStreaming, services.log);
  // Ответ, не принятый порталом с трёх попыток насоса, досылается позже (patch-186).
  applyChatReplyRedelivery(services.chat, services.log);
  // Жалоба 5 (18.12): пути с `_` не должны становиться курсивом `[i]` платформы.
  applyPathItalicGuard(services.chat);
  // Пакет 230: «Новый диалог» в чате другого бота справку прайсов не трогает.
  const pricesBot = botOf(ctx, PRICES_AGENT_ID);
  configureSuspendedRelease({
    log: services.log,
    otherBot: (threadId) =>
      pricesBot !== undefined && (parseBindingThread(threadId)?.botId ?? pricesBot) !== pricesBot,
  });
  installVoiceIncoming();
  // patch-199: сообщение сотрудника с отказом - событие журнала; повтор подряд - сообщение
  // оператору в тред владельца.
  watchChatFailures(services.audit, {
    log: services.log,
    alertOperator: (text, key) =>
      services.chat.reply(config.agents.ownerThreadId, { text }, key),
  });
  configureEmptyReplyGuard({
    enabled: project.EMPTY_REPLY_GUARD_ENABLED === 'true',
    log: services.log,
  });
  // Один файл правки прайса за ход и разделение текста шагов (этап 9u): обёртки рантайма ставятся
  // здесь по той же причине, что и защита выше; флаги читаются при каждом вызове.
  configureTurnRuntimeWrap({
    enabled: project.PRICE_FILE_ONCE_PER_TURN_ENABLED === 'true',
    stepTextEnabled: project.STEP_TEXT_SEPARATE_ENABLED === 'true',
    // Без черновика насос зовёт `run`: текст шагов прайсов отделяется и там (patch-147).
    stepTextOnRun: !draftStreaming,
    // patch-147: рассуждения модели на латинице вырезаются из итога у всех агентов.
    foreignGuard: project.REPLY_REASONING_GUARD_ENABLED === 'true',
    // patch-147: текст шагов отделяется у всех агентов и на всех путях (run, resume тоже).
    allAgents: project.STEP_TEXT_ALL_AGENTS_ENABLED === 'true',
    pricesAgentId: PRICES_AGENT_ID,
    log: services.log,
    // .84l: узкий режим правки xlsx; выключен - spec агента прежний.
    sheetMode: project.PRICE_SHEET_MODE_ENABLED === 'true' &&
      project.PRICE_EDIT_FIRST_ENABLED === 'true'
      ? createSheetModeChooser({
        state: services.state, clock: services.clock, log: services.log,
        intake: services.intake,
      })
      : undefined,
  });
  // Список «заполнено / осталось» (п.11): в конце хода код проверяет, что он дошёл.
  configureFillReportGuard({
    enabled: project.DOCUMENTS_FILL_REPORT_ENABLED === 'true',
    mode: project.DOCUMENTS_FILL_REPORT_MODE,
    log: services.log,
  });
  // Архив файлов, присланных сотрудниками ботам (этап 9s): перехват файловых событий канала.
  const chatAttachments = wireChatAttachments(ctx);
  const own = pragmatikaPortsOf(external.extra);
  const files = buildFiles(ctx);
  const { clock, state } = services;
  // Файлы и тексты, которые инструменты агентов отправляют сотруднику, проходят проверку: файл с
  // неподставленными служебными знаками не уходит (fail closed), в ответах нет слов «токен»,
  // «метка», «условное обозначение» (этап 8y).
  const chat = guardedChat(services.chat, services.log);
  const managerThreadId = managerThreadOf(ctx);
  const secret = config.pseudonymizer.apiToken;
  if (secret === undefined) throw new Error('Не задан PSEUDONYMIZER_API_TOKEN');
  // Чтения страниц: пределы проекта вместо платформенных (решение владельца 14.12, x3).
  // Окно сотрудника - 10 минут (умолчание лимитера платформы).
  const webFetchLimiter = new WebSearchLimiter({
    clock,
    maxPerTurn: config.webFetch?.maxPerTurn ?? SITE_READS_PER_TURN,
    userMaxPerWindow: SITE_READS_PER_WINDOW,
  });
  const webUrlReadLimiter = new WebSearchLimiter({
    clock,
    maxPerTurn: URL_READS_PER_TURN,
    userMaxPerWindow: URL_READS_PER_WINDOW,
  });
  // Поиск общий на процесс; лимит за ход берётся из WEB_SEARCH_MAX_PER_TURN.
  const webSearchLimiter = new WebSearchLimiter({
    clock,
    maxPerTurn: project.WEB_SEARCH_MAX_PER_TURN,
    // Своё окно проекта: у `WEB_SEARCH_USER_MAX_PER_WINDOW` платформы потолок схемы 1000.
    userMaxPerWindow: project.WEB_SEARCH_PROJECT_USER_MAX_PER_WINDOW,
    userWindowMs: config.agents.webSearchUserWindowMinutes * MS_PER_MINUTE,
  });
  // Прайсы-картинки и сканы читает зрение (режим table), дальше обычный разбор таблиц. Агенту
  // «Документы» скан нужен текстом целиком (реквизиты счёта), поэтому у него свой разборщик.
  const { table: parser, text: documentsParser } = buildDocumentParsers(
    services.parser,
    services.imageReader,
    {
      scanFlow: ctx.project.PRICES_SCAN_FLOW_ENABLED === 'true',
      textFirstWarnings: ctx.config.vision.textFirst,
    },
  );
  // Все xlsx агентов - в общем виде проекта (patch-142): шапка, перенос, ширины, форматы чисел и
  // дат. Порт платформы оформления не знает; csv по-прежнему собирает платформа.
  const shared = {
    tableExporter: projectTableExporter(services.tableExporter),
    intake: services.intake,
  };
  const docxLayout = docxLayoutOf(ctx);
  const priceSpots = priceSpotsOf(ctx);
  const prices: PricesDeps = {
    files: files.prices,
    fileRefSecret: secret,
    parser,
    // Общий разбор прайса не привязан к ходу, который начал его первым.
    turnScope,
    prices: own.prices,
    staging: own.staging,
    suppliers: own.suppliers,
    // Файлы агента прайсов в ходе сотрудника копятся и уходят одним разом в конце хода (этап 9u);
    // проверка исходящих файлов стоит снаружи: отказ виден инструменту сразу, а не при отправке.
    chat: guardedChat(turnFileChat(services.chat), services.log),
    clock,
    managerThreadId,
    state,
    ...(project.PRICE_RESPONSIBLE_THREAD_ID === undefined
      ? {}
      : { responsibleThreadId: project.PRICE_RESPONSIBLE_THREAD_ID }),
    // Правка цен в копии исходного прайса; результат большого файла пишется на диск (спул).
    priceFileEditor: new HttpPriceFileEditor({
      spool: services.fileSpool,
      ...(services.documentsResultVolume === undefined
        ? {}
        : { resultVolume: services.documentsResultVolume }),
      baseUrl: config.documents.baseUrl,
      timeoutMs: config.documents.renderTimeoutMs,
      telemetry: services.telemetry,
    }),
    // Номера страниц docx (этап 9p); без флага раскладки нет, страница «не определена».
    ...(docxLayout === undefined ? {} : { docxLayout }),
    // Числа вне таблиц слайдов pptx (этап 9q); без флага карты нет, правка идёт по таблицам.
    ...(priceSpots === undefined ? {} : { priceSpots }),
    ...shared,
  };
  const documents = buildDocumentsDeps(ctx, own, files, shared);
  if (docxLayout !== undefined) {
    // Читатель вложений «Документов» берёт раскладку из тех же зависимостей (`PagedReaderHost`).
    (documents as DocumentsDeps & { docxLayout?: DocxLayoutClient }).docxLayout = docxLayout;
  }
  // Прямой читатель сайтов платформы - со своим транспортом, распаковывающим gzip/deflate/br
  // (patch-142, п.4б): те же таймаут и предел байт, защита адреса платформенная.
  const webPageReader = projectWebPageReader(services.webPageReader, config.webPageFetch);
  const bitrixPortalUrl = bitrixPortalOrigin(config.bitrix24?.webhookUrl);
  const orderCalc: OrderCalcDeps = {
    requests: own.requests,
    suppliers: own.suppliers,
    prices: own.prices,
    // D10: договоры, реестры, отчётность и «Маркетинговый бонус» «Поиску поставщика» закрыты
    // по пути (id и источник документа); агент договоров получает прежние источники.
    knowledge: closeKnowledgeForSupplierSearch(own.knowledge),
    web: services.webSearch,
    webSearchLimiter,
    webFetchLimiter,
    webUrlReadLimiter,
    ...(webPageReader === undefined ? {} : { webPageReader }),
    scheduler: services.scheduler,
    chat,
    clock,
    state,
    quotes: own.quotes,
    managerThreadId,
    parser,
    // Задача 206: диск только для чтения; без флага инструмента нет, источник не нужен.
    ...(project.SUPPLIER_FILES_ENABLED === 'true'
      ? { diskFiles: closeFilesForSupplierSearch(files.prices) }
      : {}),
    // D10: кнопка и просьба «пришли файл» открывают только то, что открыто «Поиску поставщика»:
    // закрытый документ (договор, реестр, отчётность) не отправляется и по ссылке-кнопке.
    ...diskFileLinksOf(
      ctx,
      project.SUPPLIER_FILES_ENABLED === 'true'
        ? closeFilesForSupplierSearch(files.prices)
        : undefined,
    ),
    shortlistAttachEnabled: project.SHORTLIST_ATTACH_ENABLED === 'true',
    shortlistXlsxEnabled: project.SHORTLIST_XLSX_ENABLED === 'true',
    senderTrust: services.mailSenderTrust,
    // Задача 201: ссылки на компании Битрикс24 в шорт-листе - от хоста вебхука; нет - без ссылки.
    ...(bitrixPortalUrl === undefined ? {} : { bitrixPortalUrl }),
    ...shared,
  };
  const siteExport: SiteExportDeps = {
    prices: own.prices,
    knowledge: own.knowledge,
    state,
    // Формат выгрузки заказчика порт платформы не даёт: временный шаблон и строка в сводке.
    template: PLACEHOLDER_EXPORT_TEMPLATE,
    chat,
    managerThreadId,
    web: services.webSearch,
    webSearchLimiter,
    webSearchQueryPiiAllowed: services.webSearchQueryPiiAllowed,
    suppliers: own.suppliers,
    clock,
    // Значения нашей компании не попадают в карточки поставщиков при дополнении из документа.
    ownCompanyNames: project.OWN_COMPANY_NAMES,
    ownCompanyRequisites: project.OWN_COMPANY_REQUISITES ?? [],
    ownEntities: own.ownLegalEntities,
    ...shared,
    ...(services.mailboxes === undefined ? {} : { mailboxes: services.mailboxes }),
  };
  ctx.markUnconfigured('exportTemplate');
  const botFileAgentIds = wireOrderIntake(ctx, orderCalc, documents, siteExport);
  // Файлы без задания в боте сайта (.70): вопрос кодом без хода модели; другие боты не затронуты.
  configureSiteFilesFirst(
    project.SITE_FILES_FIRST_ENABLED === 'true' && siteExport.botFiles !== undefined
      ? {
          agentId: SITE_EXPORT_AGENT_ID,
          state: siteExport.state,
          clock: services.clock,
          recentFiles: (threadId) =>
            (siteExport.botFiles?.recent(threadId) ?? []).map((file) => ({
              key: `${file.botId}:${file.fileId}`,
              name: file.name ?? '',
            })),
          hasOpenTask: (threadId) => hasOpenSiteTask(siteExport, threadId),
          sendSignature: (threadId) => sendSignature(siteExport, threadId),
        }
      : undefined,
  );
  installSiteFilesWrap();
  // Приём файлов и подписей виден до очереди ходов: по нему решается, нужен ли вопрос про файлы.
  observeSiteIncoming(services.chat);
  wireWebAndMail(ctx, { prices, documents, orderCalc, siteExport }, webSearchLimiter);
  wireSiteExport(ctx, siteExport, files);
  wirePrices(ctx, prices);
  // transferTemplateRows открывает файлы диска общим открывателем агента прайсов (тот же диск,
  // файлы сотрудников и кэш разбора), а не своим: источник и разбор не дублируются.
  siteExport.priceSources = prices;
  // Фото из PDF-каталога: картинки берёт тот же сервис документов, что читает файлы.
  siteExport.catalogImages = catalogImageReaderOf(
    services.parser,
    undefined,
    // Задача .63: фото вырезкой по координатам подписей; маршрут недоступен - прежняя нарезка.
    cropByCaptionsOf(
      new HttpPdfLayoutClient({
        baseUrl: config.documents.baseUrl,
        // Причина без имени и содержимого файла: ПДн в журнал не попадают.
        onFailure: (reason) => services.log('catalog_photo_crop_unavailable', { reason }),
      }),
    ),
  );
  // Фото с сайта: загрузчик на каждый вызов инструмента (счётчики и паузы живут в нём).
  siteExport.sitePhotos = () => createSitePhotoFetcher();
  const mailConnected = isMailConnected(ctx);
  const yandexReady =
    config.yandexSearch?.apiKey !== undefined && config.yandexSearch.folderId !== undefined;
  attachModelAdapters({
    models: modelsOf(ctx),
    config,
    services,
    ports: own,
    modelOf: ctx.modelOf,
    mailConnected,
    yandexReady,
    prices,
    orderCalc,
    siteExport,
  });
  const { supplierCards, cardsOption } = wireSupplierCards(ctx, own, {
    prices,
    documents,
    orderCalc,
    siteExport,
  });
  const proposals = wireMailProposals(ctx, orderCalc, mailConnected);
  // patch-152 (часть 2): ход, упавший ошибкой или законченный вопросом защиты от повторов, не
  // продолжается следующим ходом молча - агент заказов помнит прерванный ход по активной заявке.
  const markInterrupted = (threadId: string): Promise<void> =>
    markTurnInterrupted(orderCalc, threadId);
  configureInterruptedTurn({ onInterrupted: markInterrupted, log: services.log });
  // patch-157: «… для базы» / «повторно» - поиск вызывает код, модель в ходе не пишет. Ставится
  // ДО страховки итога: её повтор хода снова идёт через прямой вызов, а не к модели.
  // patch-163: что плану повторного показа шорт-листа нужно о заявке треда.
  const shortlistSource: ShortlistSource = {
    activeRequest: (threadId) => activeRequestId(orderCalc, threadId),
    itemNames: async (requestId) =>
      (await orderCalc.requests.get(requestId))?.items.map((item) => item.name) ?? null,
    shortlistVersion: async (requestId) =>
      (await loadProposal(orderCalc, requestId))?.version ?? null,
  };
  // patch-171: «вышли шорт-лист» после поиска по базе - новая заявка на товар поиска.
  const shortlistBaseSource: ShortlistBaseSource = {
    activeRequestAt: async (threadId) => {
      if ((await activeRequestId(orderCalc, threadId)) === null) return null;
      return updatedAtOf(await state.get(ACTIVE_REQUEST_NAMESPACE, threadId));
    },
    activeItemNames: async (threadId) => {
      const requestId = await activeRequestId(orderCalc, threadId);
      if (requestId === null) return null;
      return (await orderCalc.requests.get(requestId))?.items.map((item) => item.name) ?? null;
    },
    notice: (threadId, text, key) => orderCalc.chat.reply(threadId, { text }, key),
  };
  configureDirectToolCall({
    enabled: project.DIRECT_TOOL_CALL_ENABLED === 'true',
    // .22: анкета - после поиска для базы; только у агента заказов (там пишутся признаки).
    planFor: async (spec, threadId) => {
      // patch-163: метка повторного показа шорт-листа живёт один ход.
      clearReshow(threadId);
      const now = clock.now();
      const discovery = await directDiscoveryPlan(state, threadId, now);
      if (discovery !== undefined || spec.id !== ORDER_CALC_AGENT_ID) return discovery;
      // S6.3: повтор по уточнению заявки - пересбор подбора вызовами кода (отметку ставит охрана).
      const refine = await directRefinePlan(
        state,
        threadId,
        now,
        new Set(spec.tools.map((tool) => tool.name)),
      );
      if (refine !== undefined) return refine;
      const active = (id: string): Promise<string | null> => activeRequestId(orderCalc, id);
      return (
        // patch-165 (.29): «досье» - файл собирает и отправляет код, модель его не пишет.
        (await directDossierPlan(state, threadId, now, active)) ??
        (await directCardsPlan(state, threadId, now)) ??
        (await directConfirmPlan(state, threadId, now, async (id) =>
          // 1952: название правки для перечня - из карточки базы.
          ((await orderCalc.suppliers.getCard(id))?.name ?? null),
        // D28: карточка для строк «поле: было -> стало» по каждой правке одной карточки.
        (id) => orderCalc.suppliers.getCard(id),
        )) ??
        (await directFormPlan(state, threadId, now)) ??
        (await directLetterPlan(state, threadId, now, active)) ??
        // Инструмента нет при выключенном поиске - и плана с его вызовом тоже.
        (project.SUPPLIER_LIST_FILL_ENABLED === 'true'
          ? await directLookupPlan(state, threadId, now, shortlistSource.itemNames)
          : undefined) ??
        (await directShortlistBasePlan(state, threadId, now, shortlistBaseSource)) ??
        (await directShortlistPlan(state, threadId, now, shortlistSource))
      );
    },
    log: services.log,
  });
  // Сбой модели посреди хода: сотруднице уходит последняя сохранённая книга и честный текст;
  // в журнал - числа обрыва потока (без текстов).
  setModelStreamDiagLog(services.log);
  // Один повтор шага модели при ответе неверного формата (платформа его не повторяет).
  installModelFormatRetry(services.log);
  installToolChoice(services.log);
  // Отмена запроса нашей стороной (таймаут сводки сессии) не пишется как critical.
  installModelCancelQuiet(services.log);
  configureModelFailureSalvage({
    enabled: true,
    salvage: createFailureSalvage(siteExport, {
      site: SITE_EXPORT_AGENT_ID,
      prices: PRICES_AGENT_ID,
    }),
    // Бюджет результатов исчерпан: файл «не дописано» и числа из журнала переноса.
    budgetFinal: createBudgetFinal(siteExport, SITE_EXPORT_AGENT_ID),
    log: services.log,
  });
  // Числа и причины итога переноса берёт код из книги; расхождение - сводка кода. Вызов ДО
  // охран ложного успеха: обёртка, поставленная позже, снаружи, и видит уже сверенный итог.
  configureFinalNumbersGuard({
    enabled: true,
    agentId: SITE_EXPORT_AGENT_ID,
    log: services.log,
    bookRows: createBookRows(siteExport),
  });
  // patch-154: итог инструмента без его вызова (сочинённая концовка поиска) не уходит сотруднику.
  configureToolSummaryGuard({
    enabled: project.TOOL_SUMMARY_GUARD_ENABLED === 'true',
    log: services.log,
    // patch-157: просьба «для базы» / «повторно» обязывает ход позвать findSuppliersForBase -
    // принуждение по просьбе сотрудника, а не по словам ответа.
    required: async (threadId) =>
      (await discoveryCallRequired(state, threadId, clock.now()))
        ? 'discovery'
        : // .82 (S6.3): уточнение заявки обязывает ход пересобрать подбор (buildShortlist).
          (await refineRebuildRequired(state, orderCalc, threadId, clock.now())) !== undefined
          ? REFINE_FAMILY_ID
          : undefined,
  });
  // Ложный успех (.71): слова «готово» без выданного файла заменяются причиной. Ставится ПОСЛЕ
  // всех проверок итога (итоговые числа, сводка инструментов): обёртка, поставленная позже,
  // внешняя, и «Файл не отправлен» не перекрывается чужой заменой итога.
  configureSiteFalseDone({ agentId: SITE_EXPORT_AGENT_ID, deps: siteExport, log: services.log });
  wireAccessAndHandoff(ctx, { prices, documents, orderCalc }, supplierCards?.deps, proposals);
  wireCommon(ctx, [prices, documents, orderCalc, siteExport], parser);
  // Только «Документы»: у заявок и прайсов сканы остаются табличными
  // (см. `ScanTextDocumentParser`).
  documents.parser = documentsParser;
  if (supplierCards !== undefined) {
    // Дополнение карточки из документа: общие значения читает тот же разбор.
    supplierCards.deps.parser = parser;
  }
  const crmRunner = buildCrmRunner(ctx);
  setPragmatikaRuntime({
    clock,
    state,
    orderCalc,
    prices,
    scheduler: ctx.services.scheduler,
    timezone: project.BUSINESS_TIMEZONE,
    orderDigestOpenMaxDays: project.ORDER_DIGEST_OPEN_MAX_DAYS,
    monitoringEnabled: config.agents.monitoringEnabled,
    threadHealth: pragmatikaPortsOf(ctx.ports.extra).threadHealth,
    priceDiskSyncEnabled: project.PRICE_DISK_SYNC_ENABLED === 'true',
    priceDiskInitialImportEnabled: project.PRICE_DISK_INITIAL_IMPORT_ENABLED === 'true',
    conversationHistory: ctx.services.conversationHistory,
    chatAttachments,
    supplierCards,
    mailProposals: proposals,
    minpromtorg: {
      client: new HttpMinpromtorgClient({
        baseUrl: config.documents.baseUrl,
        telemetry: ctx.services.telemetry,
      }),
      url: project.MINPROMTORG_REGISTRY_URL,
      userAgent: project.MINPROMTORG_USER_AGENT,
    },
    contractors: contractorsOf(ctx.ports.extra),
    // Флаг выключен - зависимостей нет, и задача из очереди ни базу, ни интернет не тронет.
    autoEnrich: autoEnrichOf(ctx, orderCalc),
    // Клиент портала создаётся только при вызове (тик службы или команда владельца).
    portfolio: portfolioOf(ctx, files, prices),
    // Флаг выключен - записи нет, и задача из очереди не тронет ни портал, ни базу.
    crmNightly:
      project.CRM_SUPPLIERS_NIGHTLY_ENABLED === 'true' && crmRunner !== undefined
        ? {
            runner: crmRunner,
            hour: project.CRM_SUPPLIERS_NIGHTLY_HOUR,
            reportThreadId: project.CRM_SUPPLIERS_REPORT_THREAD_ID,
          }
        : undefined,
    // Разовые команды владельца (проход по ящику, обследование, CRM); модель - при вызове.
    background: buildBackgroundCommands(ctx, {
      mailConnected,
      classifier: () => mailClassifierOf(ctx),
      crmPass: crmRunner,
    }),
  });
  return {
    declarations: declarationsOf(
      ctx,
      cardsOption,
      proposals !== undefined,
      markInterrupted,
      project.SUPPLIER_FILES_ENABLED === 'true' ? files.prices : undefined,
    ),
    deps: {
      [PRICES_AGENT_ID]: prices,
      [DOCUMENTS_AGENT_ID]: documents,
      [ORDER_CALC_AGENT_ID]: orderCalc,
      [SITE_EXPORT_AGENT_ID]: siteExport,
    },
    botFileAgentIds,
  };
}

/** Читатель компаний Битрикс24 для карточек поставщиков; портала нет - пустой объект. */
function bitrixCompanyDepsOf(ctx: Context): Pick<SupplierCardsDeps, 'bitrixCompany'> {
  const cards = crmSupplierPortsOf(ctx.ports.extra)?.cards;
  return cards === undefined ? {} : { bitrixCompany: cards };
}

/** Порты проекта, нужные частям сборки. */
type OwnPorts = ReturnType<typeof pragmatikaPortsOf>;

/**
 * Ночное дообогащение поставщиков (patch-143, Z4); флаг выключен или нет порта новых карточек -
 * `undefined`. Поиск, чтение страниц и аудит - те же, что у агента «Поиск поставщика», но
 * лимитер чтений сайтов свой: ночной проход не занимает лимиты сотрудников и ограничен бюджетом
 * ночи. ЕГРЮЛ - свой клиент с пределом запросов ночи, только если людей писать можно.
 */
function autoEnrichOf(ctx: Context, orderCalc: OrderCalcDeps): AutoEnrichDeps | undefined {
  const { project, services } = ctx;
  const newCards = newSupplierCardsOf(ctx.ports.extra);
  if (project.SUPPLIER_AUTO_ENRICH_ENABLED !== 'true' || newCards === undefined) return undefined;
  const own = pragmatikaPortsOf(ctx.ports.extra);
  const people = project.SUPPLIER_CONTACTS_AUTOSAVE_ENABLED === 'true';
  const egrulBudget = new SwitchableRequestBudget();
  const reads = AUTO_ENRICH_NIGHT_LIMITS.reads;
  const limiter = new WebSearchLimiter({
    clock: services.clock,
    maxPerTurn: reads,
    userMaxPerWindow: reads,
  });
  return {
    suppliers: own.suppliers,
    prices: own.prices,
    newCards,
    state: services.state,
    clock: services.clock,
    timezone: project.BUSINESS_TIMEZONE,
    web: {
      web: orderCalc.web,
      webSearchQueryPiiAllowed: orderCalc.webSearchQueryPiiAllowed,
      webSearchAudit: services.audit,
      webSearchLog: services.log,
      webPageReader: orderCalc.webPageReader,
      webFetchLimiter: limiter,
      webUrlReadLimiter: limiter,
    },
    ...(people ? { egrul: new EgrulClient({ budget: egrulBudget }), egrulBudget } : {}),
    // Страницы реестров - только разрешённые robots.txt (решение 22); кэш общий с шорт-листом.
    robots: orderCalc.registryRobots ?? createRegistryRobots(),
    people,
    audit: services.audit,
    log: services.log,
  };
}

/**
 * Отправка файлов диска К в чат по кнопке или просьбе (.79): нужен источник диска, постоянное
 * хранилище связей (миграция 031) и (если есть портал) свежая проверка сотрудника. Нет диска или
 * хранилища - поле не задаётся, файлы остаются путём текстом.
 */
export function diskFileLinksOf(
  ctx: Context,
  diskFiles: FileSource | undefined,
): { diskFileLinks?: DiskFileSendDeps } {
  // Флаг выключен: ни связей в базе, ни fileId в ответах поиска (поведение .78).
  if (ctx.project.DISK_FILE_BUTTONS_ENABLED !== 'true') return {};
  const store = diskFileLinkStoreOf(ctx.ports.extra);
  if (diskFiles === undefined || store === undefined) return {};
  const webhookUrl = ctx.config.bitrix24?.webhookUrl;
  return {
    diskFileLinks: {
      store,
      files: diskFiles,
      clock: ctx.services.clock,
      timezone: ctx.project.BUSINESS_TIMEZONE,
      label: DEFAULT_DISK_LABEL,
      ...(webhookUrl === undefined
        ? {}
        : {
            employees: new BitrixEmployeeStatus(createBitrix24PortalClient({ webhookUrl }).client),
          }),
      buttonsEnabled: ctx.project.DISK_FILE_BUTTONS_ENABLED === 'true',
      log: ctx.services.log,
    },
  };
}

/**
 * Портфолио с диска К в Диск Битрикс24. Нет портала или папки больших файлов - `build()` даёт
 * `undefined`, и тик ничего не делает.
 */
function portfolioOf(
  ctx: Context,
  files: ProjectFiles,
  prices: PricesDeps,
): NonNullable<PortfolioRuntime> {
  return {
    build: () => {
      const bitrix = ctx.config.bitrix24;
      const folderId = bitrix?.largeUpload?.folderId;
      if (bitrix === undefined || folderId === undefined) return undefined;
      const portal = createBitrix24PortalClient({ webhookUrl: bitrix.webhookUrl });
      return {
        files: files.prices,
        suppliers: pragmatikaPortsOf(ctx.ports.extra).suppliers,
        disk: new BitrixMaterialsDisk(portal.client, folderId),
        state: ctx.services.state,
        clock: ctx.services.clock,
        // Та же сверка моделью, что у имён файлов прайсов: включена тем же флагом.
        judge: prices.supplierNameJudge,
        judgeMaxCalls: prices.supplierNameJudgeMaxCalls,
        // Общая блокировка в базе: тик по расписанию и команда не грузят карточку вместе.
        lock: crmSupplierPortsOf(ctx.ports.extra)?.lock,
        log: ctx.services.log,
      };
    },
  };
}

/** Зависимости агента «Подготовка документов». */
function buildDocumentsDeps(
  ctx: Context,
  own: OwnPorts,
  files: ProjectFiles,
  shared: { tableExporter: PricesDeps['tableExporter']; intake: PricesDeps['intake'] },
): DocumentsDeps {
  const { config, project, services } = ctx;
  // Дополнение присланного договора и сверка печатного блока шаблона читают один клиент.
  const amend =
    project.DOCUMENTS_COUNTERPARTY_AMEND_ENABLED === 'true' ||
    project.OWN_REQUISITES_DB_ENABLED === 'true';
  return {
    files: files.templates,
    // Диск К - второй корень поиска реестра договоров (только чтение).
    registryFiles: files.prices,
    ...(files.registry === undefined ? {} : { registryFolder: files.registry }),
    ...(project.CONTRACT_REGISTRY_PATH === undefined
      ? {}
      : { contractRegistryPath: project.CONTRACT_REGISTRY_PATH }),
    knowledge: own.knowledge,
    renderer: services.renderer,
    suppliers: own.suppliers,
    chat: guardedChat(services.chat, services.log),
    ownCompanyNames: project.OWN_COMPANY_NAMES,
    ownCompanyRequisites: project.OWN_COMPANY_REQUISITES ?? [],
    ...(project.TEMPLATES_PREFIX === undefined
      ? {}
      : { templatesPrefix: project.TEMPLATES_PREFIX }),
    ...(config.files.templateAllowlist === undefined
      ? {}
      : { templateAllowlist: config.files.templateAllowlist }),
    quotes: own.quotes,
    state: services.state,
    clock: services.clock,
    // Номер договора присваивает база: счётчик по (юрлицо, год).
    contractNumbering: own.contractNumbering,
    enabledKinds: project.DOCUMENTS_ENABLED_KINDS,
    fillReport: project.DOCUMENTS_FILL_REPORT_ENABLED === 'true',
    fillReportMode: project.DOCUMENTS_FILL_REPORT_MODE,
    // Клиент нужен и списку: пустые места присланного договора ищет та же ручка форм.
    ...(project.DOCUMENTS_SPECS_FORMS_ENABLED === 'true' ||
    project.DOCUMENTS_FILL_REPORT_ENABLED === 'true'
      ? {
          documentForms: new HttpDocumentFormsClient({
            baseUrl: config.documents.baseUrl,
            timeoutMs: project.DOCUMENTS_CONTRACT_TIMEOUT_MS,
            telemetry: services.telemetry,
          }),
        }
      : {}),
    ...(amend
      ? {
          contractAmender: new HttpContractAmender({
            baseUrl: config.documents.baseUrl,
            timeoutMs: project.DOCUMENTS_CONTRACT_TIMEOUT_MS,
            telemetry: services.telemetry,
          }),
        }
      : {}),
    // Фильтр «наших реквизитов» читает записи всегда, источник для договоров - под флагом.
    ownEntities: own.ownLegalEntities,
    ...(project.OWN_REQUISITES_DB_ENABLED === 'true'
      ? { ownRequisites: ownRequisitesFromRepository(own.ownLegalEntities) }
      : {}),
    // Подписант в родительном падеже склоняет псевдонимизатор по настоящему ФИО.
    signatoryInflector: new HttpSignatoryInflector({
      baseUrl: config.pseudonymizer.baseUrl,
      timeoutMs: config.pseudonymizer.timeoutMs,
      apiToken: config.pseudonymizer.apiToken,
    }),
    ...shared,
  };
}

/**
 * Приём заявки и файлы чата. Возвращает агентов, чьи файлы читает `readChatAttachments`.
 * Сделки, задачи и ссылки работают, если настроен портал (иначе только текст).
 */
function wireOrderIntake(
  ctx: Context,
  orderCalc: OrderCalcDeps,
  documents: DocumentsDeps,
  siteExport: SiteExportDeps,
): string[] {
  const { project, services, ports } = ctx;
  const maxChars = ctx.config.bitrix24?.attachments?.maxChars;
  // Предел одного вложения у читателя: по нему растёт срок чтения сверх 100 МиБ (п.11 от 08.12).
  // Общий предел не больше 100 МиБ (срок прежний, 60 с); с платформой 1.3.3 таблица приходит до
  // B24_ATTACHMENT_MAX_TABLE_BYTES (до 500 МиБ, файлом на диске), и срок считается по большему.
  const maxFileBytes = attachmentReadLimit(
    ctx.config.bitrix24?.attachments?.maxBytes,
    ctx.config.bitrix24?.attachments?.maxTableBytes,
  );
  const ids: string[] = [];
  const withFiles = (deps: DocumentsDeps | SiteExportDeps | OrderCalcDeps, id: string): void => {
    if (ports.attachments === undefined || services.botFiles === undefined) return;
    deps.attachments = ports.attachments;
    deps.botFiles = services.botFiles;
    if (maxChars !== undefined) deps.attachmentMaxChars = maxChars;
    if (maxFileBytes !== undefined) deps.attachmentMaxFileBytes = maxFileBytes;
    deps.imageReader = services.imageReader;
    // Сотрудники шлют файлы без расширения или с чужим: «Документы» и сайт берут формат по
    // содержимому (у заявки так не было).
    if (id !== ORDER_CALC_AGENT_ID) {
      (deps as DocumentsDeps | SiteExportDeps).sniffAttachmentFormat = true;
    }
    ids.push(id);
  };
  if (project.ORDER_CALC_INTAKE_ENABLED === 'true') {
    // Разбор заявки по сделке (карта полей) даёт проектный читатель на клиенте портала платформы.
    orderCalc.crm = new PlatformBackedCrm(ports.crm, dealRequestsOf(ports.extra));
    if (ports.tasks === undefined || ports.portalLinks === undefined) {
      ctx.markUnconfigured('portalIntake');
    } else {
      orderCalc.tasks = ports.tasks;
      orderCalc.links = ports.portalLinks;
      withFiles(orderCalc, ORDER_CALC_AGENT_ID);
    }
  }
  // «Документы» и «Актуализация сайта» читают файлы чата независимо от приёма заявок.
  withFiles(documents, DOCUMENTS_AGENT_ID);
  withFiles(siteExport, SITE_EXPORT_AGENT_ID);
  return ids;
}

/** Веб-поиск, аудит, журналы и почта для четырёх агентов. */
function wireWebAndMail(
  ctx: Context,
  deps: {
    prices: PricesDeps;
    documents: DocumentsDeps;
    orderCalc: OrderCalcDeps;
    siteExport: SiteExportDeps;
  },
  limiter: WebSearchLimiter,
): void {
  const { services, project, config } = ctx;
  const { prices, documents, orderCalc, siteExport } = deps;
  for (const host of [prices, documents, orderCalc, siteExport]) {
    host.web = services.webSearch;
    host.webSearchLimiter = limiter;
    host.webSearchQueryPiiAllowed = services.webSearchQueryPiiAllowed;
    host.webSearchLimitWarnings = services.webSearchLimitWarnings;
    // Аудит веб-поиска (запрос, число поисков, домены, стоимость) и журнал отмен.
    host.webSearchAudit = services.audit;
    host.webSearchLog = services.log;
  }
  // F25: плановые запросы заказа ищут широкой выдачей; остальные агенты и узкий поиск прежние.
  // Обёртка только над Яндексом: другой сервис поиска широкой выдачи не умеет. 10 и меньше - выкл.
  const groups = searchGroupsOf(project.YANDEX_SEARCH_GROUPS);
  const wide = services.webSearch instanceof YandexWebSearch && groups > WEB_SEARCH_CORE_LIMIT;
  if (wide) orderCalc.web = new WideWebSearch(services.webSearch, groups);
  services.log('wide_web_search', { enabled: wide, groups });
  orderCalc.log = services.log;
  prices.log = services.log;
  documents.log = services.log;
  siteExport.log = services.log;
  // Журнал изменения наших реквизитов (кто, когда, какие поля).
  documents.audit = services.audit;
  // Ответ на утреннее напоминание: пояс тот же, что у сводки; без сводки отвечать не на что.
  if (project.ORDER_REMINDER_REPLY_ENABLED === 'true' && config.agents.monitoringEnabled) {
    orderCalc.reminderReply = { timezone: project.BUSINESS_TIMEZONE };
  }
  const mailboxes = services.mailboxes;
  if (mailboxes !== undefined) {
    orderCalc.mailboxes = mailboxes;
    prices.mailboxes = mailboxes;
    prices.mailboxOwnerUserId = project.PRICES_MAILBOX_OWNER_USER_ID;
    // Тред для сотрудника, не писавшего боту, строится по id: нужен ключ бота прайсов.
    prices.botId = botOf(ctx, PRICES_AGENT_ID);
  }
}

/** Шаблон заказчика сайта: порт книги xlsx, диск шаблонов (чтение) и личность сотрудника. */
function wireSiteExport(ctx: Context, siteExport: SiteExportDeps, files: ProjectFiles): void {
  const { config, project, services, ports } = ctx;
  siteExport.workbook =
    services.templateWorkbook ??
    new HttpTemplateWorkbook({
      baseUrl: config.documents.baseUrl,
      timeoutMs: config.documents.parseTimeoutMs,
      telemetry: services.telemetry,
    });
  // patch-147: шаблон сайта с диска читается бланком - метки `{{...}}` (если они там есть)
  // становятся «[ЗАПОЛНИТЬ]» до рабочей копии; без меток байты те же.
  siteExport.templateFiles = blankWorkbookReads(files.templates);
  if (project.SITE_TEMPLATE_PATH !== undefined) {
    siteExport.siteTemplatePath = project.SITE_TEMPLATE_PATH;
  }
  siteExport.businessTimeZone = project.BUSINESS_TIMEZONE;
  if (ports.staff !== undefined) {
    siteExport.employeeIdentity = new StaffEmployeeIdentity({
      staff: ports.staff,
      clock: services.clock,
    });
  }
}

/** Адресная недельная сводка, область проверки устаревших прайсов, получатели. */
function wirePrices(ctx: Context, prices: PricesDeps): void {
  const { project, services, ports } = ctx;
  prices.businessTimeZone = project.BUSINESS_TIMEZONE;
  prices.supplierAttachmentMaxPerRun = project.PRICE_MAIL_SUPPLIER_ATTACHMENT_MAX_PER_RUN;
  prices.visionEnabled = ctx.config.vision.enabled;
  prices.senderTrust = services.mailSenderTrust;
  const departments = project.PRICE_STAFF_DEPARTMENT ?? [];
  const extraIds = project.PRICE_STAFF_EXTRA_USER_IDS ?? [];
  if (departments.length > 0 || extraIds.length > 0) {
    if (ports.staff === undefined) {
      ctx.markUnconfigured('staffDirectory');
    } else {
      prices.staff = ports.staff;
      if (departments.length > 0) prices.staffDepartmentIds = departments;
      if (extraIds.length > 0) prices.staffExtraUserIds = new Set(extraIds);
      prices.authorship = services.authorship;
    }
  }
  // Бот пишет первым не открывавшему диалог - только по флагу.
  if (project.PRICE_RECIPIENT_OPEN_THREAD === 'true') {
    prices.botId ??= botOf(ctx, PRICES_AGENT_ID);
    if (prices.botId !== undefined && isValidBotId(prices.botId)) {
      prices.recipientOpenThread = true;
    } else {
      ctx.markUnconfigured('priceOpenThreadBot');
    }
  }
  const excluded = project.PRICE_RECIPIENT_EXCLUDE_IDS ?? [];
  if (excluded.length > 0) prices.recipientExcludeUserIds = new Set(excluded);
  const prefixes = project.PRICE_STALE_SCAN_PREFIXES ?? [];
  const contentCheck = project.PRICE_STALE_CONTENT_CHECK === 'true';
  // Шаблон исключения по умолчанию действует, только если задана область или проверка текста.
  const excludePattern =
    project.PRICE_STALE_EXCLUDE_PATTERN ??
    (prefixes.length > 0 || contentCheck ? DEFAULT_STALE_EXCLUDE : undefined);
  if (prefixes.length > 0 || excludePattern !== undefined) {
    prices.staleScan = { prefixes, excludePattern };
  }
  if (contentCheck) prices.priceTables = pragmatikaPortsOf(ctx.ports.extra).priceTables;
}

/** Почта подключена по-настоящему: ящики снаружи или настроенный адаптер, не заглушка. */
function isMailConnected(ctx: Context): boolean {
  const { config, ports } = ctx;
  return (
    config.agents.employeeMailboxEnabled &&
    (ports.mailboxes !== undefined || config.mail !== undefined)
  );
}

/**
 * Шлюз модели для вызовов вне агентского цикла: платформенный (`PlatformServices.models`, 1.0.1),
 * с псевдонимизацией и общим с агентским циклом пределом `PSEUDONYMIZER_MAX_INFLIGHT`.
 */
function modelsOf(ctx: Context): Context['services']['models'] {
  return ctx.services.models;
}

/**
 * Классификатор писем поставщиков (тред `supplier-mail-classification`): при
 * `PSEUDONYMIZER_THREAD_PER_CALL` - свой тред псевдонимизатора на вызов (patch-145).
 */
export function mailClassifierOf(ctx: Context): ModelSupplierMailClassifier {
  return new ModelSupplierMailClassifier(
    modelsOf(ctx),
    ctx.modelOf(PRICES_AGENT_ID),
    callThreadIdsOf(ctx.project.PSEUDONYMIZER_THREAD_PER_CALL === 'true'),
  );
}

/** Карточки поставщиков: общий набор зависимостей модуля, сервис нажатий и шаблон-файл. */
function wireSupplierCards(
  ctx: Context,
  own: OwnPorts,
  deps: {
    prices: PricesDeps;
    documents: DocumentsDeps;
    orderCalc: OrderCalcDeps;
    siteExport: SiteExportDeps;
  },
): {
  supplierCards: SupplierCardsRuntime | undefined;
  cardsOption: { supplierCards?: SupplierCardsAgentOptions };
} {
  const { config, project, services } = ctx;
  if (project.SUPPLIER_CARDS_ENABLED !== 'true') {
    return { supplierCards: undefined, cardsOption: {} };
  }
  const cardsDeps: SupplierCardsDeps = {
    suppliers: own.suppliers,
    chat: guardedChat(services.chat, services.log),
    clock: services.clock,
    state: services.state,
    pairNotes: services.pairNotes ?? own.pairNotes,
    // Задача 201: юрлица и реквизиты из Битрикса в момент вопроса; нет портала - не задано.
    ...bitrixCompanyDepsOf(ctx),
    audit: services.audit,
    // Цены нужны инструментам карточек (перенос и сверка прайса).
    prices: own.prices,
    parser: deps.prices.parser,
    tableExporter: projectTableExporter(services.tableExporter),
    formWorkbook: new XlsxFormWorkbook(),
    log: services.log,
  };
  deps.prices.supplierCards = cardsDeps;
  deps.documents.supplierCards = cardsDeps;
  deps.siteExport.supplierCards = cardsDeps;
  deps.orderCalc.supplierCards = cardsDeps;
  if (project.SUPPLIER_CONTACTS_AUTOSAVE_ENABLED === 'true') {
    // Директор - сначала из ЕГРЮЛ ФНС по ИНН (patch-143), затем со страниц запасных реестров.
    deps.orderCalc.contactAutosave = createContactAutosave(cardsDeps, {
      egrul: new EgrulClient(),
    });
  }
  // Страницы реестров из выдачи - только разрешённые их robots.txt (patch-143, решение 22).
  deps.orderCalc.registryRobots = createRegistryRobots();
  // Правило про фото визитки в промпте - только когда фото читаются как текст (режим tokens).
  const cardsOption: { supplierCards?: SupplierCardsAgentOptions } = {
    supplierCards: config.vision.textGate.mode === 'tokens' ? { businessCardPhoto: true } : {},
  };
  return {
    supplierCards: {
      deps: cardsDeps,
      buttons: createSupplierCardService(cardsDeps),
      loadTemplate: supplierTemplateLoader(
        project.SUPPLIER_TEMPLATE_PATH,
        projectTableExporter(services.tableExporter),
        services.log,
      ),
    },
    cardsOption,
  };
}

/** Ящик info@ для руководителя закупок: за флагом; нет настройки или ящика - не подключается. */
function infoMailSourceOf(ctx: Context): InfoMailSource | undefined {
  const { project, services } = ctx;
  const mail = ctx.config.mail;
  const address = project.INFO_MAILBOX_ENRICH_ADDRESS;
  const recipientThreadId = project.CRM_SUPPLIERS_REPORT_THREAD_ID;
  if (project.SUPPLIER_MAIL_PROPOSALS_INFO_ENABLED !== 'true') return undefined;
  if (mail === undefined || address === undefined || recipientThreadId === undefined) {
    services.log('mail_proposals_info_ignored', { reason: 'not_configured' });
    return undefined;
  }
  const reader = createInfoMailReader({
    server: mail.server,
    mailboxes: mail.mailboxes,
    address,
    clock: services.clock,
    logger: services.log,
  });
  if (reader === undefined) {
    services.log('mail_proposals_info_ignored', { reason: 'mailbox_not_found' });
    return undefined;
  }
  return { recipientThreadId, reader };
}

/** Обзор почты сотрудников: предложения завести карточки; нужна подключённая почта. */
function wireMailProposals(
  ctx: Context,
  orderCalc: OrderCalcDeps,
  mailConnected: boolean,
): MailProposalsRuntime | undefined {
  const { project, services } = ctx;
  if (project.SUPPLIER_MAIL_PROPOSALS_ENABLED !== 'true') return undefined;
  const mailboxes = services.mailboxes;
  if (!mailConnected || mailboxes === undefined) {
    services.log('mail_proposals_ignored', { reason: 'mailboxes_not_connected' });
    return undefined;
  }
  const own = pragmatikaPortsOf(ctx.ports.extra);
  const deps: SupplierMailProposalsDeps = {
    suppliers: own.suppliers,
    state: services.state,
    clock: services.clock,
    classifier: mailClassifierOf(ctx),
    mailboxes,
    chat: guardedChat(services.chat, services.log),
    addresseeAgentId: ORDER_CALC_AGENT_ID,
    // Тред для сотрудника, не писавшего боту, строится по ключу бота «Поиск поставщика».
    botId: botOf(ctx, ORDER_CALC_AGENT_ID),
    ownCompanyNames: project.OWN_COMPANY_NAMES,
    ownCompanyRequisites: project.OWN_COMPANY_REQUISITES ?? [],
    audit: services.audit,
    log: services.log,
    senderTrust: services.mailSenderTrust,
    autoEnrich: project.SUPPLIER_MAIL_PROPOSALS_AUTO_ENRICH_ENABLED === 'true',
    infoMailbox: infoMailSourceOf(ctx),
  };
  orderCalc.mailProposals = deps;
  return {
    deps,
    options: {
      timezone: project.BUSINESS_TIMEZONE,
      intervalDays: project.SUPPLIER_MAIL_PROPOSALS_INTERVAL_DAYS,
      checkHour: project.SUPPLIER_MAIL_PROPOSALS_CHECK_HOUR,
      windowDays: project.SUPPLIER_MAIL_PROPOSALS_WINDOW_DAYS,
      maxClassifyPerRun: project.SUPPLIER_MAIL_PROPOSALS_MAX_CLASSIFY_PER_RUN,
    },
  };
}

/** Политика доступа в зависимости, передача задач между агентами и синхронный вызов агента. */
function wireAccessAndHandoff(
  ctx: Context,
  deps: { prices: PricesDeps; documents: DocumentsDeps; orderCalc: OrderCalcDeps },
  cards: SupplierCardsDeps | undefined,
  proposals: { deps: SupplierMailProposalsDeps } | undefined,
): void {
  const { config, project, services } = ctx;
  const access = services.access;
  // Запись карточек по ответу текстом проверяет то же право, что и кнопка.
  if (cards !== undefined) cards.access = access;
  // Изменение наших реквизитов проверяет право documents.update_own_requisites.
  deps.documents.access = access;
  // Карточки по ходу заявки заводит только руководитель отдела.
  deps.orderCalc.access = access;
  if (proposals !== undefined) proposals.deps.access = access;
  // Без файла правил чат закрыт для всех (заглушка), реестр обращений не фильтруем.
  if (config.access !== undefined) deps.prices.access = access;
  if (project.AGENT_HANDOFF_ORDER_CALC_TO_PRICES === 'true') {
    deps.orderCalc.handoff = {
      state: services.state,
      scheduler: services.scheduler,
      clock: services.clock,
      access,
      audit: services.audit,
      log: services.log,
    };
  }
  if (project.AGENT_CALL_ENABLED === 'true') {
    deps.orderCalc.agentCall = {
      steps: createDurableSteps({
        state: services.state,
        idempotency: services.idempotency,
        clock: services.clock,
      }),
      state: services.state,
      clock: services.clock,
      access,
      audit: services.audit,
      log: services.log,
    };
  }
}

/** Общее для четырёх агентов: история диалога, журнал файлов, оценка ответа, песочница. */
function wireCommon(
  ctx: Context,
  hosts: [PricesDeps, DocumentsDeps, OrderCalcDeps, SiteExportDeps],
  parser: PricesDeps['parser'],
): void {
  const { config, services } = ctx;
  const [prices, documents, orderCalc, siteExport] = hosts;
  for (const host of hosts) {
    host.conversationHistory = services.conversationHistory;
    host.historySearchLimits = config.agents.historySearch;
    host.historySearchLog = services.log;
    // Журнал общего инструмента файлов (вид, размер, число строк).
    host.fileLog = services.log;
    Object.assign(host, { feedbackLog: services.feedbackLog });
  }
  if (services.scriptSandbox !== undefined) {
    for (const host of hosts) {
      host.scriptSandbox = services.scriptSandbox;
      host.parser = parser;
      host.dataScriptLog = services.log;
    }
    // Удачные скрипты разбора прайсов запоминаются за поставщиком.
    prices.priceScripts = pragmatikaPortsOf(ctx.ports.extra).priceScripts;
  }
  // Реестр договоров и файлы чата читает разбор таблиц независимо от песочницы.
  documents.parser ??= parser;
  siteExport.parser ??= parser;
  orderCalc.parser ??= parser;
}

/** Декларации агентов по флагам окружения. */
function declarationsOf(
  ctx: Context,
  cardsOption: { supplierCards?: SupplierCardsAgentOptions },
  proposalsReady: boolean,
  onAsked: (threadId: string) => Promise<void>,
  diskFiles: FileSource | undefined,
): ProjectAgents['declarations'] {
  const { config, project, services, ports } = ctx;
  const dataScript = services.scriptSandbox === undefined ? {} : { dataScript: true };
  const mailbox = config.agents.employeeMailboxEnabled;
  const monitoring = config.agents.monitoringEnabled;
  const declarations = [
    createPricesAgent({
      model: ctx.modelOf(PRICES_AGENT_ID),
      ...dataScript,
      mailbox,
      monitoring,
      // Этап 9p: правка цены в файле сразу, без вопроса о поставщике; false - выключатель.
      priceEditFirst: project.PRICE_EDIT_FIRST_ENABLED === 'true',
      priceEditDbWrite: project.PRICE_EDIT_DB_WRITE_ENABLED === 'true',
      priceTextBlocks: project.PRICE_EDIT_TEXT_BLOCKS_ENABLED === 'true',
      ...cardsOption,
    }),
    createDocumentsAgent({
      model: ctx.modelOf(DOCUMENTS_AGENT_ID),
      ...dataScript,
      enabledKinds: project.DOCUMENTS_ENABLED_KINDS,
      chatAttachments: ports.attachments !== undefined,
      counterpartyAmend: project.DOCUMENTS_COUNTERPARTY_AMEND_ENABLED === 'true',
      ownRequisitesUpdate: project.OWN_REQUISITES_DB_ENABLED === 'true',
      specsForms: project.DOCUMENTS_SPECS_FORMS_ENABLED === 'true',
      fillReport: project.DOCUMENTS_FILL_REPORT_ENABLED === 'true',
      fillReportMode: project.DOCUMENTS_FILL_REPORT_MODE,
      ...cardsOption,
    }),
    createOrderCalcAgent({
      model: ctx.modelOf(ORDER_CALC_AGENT_ID),
      ...dataScript,
      handoffToPrices: project.AGENT_HANDOFF_ORDER_CALC_TO_PRICES === 'true',
      intake: project.ORDER_CALC_INTAKE_ENABLED === 'true',
      completeness: project.ORDER_CALC_COMPLETENESS_ENABLED === 'true',
      mailbox,
      // Утренняя сводка вместо напоминания «через 24 часа».
      dailyDigest: monitoring,
      reminderReply: project.ORDER_REMINDER_REPLY_ENABLED === 'true',
      supplierMailProposals: proposalsReady,
      // Этап 8z: оба режима включены по умолчанию (решение владельца), false - выключатель.
      // Пополнение базы пишет карточки, поэтому без карточек его инструментов нет.
      shortlistPaging: project.SHORTLIST_PAGING_ENABLED === 'true',
      supplierDiscovery:
        project.SUPPLIER_DISCOVERY_ENABLED === 'true' && project.SUPPLIER_CARDS_ENABLED === 'true',
      ...cardsOption,
      // Только у агента «Поиск поставщика»; кросс-проверка гарантирует включённые карточки.
      supplierExport: project.SUPPLIER_EXPORT_ENABLED === 'true',
      supplierFiles: project.SUPPLIER_FILES_ENABLED === 'true',
      // Отправка файлов (.79) целиком за одним флагом: выключен - всё как в .78.
      diskFileSend: project.DISK_FILE_BUTTONS_ENABLED === 'true',
    }),
    createSiteExportAgent({
      model: ctx.modelOf(SITE_EXPORT_AGENT_ID),
      ...dataScript,
      ...cardsOption,
    }),
  ];
  // Инструменты и общие блоки промпта - как в прежней сборке (модель настроена на них).
  const restored = restoreLegacyTools(declarations, {
    limitWarnings: config.agents.feedbackLimitWarnings,
  });
  // Правило языка ответов - во все промпты агентов проекта, не только документов (этап 8y).
  // Этап 9p: «Документы» узнают, как читать маркеры страниц docx; без флага промпт прежний.
  const pagesPrompt =
    project.DOCX_PAGES_ENABLED === 'true' && ports.attachments !== undefined
      ? DOCX_PAGES_PROMPT
      : '';
  // Один файл правки за ход (этап 9u): правила промпта и инструмент повторной отправки нужны
  // только вместе с правкой цены в файле сразу.
  const onceFile =
    project.PRICE_FILE_ONCE_PER_TURN_ENABLED === 'true' &&
    project.PRICE_EDIT_FIRST_ENABLED === 'true';
  // Сканы прайсов (этап 9v): инструмент правки по скану и охрана reportToManager.
  const scanFlow = project.PRICES_SCAN_FLOW_ENABLED === 'true';
  const priceEditFirst = project.PRICE_EDIT_FIRST_ENABLED === 'true';
  // Срок тот же, что у разбора файла: запрос ждёт очереди сервиса документов.
  const xlsConverter = new HttpXlsConverter({
    baseUrl: config.documents.baseUrl,
    timeoutMs: config.documents.parseTimeoutMs,
  });
  // Этап 9v: предупреждения о картинках по слайдам; false (VISION_TEXT_FIRST) - прежний промпт.
  const imageWarnings = config.vision.textFirst;
  const finalOnly = project.REPLY_REASONING_GUARD_ENABLED === 'true';
  // patch-152: петля одинаковых вызовов с той же ошибкой останавливается кодом у всех агентов.
  const repeatGuard = new RepeatCallGuard((event, fields) => services.log(event, fields), onAsked);
  // patch-154: отметки вызовов инструментов хода для страховки от итога без вызова.
  // patch-157 (.22): аргументы отправленной анкеты - для «отправь повторно» кодом.
  const withSiteBudget = (declaration: AgentDeclaration): AgentDeclaration =>
    declaration.id === SITE_EXPORT_AGENT_ID ? withSiteBudgetTools(declaration) : declaration;
  // D10: файлы в карточке поставщика у «Поиска поставщика» - без закрытых папок и договоров;
  // у остальных агентов список диска прежний.
  const closedDisk = diskFiles === undefined ? undefined : closeFilesForSupplierSearch(diskFiles);
  const withDiskMaterials = (declaration: AgentDeclaration): AgentDeclaration =>
    diskFiles === undefined
      ? declaration
      : withSupplierDiskMaterials(declaration, {
          source:
            declaration.id === ORDER_CALC_AGENT_ID && closedDisk !== undefined
              ? closedDisk
              : diskFiles,
          log: (event, fields) => services.log(event, fields),
        });
  const guardedTools = (declaration: AgentDeclaration): AgentDeclaration =>
    withWorkbookNotes(withSiteBudget(withToolCallNotes(
      // Пакет 230: факты вызовов агента прайсов для справки следующей реплики.
      withPriceRecap(repeatGuard.wrapDeclaration(
        withFormArgsMemory(
          // patch-163: контакты поставщика показывает код (`showSupplierContacts`); повторный
          // показ шорт-листа кодом получает свой ключ операции.
          // patch-172: файл из чата дочитывается целиком частями у всех агентов.
          // patch-171: слова удачного поиска карточек по базе - для «вышли шорт-лист».
          withBaseSearchMemory(
            withShortlistReshow(
              withShortlistLookupTool(
                withSupplierDossierTool(
                  withSupplierContactsTool(
                    // 1952: ответ без id при нескольких карточках треда - перечень, не повтор.
                    // patch-210: файлы поставщика с диска показываются в карточке (без записи).
                    withDiskMaterials(
                      withThreadCardConfirm(withWholeFileReading(declaration), services.state),
                    ),
                  ),
                ),
                project.SUPPLIER_LIST_FILL_ENABLED === 'true',
              ),
            ),
            services.state,
            services.clock,
            services.log,
          ),
          services.state,
          services.clock,
          services.log,
        ),
      ), services.state, services.clock),
    )));
  // patch-172: имена всех инструментов агента - для страховки итога (`scrubToolNames`).
  const guarded = (declaration: AgentDeclaration): AgentDeclaration =>
    rememberToolNames(guardedTools(declaration));
  return restored.map((declaration) => guarded(withMinpromtorgTools({
    // Этап 9t: xlsx-копия прайса собирается кодом, скрипт получает совет при большом выводе
    ...withPriceCopyTools(withScanFlowTools(declaration, { enabled: scanFlow }), {
      copy: project.PRICE_EDIT_FIRST_ENABLED === 'true',
      sheet: true,
      xls: xlsConverter,
      // Этап 9u: повторная отправка последнего файла правки («вышли файл»)
      resend: onceFile,
    }),
    prompt:
      `${declaration.prompt}${declaration.id === DOCUMENTS_AGENT_ID ? pagesPrompt : ''}` +
      `${declaration.id === PRICES_AGENT_ID && onceFile ? PRICE_FILE_ONCE_PROMPT : ''}` +
      `${declaration.id === PRICES_AGENT_ID && scanFlow ? PRICES_SCAN_FLOW_PROMPT : ''}` +
      `${declaration.id === PRICES_AGENT_ID && imageWarnings ? IMAGE_WARNINGS_PROMPT : ''}` +
      `${declaration.id === PRICES_AGENT_ID && priceEditFirst ? PRICE_SHEET_PROMPT : ''}` +
      `${declaration.id === ORDER_CALC_AGENT_ID ? ORDINAL_CONFIRM_PROMPT : ''}` +
      `${declaration.id === SITE_EXPORT_AGENT_ID ? SITE_EXTRA_COLUMNS_PROMPT : ''}` +
      `${declaration.id === PRICES_AGENT_ID ? PDF_PRICE_FALLBACK_PROMPT : ''}` +
      CONTACT_VALUES_PROMPT +
      // patch-186: фото не создаём и не переделываем - сказать прямо, а не обещать.
      IMAGE_CAPABILITY_PROMPT +
      // patch-188: перечни списком, названия жирным, пустые строки - в свободных ответах.
      REPLY_LAYOUT_PROMPT +
      `\n${REPLY_LANGUAGE_PROMPT_RULE}\n` +
      // patch-147: рассуждения и план - не в ответ (без флага промпт прежний байт в байт).
      (finalOnly ? `${REPLY_FINAL_ONLY_PROMPT_RULE}\n` : ''),
  })));
}


/** Клиент раскладки docx по страницам (этап 9p); нет при выключенном `DOCX_PAGES_ENABLED`. */
function docxLayoutOf(ctx: Context): DocxLayoutClient | undefined {
  if (ctx.project.DOCX_PAGES_ENABLED !== 'true') return undefined;
  return new HttpDocxLayoutClient({
    baseUrl: ctx.config.documents.baseUrl,
    // Причина без имени и содержимого файла: ПДн в журнал не попадают.
    onFailure: (reason) => ctx.services.log(docxPagesEventOf(reason), { reason }),
  });
}

/** Чтение чисел вне таблиц pptx (этап 9q); нет при выключенном `PRICE_EDIT_TEXT_BLOCKS_ENABLED`. */
function priceSpotsOf(ctx: Context): PriceSpotReader | undefined {
  if (ctx.project.PRICE_EDIT_TEXT_BLOCKS_ENABLED !== 'true') return undefined;
  return new HttpPriceSpotReader({
    baseUrl: ctx.config.documents.baseUrl,
    // Тот же срок, что у разбора файла: запрос идёт в ту же очередь сервиса
    timeoutMs: ctx.config.documents.parseTimeoutMs,
    telemetry: ctx.services.telemetry,
    // Причина без имени и содержимого файла: ПДн в журнал не попадают.
    onFailure: (reason) => ctx.services.log('price_spots_unavailable', { reason }),
  });
}

type RawChat = Context['services']['chat'];
const guardedChats = new WeakMap<RawChat, RawChat>();

/**
 * Канал для инструментов агентов: проверка исходящих файлов и языка ответов (этап 8y). Обёртка
 * одна на канал: агенты и их помощники получают один и тот же объект.
 */
function guardedChat(chat: RawChat, log: Context['services']['log']): RawChat {
  const known = guardedChats.get(chat);
  if (known !== undefined) return known;
  const guarded = guardReplyLanguage(
    guardOutgoingFiles(chat, (info) =>
      log('outgoing_file_refused', {
        reason: info.reason ?? 'unresolved',
        kinds: info.kinds.join(','),
      }),
    ),
    // Только журнал: правило запрета слов - в промпте, текст инструментов не переписываем
    // (слово «метка» бывает в названии товара).
    (count) => log('reply_language_flagged', { count }),
    { observeOnly: true },
  );
  guardedChats.set(chat, guarded);
  return guarded;
}
