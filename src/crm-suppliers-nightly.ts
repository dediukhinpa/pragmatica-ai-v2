import {
  hasSlot,
  localDateKey,
  localHour,
  markSlot,
  type WorkflowStateStore,
} from '@business-ai/core';
import type { SupplierCrmStop } from './agents/suppliers/crm-sync';
import { sendCrmReport, type CrmReportDeps, type CrmReportOutcome } from './crm-suppliers-report';
import type { CrmSuppliersRunner } from './crm-suppliers-run';

/**
 * Ночное обновление базы поставщиков из CRM. Задача тикает раз в час, проход идёт один раз за
 * местные сутки: в заданный час или позже, если служба в этот час не работала. День отмечается
 * ДО прохода: падение посреди работы не запустит его в тот же день ещё раз, а следующий проход
 * всё равно читает список с начала.
 */

/** Час ночного прохода по умолчанию: сотрудники не работают, портал свободен. */
export const CRM_SUPPLIERS_NIGHTLY_HOUR = 3;
const MS_PER_MINUTE = 60_000;
/**
 * Время на проход. Платформа прерывает задачу через 15 минут: остаток уходит на завершение
 * последней порции и отчёт.
 */
export const CRM_SUPPLIERS_NIGHTLY_BUDGET_MS = 12 * MS_PER_MINUTE;
/** Имя обязанности в отметках дня. */
const DUTY = 'suppliers-crm-nightly';

/** Зависимости ночного прохода. */
export interface CrmSuppliersNightlyDeps extends CrmReportDeps {
  state: WorkflowStateStore;
  runner: CrmSuppliersRunner;
  /** Час запуска по местному времени (`CRM_SUPPLIERS_NIGHTLY_HOUR`). */
  hour: number;
}

/** Итог тика; `busy` день не занимает: проход повторится через час. */
export type CrmSuppliersNightlyOutcome =
  | { status: 'not_due' | 'already_done' | 'busy' }
  | {
      status: 'done';
      stoppedBy: SupplierCrmStop;
      scanned: number;
      created: number;
      enriched: number;
      conflicts: number;
      newlyMissing: number;
      report: CrmReportOutcome;
    };

/** Один тик ночной задачи. Ошибки базы пробрасываются вызывающему. */
export async function runCrmSuppliersNightly(
  deps: CrmSuppliersNightlyDeps,
  signal?: AbortSignal,
): Promise<CrmSuppliersNightlyOutcome> {
  const { state, clock, timezone, hour, runner } = deps;
  const now = clock.now();
  if (localHour(now, timezone) < hour) return { status: 'not_due' };
  const today = localDateKey(now, timezone);
  if (await hasSlot(state, DUTY, today)) return { status: 'already_done' };
  const outcome = await runner.run(
    { totalBudgetMs: CRM_SUPPLIERS_NIGHTLY_BUDGET_MS, signal },
    async () => {
      // Повторно, уже под блокировкой: второй процесс мог закончить проход между проверками.
      if (await hasSlot(state, DUTY, today)) return false;
      await markSlot(state, DUTY, today, now);
      return true;
    },
  );
  if (outcome.status === 'busy') return { status: 'busy' };
  if (outcome.status === 'skipped') return { status: 'already_done' };
  const { stoppedBy, scanned, created, enriched, conflicts, newlyMissing } = outcome.result;
  const report = await sendCrmReport(deps, outcome.result, signal);
  return {
    status: 'done',
    stoppedBy,
    scanned,
    created,
    enriched,
    conflicts,
    newlyMissing,
    report,
  };
}
