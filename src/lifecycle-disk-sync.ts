import {
  AGENT_RUN_JOB,
  type ProductionConfig,
  type ProjectJobHooks,
} from '@business-ai/core/compose';
import { PRICES_AGENT_ID } from './agents/prices';
import { NO_FINAL_ACTION_CODE, closeUnreportedDiskSyncRun } from './agents/prices/disk-sync-close';
import type { PragmatikaConfig } from './config';
import { settleDiskRun, type RunDelivery } from './price-disk-settle';
import { pragmatikaRuntime } from './runtime';

/**
 * Итог файла при импорте с диска (`settleDiskRun`) и тред
 * вопросов агента прайсов - через штатные точки платформы 1.0.1 (G-8): хуки манифеста
 * `jobHooks` и `waitThreadByAgentOf`. Запуск агента на файл диска - обычная задача `agent.run`.
 */

/** Что нужно от payload задачи запуска агента. */
interface RunPayload {
  threadId: string;
  delivery: RunDelivery;
}

/** Тред и постановка из payload; `undefined`, если payload не разбирается. */
function runOf(payload: string): RunPayload | undefined {
  try {
    const parsed: unknown = JSON.parse(payload);
    if (typeof parsed !== 'object' || parsed === null) return undefined;
    const { threadId, diskHash, diskAttempt } = parsed as Record<string, unknown>;
    if (typeof threadId !== 'string') return undefined;
    const hash = typeof diskHash === 'string' ? diskHash : undefined;
    const attempt = typeof diskAttempt === 'number' ? diskAttempt : 1;
    return { threadId, delivery: { hash, attempt } };
  } catch {
    return undefined;
  }
}

/**
 * Довести файл треда до итога. Зависимости берутся у собранного приложения; пока оно не
 * собрано, делать нечего. Без зависимостей агента прайсов закрывается только итог первичного
 * импорта. Сбой уходит платформе: она пишет его в журнал (`job_hook_failed`) и не даёт ему
 * подменить исход задачи.
 */
async function closeRun(task: { payload: string }, threadId: string, code: string): Promise<void> {
  const runtime = pragmatikaRuntime();
  if (runtime === undefined) return;
  const { prices, scheduler, state, clock } = runtime;
  if (prices === undefined) {
    await closeUnreportedDiskSyncRun({ state, clock }, threadId, code);
    return;
  }
  await settleDiskRun(prices, scheduler, threadId, code, runOf(task.payload)?.delivery);
}

/**
 * Хуки конца задач (манифест `jobHooks`). Ход закончился (тред не приостановлен) или воркер
 * снял задачу запуска агента (попытки кончились, ошибка неповторяемая, таймаут) - файл треда
 * доводится до итога (`settleDiskRun`). Чужие задачи и треды (не диска) не трогаются.
 */
export const diskSyncJobHooks: ProjectJobHooks = {
  afterAgentRun: ({ task, threadId }) => closeRun(task, threadId, NO_FINAL_ACTION_CODE),
  onJobGivenUp: async ({ task, code }) => {
    if (task.name !== AGENT_RUN_JOB) return;
    const run = runOf(task.payload);
    if (run !== undefined) await closeRun(task, run.threadId, code);
  },
};

/**
 * Треды вопросов плановых запусков (манифест `waitThreadByAgentOf`): агент прайсов спрашивает и
 * напоминает в треде ответственного (`PRICE_RESPONSIBLE_THREAD_ID`), иначе менеджера
 * (`MANAGER_THREAD_ID`), иначе владельца платформы - как `responsibleThread` зависимостей агента.
 */
export function pricesWaitThreadOf(config: ProductionConfig): Readonly<Record<string, string>> {
  const project = (config.project ?? {}) as Partial<PragmatikaConfig>;
  const thread =
    project.PRICE_RESPONSIBLE_THREAD_ID ??
    project.MANAGER_THREAD_ID ??
    config.agents.ownerThreadId;
  return { [PRICES_AGENT_ID]: thread };
}
