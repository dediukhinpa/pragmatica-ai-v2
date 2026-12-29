import {
  MONITORING_JOB,
  MONITORING_TICK_INTERVAL_MS,
  runMonitoringTick,
  signalDutyFailure,
  type DefaultJobsOptions,
  type JobHandler,
  type MonitoringDutySpec,
  type ProductionConfig,
} from '@business-ai/core/compose';
import type { ProjectSchedule, ScheduledTask } from '@business-ai/core';
import { DAY_MS, HOUR_MS } from './kit/domain/time';
import { DEFAULT_BUSINESS_TIMEZONE } from './kit/domain/monitoring';
import { saveRegistryIndex } from './minpromtorg-registry';
import { ORDER_CALC_AGENT_ID, type OrderCalcDeps } from './agents/order-calc';
import { runOrdersDigest } from './agents/order-calc/orders-digest';
import { PRICES_AGENT_ID, type PricesDeps } from './agents/prices';
import { runPriceRetryTick } from './agents/prices/disk-sync-retry';
import { runPriceDiskSync } from './agents/prices/price-disk-sync';
import { runPriceMailTriggers } from './agents/prices/price-mail-triggers';
import { runStalePriceFilesCheck } from './agents/prices/stale-price-files';
import { runSupplierMailProposals } from './agents/suppliers/mail-proposals';
import { auditChatAttachments, CHAT_ATTACHMENTS_PURGE_ACTION } from './assembly/chat-attachments';
import type { PragmatikaConfig } from './config';
import { settleBackgroundRuns } from './price-disk-settle';
import { runCrmSuppliersNightly } from './crm-suppliers-nightly';
import { runSupplierAutoEnrichTick } from './supplier-auto-enrich';
import { PORTFOLIO_MAX_UPLOADS_PER_TICK, runPortfolioSync } from './portfolio-disk-sync';
import { pragmatikaRuntime } from './runtime';
import { THREAD_HEALTH_DUTY, runThreadHealthDuty } from './thread-health';
import { PRICE_DISK_SYNC_TIME_ZONE, priceDiskSyncAt } from './price-disk-schedule';

/** Код причины файла, чей тред снят обязанностью мониторинга. */
const BACKGROUND_RELEASE_CODE = 'background_released';
/** Синхронизация цен с диска (диск - источник правды). */
export const PRICE_DISK_SYNC_JOB = 'prices.disk-sync';
/**
 * Часы прохода по диску (решение владельца 08.12: 06:00 и 22:00 МСК, настройка
 * `PRICE_DISK_SYNC_AT`). Читаются из окружения при загрузке: манифест статичен.
 */
export const PRICE_DISK_SYNC_AT: readonly string[] = priceDiskSyncAt(process.env);
/**
 * Пауза перед продолжением прохода, который не уложился во время запуска: между частями
 * очередь успевает взять другие задачи (ответы сотрудникам, запуски агента на файлы).
 */
export const PRICE_DISK_SYNC_CONTINUE_DELAY_MS = 60_000;
/**
 * Ночное обновление поставщиков из CRM (решение владельца 01.12 заменило «только вручную» от
 * 09.11). Ставится только по флагу, а обработчик есть всегда: задача в очереди переживает его
 * выключение.
 */
export const SUPPLIER_CRM_SYNC_JOB = 'suppliers.crm-sync';
/** Как часто тикает задача: проход идёт раз в сутки, тик только проверяет час и отметку дня. */
export const SUPPLIER_CRM_SYNC_TICK_INTERVAL_MS = HOUR_MS;
/** Очистка архива файлов чатов по сроку и по объёму (этап 9s). */
export const CHAT_ATTACHMENTS_PURGE_JOB = 'chat-attachments.purge';
/** Первая очистка после старта службы: не мешает запуску и приёму первых сообщений. */
export const CHAT_ATTACHMENTS_PURGE_FIRST_DELAY_MS = 15 * 60_000;
/** Обзор почты сотрудников: предложения завести карточки поставщиков. */
export const SUPPLIER_MAIL_PROPOSALS_JOB = 'suppliers.mail-proposals';
/** Суточный забор реестра Минпромторга (основной путь обновления индекса по ИНН). */
export const MINPROMTORG_REFRESH_JOB = 'suppliers.minpromtorg-refresh';
/** Часы забора реестра по поясу бизнеса: раз в сутки ночью, вне рабочего времени. */
export const MINPROMTORG_REFRESH_AT = ['04:00'] as const;
/** Как часто тикает обзор почты: проход раз в несколько суток, тик только проверяет слот. */
export const SUPPLIER_MAIL_PROPOSALS_TICK_INTERVAL_MS = HOUR_MS;

/**
 * Ночное дообогащение карточек поставщиков (patch-143, Z4). Тикает каждые полчаса; работа - только
 * в ночные часы, остальные тики ничего не читают.
 */
export const SUPPLIER_AUTO_ENRICH_JOB = 'suppliers.auto-enrich';
/** Презентации с диска К в портфолио карточек (за флагом `PORTFOLIO_DISK_SYNC_ENABLED`). */
export const PORTFOLIO_DISK_SYNC_JOB = 'suppliers.portfolio-disk-sync';
export const PORTFOLIO_DISK_SYNC_TICK_INTERVAL_MS = 6 * HOUR_MS;
/** Как часто тикает задача: тик работает до 12 минут, между тиками очередь свободна. */
export const SUPPLIER_AUTO_ENRICH_TICK_INTERVAL_MS = HOUR_MS / 2;

/** Предметные переменные из общей конфигурации (в `ProductionConfig` они не типизированы). */
function projectOf(config: ProductionConfig): Partial<PragmatikaConfig> {
  return (config.project ?? {}) as Partial<PragmatikaConfig>;
}

/**
 * Зависимости агентов для задач: те, что получила служба (`options.app.agentDeps`), иначе
 * снимок из сборки. В бою это один и тот же объект; тесты подменяют часы именно в службе.
 */
function orderCalcDepsOf(options: DefaultJobsOptions, fallback: OrderCalcDeps): OrderCalcDeps {
  return (options.app.agentDeps?.[ORDER_CALC_AGENT_ID] as OrderCalcDeps | undefined) ?? fallback;
}

function pricesDepsOf(options: DefaultJobsOptions, fallback: PricesDeps): PricesDeps {
  return (options.app.agentDeps?.[PRICES_AGENT_ID] as PricesDeps | undefined) ?? fallback;
}

/** Обязанности тика мониторинга: сводка по заказам и две проверки прайсов. */
function duties(options: DefaultJobsOptions, now: Date): readonly MonitoringDutySpec[] {
  const runtime = pragmatikaRuntime();
  if (runtime === undefined) return [];
  const { timezone } = runtime;
  const orderCalc = orderCalcDepsOf(options, runtime.orderCalc);
  const prices = pricesDepsOf(options, runtime.prices);
  const log = options.log ?? ((): void => undefined);
  const alert =
    options.chat === undefined || options.operatorThreadId === undefined
      ? undefined
      : { chat: options.chat, threadId: options.operatorThreadId };
  const tick = { timezone, log, audit: options.audit, alert, telemetry: options.app.telemetry };
  const health = runtime.threadHealth;
  return [
    {
      name: 'orders_digest',
      run: async () =>
        (
          await runOrdersDigest(orderCalc, {
            timezone,
            openMaxDays: runtime.orderDigestOpenMaxDays,
          })
        ).status,
    },
    {
      // patch-199: застрявшие приостановленные и зависшие треды снимаются, оператор получает число.
      name: THREAD_HEALTH_DUTY,
      run:
        health === undefined
          ? null
          : () =>
              runThreadHealthDuty(
                {
                  store: health,
                  state: runtime.state,
                  log,
                  signal: (code) => signalDutyFailure(tick, THREAD_HEALTH_DUTY, code, now),
                  settleBackground: (suspended) =>
                    settleBackgroundRuns(
                      prices,
                      options.app.scheduler,
                      [],
                      BACKGROUND_RELEASE_CODE,
                      suspended,
                    ),
                },
                now,
              ),
    },
    {
      name: 'stale_price_files',
      run: async () => (await runStalePriceFilesCheck(prices, { timezone })).status,
    },
    {
      name: 'price_mail_triggers',
      run: async () => {
        const run = await runPriceMailTriggers(prices, {
          timezone,
          supplierAttachmentMaxPerRun: prices.supplierAttachmentMaxPerRun,
        });
        // Итог просмотра - всегда, даже нулевой: молчание слота должно быть видно. Только счётчики.
        if (run.status === 'done') {
          log('price_mail_scan', {
            scanned: run.scanned,
            skipped_old: run.skippedOld,
            skipped_not_supplier: run.skippedForeign,
            name_ambiguous: run.nameAmbiguous,
            no_trigger: run.noTrigger,
            assessed: run.assessed,
            not_relevant: run.assessedNotRelevant,
            assess_deferred: run.assessDeferred,
            notified: run.notified,
            notified_by_name: run.notifiedByName,
          });
        }
        if (
          run.assessedNotRelevant > 0 ||
          run.assessorFailed > 0 ||
          run.supplierAttachmentMatched > 0
        ) {
          log('price_mail_assessment', {
            not_relevant: run.assessedNotRelevant,
            failed: run.assessorFailed,
            supplier_attachment_matched: run.supplierAttachmentMatched,
            supplier_attachment_deferred: run.supplierAttachmentDeferred,
          });
        }
        // Ящик с непереносимой ошибкой (отозван пароль): слот закрыт, оператору - сигнал.
        if (run.failed > 0) {
          await signalDutyFailure(tick, 'price_mail_triggers', 'mailbox_failed', now);
        }
        return run.status;
      },
    },
  ];
}

/** Обработчик тика мониторинга; регистрируется всегда, при выключенном флаге ничего не делает. */
function monitoringHandler(options: DefaultJobsOptions): JobHandler {
  return async (_task, now) => {
    const runtime = pragmatikaRuntime();
    if (runtime === undefined || !runtime.monitoringEnabled) return;
    const log = options.log ?? ((): void => undefined);
    const alert =
      options.chat === undefined || options.operatorThreadId === undefined
        ? undefined
        : { chat: options.chat, threadId: options.operatorThreadId };
    await runMonitoringTick(
      {
        timezone: runtime.timezone,
        log,
        audit: options.audit,
        alert,
        telemetry: options.app.telemetry,
      },
      duties(options, now),
      now,
    );
  };
}

/**
 * Ежедневная очистка архива файлов чатов: записи и файлы старше срока, затем вытеснение по
 * пределу объёма. Обработчик есть всегда (задача в очереди переживает выключение флага: уже
 * сохранённое должно уйти по сроку). В журнал и аудит идут только числа.
 */
function chatAttachmentsPurgeHandler(options: DefaultJobsOptions): JobHandler {
  return async (_task, now) => {
    const archive = pragmatikaRuntime()?.chatAttachments;
    if (archive === undefined) return;
    const purged = await archive.purge(now);
    const capped = await archive.enforceCap();
    const fields = {
      files: purged.files,
      records: purged.records,
      orphans: purged.orphans,
      bytes: purged.bytes,
      evicted: capped.evicted,
      evictedBytes: capped.bytes,
    };
    options.log?.('chat_attachments_purged', fields);
    await auditChatAttachments(
      options.audit,
      options.clock,
      CHAT_ATTACHMENTS_PURGE_ACTION,
      fields,
    );
  };
}

/** Метка прохода: из продолжения (payload), иначе плановый срез задачи «в часы дня». */
export function priceDiskSyncPassId(
  task: Pick<ScheduledTask, 'payload' | 'slotAt'>,
  now: Date,
): string {
  try {
    const parsed: unknown = JSON.parse(task.payload);
    if (typeof parsed === 'object' && parsed !== null && 'pass' in parsed) {
      const { pass } = parsed;
      if (typeof pass === 'string' && pass !== '') return pass;
    }
  } catch {
    // Пустой payload у плановой задачи: метка - срез расписания.
  }
  return task.slotAt ?? now.toISOString();
}

/** Идёт ли проход в этом процессе: второй (срез или продолжение) рядом не запускается. */
let diskSyncRunning = false;

/**
 * Синхронизация цен с диска: новые и изменённые прайсы ставятся агенту прайсов на импорт. Проход
 * два раза в сутки; проходы не накладываются (второй, пока идёт первый, пропускается: идущий и
 * его продолжения доделают всё). Не уложился во время запуска - остаток доделывает разовая
 * задача-продолжение того же прохода через минуту: таймаут обработчика (15 минут) не обрывает
 * проход, а очередь между частями свободна для других задач.
 */
function priceDiskSyncHandler(options: DefaultJobsOptions): JobHandler {
  return async (task, now, signal) => {
    const runtime = pragmatikaRuntime();
    if (runtime === undefined || !runtime.priceDiskSyncEnabled) return;
    const prices = pricesDepsOf(options, runtime.prices);
    if (prices.state === undefined) return;
    if (diskSyncRunning) {
      options.log?.('price_disk_pass_busy', {});
      return;
    }
    diskSyncRunning = true;
    try {
      await runDiskSyncPass(options, prices, runtime.priceDiskInitialImportEnabled, {
        pass: priceDiskSyncPassId(task, now),
        now,
        signal,
      });
    } finally {
      diskSyncRunning = false;
    }
  };
}

/** Один запуск прохода по диску, догрузка и, если не уложились, продолжение. */
async function runDiskSyncPass(
  options: DefaultJobsOptions,
  prices: PricesDeps,
  initialImport: boolean,
  run: { pass: string; now: Date; signal: AbortSignal | undefined },
): Promise<void> {
  // Запуски на файлы - обычные `agent.run`; итог файла закрывают хуки манифеста (G-8).
  const { scheduler } = options.app;
  const result = await runPriceDiskSync(prices, scheduler, {
    initialImport,
    passId: run.pass,
    signal: run.signal,
  });
  // Догрузка отложенных файлов (если владелец её запустил): все файлы попытки сразу.
  const retry = await runPriceRetryTick(prices, scheduler);
  const continued = result.deferred > 0;
  if (continued) {
    await scheduler.schedule(
      PRICE_DISK_SYNC_JOB,
      JSON.stringify({ pass: run.pass }),
      new Date(run.now.getTime() + PRICE_DISK_SYNC_CONTINUE_DELAY_MS),
      `${PRICE_DISK_SYNC_JOB}:continue:${run.pass}:${run.now.toISOString()}`,
    );
  }
  options.log?.('price_disk_sync', {
    ...(retry.enqueued + retry.skippedWritten + retry.remaining === 0 && !retry.summarySent
      ? {}
      : { retryEnqueued: retry.enqueued, retryRemaining: retry.remaining }),
    status: result.status,
    enqueued: result.enqueued,
    deferred: result.deferred,
    continued,
    // Только числа: названия поставщиков и файлов в журнал не идут.
    suppliersCreated: result.suppliersCreated ?? 0,
    suppliersAsked: result.suppliersAsked ?? 0,
    renamed: result.renamed ?? 0,
    supplierModelCalls: result.supplierModelCalls ?? 0,
    ...(result.initialImport === undefined ? {} : { initialImport: result.initialImport }),
  });
}

/** Обзор почты: без собранной обязанности (флаг выключен) ничего не делает и не пишет в журнал. */
function mailProposalsHandler(options: DefaultJobsOptions): JobHandler {
  return async () => {
    const proposals = pragmatikaRuntime()?.mailProposals;
    if (proposals === undefined) return;
    const result = await runSupplierMailProposals(proposals.deps, proposals.options);
    // Тик идёт раз в час, а проход - раз в несколько суток: «не время» в журнал не пишем.
    if (result.status !== 'done') return;
    options.log?.('supplier_mail_proposals', { ...result });
  };
}

/**
 * Суточный забор реестра Минпромторга: забор с источника (куковый обход бот-защиты в сервисе
 * документов), разбор в индекс по ИНН и запись в состояние. Осечка ожидаема (путь хрупкий),
 * поэтому не роняет задачу: повтор - завтра по расписанию. В журнал идут только счётчики.
 */
function minpromtorgRefreshHandler(options: DefaultJobsOptions): JobHandler {
  return async (_task, now) => {
    const runtime = pragmatikaRuntime();
    const minpromtorg = runtime?.minpromtorg;
    if (runtime === undefined || minpromtorg === undefined) return;
    try {
      const parsed = await minpromtorg.client.fetchIndex({
        url: minpromtorg.url,
        userAgent: minpromtorg.userAgent,
      });
      await saveRegistryIndex(runtime.state, {
        ...parsed,
        loadedAt: now.toISOString(),
        source: 'gisp',
      });
      options.log?.('minpromtorg_refresh', {
        innCount: parsed.innCount,
        rowCount: parsed.rowCount,
      });
    } catch (error) {
      options.log?.('minpromtorg_refresh_failed', {
        reason: error instanceof Error ? error.name : 'error',
      });
    }
  };
}

/**
 * Ночной проход по компаниям CRM. Флаг выключен - ничего не делает, даже не читает базу. В
 * журнал идут только счётчики и коды; ошибка базы пробрасывается, её повторит воркер.
 */
function supplierCrmSyncHandler(options: DefaultJobsOptions): JobHandler {
  return async (_task, _now, signal) => {
    const runtime = pragmatikaRuntime();
    const nightly = runtime?.crmNightly;
    if (runtime === undefined || nightly === undefined) return;
    const outcome = await runCrmSuppliersNightly(
      {
        state: runtime.state,
        clock: runtime.clock,
        timezone: runtime.timezone,
        runner: nightly.runner,
        hour: nightly.hour,
        chat: options.chat,
        threadId: nightly.reportThreadId,
        log: options.log,
      },
      signal,
    );
    // Тик идёт раз в час, проход - раз в сутки: «не время» и «уже сделано» в журнал не пишем.
    if (outcome.status !== 'done') return;
    const { status: _status, report, ...counters } = outcome;
    options.log?.('supplier_crm_sync', {
      ...counters,
      report: report.status,
      reportSent: report.sent,
      reportPending: report.pending,
    });
    if (outcome.stoppedBy !== 'none') {
      // Иначе сбой портала был бы виден только полем итога с классом `info`.
      options.log?.('supplier_crm_sync_incomplete', { reason: outcome.stoppedBy });
    }
  };
}

/** Тик переноса презентаций в портфолио; в журнал - только числа. */
function portfolioDiskSyncHandler(options: DefaultJobsOptions): JobHandler {
  return async () => {
    const deps = pragmatikaRuntime()?.portfolio?.build();
    if (deps === undefined) return;
    const result = await runPortfolioSync(deps, {
      apply: true,
      maxUploads: PORTFOLIO_MAX_UPLOADS_PER_TICK,
    });
    options.log?.('portfolio_disk_tick', {
      uploaded: result.uploaded,
      fieldWritten: result.fieldWritten,
    });
  };
}

/**
 * Ночное дообогащение поставщиков. Флаг выключен - ничего не делает и базу не читает. В журнал
 * идут только числа; вне ночных часов тик молчит.
 */
function supplierAutoEnrichHandler(options: DefaultJobsOptions): JobHandler {
  return async (_task, _now, signal) => {
    const deps = pragmatikaRuntime()?.autoEnrich;
    if (deps === undefined) return;
    const result = await runSupplierAutoEnrichTick(deps, signal);
    if (result.status === 'not_due') return;
    if (result.status === 'busy') {
      options.log?.('supplier_auto_enrich_busy', {});
      return;
    }
    const { status: _status, stopped, ...counters } = result;
    options.log?.('supplier_auto_enrich', { ...counters, stopped: stopped ?? 'done' });
  };
}

/**
 * Плановые задачи Прагматики. Обработчики регистрируются всегда (задача в очереди переживает
 * выключение флага), повторяющаяся постановка - только при включённом флаге (`enabled`).
 */
export const PROJECT_SCHEDULES: readonly ProjectSchedule[] = [
  {
    name: MONITORING_JOB,
    handler: monitoringHandler,
    repeat: { everyMs: MONITORING_TICK_INTERVAL_MS },
    enabled: (config) => config.agents.monitoringEnabled,
  },
  {
    name: PRICE_DISK_SYNC_JOB,
    handler: priceDiskSyncHandler,
    // Два раза в сутки в часы по МСК (решение владельца 08.12), а не каждые 10 минут.
    repeat: { dailyAt: PRICE_DISK_SYNC_AT, timeZone: PRICE_DISK_SYNC_TIME_ZONE },
    enabled: (config) => projectOf(config).PRICE_DISK_SYNC_ENABLED === 'true',
  },
  {
    name: SUPPLIER_MAIL_PROPOSALS_JOB,
    handler: mailProposalsHandler,
    repeat: { everyMs: SUPPLIER_MAIL_PROPOSALS_TICK_INTERVAL_MS },
    enabled: (config) => projectOf(config).SUPPLIER_MAIL_PROPOSALS_ENABLED === 'true',
  },
  {
    name: CHAT_ATTACHMENTS_PURGE_JOB,
    handler: chatAttachmentsPurgeHandler,
    repeat: { everyMs: DAY_MS, firstRunDelayMs: CHAT_ATTACHMENTS_PURGE_FIRST_DELAY_MS },
    enabled: (config) => projectOf(config).CHAT_ATTACHMENTS_STORE_ENABLED === 'true',
  },
  {
    name: MINPROMTORG_REFRESH_JOB,
    handler: minpromtorgRefreshHandler,
    repeat: { dailyAt: MINPROMTORG_REFRESH_AT, timeZone: DEFAULT_BUSINESS_TIMEZONE },
    enabled: (config) => projectOf(config).MINPROMTORG_REFRESH_ENABLED === 'true',
  },
  {
    name: SUPPLIER_CRM_SYNC_JOB,
    handler: supplierCrmSyncHandler,
    repeat: { everyMs: SUPPLIER_CRM_SYNC_TICK_INTERVAL_MS },
    enabled: (config) => projectOf(config).CRM_SUPPLIERS_NIGHTLY_ENABLED === 'true',
  },
  {
    name: SUPPLIER_AUTO_ENRICH_JOB,
    handler: supplierAutoEnrichHandler,
    repeat: { everyMs: SUPPLIER_AUTO_ENRICH_TICK_INTERVAL_MS },
    enabled: (config) => projectOf(config).SUPPLIER_AUTO_ENRICH_ENABLED === 'true',
  },
  {
    name: PORTFOLIO_DISK_SYNC_JOB,
    handler: portfolioDiskSyncHandler,
    repeat: { everyMs: PORTFOLIO_DISK_SYNC_TICK_INTERVAL_MS },
    enabled: (config) => projectOf(config).PORTFOLIO_DISK_SYNC_ENABLED === 'true',
  },
];
