import {
  EMPLOYEE_TEXT_RETENTION_DAYS,
  EMPLOYEE_TEXT_STALE_SCOPE,
} from './request-intake-grounding';
import { defineProject } from '@business-ai/core';
import { PROJECT_ACCESS_ACTIONS, PROJECT_ACCESS_RESTRICTIONS } from './access-actions';
import { assemblePragmatikaAgents } from './assembly/agents';
import {
  FILE_OWNER_AGENT_ID,
  PROJECT_BUTTONS,
  PROJECT_GREETING_ACTIONS,
  projectOnIncoming,
  projectStateBlock,
  rowQuestionFileHandler,
  supplierFileHandler,
} from './chat-hooks';
import { PRAGMATIKA_MODELS, PRAGMATIKA_PII_ALLOWED_WORDS, pragmatikaConfigSchema } from './config';
import { pragmatikaEval } from './eval';
import { PROJECT_EVENT_SEVERITY, PROJECT_EVENT_SEVERITY_OVERRIDES } from './event-severity';
import { PRICE_UPDATE_THREAD_ID } from './agents/prices/deps';
import { ORDER_CALC_AGENT_ID } from './agents/order-calc';
import { PROJECT_EXTERNAL_TEXT_TOOL_NAMES } from './agents/shared/external-text-tools.owned';
import {
  SUPPLIER_REQUEST_STALE_AFTER_MS,
  SUPPLIER_REQUEST_STALE_SCOPE,
  WORKFLOW_STATE_STALE_SCOPE,
} from './kit/app/workflow-state-retention';
import { DAY_MS } from './kit/domain/time';
import { LEGACY_PROJECT_PROMPTS } from './legacy-tool-texts';
import { buildDealRequestPorts } from './adapters/deal-request-ports';
import { buildContractorPorts } from './adapters/contractor-ports';
import { buildCrmSupplierPorts } from './adapters/crm-supplier-ports';
import { buildBitrixLinkPorts } from './adapters/supplier-bitrix-link-store';
import { buildDiskFileLinkPorts } from './adapters/disk-file-link-store';
import { buildNewSupplierCardsPorts } from './adapters/supplier-new-cards';
import { diskSyncJobHooks, pricesWaitThreadOf } from './lifecycle-disk-sync';
import { senderAllowlistOf } from './mail-sender-lookup';
import { PRAGMATIKA_PORTS_KEY, buildPragmatikaPorts } from './ports';
import { PROJECT_SCHEDULES } from './schedules';

/** Тексты сводки при запуске для интеграций, которым нужны слова Прагматики. */
const UNCONFIGURED_TEXT = {
  exportTemplate: 'exportTemplate: временный шаблон выгрузки, формат заказчика не получен',
  staffDirectory:
    'staffDirectory: каталог сотрудников не подключён, PRICE_STAFF_DEPARTMENT и ' +
    'PRICE_STAFF_EXTRA_USER_IDS не действуют (сводка по прайсам идёт ответственному)',
  priceOpenThreadBot:
    'priceOpenThreadBot: PRICE_RECIPIENT_OPEN_THREAD включён, но у агента нет единственного ' +
    'корректного бота в CHAT_BOTS - бот первым не пишет (сводка идёт ответственному)',
  portalIntake:
    'portalIntake: чтение задач и сделок портала не подключено («не настроено»), ' +
    'заявка принимается только текстом',
} as const;

/**
 * Манифест Прагматики: четыре агента («Актуализация прайса», «Подготовка документов», «Поиск
 * поставщика», «Актуализация сайта»), их кнопки, плановые задачи и предметные переменные
 * окружения. Платформенные файлы (`compose-production.ts`, `production-config.ts`, `main.ts`)
 * о проекте ничего не знают: его передаёт запускающий.
 */
export const pragmatikaProject = defineProject({
  id: 'pragmatika',
  models: PRAGMATIKA_MODELS,
  // Запасные алиасы вспомогательных запросов, как до манифеста: поиск - «Документы», зрение -
  // «Поиск поставщика».
  fallbackModelAgents: { webSearch: 'documents', vision: ORDER_CALC_AGENT_ID },
  configSchema: pragmatikaConfigSchema,
  accessActions: PROJECT_ACCESS_ACTIONS,
  accessRestrictions: PROJECT_ACCESS_RESTRICTIONS,
  chat: {
    defaultAgentId: ORDER_CALC_AGENT_ID,
    fileOwner: FILE_OWNER_AGENT_ID,
    buttons: PROJECT_BUTTONS,
    // Первый только снимает вопрос о строках прайса и файл не забирает.
    fileHandlers: [rowQuestionFileHandler, supplierFileHandler],
    greetingActions: PROJECT_GREETING_ACTIONS,
    stateBlock: projectStateBlock,
    onIncoming: projectOnIncoming,
  },
  agents: assemblePragmatikaAgents,
  schedules: PROJECT_SCHEDULES,
  // Разбор заявки по сделке идёт проектным читателем: платформенный CRM его не умеет.
  ports: (env) => ({
    [PRAGMATIKA_PORTS_KEY]: buildPragmatikaPorts(env),
    ...buildDealRequestPorts(env),
    ...buildContractorPorts(env),
    ...buildCrmSupplierPorts(env),
    // Новые карточки для очереди ночного дообогащения (patch-143, Z4): только SELECT.
    ...buildNewSupplierCardsPorts(env),
    // Привязка поставщиков к компаниям Битрикс24 по ИНН (задача 201): запись одного столбца.
    ...buildBitrixLinkPorts(env),
    // Постоянные связи «кнопка -> файл диска К» и журнал выдачи (.79, миграция 031).
    ...buildDiskFileLinkPorts(env),
  }),
  migrationsDir: 'db/app',
  eval: pragmatikaEval,
  // Внутренние тексты платформы (чтение страниц, зрение, сводка сессий, подсказка скрипта) -
  // прежние, дословно: модели и шлюзу они знакомы, нейтральные редакции платформы иные (G-20).
  prompts: LEGACY_PROJECT_PROMPTS,
  unconfiguredText: UNCONFIGURED_TEXT,
  describe: (project) => ({
    supplierCards: project.SUPPLIER_CARDS_ENABLED,
    priceDiskSync: project.PRICE_DISK_SYNC_ENABLED,
    supplierMailProposals: project.SUPPLIER_MAIL_PROPOSALS_ENABLED,
    supplierMailProposalsInfo: project.SUPPLIER_MAIL_PROPOSALS_INFO_ENABLED,
    crmSuppliersNightly: project.CRM_SUPPLIERS_NIGHTLY_ENABLED,
    supplierAutoEnrich: project.SUPPLIER_AUTO_ENRICH_ENABLED,
    portfolioDiskSync: project.PORTFOLIO_DISK_SYNC_ENABLED,
    documentKinds: (project.DOCUMENTS_ENABLED_KINDS ?? []).join(',') || 'all',
  }),
  // Допуск отправителей почты по базе поставщиков, как до манифеста (без него - только
  // статический список MAIL_ALLOWED_SENDERS, и ответы поставщиков не скачиваются).
  senderAllowlist: senderAllowlistOf,
  eventSeverity: PROJECT_EVENT_SEVERITY,
  eventSeverityOverrides: PROJECT_EVENT_SEVERITY_OVERRIDES,
  piiAllowedWords: PRAGMATIKA_PII_ALLOWED_WORDS,
  externalTextTools: [...PROJECT_EXTERNAL_TEXT_TOOL_NAMES],
  // Снятая недельная проверка прайсов: задача с этим тредом пропускается без вызова модели.
  retiredThreads: [PRICE_UPDATE_THREAD_ID],
  // Вопросы агента прайсов при плановом запуске идут ответственному (иначе менеджеру).
  waitThreadByAgentOf: pricesWaitThreadOf,
  // Итог файла диска закрывается хуками платформы: конец хода и снятая воркером задача (G-8).
  jobHooks: diskSyncJobHooks,
  staleScopes: [
    { scope: WORKFLOW_STATE_STALE_SCOPE },
    // R36: слова сотрудника хранятся короче общего срока: не дольше самой переписки.
    { scope: EMPLOYEE_TEXT_STALE_SCOPE, retentionDays: EMPLOYEE_TEXT_RETENTION_DAYS },
    // Брошенные запросы карточек содержат ПДн контактов: чистятся вскоре после срока кнопки.
    {
      scope: SUPPLIER_REQUEST_STALE_SCOPE,
      retentionDays: Math.ceil(SUPPLIER_REQUEST_STALE_AFTER_MS / DAY_MS),
    },
  ],
});
