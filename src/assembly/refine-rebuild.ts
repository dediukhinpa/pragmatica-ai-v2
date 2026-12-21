import type { WorkflowStateStore } from '@business-ai/core';
import type { OrderCalcDeps } from '../agents/order-calc/deps';
import { loadProposal } from '../agents/order-calc/state';
import { freshPending, type Pending } from '../search-mode-intent';
import { TO_MODEL, type DirectCall, type DirectPlan } from './direct-tool-call';

/**
 * Пересбор подбора по уточнению заявки кодом (.82, S6.3). Код прочитал реплику как уточнение
 * текущей заявки и поставил справку «пересобери подбор»; модель её не выполнила (позвала поиск
 * файлов диска и пересказала старый список). Ход не заканчивается без `buildShortlist` по этой
 * заявке: охрана итога (`tool-summary-guard`, семейство `refine`) отбрасывает такой итог и
 * первым повтором отдаёт ход коду: поиск по источникам, `buildShortlist` и показ списка идут
 * вызовами инструментов, как у вызова моделью. Без прямого вызова (выключен) повтор идёт через
 * модель с принуждением; после одного повтора - честная фраза.
 */

/** Инструменты цепочки пересбора (имена агента заказов). */
const SEARCH_BASE_TOOL = 'searchKnowledgeSuppliers';
const SEARCH_WEB_TOOL = 'searchWeb';
const BUILD_TOOL = 'buildShortlist';
const SHOW_TOOL = 'askManagerToChoose';

/** Семейство охраны итога: ход по уточнению обязан позвать `buildShortlist`. */
export const REFINE_FAMILY_ID = 'refine';

export const REFINE_FAIL_TEXT =
  'Не получилось пересобрать подбор по вашему уточнению. Повторите, пожалуйста, запрос.';

/** Идёт повтор хода, где пересбор делает код (отметка ставится охраной итога). */
const refineRetries = new Set<string>();

export function markRefineRetry(threadId: string): void {
  refineRetries.add(threadId);
}

export function clearRefineRetry(threadId: string): void {
  refineRetries.delete(threadId);
}

export function isRefineRetry(threadId: string): boolean {
  return refineRetries.has(threadId);
}

/**
 * Список «только база» по заявке уже показан: сохранённый шорт-лист собран из базы, интернет и
 * канал в нём не искались. По тем же условиям (реплика сменила только источник) пересборка
 * ничего не изменит: достаточно ответа про источник.
 */
async function baseOnlyListShown(
  deps: OrderCalcDeps,
  requestId: string,
): Promise<boolean> {
  const proposal = await loadProposal(deps, requestId).catch(() => null);
  if (proposal === null || proposal.entries.length === 0) return false;
  const others = proposal.sources.filter((item) => item.source !== 'knowledge');
  return (
    proposal.sources.some((item) => item.source === 'knowledge' && item.status === 'ok') &&
    others.every((item) => item.status === 'not_searched')
  );
}

/**
 * Идентификатор заявки, по которой ход обязан пересобрать подбор, или `undefined`: уточнения нет,
 * оно устарело либо пересборка не нужна (S6.5: «давай начнём с 1С» при показанном списке только
 * из базы по тем же условиям).
 */
export async function refineRebuildRequired(
  store: WorkflowStateStore,
  deps: OrderCalcDeps,
  threadId: string,
  now: Date,
): Promise<string | undefined> {
  const pending = await freshPending(store, threadId, now);
  // Вопрос «по прежней заявке или новая?» пересбора не требует (F19).
  if (pending === null || pending.kind === 'ask') return undefined;
  if (pending.kind === 'base' && pending.sourceOnly === true) {
    if (await baseOnlyListShown(deps, pending.requestId)) return undefined;
  }
  return pending.requestId;
}

/** Результат инструмента - объект (отказ платформы или сбой приходит иначе). */
function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/** Цепочка вызовов по виду уточнения (источники, сбор списка, показ). */
function chainOf(pending: Pending, withWeb: boolean): string[] {
  if (pending.kind === 'web') return [SEARCH_WEB_TOOL, BUILD_TOOL, SHOW_TOOL];
  if (pending.kind === 'base') return [SEARCH_BASE_TOOL, BUILD_TOOL, SHOW_TOOL];
  return [SEARCH_BASE_TOOL, ...(withWeb ? [SEARCH_WEB_TOOL] : []), BUILD_TOOL, SHOW_TOOL];
}

/**
 * План повтора: пересбор кодом. Только когда охрана итога отметила повтор. Модель в ходе не
 * участвует; показ списка заканчивает ход сам, отказ инструмента в цепочке объясняет модель.
 */
export async function directRefinePlan(
  store: WorkflowStateStore,
  threadId: string,
  now: Date,
  toolNames: ReadonlySet<string>,
): Promise<DirectPlan | undefined> {
  if (!isRefineRetry(threadId)) return undefined;
  const pending = await freshPending(store, threadId, now);
  if (pending === null || pending.kind === 'ask') return undefined;
  const { requestId } = pending;
  const chain = chainOf(pending, toolNames.has(SEARCH_WEB_TOOL)).filter((tool) =>
    toolNames.has(tool),
  );
  const first = chain[0];
  if (first === undefined || !chain.includes(BUILD_TOOL)) return undefined;
  const argumentsOf = (tool: string, results: readonly unknown[]): DirectCall | undefined => {
    if (tool === BUILD_TOOL) {
      const source = pending.kind === 'refine' ? {} : { source: pending.kind };
      return { tool, arguments: { requestId, ...source } };
    }
    if (tool === SHOW_TOOL) {
      const built = results[chain.indexOf(BUILD_TOOL)];
      const version = isObject(built) ? built['version'] : undefined;
      return typeof version === 'string' && version !== ''
        ? { tool, arguments: { requestId, version } }
        : undefined;
    }
    return { tool, arguments: { requestId } };
  };
  return {
    tool: first,
    arguments: { requestId },
    next: async (results) => {
      const tool = chain[results.length];
      return tool === undefined ? undefined : argumentsOf(tool, results);
    },
    answer: () => TO_MODEL,
    failText: REFINE_FAIL_TEXT,
  };
}
