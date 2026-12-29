import type { PortfolioSyncDeps } from './portfolio-disk-sync';
import type {
  Clock,
  ConversationHistorySearch,
  Scheduler,
  WorkflowStateStore,
} from '@business-ai/core';
import type { BackgroundCommands } from './background-wiring';
import type { ChatAttachmentArchive } from './chat-attachments';
import type { MinpromtorgClient } from './minpromtorg-client';
import type { CrmContractorsReader } from './crm-contractors';
import type { CrmSuppliersRunner } from './crm-suppliers-run';
import type { OrderCalcDeps } from './agents/order-calc';
import type { PricesDeps } from './agents/prices';
import type { ThreadHealthStore } from './thread-health';
import type { SupplierCardButtons } from './agents/suppliers/card-approval';
import type { SupplierCardsDeps } from './agents/suppliers/deps';
import type { SupplierMailProposalsOptions } from './agents/suppliers/mail-proposals';
import type { SupplierMailProposalsDeps } from './agents/suppliers/mail-proposal-store';
import type { ExportedFile } from '@business-ai/core';
import type { AutoEnrichDeps } from './supplier-auto-enrich';

/** Обязанность «обзор почты»: запуск и блок состояния хода. */
export interface MailProposalsRuntime {
  deps: SupplierMailProposalsDeps;
  options: SupplierMailProposalsOptions;
}

/** Реестр Минпромторга: клиент сервиса документов и переопределения забора. */
export interface MinpromtorgRuntime {
  client: MinpromtorgClient;
  /** Переопределение URL реестра; не задано - умолчание сервиса документов. */
  url?: string | undefined;
  /** Переопределение браузерного User-Agent забора. */
  userAgent?: string | undefined;
}

/** Ночное обновление поставщиков из CRM: проход, час и получатель отчёта. */
export interface CrmNightlyRuntime {
  runner: CrmSuppliersRunner;
  hour: number;
  /** Нет - отчёт никому не уходит. */
  reportThreadId?: string | undefined;
}

/** Карточки поставщиков: сервис нажатий, зависимости и загрузчик файла-шаблона. */
export interface SupplierCardsRuntime {
  deps: SupplierCardsDeps;
  buttons: SupplierCardButtons;
  loadTemplate: () => Promise<ExportedFile>;
}

/**
 * Состояние собранного приложения, которое нужно обработчикам кнопок, файлов и плановым задачам
 * манифеста. Манифест статичен и строится до конфигурации, поэтому всё, что зависит от
 * окружения, появляется здесь при сборке агентов (`agents(ctx)`).
 */
export interface PragmatikaRuntime {
  clock: Clock;
  state: WorkflowStateStore;
  orderCalc: OrderCalcDeps;
  prices: PricesDeps;
  /** Очередь задач: автоповтор файла диска из хуков конца хода. */
  scheduler?: Scheduler | undefined;
  /** Часовой пояс бизнеса (`BUSINESS_TIMEZONE`). */
  timezone: string;
  /** Предел возраста открытого заказа в сводке (`ORDER_DIGEST_OPEN_MAX_DAYS`). */
  orderDigestOpenMaxDays: number;
  /** Плановый мониторинг включён (`MONITORING_ENABLED`). */
  monitoringEnabled: boolean;
  priceDiskSyncEnabled: boolean;
  priceDiskInitialImportEnabled: boolean;
  /** Поиск по истории треда: подписи к файлам для сверки слов сотрудника (этап 9q). */
  conversationHistory?: ConversationHistorySearch | undefined;
  supplierCards?: SupplierCardsRuntime | undefined;
  mailProposals?: MailProposalsRuntime | undefined;
  /** Есть только при `CRM_SUPPLIERS_NIGHTLY_ENABLED=true`: без неё задача ничего не делает. */
  crmNightly?: CrmNightlyRuntime | undefined;
  /** Зависимости разовых команд владельца (`src/background-cli.ts`); службе не нужны. */
  background?: BackgroundCommands | undefined;
  /** Архив файлов чатов (этап 9s): чистка по сроку и объёму ежедневной задачей. */
  chatAttachments?: ChatAttachmentArchive | undefined;
  /** Реестр Минпромторга: клиент забора/разбора для суточной задачи и инструментов. */
  minpromtorg?: MinpromtorgRuntime | undefined;
  /** Читатель контрагентов Bitrix24 для сверки с реестром; нет портала - не задан. */
  contractors?: CrmContractorsReader | undefined;
  /**
   * Ночное дообогащение поставщиков (patch-143, Z4). Есть только при
   * `SUPPLIER_AUTO_ENRICH_ENABLED=true`: без него задача из очереди ничего не делает.
   */
  autoEnrich?: AutoEnrichDeps | undefined;
  /**
   * Портфолио с диска К в Диск Битрикс24: зависимости собираются при вызове (клиент портала не
   * создаётся при старте); нет портала или папки Диска - `build()` вернёт `undefined`.
   */
  portfolio?: PortfolioRuntime | undefined;
  /** Самоисцеление застрявших тредов (patch-199); нет - обязанность не подключена. */
  threadHealth?: ThreadHealthStore | undefined;
}

/** Портфолио с диска К: сборка зависимостей по требованию. */
export interface PortfolioRuntime {
  build(): PortfolioSyncDeps | undefined;
}

/** Один процесс - одно приложение: последняя сборка и есть действующая. */
let current: PragmatikaRuntime | undefined;

/** Запомнить состояние собранного приложения (вызывает только сборка агентов). */
export function setPragmatikaRuntime(runtime: PragmatikaRuntime): void {
  current = runtime;
}

/** Состояние приложения; `undefined`, пока агенты не собраны (кнопки тогда «не действуют»). */
export function pragmatikaRuntime(): PragmatikaRuntime | undefined {
  return current;
}

/** Сбросить состояние приложения (для тестов: процесс тестов общий на все файлы). */
export function clearPragmatikaRuntime(): void {
  current = undefined;
}
