import { failureName, type FailureLog } from '@business-ai/core';
import {
  TapCrmSuppliers,
  linkSuppliersToBitrix,
  type BitrixLinkStore,
} from './supplier-bitrix-link';
import type { RunLock } from './adapters/run-lock';
import {
  runSupplierCrmPass,
  type SupplierCrmSyncDeps,
  type SupplierCrmSyncOptions,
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
}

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

/** Собрать запуск прохода. */
export function createCrmSuppliersRunner(deps: CrmSuppliersRunnerDeps): CrmSuppliersRunner {
  const { pass, lock, missingMaxPercent, log } = deps;
  return {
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
