import { MastraAgentRuntime } from '@business-ai/adapters';
import type {
  AgentEvent,
  AgentRunOptions,
  AgentRunResult,
  AgentRunSpec,
  AgentRuntime,
} from '@business-ai/core';
import { readFillAttempt } from '../agents/site-export/photo-rows';
import { readLastSend } from '../agents/site-export/send-ledger';
import { readLastWorkbookId } from '../agents/site-export/template-store';
import type { SiteExportDeps } from '../agents/site-export/deps';
import type { ReportLog } from '../fill-report';

/**
 * Ложный успех в боте сайта (.71). Если в ходе была попытка заполнить книгу, а файл сотруднику
 * не ушёл (отправка отклонена защитой, ошибка отправки, заполнение не дописано), слова модели
 * «Готово», «Файл отправлен» не доходят до сотрудника: фразы с заявкой на успех убираются, а
 * вместо них код пишет, что файл не отправлен, и причину. Решение общее и по состоянию, не по
 * словам поставщиков: попытка заполнения и выдача читаются из записей книги (те же, что у
 * защиты отправки и у `finishSiteTurn`). Приём тот же, что у `fill-report-guard.ts`: обёртки
 * методов рантайма, платформа не меняется. Ответ без заявки на успех не трогается.
 */

/** Событие журнала: слова об успехе заменены пояснением, что файл не отправлен. */
export const SITE_FALSE_DONE_EVENT = 'site_false_done_replaced';

/** Заявка на успех: готово, отправлено, вот файл. */
const SUCCESS_CLAIM = new RegExp(
  [
    'готов',
    'отправлен',
    'отправил',
    'выслал',
    'высыла',
    'вот\\s+(?:ваш\\s+|твой\\s+)?(?:файл|книг|шаблон)',
    'во\\s+вложени',
    'прикрепил',
  ].join('|'),
  'iu',
);
/** Модель уже честно говорит, что файла нет: ответ не меняем. */
const HONEST_REFUSAL = new RegExp(
  [
    'не\\s+(?:был\\s+)?(?:отправ|выслан|удалось|смог|могу|готов|прикреп)',
    'отказ',
    'не\\s+дошёл',
    'не\\s+дошел',
  ].join('|'),
  'iu',
);

/** Причины, которые код называет сотруднику (простыми словами, без слов поставщиков). */
export const SITE_NOT_SENT_REASONS = {
  wroteNothing:
    'не получилось перенести строки из прайса в шаблон. Напишите «продолжи», попробую ещё раз.',
  notSent:
    'таблица заполнена, но отправить файл не получилось. Напишите «продолжи», отправлю ещё раз.',
} as const;
const NOT_SENT_PREFIX = 'Файл не отправлен: ';

/** Что нужно проверке: состояние агента сайта и журнал. */
export interface SiteFalseDoneConfig {
  agentId: string;
  deps: SiteExportDeps;
  log?: ReportLog | undefined;
}

let config: SiteFalseDoneConfig | undefined;

/** Снимок записей треда на начало хода. */
interface TurnSnapshot {
  workbookId: string | null;
  attemptKey: string;
  sendKey: string;
}

async function snapshot(deps: SiteExportDeps, threadId: string): Promise<TurnSnapshot> {
  const workbookId = await readLastWorkbookId(deps, threadId);
  if (workbookId === null) return { workbookId, attemptKey: '', sendKey: '' };
  const attempt = await readFillAttempt(deps, workbookId);
  const send = await readLastSend(deps, workbookId);
  return {
    workbookId,
    attemptKey: attempt === null ? '' : `${workbookId}:${attempt.turnNumber}`,
    sendKey: send === null ? '' : `${workbookId}:${send.revision}:${send.sends}:${send.turnNumber}`,
  };
}

/** Ход сотрудника (не плановый и не вложенный вызов агента). */
function isEmployeeTurn(options: AgentRunOptions | undefined): boolean {
  const context = options?.context;
  if (context === undefined) return true;
  if (context.mode === 'call' || (context.depth ?? 0) > 0) return false;
  return context.initiator?.kind !== 'scheduler';
}

/** Предложения ответа. */
function sentencesOf(output: string): string[] {
  return output.split(/(?<=[.!?])\s+|\n+/u).filter((part) => part.trim() !== '');
}

/** Предложение - заявка на успех: слова об успехе есть, честного отказа в нём нет. */
function isFalseClaim(sentence: string): boolean {
  return SUCCESS_CLAIM.test(sentence) && !HONEST_REFUSAL.test(sentence);
}

/** Ответ без заявок на успех (честные предложения и прочее содержание сохраняются). */
function withoutClaims(output: string): string {
  return sentencesOf(output)
    .filter((part) => !isFalseClaim(part))
    .join(' ')
    .trim();
}

/** Причина, если в ходе была попытка заполнения, а файл не ушёл; иначе null. */
async function unsentReason(
  deps: SiteExportDeps,
  start: TurnSnapshot,
  threadId: string,
): Promise<string | null> {
  const end = await snapshot(deps, threadId);
  const attempted = end.attemptKey !== '' && end.attemptKey !== start.attemptKey;
  const sent = end.sendKey !== start.sendKey;
  if (!attempted || sent || end.workbookId === null) return null;
  const attempt = await readFillAttempt(deps, end.workbookId);
  return attempt?.wrote === true
    ? SITE_NOT_SENT_REASONS.notSent
    : SITE_NOT_SENT_REASONS.wroteNothing;
}

/** Поправка ответа: исходный итог, если проверять нечего или всё честно. */
export async function correctFalseDone(
  result: AgentRunResult,
  start: TurnSnapshot | undefined,
  threadId: string,
): Promise<AgentRunResult> {
  if (config === undefined || start === undefined) return result;
  if (result.status !== 'completed' || result.turnEndedByTool === true) return result;
  try {
    if (!sentencesOf(result.output).some(isFalseClaim)) return result;
    const reason = await unsentReason(config.deps, start, threadId);
    if (reason === null) return result;
    const rest = withoutClaims(result.output);
    const note = `${NOT_SENT_PREFIX}${reason}`;
    config.log?.(SITE_FALSE_DONE_EVENT, { replaced: 1 });
    return { ...result, output: rest === '' ? note : `${note}\n\n${rest}` };
  } catch {
    // Проверка вторична: сбой чтения записей ответ не меняет.
    return result;
  }
}

/** Снимок на начало хода; не ход сотрудника сайта - undefined. */
async function begin(
  spec: { id: string } | undefined,
  threadId: string,
  options: AgentRunOptions | undefined,
): Promise<TurnSnapshot | undefined> {
  if (config === undefined || !isEmployeeTurn(options)) return undefined;
  if (spec !== undefined && spec.id !== config.agentId) return undefined;
  try {
    return await snapshot(config.deps, threadId);
  } catch {
    return undefined;
  }
}

type GuardedMethods = Pick<AgentRuntime, 'run' | 'stream' | 'resume' | 'streamResume'>;
const INSTALLED = Symbol.for('pragmatika.siteFalseDoneGuard.installed');

/**
 * Поток: пока в ходе есть попытка заполнения без выданного файла, куски текста удерживаются, а
 * не уходят в черновик ответа, чтобы сотрудник не увидел ложную фразу. Состояние перечитывается
 * после каждого инструмента. В конце ход либо поправлен (удержанное не выдаётся, итог несёт
 * пояснение), либо удержанное выдаётся как есть.
 */
export async function* guardSiteEvents(
  events: AsyncIterable<AgentEvent>,
  startPromise: Promise<TurnSnapshot | undefined>,
  threadId: string,
): AsyncGenerator<AgentEvent> {
  const start = await startPromise;
  let held: AgentEvent[] = [];
  let risky = false;
  for await (const event of events) {
    if (event.type === 'done') {
      const fixed = await correctFalseDone(event.result, start, threadId);
      if (fixed === event.result) for (const delta of held) yield delta;
      held = [];
      yield { type: 'done', result: fixed };
      continue;
    }
    if (event.type === 'text_delta' && risky) {
      held.push(event);
      continue;
    }
    yield event;
    if ((event.type === 'tool_end' || event.type === 'tool_blocked') && config !== undefined) {
      try {
        risky = start !== undefined && (await unsentReason(config.deps, start, threadId)) !== null;
      } catch {
        risky = false;
      }
      if (!risky) {
        for (const delta of held) yield delta;
        held = [];
      }
    }
  }
}

function install(): void {
  const proto = MastraAgentRuntime.prototype as unknown as GuardedMethods &
    Record<symbol, boolean | undefined>;
  if (proto[INSTALLED] === true) return;
  const { run, stream, resume, streamResume } = proto;
  proto.run = async function siteRun(
    this: AgentRuntime,
    spec: AgentRunSpec,
    threadId: string,
    input: string,
    options?: AgentRunOptions,
  ): Promise<AgentRunResult> {
    const start = await begin(spec, threadId, options);
    return correctFalseDone(await run.call(this, spec, threadId, input, options), start, threadId);
  };
  proto.stream = function siteStream(
    this: AgentRuntime,
    spec: AgentRunSpec,
    threadId: string,
    input: string,
    options?: AgentRunOptions,
  ): AsyncIterable<AgentEvent> {
    const start = begin(spec, threadId, options);
    return guardSiteEvents(stream.call(this, spec, threadId, input, options), start, threadId);
  };
  // Продолжение хода: агент известен только настройке, снимок берётся по ней.
  proto.resume = async function siteResume(
    this: AgentRuntime,
    threadId: string,
    input: string,
    options?: AgentRunOptions,
  ): Promise<AgentRunResult> {
    const start = await begin(undefined, threadId, options);
    return correctFalseDone(await resume.call(this, threadId, input, options), start, threadId);
  };
  proto.streamResume = function siteStreamResume(
    this: AgentRuntime,
    threadId: string,
    input: string,
    options?: AgentRunOptions,
  ): AsyncIterable<AgentEvent> {
    const start = begin(undefined, threadId, options);
    return guardSiteEvents(streamResume.call(this, threadId, input, options), start, threadId);
  };
  proto[INSTALLED] = true;
}

/** Включить или выключить проверку (вызывает сборка агентов). */
export function configureSiteFalseDone(next: SiteFalseDoneConfig | undefined): void {
  config = next;
  if (next !== undefined) install();
}

/** Начало хода для тестов и ручных обёрток. */
export const beginSiteTurn = begin;
