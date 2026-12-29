import { MastraAgentRuntime } from '@business-ai/adapters';
import { DomainError, SessionSummarizer, toRunSpec } from '@business-ai/core';
import { isRepeatGuardQuestion } from './repeat-call-guard';
import { DISK_SYNC_THREAD_PREFIX } from '../agents/prices/price-disk-sync';
import { forgetEmployeeText } from '../request-intake-grounding';
import { pragmatikaRuntime } from '../runtime';
import { dropSheetMode } from '../price-sheet-mode';
import { dropRowQuestion } from '../price-sheet-question';
import { dropRecap } from '../price-turn-recap';
import type {
  AgentDeclaration,
  AgentEvent,
  AgentRunOptions,
  AgentRunResult,
  AgentRunSpec,
  AgentRuntime,
  StoredThread,
  ThreadStore,
} from '@business-ai/core';

/**
 * Приостановленный тред, который платформа не может возобновить (patch-198).
 *
 * Платформа при `resume` сверяет инструменты, сохранённые в треде при создании, с текущей
 * декларацией агента и при отсутствии любого бросает `conflict` ДО записи реплики. Тред,
 * созданный до удаления инструмента (этап 240: prepareCardMerge, prepareCardVerify) и
 * приостановленный вопросом защиты от повторов, после выкатки не возобновлялся никогда:
 * каждое сообщение сотрудницы давало `chat.message result=conflict` и общий текст ошибки.
 * Платформу не правим, поэтому обёртки на прототипах (как `interrupted-turn-wrap.ts`):
 * 1. `resume` и `streamResume`: если в сохранённом spec есть инструменты, которых нет в текущей
 *    декларации, они отбрасываются (spec в хранилище заменяется текущим, событие
 *    `thread_spec_tools_dropped`), и возобновление идёт штатно: ответ сотрудницы получает модель
 *    вместе с вопросом, на который он отвечает;
 * 2. любой другой `conflict` при возобновлении: приостановка снимается, ход идёт как `run`;
 *    `run` и `stream` так же лечат расхождение статуса (`используйте resume`);
 * 3. тред, приостановленный вопросом защиты от повторов (patch-152): возобновление повторило бы
 *    тот же сбойный вызов и вопрос (новый файл и просьба сотрудника терялись, patch-74), поэтому
 *    приостановка снимается и сообщение идёт новым ходом (`run`) с новыми вложениями; настоящие
 *    вопросы агента возобновляются как раньше;
 * 4. кнопка «Новый диалог» в приостановленном треде: приостановка снимается и сессия
 *    закрывается (платформа отвечала «ждём ответа» без выхода);
 * 5. плановый ход по треду синхронизации диска, закончившийся приостановкой (пакет 232): на
 *    вопрос некому ответить, приостановка снимается, ход считается законченным.
 */

/** Событие журнала: из сохранённого spec отброшены инструменты, которых нет в декларации. */
export const SPEC_TOOLS_DROPPED_EVENT = 'thread_spec_tools_dropped';
/** Событие журнала: обёртки не установлены (в платформе нет ожидаемого метода). */
export const RELEASE_NOT_INSTALLED_EVENT = 'suspended_release_not_installed';
/** Событие журнала: ход закончился conflict платформы, которого обёртка не вылечила. */
export const THREAD_CONFLICT_EVENT = 'thread_conflict';
/** Предел длины списка имён в событии журнала, знаков. */
const NAMES_MAX_CHARS = 200;
/** Событие журнала: приостановка снята (`why`: `state`, `guard`, `new_dialog`, `background`). */
export const SUSPENSION_RELEASED_EVENT = 'suspended_thread_released';
/** Событие журнала: починить тред не удалось (только код ошибки). */
export const SUSPENSION_FIX_FAILED_EVENT = 'suspended_thread_fix_failed';

/** Журнал: только коды и числа. */
type WrapLog = (event: string, fields?: Record<string, string | number>) => void;

/** Расхождение статуса и приостановки: платформа просит другой метод. */
const STATE_MISMATCH = /не приостановлен|используйте resume/u;

type RuntimeMethods = Pick<AgentRuntime, 'run' | 'stream' | 'resume' | 'streamResume'>;

/** Метка на прототипе: обёртки уже установлены. */
const INSTALLED = Symbol.for('pragmatika.suspendedRelease.installed');

const current: {
  log: WrapLog | undefined;
  otherBot: ((threadId: string) => boolean) | undefined;
} = { log: undefined, otherBot: undefined };

function note(event: string, fields: Record<string, string | number>): void {
  try {
    current.log?.(event, fields);
  } catch {
    // Журнал вторичен.
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null;

/** Хранилище тредов рантайма (закрытое поле платформы: читается через `Reflect`). */
function threadsOf(runtime: unknown): ThreadStore | undefined {
  const threads: unknown = Reflect.get(Object(runtime), 'threads');
  const usable = isRecord(threads) && typeof threads['load'] === 'function';
  return usable ? (threads as unknown as ThreadStore) : undefined;
}

/** Текущая декларация агента рантайма. */
function declarationOf(runtime: unknown, agentId: string): AgentDeclaration | undefined {
  const map: unknown = Reflect.get(Object(runtime), 'declarations');
  return map instanceof Map ? (map.get(agentId) as AgentDeclaration | undefined) : undefined;
}

/** Имена инструментов сохранённого spec, которых нет в текущей. */
function missingTools(saved: AgentRunSpec, now: AgentRunSpec): string[] {
  const available = new Set(now.tools.map((tool) => tool.name));
  return saved.tools.map((tool) => tool.name).filter((name) => !available.has(name));
}

/** Заменить spec приостановленного треда текущим, если из декларации пропали инструменты. */
async function refreshSpec(runtime: unknown, threadId: string): Promise<void> {
  try {
    const threads = threadsOf(runtime);
    const stored = await threads?.load(threadId);
    if (threads === undefined || stored?.suspension === undefined) return;
    const declaration = declarationOf(runtime, stored.spec.id);
    if (declaration === undefined) return;
    const now = toRunSpec(declaration);
    const missing = missingTools(stored.spec, now);
    if (missing.length === 0) return;
    await threads.save({ ...stored, spec: now });
    note(SPEC_TOOLS_DROPPED_EVENT, {
      agent: stored.spec.id,
      count: missing.length,
      tools: missing.join(',').slice(0, NAMES_MAX_CHARS),
    });
  } catch (error) {
    note(SUSPENSION_FIX_FAILED_EVENT, { code: codeOf(error) });
  }
}

function codeOf(error: unknown): string {
  return error instanceof DomainError ? error.code : 'unexpected';
}

/** Снять приостановку и пометить тред завершённым; `undefined` - снимать нечего или не вышло. */
async function release(
  runtime: unknown,
  threadId: string,
  why: string,
): Promise<StoredThread | undefined> {
  try {
    const threads = threadsOf(runtime);
    const stored = await threads?.load(threadId);
    if (threads === undefined || stored === null || stored === undefined) return undefined;
    if (stored.suspension === undefined && stored.state.status !== 'suspended') return undefined;
    const declaration = declarationOf(runtime, stored.spec.id);
    const spec = declaration === undefined ? stored.spec : toRunSpec(declaration);
    const released: StoredThread = {
      state: { ...stored.state, status: 'completed' },
      spec,
      ...(stored.userTurns === undefined ? {} : { userTurns: stored.userTurns }),
    };
    await threads.save(released);
    note(SUSPENSION_RELEASED_EVENT, { agent: stored.spec.id, why });
    return released;
  } catch (error) {
    note(SUSPENSION_FIX_FAILED_EVENT, { code: codeOf(error) });
    return undefined;
  }
}

/** Тред приостановлен вопросом защиты от повторов: снять приостановку, идти новым ходом. */
async function releaseGuardSuspension(
  runtime: unknown,
  threadId: string,
): Promise<StoredThread | undefined> {
  try {
    const stored = await threadsOf(runtime)?.load(threadId);
    if (!isRepeatGuardQuestion(stored?.suspension?.reason)) return undefined;
  } catch (error) {
    note(SUSPENSION_FIX_FAILED_EVENT, { code: codeOf(error) });
    return undefined;
  }
  return release(runtime, threadId, 'guard');
}

/**
 * Итог планового хода по треду диска: приостановленный снимается и отдаётся как законченный.
 * Снять не вышло - результат прежний, тред позже снимет обязанность мониторинга.
 */
async function finishBackground(
  runtime: unknown,
  threadId: string,
  options: AgentRunOptions | undefined,
  result: AgentRunResult,
): Promise<AgentRunResult> {
  const unattended = options?.context?.initiator?.kind === 'scheduler';
  const background = unattended && threadId.startsWith(DISK_SYNC_THREAD_PREFIX);
  if (!background || result.status !== 'suspended') return result;
  const released = await release(runtime, threadId, 'background');
  return released === undefined ? result : { ...result, status: 'completed' };
}

/** Любой `conflict` платформы. */
function isConflict(error: unknown): boolean {
  return error instanceof DomainError && error.code === 'conflict';
}

/** Не вылеченный conflict - в журнал (только код и операция); ошибка уходит дальше как была. */
function conflictNoted(error: unknown, op: string): unknown {
  if (isConflict(error)) note(THREAD_CONFLICT_EVENT, { op, code: 'conflict' });
  return error;
}

/** Ошибка расхождения статуса и приостановки. */
function isStateMismatch(error: unknown): boolean {
  return isConflict(error) && STATE_MISMATCH.test((error as DomainError).message);
}

/** Установить обёртки на прототипы (один раз за процесс). */
function install(): void {
  const proto = MastraAgentRuntime.prototype as unknown as RuntimeMethods &
    Record<symbol, boolean | undefined>;
  if (proto[INSTALLED] !== true) {
    const { run, stream, resume, streamResume } = proto;
    const methods = [run, stream, resume, streamResume];
    if (!methods.every((method) => typeof method === 'function')) {
      note(RELEASE_NOT_INSTALLED_EVENT, { part: 'runtime' });
      return;
    }
    const releasingResume = async function releasingResume(
      this: AgentRuntime,
      threadId: string,
      input: string,
      options?: AgentRunOptions,
    ): Promise<AgentRunResult> {
      const fresh = await releaseGuardSuspension(this, threadId);
      if (fresh !== undefined) return run.call(this, fresh.spec, threadId, input, options);
      await refreshSpec(this, threadId);
      try {
        return await resume.call(this, threadId, input, options);
      } catch (error) {
        // Любой conflict при возобновлении: тред не должен оставаться заблокированным.
        const released = isConflict(error) ? await release(this, threadId, 'state') : undefined;
        if (released === undefined) throw conflictNoted(error, 'resume');
        return run.call(this, released.spec, threadId, input, options);
      }
    };
    proto.resume = async function finishingResume(
      this: AgentRuntime,
      threadId: string,
      input: string,
      options?: AgentRunOptions,
    ): Promise<AgentRunResult> {
      const result = await releasingResume.call(this, threadId, input, options);
      return finishBackground(this, threadId, options, result);
    };
    proto.streamResume = async function* releasingStreamResume(
      this: AgentRuntime,
      threadId: string,
      input: string,
      options?: AgentRunOptions,
    ): AsyncGenerator<AgentEvent> {
      const fresh = await releaseGuardSuspension(this, threadId);
      if (fresh !== undefined) {
        yield* stream.call(this, fresh.spec, threadId, input, options);
        return;
      }
      await refreshSpec(this, threadId);
      let started = false;
      try {
        for await (const event of streamResume.call(this, threadId, input, options)) {
          started = true;
          yield event;
        }
        return;
      } catch (error) {
        const released =
          !started && isConflict(error) ? await release(this, threadId, 'state') : undefined;
        if (released === undefined) throw conflictNoted(error, 'stream_resume');
        yield* stream.call(this, released.spec, threadId, input, options);
      }
    };
    const guardedRun = async function guardedRun(
      this: AgentRuntime,
      spec: AgentRunSpec,
      threadId: string,
      input: string,
      options?: AgentRunOptions,
    ): Promise<AgentRunResult> {
      try {
        return await run.call(this, spec, threadId, input, options);
      } catch (error) {
        if (!isStateMismatch(error) || (await release(this, threadId, 'state')) === undefined) {
          throw conflictNoted(error, 'run');
        }
        return run.call(this, spec, threadId, input, options);
      }
    };
    proto.run = async function finishingRun(
      this: AgentRuntime,
      spec: AgentRunSpec,
      threadId: string,
      input: string,
      options?: AgentRunOptions,
    ): Promise<AgentRunResult> {
      const result = await guardedRun.call(this, spec, threadId, input, options);
      return finishBackground(this, threadId, options, result);
    };
    proto.stream = async function* guardedStream(
      this: AgentRuntime,
      spec: AgentRunSpec,
      threadId: string,
      input: string,
      options?: AgentRunOptions,
    ): AsyncGenerator<AgentEvent> {
      let started = false;
      try {
        for await (const event of stream.call(this, spec, threadId, input, options)) {
          started = true;
          yield event;
        }
        return;
      } catch (error) {
        if (started || !isStateMismatch(error)) throw conflictNoted(error, 'stream');
        if ((await release(this, threadId, 'state')) === undefined) {
          throw conflictNoted(error, 'stream');
        }
        yield* stream.call(this, spec, threadId, input, options);
      }
    };
    proto[INSTALLED] = true;
  }
  installNewDialog();
}

type CloseSession = SessionSummarizer['closeSession'];

/** «Новый диалог» в треде, ждущем ответа на вопрос защиты от повторов: приостановка снимается. */
function installNewDialog(): void {
  const proto = SessionSummarizer.prototype as unknown as { closeSession: CloseSession } & Record<
    symbol,
    boolean | undefined
  >;
  const flag = Symbol.for('pragmatika.suspendedRelease.newDialog');
  if (proto[flag] === true) return;
  const closeSession = proto.closeSession;
  if (typeof closeSession !== 'function') {
    note(RELEASE_NOT_INSTALLED_EVENT, { part: 'close_session' });
    return;
  }
  proto.closeSession = async function releasingClose(
    this: SessionSummarizer,
    threadId: string,
    options?: Parameters<CloseSession>[1],
  ): ReturnType<CloseSession> {
    const result = await closeSession.call(this, threadId, options);
    // R36: «Новый диалог» (ручная кнопка) стирает слова сотрудника этого треда вместе с перепиской.
    if (options?.rejectRunning === true) {
      await forgetEmployeeText(pragmatikaRuntime()?.state, threadId).catch(() => undefined);
      // .84i: и вопрос о строках прайса: переписки с ним больше нет.
      await dropRowQuestion(pragmatikaRuntime()?.state, threadId).catch(() => undefined);
      await dropSheetMode(pragmatikaRuntime()?.state, threadId).catch(() => undefined);
      // Пакет 230: и справку о прошлом ходе.
      if (current.otherBot?.(threadId) !== true) {
        await dropRecap(pragmatikaRuntime()?.state, threadId).catch(() => undefined);
      }
    }
    // Только ручная кнопка (`rejectRunning`); автосессия приостановленный тред не трогает.
    if (result.status !== 'suspended' || options?.rejectRunning !== true) return result;
    try {
      const inner: unknown = Reflect.get(Object(this), 'options');
      const threads = isRecord(inner) ? (inner['threads'] as ThreadStore | undefined) : undefined;
      const stored = await threads?.load(threadId);
      // Кнопка «Новый диалог» работает всегда: ждущий вопрос закрывается, а не держит тред.
      if (stored?.suspension === undefined && stored?.state.status !== 'suspended') return result;
      const released = await release({ threads, declarations: undefined }, threadId, 'new_dialog');
      if (released === undefined) return result;
    } catch (error) {
      note(SUSPENSION_FIX_FAILED_EVENT, { code: codeOf(error) });
      return result;
    }
    return closeSession.call(this, threadId, options);
  };
  proto[flag] = true;
}

/** Настроить журнал и поставить обёртки (вызывает сборка агентов; повтор заменяет журнал). */
export function configureSuspendedRelease(options: {
  log?: WrapLog | undefined;
  /** Тред заведомо не бота прайсов: его справку при «Новом диалоге» не трогаем. */
  otherBot?: ((threadId: string) => boolean) | undefined;
}): void {
  current.log = options.log;
  current.otherBot = options.otherBot;
  install();
}
