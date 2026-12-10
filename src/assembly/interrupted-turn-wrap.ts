import { MastraAgentRuntime } from '@business-ai/adapters';
import { DomainError } from '@business-ai/core';
import type {
  AgentEvent,
  AgentRunOptions,
  AgentRunResult,
  AgentRunSpec,
  AgentRuntime,
} from '@business-ai/core';

/**
 * Отметка прерванного хода сотрудника (patch-152, часть 2). Ход, упавший ошибкой (в том числе
 * пределом шагов `agent_step_limit`), платформа просто бросает наружу: насос отвечает «Не
 * получилось», а следующий ход ничего о сбое не знает и продолжает активную заявку молча. Хуков
 * конца хода у насоса нет, поэтому проект оборачивает методы рантайма на прототипе
 * `MastraAgentRuntime` (как `empty-reply-guard.ts`, `turn-runtime-wrap.ts`) и при ошибке хода
 * сотрудника зовёт `onInterrupted(threadId)`: агент заказов запоминает прерванный ход по
 * активной заявке треда. Ошибка уходит дальше без изменений; сбой отметки ход не меняет.
 *
 * Не трогаются: дочерние ходы (режим вызова, глубина больше нуля) и плановые запуски - их итог
 * читает код, а не сотрудник; поток, закрытый потребителем досрочно, - это не сбой.
 */

/** Событие журнала: отметить прерванный ход не удалось (только код ошибки). */
export const INTERRUPTED_MARK_FAILED_EVENT = 'interrupted_turn_mark_failed';

/** Журнал: только коды. */
type WrapLog = (event: string, fields?: Record<string, string | number>) => void;

/** Настройка отметки. */
export interface InterruptedTurnOptions {
  /** Что сделать с тредом, ход которого прерван; нет - обёртки передают всё как есть. */
  onInterrupted?: ((threadId: string) => Promise<void>) | undefined;
  log?: WrapLog | undefined;
}

type WrappedMethods = Pick<AgentRuntime, 'run' | 'stream' | 'resume' | 'streamResume'>;

/** Метка на прототипе: обёртки уже установлены. */
const INSTALLED = Symbol.for('pragmatika.interruptedTurn.installed');

const current: InterruptedTurnOptions = { onInterrupted: undefined, log: undefined };

/** Ход сотрудника (то же правило, что у защиты от пустого ответа). */
function isEmployeeTurn(options: AgentRunOptions | undefined): boolean {
  const context = options?.context;
  if (context === undefined) return true;
  if (context.mode === 'call') return false;
  if ((context.depth ?? 0) > 0) return false;
  return context.initiator?.kind !== 'scheduler';
}

/** Отметить прерванный ход; сбой отметки - только в журнал. */
async function noteInterrupted(threadId: string): Promise<void> {
  const mark = current.onInterrupted;
  if (mark === undefined) return;
  try {
    await mark(threadId);
  } catch (error) {
    try {
      current.log?.(INTERRUPTED_MARK_FAILED_EVENT, {
        code: error instanceof DomainError ? error.code : 'unexpected',
      });
    } catch {
      // Журнал вторичен.
    }
  }
}

/** `run`/`resume`: ошибка хода сотрудника отмечается и уходит дальше. */
async function watchedRun(
  threadId: string,
  options: AgentRunOptions | undefined,
  work: () => Promise<AgentRunResult>,
): Promise<AgentRunResult> {
  try {
    return await work();
  } catch (error) {
    if (isEmployeeTurn(options)) await noteInterrupted(threadId);
    throw error;
  }
}

/** Поток хода сотрудника: исключение при чтении отмечается и уходит дальше. */
async function* watchedStream(
  threadId: string,
  open: () => AsyncIterable<AgentEvent>,
): AsyncGenerator<AgentEvent> {
  try {
    yield* open();
  } catch (error) {
    await noteInterrupted(threadId);
    throw error;
  }
}

/** Установить обёртки на прототип рантайма (один раз за процесс). */
function install(): void {
  const proto = MastraAgentRuntime.prototype as unknown as WrappedMethods &
    Record<symbol, boolean | undefined>;
  if (proto[INSTALLED] === true) return;
  const { run, stream, resume, streamResume } = proto;
  proto.run = function interruptedRun(
    this: AgentRuntime,
    spec: AgentRunSpec,
    threadId: string,
    input: string,
    options?: AgentRunOptions,
  ): Promise<AgentRunResult> {
    return watchedRun(threadId, options, () => run.call(this, spec, threadId, input, options));
  };
  proto.resume = function interruptedResume(
    this: AgentRuntime,
    threadId: string,
    input: string,
    options?: AgentRunOptions,
  ): Promise<AgentRunResult> {
    return watchedRun(threadId, options, () => resume.call(this, threadId, input, options));
  };
  proto.stream = function interruptedStream(
    this: AgentRuntime,
    spec: AgentRunSpec,
    threadId: string,
    input: string,
    options?: AgentRunOptions,
  ): AsyncIterable<AgentEvent> {
    if (!isEmployeeTurn(options)) return stream.call(this, spec, threadId, input, options);
    return watchedStream(threadId, () => stream.call(this, spec, threadId, input, options));
  };
  proto.streamResume = function interruptedStreamResume(
    this: AgentRuntime,
    threadId: string,
    input: string,
    options?: AgentRunOptions,
  ): AsyncIterable<AgentEvent> {
    if (!isEmployeeTurn(options)) return streamResume.call(this, threadId, input, options);
    return watchedStream(threadId, () => streamResume.call(this, threadId, input, options));
  };
  proto[INSTALLED] = true;
}

/**
 * Настроить отметку (вызывает сборка агентов). Обёртки ставятся один раз; без `onInterrupted`
 * они передают всё как есть. Повторный вызов заменяет настройку.
 */
export function configureInterruptedTurn(options: InterruptedTurnOptions): void {
  current.onInterrupted = options.onInterrupted;
  current.log = options.log;
  install();
}
