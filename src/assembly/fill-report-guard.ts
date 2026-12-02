import { MastraAgentRuntime } from '@business-ai/adapters';
import type {
  AgentEvent,
  AgentRunOptions,
  AgentRunResult,
  AgentRunSpec,
  AgentRuntime,
} from '@business-ai/core';
import { forgetUndelivered, settleUndelivered, type ReportLog } from '../fill-report';

/**
 * Проверка доставки списка «заполнено / осталось» в конце хода сотрудника (п.11). Если список
 * или файл не дошли, код дописывает это к итоговому ответу: что бы ни написала модель,
 * сотрудник увидит и список, и то, что файл не отправлен. Приём тот же, что у
 * `empty-reply-guard.ts`: обёртки методов рантайма, платформа не меняется.
 *
 * Ход без ответа сотруднику (ошибка, остановка на вопросе, конец по инструменту) даёт ещё одну
 * попытку отправить список; не вышло - записи войдут в следующий ответ этого треда. Записи
 * живут в памяти процесса.
 */

/** Событие журнала: недоставленное добавлено к ответу. */
export const FILL_REPORT_APPENDED_EVENT = 'fill_report_appended';

/** Методы рантайма, которые оборачиваются. */
type GuardedMethods = Pick<AgentRuntime, 'run' | 'stream' | 'resume' | 'streamResume'>;

/** Метка на прототипе: обёртки уже стоят. */
const INSTALLED = Symbol.for('pragmatika.fillReportGuard.installed');

/** Настройка: обёртки читают её при каждом вызове. */
const current: { enabled: boolean; log: ReportLog | undefined } = {
  enabled: false,
  log: undefined,
};

/** Ход сотрудника (то же правило, что у защиты от пустого ответа). */
function isEmployeeTurn(options: AgentRunOptions | undefined): boolean {
  const context = options?.context;
  if (context === undefined) return true;
  if (context.mode === 'call' || (context.depth ?? 0) > 0) return false;
  return context.initiator?.kind !== 'scheduler';
}

/** Итог хода с поправкой кода, если что-то не дошло. */
export async function withUndelivered(
  result: AgentRunResult,
  threadId: string,
  options: AgentRunOptions | undefined,
): Promise<AgentRunResult> {
  if (!current.enabled || !isEmployeeTurn(options)) return result;
  const texts = [...new Set(await settleUndelivered(threadId))];
  if (texts.length === 0) return result;
  if (result.status !== 'completed' || result.turnEndedByTool === true) return result;
  forgetUndelivered(threadId);
  try {
    current.log?.(FILL_REPORT_APPENDED_EVENT, { count: texts.length });
  } catch {
    // Журнал вторичен.
  }
  const note = `Внимание, поправка системы к ответу выше.\n${texts.join('\n\n')}`;
  return { ...result, output: result.output.trim() === '' ? note : `${result.output}\n\n${note}` };
}

/** Выполнить ход с поправкой; ход с ошибкой тоже даёт списку ещё одну попытку. */
async function guardRun(
  work: () => Promise<AgentRunResult>,
  threadId: string,
  options: AgentRunOptions | undefined,
): Promise<AgentRunResult> {
  try {
    return await withUndelivered(await work(), threadId, options);
  } catch (error) {
    if (current.enabled && isEmployeeTurn(options)) await settleUndelivered(threadId);
    throw error;
  }
}

/** Поток событий с поправкой в завершающем `done`. */
async function* guardEvents(
  events: AsyncIterable<AgentEvent>,
  threadId: string,
  options: AgentRunOptions | undefined,
): AsyncGenerator<AgentEvent> {
  try {
    for await (const event of events) {
      yield event.type === 'done'
        ? { type: 'done', result: await withUndelivered(event.result, threadId, options) }
        : event;
    }
  } catch (error) {
    if (current.enabled && isEmployeeTurn(options)) await settleUndelivered(threadId);
    throw error;
  }
}

/** Установить обёртки на прототип рантайма (один раз за процесс). */
function install(): void {
  const proto = MastraAgentRuntime.prototype as unknown as GuardedMethods &
    Record<symbol, boolean | undefined>;
  if (proto[INSTALLED] === true) return;
  const { run, stream, resume, streamResume } = proto;
  proto.run = async function reportedRun(
    this: AgentRuntime,
    spec: AgentRunSpec,
    threadId: string,
    input: string,
    options?: AgentRunOptions,
  ): Promise<AgentRunResult> {
    return guardRun(() => run.call(this, spec, threadId, input, options), threadId, options);
  };
  proto.stream = function reportedStream(
    this: AgentRuntime,
    spec: AgentRunSpec,
    threadId: string,
    input: string,
    options?: AgentRunOptions,
  ): AsyncIterable<AgentEvent> {
    const events = stream.call(this, spec, threadId, input, options);
    return guardEvents(events, threadId, options);
  };
  proto.resume = async function reportedResume(
    this: AgentRuntime,
    threadId: string,
    input: string,
    options?: AgentRunOptions,
  ): Promise<AgentRunResult> {
    return guardRun(() => resume.call(this, threadId, input, options), threadId, options);
  };
  proto.streamResume = function reportedStreamResume(
    this: AgentRuntime,
    threadId: string,
    input: string,
    options?: AgentRunOptions,
  ): AsyncIterable<AgentEvent> {
    const events = streamResume.call(this, threadId, input, options);
    return guardEvents(events, threadId, options);
  };
  proto[INSTALLED] = true;
}

/** Настроить проверку (вызывает сборка с флагом `DOCUMENTS_FILL_REPORT_ENABLED`). */
export function configureFillReportGuard(options: {
  enabled: boolean;
  log?: ReportLog | undefined;
}): void {
  current.enabled = options.enabled;
  current.log = options.log;
  if (options.enabled) install();
}
