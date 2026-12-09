import { MastraAgentRuntime } from '@business-ai/adapters';
import type {
  AgentEvent,
  AgentRunOptions,
  AgentRunResult,
  AgentRunSpec,
  AgentRuntime,
} from '@business-ai/core';
import {
  forgetReplyItems,
  forgetUndelivered,
  missingInReply,
  pendingReplyItems,
  pendingReplyLines,
  replyAddendum,
  settleUndelivered,
  type FillReportMode,
  type ReportLog,
} from '../fill-report';

/**
 * Проверка доставки списка «заполнено / осталось» в конце хода сотрудника (п.11). Если список
 * или файл не дошли, код дописывает это к итоговому ответу: что бы ни написала модель,
 * сотрудник увидит и список, и то, что файл не отправлен. Приём тот же, что у
 * `empty-reply-guard.ts`: обёртки методов рантайма, платформа не меняется.
 *
 * Ход без ответа сотруднику (ошибка, остановка на вопросе, конец по инструменту) даёт ещё одну
 * попытку отправить список; не вышло - записи войдут в следующий ответ этого треда. Записи
 * живут в памяти процесса.
 *
 * Режим `reply` (patch-147): список перечисляет модель в своём ответе. Здесь же, в конце хода,
 * код сверяет: каждое место из «осталось» названо в ответе (нормализованно); упущенные
 * дописываются к ТОМУ ЖЕ ответу блоком «Ещё не заполнено: …», отдельного сообщения нет. Путь тот
 * же, что у поправки о недоставленном: итог хода (`run`/`resume` и `done` потока) меняется до
 * того, как канал отправит ответ. Так же сверяются строки системы (сегодняшняя дата договора
 * поставки, решение связного 09.12): нет строки в ответе - код дописывает её как есть.
 */

/** Событие журнала: недоставленное добавлено к ответу. */
export const FILL_REPORT_APPENDED_EVENT = 'fill_report_appended';
/** Событие журнала: в ответе модели упущены места «осталось» или строки системы, код дописал. */
export const FILL_REPORT_REPLY_COMPLETED_EVENT = 'fill_report_reply_completed';

/** Методы рантайма, которые оборачиваются. */
type GuardedMethods = Pick<AgentRuntime, 'run' | 'stream' | 'resume' | 'streamResume'>;

/** Метка на прототипе: обёртки уже стоят. */
const INSTALLED = Symbol.for('pragmatika.fillReportGuard.installed');

/** Настройка: обёртки читают её при каждом вызове. */
const current: { enabled: boolean; mode: FillReportMode; log: ReportLog | undefined } = {
  enabled: false,
  mode: 'separate',
  log: undefined,
};

/** Журнал вторичен: его сбой не меняет ответ. */
function logSafely(event: string, count: number): void {
  try {
    current.log?.(event, { count });
  } catch {
    // Журнал вторичен.
  }
}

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
  // separate: сверять нечего, путь прежний байт в байт.
  const reply = current.mode === 'reply';
  const expected = reply ? pendingReplyItems(threadId) : [];
  const lines = reply ? pendingReplyLines(threadId) : [];
  if (texts.length === 0 && expected.length === 0 && lines.length === 0) return result;
  if (result.status !== 'completed' || result.turnEndedByTool === true) return result;
  forgetUndelivered(threadId);
  forgetReplyItems(threadId);
  let output = result.output;
  const missing = missingInReply(output, expected);
  const missingLines = missingInReply(output, lines);
  if (missing.length > 0 || missingLines.length > 0) {
    logSafely(FILL_REPORT_REPLY_COMPLETED_EVENT, missing.length + missingLines.length);
    const addendum = replyAddendum(missing, missingLines);
    output = output.trim() === '' ? addendum : `${output}\n\n${addendum}`;
  }
  if (texts.length > 0) {
    logSafely(FILL_REPORT_APPENDED_EVENT, texts.length);
    const note = `Внимание, поправка системы к ответу выше.\n${texts.join('\n\n')}`;
    output = output.trim() === '' ? note : `${output}\n\n${note}`;
  }
  return output === result.output ? result : { ...result, output };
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

/**
 * Настроить проверку (вызывает сборка с флагами `DOCUMENTS_FILL_REPORT_ENABLED` и
 * `DOCUMENTS_FILL_REPORT_MODE`; режим не задан - `separate`, как раньше).
 */
export function configureFillReportGuard(options: {
  enabled: boolean;
  mode?: FillReportMode | undefined;
  log?: ReportLog | undefined;
}): void {
  current.enabled = options.enabled;
  current.mode = options.mode ?? 'separate';
  current.log = options.log;
  if (options.enabled) install();
}
