import { failureName, isDomainError, type FailureLog } from '@business-ai/core';
import type { CrmSuppliersCursor, CrmSuppliersPage } from './kit/ports/crm-suppliers';
import {
  TapCrmSuppliers,
  linkSuppliersToBitrix,
  type BitrixLinkOutcome,
  type BitrixLinkStore,
} from './supplier-bitrix-link';
import type { RunLock } from './adapters/run-lock';
import {
  runSupplierCrmPass,
  type SupplierCrmSyncDeps,
  type SupplierCrmSyncOptions,
  type SupplierCrmStop,
  type SupplierCrmSyncResult,
} from './agents/suppliers/crm-sync';

/**
 * Единый запуск прохода по компаниям CRM: им пользуются и ночная задача, и ручная команда,
 * поэтому правила записи и защита от одновременных запусков у них одни.
 */

/** Имя блокировки прохода. */
export const CRM_SUPPLIERS_LOCK = 'suppliers-crm-sync';
const MS_PER_MINUTE = 60_000;
/** Срок блокировки: столько упавший процесс задерживает следующий запуск. */
export const CRM_SUPPLIERS_LOCK_TTL_MS = 5 * MS_PER_MINUTE;
/** Продление идёт заметно чаще срока: одна задержка блокировку не теряет. */
const LOCK_RENEW_MS = MS_PER_MINUTE;

/** Итог запуска: `busy` - идёт другой проход, `skipped` - отказался `beforeRun`. */
export type CrmSuppliersRunOutcome =
  | { status: 'done'; result: SupplierCrmSyncResult }
  | { status: 'busy' }
  | { status: 'skipped' };

/** Запуск прохода. `beforeRun` вызывается уже под блокировкой; `false` - не запускать. */
export interface CrmSuppliersRunner {
  run(
    options: SupplierCrmSyncOptions,
    beforeRun?: () => Promise<boolean>,
  ): Promise<CrmSuppliersRunOutcome>;
  /**
   * Только привязка к Битриксу (задача 201): читает список компаний (только чтение портала) и
   * ставит `bitrix_company_id`; карточки не создаёт и не дополняет, остального не пишет.
   * Нет у сборок без привязки.
   */
  linkOnly?(options: BitrixLinkOnlyOptions): Promise<BitrixLinkOnlyOutcome>;
}

/** Параметры разовой привязки. */
export interface BitrixLinkOnlyOptions {
  /** false - пробный: читает портал и считает, но в базу не пишет. */
  apply: boolean;
  signal?: AbortSignal | undefined;
}

/** Итог разовой привязки. */
export type BitrixLinkOnlyOutcome =
  | { status: 'busy' | 'unavailable' }
  | { status: 'done'; stoppedBy: string; link: BitrixLinkOutcome };

/** Размер порции чтения при разовой привязке (как у прохода). */
const LINK_ONLY_PAGE = 50;
/** Пауза между порциями, мс: как у прохода, чтобы не давить на портал. */
const LINK_ONLY_PAUSE_MS = 1_000;

/** Зависимости запуска. */
export interface CrmSuppliersRunnerDeps {
  pass: SupplierCrmSyncDeps;
  lock: RunLock;
  /** Порог подозрительной пропажи (`CRM_SUPPLIERS_MISSING_MAX_PERCENT`). */
  missingMaxPercent: number;
  log?: FailureLog | undefined;
  /** Период продления блокировки; подменяется в тестах. */
  renewMs?: number | undefined;
  /**
   * Привязка поставщиков к компаниям Битрикс24 (задача 201): проход читает портал через
   * прослойку, а после настоящего (не пробного) прохода по прочитанному ставится связь.
   * Запросов к порталу шаг не добавляет.
   */
  bitrixLink?: BitrixLinkStore | undefined;
}

/** Прочитать все компании всех проходов через прослойку; причина ранней остановки или `none`. */
async function readAllCompanies(
  tap: TapCrmSuppliers,
  signal: AbortSignal | undefined,
): Promise<string> {
  for (const pass of tap.passes) {
    let after: CrmSuppliersCursor | null = null;
    for (;;) {
      if (signal?.aborted === true) return 'cancelled';
      let page: CrmSuppliersPage;
      try {
        page = await tap.listSupplierCompanies({ pass, after, limit: LINK_ONLY_PAGE, signal });
      } catch (error) {
        // Сбой портала не роняет команду: привязка по неполному списку не делается.
        if (isDomainError(error)) return 'portal_failure';
        throw error;
      }
      if (!page.hasMore) break;
      const next = page.viewedUntil;
      // Чтение не сдвинулось - выходим, иначе цикл не кончится.
      if (next === null || (after !== null && next.modifiedAt === after.modifiedAt
        && next.id === after.id)) return 'budget';
      after = { modifiedAt: next.modifiedAt, id: next.id };
      await new Promise((resolve) => setTimeout(resolve, LINK_ONLY_PAUSE_MS));
    }
  }
  return 'none';
}

/** Собрать запуск прохода. */
export function createCrmSuppliersRunner(deps: CrmSuppliersRunnerDeps): CrmSuppliersRunner {
  const { pass, lock, missingMaxPercent, log } = deps;
  return {
    linkOnly: async (options) => {
      const store = deps.bitrixLink;
      if (store === undefined) return { status: 'unavailable' };
      const lease = await lock.acquire(CRM_SUPPLIERS_LOCK, CRM_SUPPLIERS_LOCK_TTL_MS);
      if (lease === null) {
        log?.('supplier_crm_sync_busy', {});
        return { status: 'busy' };
      }
      // Блокировку держим на время чтения; продление - как у прохода.
      const timer = setInterval(() => {
        lease.renew(CRM_SUPPLIERS_LOCK_TTL_MS).catch(() => undefined);
      }, deps.renewMs ?? LOCK_RENEW_MS);
      try {
        const tap = new TapCrmSuppliers(pass.crm);
        const stoppedBy = await readAllCompanies(tap, options.signal);
        // Пробный: «запись» ничего не пишет, но считает, сколько связей поставилось бы.
        const target: BitrixLinkStore = options.apply
          ? store
          : { listPage: (a, l) => store.listPage(a, l), setCompanyId: async () => true };
        const link = await linkSuppliersToBitrix(
          tap,
          { dryRun: false, stoppedBy: stoppedBy as SupplierCrmStop },
          target,
          options.apply ? log : undefined,
        );
        return { status: 'done', stoppedBy, link };
      } finally {
        clearInterval(timer);
        await lease.release().catch(() => undefined);
      }
    },
    run: async (options, beforeRun) => {
      const settings: SupplierCrmSyncOptions = {
        ...options,
        missingMaxPercent: options.missingMaxPercent ?? missingMaxPercent,
      };
      // Пробный проход не пишет ни в одну таблицу, в том числе блокировку.
      if (options.dryRun === true) {
        return { status: 'done', result: await runSupplierCrmPass(pass, settings) };
      }
      const lease = await lock.acquire(CRM_SUPPLIERS_LOCK, CRM_SUPPLIERS_LOCK_TTL_MS);
      if (lease === null) {
        log?.('supplier_crm_sync_busy', {});
        return { status: 'busy' };
      }
      const lost = new AbortController();
      const stop = (code: string): void => {
        if (lost.signal.aborted) return;
        log?.('supplier_crm_sync_lock_lost', { code });
        lost.abort();
      };
      // Блокировку не продлить - останавливаемся: её мог занять другой проход.
      const timer = setInterval(() => {
        lease
          .renew(CRM_SUPPLIERS_LOCK_TTL_MS)
          .then((held) => {
            if (!held) stop('taken');
          })
          .catch((error: unknown) => stop(failureName(error)));
      }, deps.renewMs ?? LOCK_RENEW_MS);
      const signal =
        options.signal === undefined
          ? lost.signal
          : AbortSignal.any([options.signal, lost.signal]);
      try {
        if (beforeRun !== undefined && !(await beforeRun())) return { status: 'skipped' };
        // Прослойка запоминает компании, которые проход всё равно читает (запросов не добавляет).
        const tap = deps.bitrixLink === undefined ? undefined : new TapCrmSuppliers(pass.crm);
        const result = await runSupplierCrmPass(
          tap === undefined ? pass : { ...pass, crm: tap },
          { ...settings, signal },
        );
        if (tap !== undefined && deps.bitrixLink !== undefined) {
          await linkSuppliersToBitrix(tap, result, deps.bitrixLink, log);
        }
        return { status: 'done', result };
      } finally {
        clearInterval(timer);
        // Не снялась - истечёт сама; итог прохода из-за этого не теряем.
        await lease.release().catch((error: unknown) => {
          log?.('supplier_crm_sync_unlock_failed', { code: failureName(error) });
        });
      }
    },
  };
}
