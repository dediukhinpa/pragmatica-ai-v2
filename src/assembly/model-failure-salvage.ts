import { MastraAgentRuntime } from '@business-ai/adapters';
import { DomainError } from '@business-ai/core';
import type {
  AgentDeclaration,
  AgentEvent,
  AgentRunOptions,
  AgentRunResult,
  AgentRunSpec,
  AgentRuntime,
  AnyToolDefinition,
} from '@business-ai/core';
import { BUDGET_FINALIZED_EVENT, BUDGET_REFUSAL_MARK } from './site-budget-guard';

/**
 * Сбой модели в середине хода (бой 16.12, site-export, kind=format): ход умирал исключением, и
 * сотруднице не приходило ничего, хотя рабочая книга с уже записанными позициями лежала в
 * хранилище. Обёртка рантайма (прототип `MastraAgentRuntime`, как `empty-reply-guard.ts`)
 * ловит НЕповторяемый сбой модели в ходе сотрудника и вместо исключения отдаёт итог: код
 * (`salvage`) отправляет последний сохранённый файл и пишет честный текст. Ход не повторяется
 * молча: сотрудница видит, что произошло и что делать дальше.
 *
 * Книгу ходу находят отметки инструментов (`withWorkbookNotes`): по `workbookId` из входа или
 * результата любого инструмента агента. Платформа не меняется, инструменты ведут себя прежде.
 */

/** Событие журнала: сбой модели перехвачен, сотруднице отдан итог. */
export const MODEL_FAILURE_SALVAGED_EVENT = 'model_failure_salvaged';

/** Что сделал код со сбоем: отправлен частичный файл, нечего отправлять или не вышло. */
export type SalvageOutcome = 'file_sent' | 'file_already_sent' | 'nothing_written' | 'no_book';

/** Итог спасения: текст сотруднице и что случилось (для журнала). */
export interface Salvaged {
  text: string;
  outcome: SalvageOutcome;
}

/** Спасение по треду: отправить сохранённое и вернуть текст; `undefined` - агент не спасается. */
export type SalvageFn = (
  agentId: string,
  threadId: string,
  cause?: SalvageCause,
) => Promise<Salvaged | undefined>;

/** Причина спасения: сбой модели или исчерпанный предел шагов хода (жалоба .72). */
export type SalvageCause = 'model' | 'step_limit';

/** Часть текста ошибки платформы о пределе шагов (`stepLimitError`). */
const STEP_LIMIT_MARK = 'достигнут лимит шагов';

function causeOf(error: unknown): SalvageCause {
  return error instanceof Error && error.message.includes(STEP_LIMIT_MARK) ? 'step_limit' : 'model';
}

type GuardLog = (event: string, fields?: Record<string, string | number>) => void;

interface SalvageOptions {
  enabled: boolean;
  salvage?: SalvageFn | undefined;
  /** Итог хода с исчерпанным бюджетом результатов: файл и честные числа вместо текста модели. */
  budgetFinal?: SalvageFn | undefined;
  log?: GuardLog | undefined;
}

const current: SalvageOptions = {
  enabled: false,
  salvage: undefined,
  budgetFinal: undefined,
  log: undefined,
};

/** Рабочая книга последнего хода по треду: заполняют отметки инструментов. */
const bookByThread = new Map<string, string>();
/** Сколько тредов помним: старые вытесняются первыми. */
const MAX_TRACKED_THREADS = 1_000;
/** Приставка идентификатора рабочей книги (`newWorkbookId`). */
const WORKBOOK_ID_PREFIX = 'wb-';

/** Запомнить книгу треда. */
export function noteWorkbook(threadId: string, workbookId: string): void {
  bookByThread.delete(threadId);
  bookByThread.set(threadId, workbookId);
  if (bookByThread.size > MAX_TRACKED_THREADS) {
    const oldest = bookByThread.keys().next().value;
    if (oldest !== undefined) bookByThread.delete(oldest);
  }
}

/** Книга, с которой работал тред в этом процессе. */
export function workbookOfThread(threadId: string): string | undefined {
  return bookByThread.get(threadId);
}

function workbookIdOf(value: unknown): string | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const id = (value as { workbookId?: unknown }).workbookId;
  return typeof id === 'string' && id.startsWith(WORKBOOK_ID_PREFIX) ? id : undefined;
}

/** Обернуть инструменты: `workbookId` из входа и результата запоминается по треду. */
export function withWorkbookNotes(declaration: AgentDeclaration): AgentDeclaration {
  return {
    ...declaration,
    tools: declaration.tools.map(
      (tool): AnyToolDefinition => ({
        ...tool,
        execute: async (input, deps, context) => {
          const before = workbookIdOf(input);
          if (before !== undefined) noteWorkbook(context.threadId, before);
          const result = await tool.execute(input, deps, context);
          const after = workbookIdOf(result);
          if (after !== undefined) noteWorkbook(context.threadId, after);
          return result;
        },
      }),
    ),
  };
}

/** Ход сотрудника (то же правило, что у защиты от пустого ответа). */
function isEmployeeTurn(options: AgentRunOptions | undefined): boolean {
  const context = options?.context;
  if (context === undefined) return true;
  if (context.mode === 'call') return false;
  if ((context.depth ?? 0) > 0) return false;
  return context.initiator?.kind !== 'scheduler';
}

/**
 * Сбой модели, который не лечится повтором: ошибка внешнего сервиса без признака повтора
 * (формат ответа, отказ). Отмена хода, повторяемые сбои (их повторяет насос) и предметные отказы
 * инструментов не трогаются.
 */
export function isFatalModelFailure(error: unknown, options?: AgentRunOptions): boolean {
  if (options?.signal?.aborted === true) return false;
  if (!(error instanceof DomainError)) return false;
  if (error.retryable === true) return false;
  const kind = (error as { kind?: unknown }).kind;
  if (kind === 'cancelled') return false;
  return error.code === 'external_failure' || typeof kind === 'string';
}

/** Итог вместо исключения: текст сотруднице, ход закрыт как завершённый. */
async function salvagedResult(
  spec: AgentRunSpec,
  threadId: string,
  error: unknown,
  options: AgentRunOptions | undefined,
): Promise<AgentRunResult | undefined> {
  if (!current.enabled || current.salvage === undefined) return undefined;
  if (!isEmployeeTurn(options) || !isFatalModelFailure(error, options)) return undefined;
  let salvaged: Salvaged | undefined;
  try {
    salvaged = await current.salvage(spec.id, threadId, causeOf(error));
  } catch {
    // Сбой самого спасения не должен скрыть исходную ошибку: ход падает как раньше.
    return undefined;
  }
  if (salvaged === undefined) return undefined;
  const kind = (error as { kind?: unknown }).kind;
  try {
    current.log?.(MODEL_FAILURE_SALVAGED_EVENT, {
      agent: spec.id,
      outcome: salvaged.outcome,
      kind: typeof kind === 'string' ? kind : 'unknown',
    });
  } catch {
    // Журнал вторичен.
  }
  return { threadId, status: 'completed', output: salvaged.text };
}

/** Итог хода с исчерпанным бюджетом; без итога от кода остаётся ответ модели. */
async function budgetResult(
  spec: AgentRunSpec,
  threadId: string,
  original: AgentRunResult,
): Promise<AgentRunResult> {
  try {
    const final = await current.budgetFinal?.(spec.id, threadId);
    if (final === undefined) return original;
    current.log?.(BUDGET_FINALIZED_EVENT, { agent: spec.id, outcome: final.outcome });
    return { ...original, status: 'completed', output: final.text };
  } catch {
    // Сбой итога вторичен: уходит ответ модели, как раньше.
    return original;
  }
}

type WrappedMethods = Pick<AgentRuntime, 'run' | 'stream'>;
const INSTALLED = Symbol.for('pragmatika.modelFailureSalvage.installed');

/** Поток, в котором исключение посреди хода заменяется итогом `done`. */
async function* salvagingStream(
  spec: AgentRunSpec,
  threadId: string,
  options: AgentRunOptions | undefined,
  open: () => AsyncIterable<AgentEvent>,
): AsyncGenerator<AgentEvent> {
  try {
    if (current.budgetFinal === undefined) {
      yield* open();
      return;
    }
    let exhausted = false;
    for await (const event of open()) {
      if (event.type === 'tool_end' && event.summary.includes(BUDGET_REFUSAL_MARK)) {
        exhausted = true;
      }
      // После отказа по бюджету текст модели не уходит: итог соберёт код по журналу переноса.
      if (exhausted && event.type === 'text_delta') continue;
      if (exhausted && event.type === 'done') {
        const result = await budgetResult(spec, threadId, event.result);
        yield { type: 'text_delta', text: result.output };
        yield { type: 'done', result };
        return;
      }
      yield event;
    }
  } catch (error) {
    const result = await salvagedResult(spec, threadId, error, options);
    if (result === undefined) throw error;
    yield { type: 'text_delta', text: result.output };
    yield { type: 'done', result };
  }
}

function install(): void {
  const proto = MastraAgentRuntime.prototype as unknown as WrappedMethods &
    Record<symbol, boolean | undefined>;
  if (proto[INSTALLED] === true) return;
  const { run, stream } = proto;
  proto.run = async function salvagingRun(
    this: AgentRuntime,
    spec: AgentRunSpec,
    threadId: string,
    input: string,
    options?: AgentRunOptions,
  ): Promise<AgentRunResult> {
    try {
      return await run.call(this, spec, threadId, input, options);
    } catch (error) {
      const result = await salvagedResult(spec, threadId, error, options);
      if (result === undefined) throw error;
      return result;
    }
  };
  proto.stream = function salvagingStreamMethod(
    this: AgentRuntime,
    spec: AgentRunSpec,
    threadId: string,
    input: string,
    options?: AgentRunOptions,
  ): AsyncIterable<AgentEvent> {
    if (!current.enabled || !isEmployeeTurn(options)) {
      return stream.call(this, spec, threadId, input, options);
    }
    return salvagingStream(spec, threadId, options, () =>
      stream.call(this, spec, threadId, input, options),
    );
  };
  proto[INSTALLED] = true;
}

/** Настроить спасение (вызывает сборка агентов); выключатель действует сразу. */
export function configureModelFailureSalvage(options: SalvageOptions): void {
  current.enabled = options.enabled;
  current.salvage = options.salvage;
  current.budgetFinal = options.budgetFinal;
  current.log = options.log;
  install();
}
