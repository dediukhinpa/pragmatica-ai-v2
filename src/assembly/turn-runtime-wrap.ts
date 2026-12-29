import { MastraAgentRuntime } from '@business-ai/adapters';
import { DomainError } from '@business-ai/core';
import type {
  AgentEvent,
  AgentRunOptions,
  AgentRunResult,
  AgentRunSpec,
  AgentRuntime,
} from '@business-ai/core';
import { scrubPriceWords } from '../price-reply-words';
import { noteBotReply, noteEmployeeSaid } from '../price-sheet-guards';
import { heardOf, requiresToolCall, type SheetModeChooser } from '../price-sheet-mode';
import { dropForeignParagraphs } from '../reply-language';
import { cleanReasoning } from '../reply-internal-codes';
import { cleanFalseClaims } from '../reply-false-claims';
import { decideSiteTurn, finishSiteTurn, siteFilesFirstActive } from '../site-files-first';
import {
  configureTurnFileBuffer,
  createTurnFileStore,
  currentTurnFiles,
  flushTurnFiles,
  runInTurnFileStore,
  type TurnFileStore,
} from '../turn-file-buffer';
import { scrubInternalIds, scrubToolNames } from '../tool-name-scrub';

/**
 * Обёртка рантайма для хода сотрудника (этап 9u: один файл правки прайса за ход).
 *
 * 1. Накопленные за ход файлы (`turn-file-buffer.ts`) отправляются ОДИН раз в конце хода и ДО
 *    финального текста: для `run`/`resume` после результата, для потоков перед событием `done`.
 *    Ход, закончившийся исключением или закрытый досрочно, отправляет собранное с пометкой.
 * 2. Для агента прайсов промежуточный текст шагов («отправляю копию заново») не склеивается с
 *    итогом: между шагами в поток уходит разделитель, а итог `done` - только текст после
 *    последнего вызова инструмента. С patch-147 (`allAgents`) - для всех агентов и на всех путях:
 *    `run` и `resume` идут потоком.
 * 3. patch-147 (`foreignGuard`): из итога хода сотрудника вырезаются рассуждения модели на
 *    латинице (`dropForeignParagraphs`), у всех агентов и на всех путях; patch-172 - и имена
 *    инструментов (`scrubToolNames`).
 *
 * Ставится на прототип `MastraAgentRuntime` один раз за процесс и вызывает «прежний» метод, какой
 * бы он ни был: защита от пустого ответа (`empty-reply-guard.ts`) стоит на тех же методах, порядок
 * установки не важен. Настройка читается при каждом вызове.
 */

/** Событие журнала: промежуточные тексты шагов не ушли сотруднику. */
export const STEP_TEXT_DROPPED_EVENT = 'step_text_dropped';

/** Разделитель между текстами шагов в потоке черновика. */
export const STEP_TEXT_SEPARATOR = '\n\n';

/** Журнал обёртки: только коды и числа. */
type WrapLog = (event: string, fields?: Record<string, string | number>) => void;

/** Настройка обёртки. */
export interface TurnRuntimeWrapOptions {
  /** `PRICE_FILE_ONCE_PER_TURN_ENABLED`: откладывать файлы до конца хода. */
  enabled: boolean;
  /** `STEP_TEXT_SEPARATE_ENABLED`: отделять промежуточный текст шагов агента прайсов. */
  stepTextEnabled: boolean;
  /** Идентификатор агента прайсов (`PRICES_AGENT_ID`). */
  pricesAgentId: string;
  /**
   * `CHAT_DRAFT_STREAMING=false` (patch-147): у канала нет черновика, и насос зовёт `run`, а не
   * `stream`. Тогда ход агента прайсов идёт тем же потоком, что с черновиком, и текст шагов
   * отделяется так же; иначе `run` склеил бы промежуточный текст с итогом. Нет - `run` прежний.
   */
  stepTextOnRun?: boolean | undefined;
  /**
   * `REPLY_REASONING_GUARD_ENABLED` (patch-147): из итога хода сотрудника у всех агентов и на
   * всех путях (`stream`, `run`, `resume`, `streamResume`) вырезаются абзацы рассуждений модели
   * на латинице (`dropForeignParagraphs`). Нет - итог прежний.
   */
  foreignGuard?: boolean | undefined;
  /**
   * `STEP_TEXT_ALL_AGENTS_ENABLED` (patch-147, при `stepTextEnabled`): текст шагов отделяется в
   * ходе сотрудника у ВСЕХ агентов и на всех путях: `stream` и `streamResume` - как у прайсов,
   * `run` и `resume` идут тем же потоком (иначе Mastra склеивает текст всех шагов в итог). Итог -
   * текст после последнего инструмента; приписка внутренней защиты (лимит ответа) сохраняется.
   * Нет - отделение только у агента прайсов, как в 9u (байт в байт).
   */
  allAgents?: boolean | undefined;
  /** Журнал службы; нет - события не пишутся. */
  log?: WrapLog | undefined;
  /**
   * Узкий режим правки прайса (`PRICE_SHEET_MODE_ENABLED`): на ход сотрудника агенту прайсов в
   * `run` и `stream` подменяет spec. Нет - spec прежний.
   */
  sheetMode?: SheetModeChooser | undefined;
}

/** Методы рантайма, которые оборачиваются. */
type WrappedMethods = Pick<AgentRuntime, 'run' | 'stream' | 'resume' | 'streamResume'>;

/** Метка на прототипе: обёртки уже установлены. */
const INSTALLED = Symbol.for('pragmatika.turnRuntimeWrap.installed');

/** Текущая настройка. */
const current: TurnRuntimeWrapOptions = {
  enabled: false,
  stepTextEnabled: false,
  pricesAgentId: '',
  stepTextOnRun: false,
  foreignGuard: false,
  allAgents: false,
  log: undefined,
  sheetMode: undefined,
};

/** Ход сотрудника (то же правило, что у защиты от пустого ответа). */
function isEmployeeTurn(options: AgentRunOptions | undefined): boolean {
  const context = options?.context;
  if (context === undefined) return true;
  if (context.mode === 'call') return false;
  if ((context.depth ?? 0) > 0) return false;
  return context.initiator?.kind !== 'scheduler';
}

/**
 * Ход сотрудника, в котором отделяется текст шагов: агент прайсов (9u) или любой агент при
 * `allAgents` (patch-147).
 */
function separatesSteps(spec: AgentRunSpec, options: AgentRunOptions | undefined): boolean {
  if (!isEmployeeTurn(options) || !current.stepTextEnabled) return false;
  return current.allAgents === true || spec.id === current.pricesAgentId;
}

/** Событие журнала: обязательный вызов нужен, а хранилища хода нет. */
export const TOOL_CHOICE_NO_STORE_EVENT = 'price_sheet_tool_choice_no_store';

/** Реплика сотрудника агенту прайсов - в хранилище хода: по ней сверяются вызовы правки. */
function noteSaid(
  spec: AgentRunSpec, threadId: string, input: string, options: AgentRunOptions | undefined,
): void {
  if (spec.id !== current.pricesAgentId || !isEmployeeTurn(options)) return;
  const store = currentTurnFiles();
  if (store === undefined || store.closed) {
    // Без хранилища хода признак до шлюза не донести: вызов остаётся на усмотрение модели
    if (requiresToolCall(spec)) emit(TOOL_CHOICE_NO_STORE_EVENT);
    return;
  }
  const { heard, settled, whole } = heardOf(spec) ??
    { heard: input, settled: false, whole: false };
  store.said = heard;
  store.settled = settled;
  store.whole = whole;
  store.requireTool = requiresToolCall(spec);
  noteEmployeeSaid(threadId, heard);
}

/** Возобновление хода сотрудника: агента не знаем, поэтому только при `allAgents`. */
function resumeSeparatesSteps(options: AgentRunOptions | undefined): boolean {
  return isEmployeeTurn(options) && current.stepTextEnabled && current.allAgents === true;
}

/** Ход дочитанного потока: итог события `done`; поток без итога - сбой, как у насоса. */
async function resultOfStream(events: AsyncIterable<AgentEvent>): Promise<AgentRunResult> {
  for await (const event of events) if (event.type === 'done') return event.result;
  throw new DomainError('external_failure', 'Ответ агента оборвался без итога.', {
    retryable: true,
  });
}

/**
 * Итог хода сотрудника без абзацев рассуждений на латинице (patch-147) и без рассуждений с
 * служебными кодами (.74). Ход, закрытый инструментом, и приостановка не трогаются.
 */
function withoutForeignReasoning(
  result: AgentRunResult, input: string, agentId: string | undefined,
): AgentRunResult {
  if (current.foreignGuard !== true) return result;
  if (result.status !== 'completed' || result.turnEndedByTool === true) return result;
  // patch-172: и без имён инструментов (точные имена из объявлений агентов).
  // 1952: и без внутренних id (поля requestId, токены показов): их нет в словаре имён.
  // .74: рассуждения с кодами статусов, именами инструментов и полей вырезаются ДО замены имён.
  // Повтор хода не делается: инструмент с отправкой файла мог уже сработать (второй файл).
  const foreign = dropForeignParagraphs(result.output, input, current.log);
  const cut = cleanReasoning(foreign, input, current.log);
  const text = cut.found && cut.empty ? REASONING_FALLBACK_TEXT : cut.text;
  // Жалобы 9г и 12 (18.12): выдуманная «1С» и «файлы не читаются, пришлите файл».
  const claimsFree = cleanFalseClaims(text, input, current.log);
  // .84l: агенту прайсов - ещё и служебные слова его инструмента (до замены имён инструментов)
  const plain = agentId === current.pricesAgentId ? scrubPriceWords(claimsFree) : claimsFree;
  const output = scrubInternalIds(scrubToolNames(plain));
  return output === result.output ? result : { ...result, output };
}

/** Ответ, если от ответа остались одни рассуждения: не пусто и не рассуждения. */
export const REASONING_FALLBACK_TEXT =
  'Не получилось оформить ответ по этой просьбе. Повторите её, пожалуйста.';

/** Записать событие; сбой журнала не ломает ход. */
function emit(event: string, fields?: Record<string, string | number>): void {
  try {
    current.log?.(event, fields);
  } catch {
    // Журнал вторичен.
  }
}

/** Новое состояние отслеживания сегментов. */
export function createSegmentTracker(): SegmentTracker {
  return { segments: [], afterTool: false };
}

/** Состояние отслеживания сегментов текста между вызовами инструментов. */
export interface SegmentTracker {
  /** Тексты сегментов по порядку (сегмент начинается с первого текста после инструмента). */
  segments: string[];
  /** После инструмента ещё не было текста: следующий текст начнёт новый сегмент. */
  afterTool: boolean;
}

/** Есть ли в сегментах непустой текст. */
function hasText(segments: readonly string[]): boolean {
  return segments.some((segment) => segment.trim() !== '');
}

/**
 * Учесть событие потока. Возвращает разделитель, который надо отдать ПЕРЕД событием (или
 * `undefined`).
 */
export function trackEvent(tracker: SegmentTracker, event: AgentEvent): AgentEvent | undefined {
  if (event.type === 'tool_start' || event.type === 'tool_end' || event.type === 'tool_blocked') {
    tracker.afterTool = true;
    return undefined;
  }
  if (event.type !== 'text_delta') return undefined;
  let separator: AgentEvent | undefined;
  if (tracker.afterTool || tracker.segments.length === 0) {
    if (hasText(tracker.segments)) separator = { type: 'text_delta', text: STEP_TEXT_SEPARATOR };
    tracker.segments.push('');
    tracker.afterTool = false;
  }
  tracker.segments[tracker.segments.length - 1] += event.text;
  return separator;
}

/** Итог без промежуточных текстов: только последний сегмент (после последнего инструмента). */
export function withLastSegmentOnly(
  result: AgentRunResult,
  tracker: SegmentTracker,
): AgentRunResult {
  if (result.status !== 'completed' || result.turnEndedByTool === true) return result;
  if (tracker.afterTool) return result;
  const last = tracker.segments[tracker.segments.length - 1];
  if (last === undefined || last.trim() === '') return result;
  const earlier = tracker.segments.slice(0, -1).filter((segment) => segment.trim() !== '');
  if (earlier.length === 0) return result;
  emit(STEP_TEXT_DROPPED_EVENT, { segments: earlier.length });
  return { ...result, output: last.trim() };
}

/**
 * Итог без промежуточных текстов для всех агентов (patch-147). Итог - текст после последнего
 * инструмента; срезаются только тексты прежних шагов, найденные подряд в начале итога (склейка
 * шагов), поэтому приписка внутренней защиты в конце итога сохраняется. Итог не начинается с
 * прежних шагов (поток Mastra уже отдал только последний шаг; итог заменён защитой пустого
 * ответа) - он не меняется. Событие `step_text_dropped`: число прежних сегментов и срезанных
 * символов (текст в журнал не идёт).
 */
export function withLastSegmentKept(
  result: AgentRunResult,
  tracker: SegmentTracker,
): AgentRunResult {
  if (result.status !== 'completed' || result.turnEndedByTool === true) return result;
  if (tracker.afterTool) return result;
  const last = tracker.segments[tracker.segments.length - 1];
  if (last === undefined || last.trim() === '') return result;
  const earlier = tracker.segments.slice(0, -1).filter((segment) => segment.trim() !== '');
  if (earlier.length === 0) return result;
  const cut = gluedPrefixLength(result.output, earlier);
  emit(STEP_TEXT_DROPPED_EVENT, { segments: earlier.length, chars: cut });
  if (cut === 0) return result;
  return { ...result, output: result.output.slice(cut).trimStart() };
}

/** Длина начала итога из прежних сегментов подряд (пробелы между ними допускаются); нет - 0. */
function gluedPrefixLength(output: string, earlier: readonly string[]): number {
  let cursor = 0;
  for (const segment of earlier) {
    while (cursor < output.length && /\s/u.test(output.charAt(cursor))) cursor += 1;
    const text = segment.trim();
    if (!output.startsWith(text, cursor)) return 0;
    cursor += text.length;
  }
  return cursor;
}

/** Последний сегмент вместо итога: для всех агентов - срез склейки, для прайсов - как в 9u. */
function lastSegmentOf(result: AgentRunResult, tracker: SegmentTracker): AgentRunResult {
  return current.allAgents === true
    ? withLastSegmentKept(result, tracker)
    : withLastSegmentOnly(result, tracker);
}

/** Параметры потока: что открывать и к какому агенту относится. */
interface StreamTurn {
  open: () => AsyncIterable<AgentEvent>;
  /** Отделять текст шагов (`separatesSteps` / `resumeSeparatesSteps`). */
  separateSteps: boolean;
  /** Вход хода (реплика сотрудника): просьба о тексте на другом языке снимает страховку. */
  input: string;
  /** Чей ход: при возобновлении берётся из цепочки контекста. */
  agentId: string | undefined;
}

/** Агент возобновляемого хода. */
const resumedAgent = (options: AgentRunOptions | undefined): string | undefined =>
  options?.context?.chain?.at(-1);

/** Поток хода сотрудника: контекст файлов на каждом шаге, flush перед `done`. */
async function* turnStream(turn: StreamTurn): AsyncGenerator<AgentEvent> {
  const store: TurnFileStore | undefined =
    current.enabled && currentTurnFiles() === undefined ? createTurnFileStore() : undefined;
  const inStore = <T>(work: () => T): T =>
    store === undefined ? work() : runInTurnFileStore(store, work);
  const tracker = createSegmentTracker();
  let iterator: AsyncIterator<AgentEvent> | undefined;
  let flushed = false;
  let finished = false;
  try {
    // Работа Mastra может стартовать при создании потока или при первом next: покрываем оба.
    iterator = inStore(() => turn.open()[Symbol.asyncIterator]());
    const source = iterator;
    for (;;) {
      const step = await inStore(() => source.next());
      if (step.done === true) {
        finished = true;
        return;
      }
      const event = step.value;
      if (event.type === 'done') {
        const result = withoutForeignReasoning(
          turn.separateSteps ? lastSegmentOf(event.result, tracker) : event.result,
          turn.input,
          turn.agentId,
        );
        flushed = true;
        if (store !== undefined) await flushTurnFiles(store, 'ok');
        finished = true;
        yield { type: 'done', result };
        return;
      }
      if (turn.separateSteps) {
        const separator = trackEvent(tracker, event);
        if (separator !== undefined) yield separator;
      }
      yield event;
    }
  } finally {
    if (!flushed && store !== undefined) await flushTurnFiles(store, 'failed');
    const source = iterator;
    if (!finished && source?.return !== undefined) {
      try {
        await inStore(() => source.return?.());
      } catch {
        // Закрытие внутреннего потока вторично.
      }
    }
  }
}

/** Установить обёртки на прототип рантайма (один раз за процесс). */
function install(): void {
  const proto = MastraAgentRuntime.prototype as unknown as WrappedMethods &
    Record<symbol, boolean | undefined>;
  if (proto[INSTALLED] === true) return;
  const { run, stream, resume, streamResume } = proto;

  /** Выполнить `run`/`resume` с накоплением файлов хода и отправкой в конце. */
  const runTurn = async (
    options: AgentRunOptions | undefined,
    work: () => Promise<AgentRunResult>,
  ): Promise<AgentRunResult> => {
    if (!current.enabled || !isEmployeeTurn(options) || currentTurnFiles() !== undefined) {
      return work();
    }
    const store = createTurnFileStore();
    let result: AgentRunResult;
    try {
      result = await runInTurnFileStore(store, work);
    } catch (error) {
      await flushTurnFiles(store, 'failed');
      throw error;
    }
    await flushTurnFiles(store, 'ok');
    return result;
  };
  /** `run`/`resume` хода сотрудника: файлы хода и страховка итога от рассуждений (patch-147). */
  const guardedRun = async (
    options: AgentRunOptions | undefined,
    input: string,
    agentId: string | undefined,
    work: () => Promise<AgentRunResult>,
  ): Promise<AgentRunResult> => {
    const result = await runTurn(options, work);
    return isEmployeeTurn(options) ? withoutForeignReasoning(result, input, agentId) : result;
  };

  proto.run = function turnRun(
    this: AgentRuntime,
    spec: AgentRunSpec,
    threadId: string,
    input: string,
    options?: AgentRunOptions,
  ): Promise<AgentRunResult> {
    if (siteFilesFirstActive(spec.id)) {
      return decideSiteTurn(this, spec.id, threadId, input, options).then((decision) =>
        decision.kind === 'answer'
          ? { threadId, status: 'completed' as const, output: decision.text }
          : turnRunInner
              .call(this, spec, threadId, decision.input, options)
              .then(async (result) => {
                await finishSiteTurn(spec.id, threadId);
                return result;
              }),
      );
    }
    return turnRunInner.call(this, spec, threadId, input, options);
  };
  function turnRunInner(
    this: AgentRuntime,
    spec: AgentRunSpec,
    threadId: string,
    input: string,
    options?: AgentRunOptions,
  ): Promise<AgentRunResult> {
    const viaStream = current.stepTextOnRun === true || current.allAgents === true;
    const open = <T>(work: () => T): T => {
      noteSaid(spec, threadId, input, options);
      return work();
    };
    if (viaStream && separatesSteps(spec, options)) {
      // Без черновика или для всех агентов (patch-147): тот же поток с файлами хода и
      // отделением текста шагов.
      return resultOfStream(
        turnStream({
          open: () => open(() => stream.call(this, spec, threadId, input, options)),
          separateSteps: true,
          input,
          agentId: spec.id,
        }),
      );
    }
    return guardedRun(
      options,
      input,
      spec.id,
      () => open(() => run.call(this, spec, threadId, input, options)),
    );
  }
  proto.resume = function turnResume(
    this: AgentRuntime,
    threadId: string,
    input: string,
    options?: AgentRunOptions,
  ): Promise<AgentRunResult> {
    if (resumeSeparatesSteps(options)) {
      // patch-147: возобновление тем же потоком, текст шагов отделяется, как в `streamResume`.
      return resultOfStream(
        turnStream({
          open: () => streamResume.call(this, threadId, input, options),
          separateSteps: true,
          input,
          agentId: resumedAgent(options),
        }),
      );
    }
    return guardedRun(
      options,
      input,
      resumedAgent(options),
      () => resume.call(this, threadId, input, options),
    );
  };
  proto.stream = function turnStreamMethod(
    this: AgentRuntime,
    spec: AgentRunSpec,
    threadId: string,
    input: string,
    options?: AgentRunOptions,
  ): AsyncIterable<AgentEvent> {
    if (siteFilesFirstActive(spec.id)) {
      const self = this;
      return (async function* siteStream(): AsyncGenerator<AgentEvent> {
        const decision = await decideSiteTurn(self, spec.id, threadId, input, options);
        if (decision.kind === 'answer') {
          yield { type: 'text_delta', text: decision.text };
          yield {
            type: 'done',
            result: { threadId, status: 'completed', output: decision.text },
          };
          return;
        }
        yield* turnStreamInner.call(self, spec, threadId, decision.input, options);
        await finishSiteTurn(spec.id, threadId);
      })();
    }
    return turnStreamInner.call(this, spec, threadId, input, options);
  };
  function turnStreamInner(
    this: AgentRuntime,
    spec: AgentRunSpec,
    threadId: string,
    input: string,
    options?: AgentRunOptions,
  ): AsyncIterable<AgentEvent> {
    const employee = isEmployeeTurn(options);
    const separateSteps = separatesSteps(spec, options);
    if (!employee || (!current.enabled && !separateSteps && current.foreignGuard !== true)) {
      return stream.call(this, spec, threadId, input, options);
    }
    return turnStream({
      open: () => {
        noteSaid(spec, threadId, input, options);
        return stream.call(this, spec, threadId, input, options);
      },
      separateSteps,
      input,
      agentId: spec.id,
    });
  }
  proto.streamResume = function turnStreamResume(
    this: AgentRuntime,
    threadId: string,
    input: string,
    options?: AgentRunOptions,
  ): AsyncIterable<AgentEvent> {
    // Агента при возобновлении не знаем: текст шагов отделяем только для всех агентов.
    const separateSteps = resumeSeparatesSteps(options);
    const wraps = current.enabled || current.foreignGuard === true || separateSteps;
    if (!wraps || !isEmployeeTurn(options)) {
      return streamResume.call(this, threadId, input, options);
    }
    return turnStream({
      open: () => streamResume.call(this, threadId, input, options),
      separateSteps,
      input,
      agentId: resumedAgent(options),
    });
  };
  const siteRun = proto.run;
  const siteStream = proto.stream;
  /** Выбор spec для хода; нет - ход не тот или режим выключен. */
  const chooserFor = (
    spec: AgentRunSpec, options: AgentRunOptions | undefined,
  ): SheetModeChooser | undefined =>
    spec.id === current.pricesAgentId && isEmployeeTurn(options) ? current.sheetMode : undefined;
  proto.run = function sheetRun(
    this: AgentRuntime,
    spec: AgentRunSpec,
    threadId: string,
    input: string,
    options?: AgentRunOptions,
  ): Promise<AgentRunResult> {
    const choose = chooserFor(spec, options);
    // Спрашивал ли бот: от этого зависит, годятся ли числа прошлых реплик
    const noted = (result: AgentRunResult): AgentRunResult => {
      if (spec.id === current.pricesAgentId && isEmployeeTurn(options)) {
        noteBotReply(threadId, result.output);
      }
      return result;
    };
    if (choose === undefined) {
      return siteRun.call(this, spec, threadId, input, options).then(noted);
    }
    return choose(spec, threadId, input).then(async (choice) => {
      const result = await siteRun.call(this, choice.spec, threadId, choice.input, options);
      await choice.done(result.output);
      return noted(result);
    });
  };
  proto.stream = function sheetStream(
    this: AgentRuntime,
    spec: AgentRunSpec,
    threadId: string,
    input: string,
    options?: AgentRunOptions,
  ): AsyncIterable<AgentEvent> {
    const choose = chooserFor(spec, options);
    const self = this;
    const watched = spec.id === current.pricesAgentId && isEmployeeTurn(options);
    if (choose === undefined && !watched) {
      return siteStream.call(this, spec, threadId, input, options);
    }
    return (async function* sheetEvents(): AsyncGenerator<AgentEvent> {
      const choice = choose === undefined
        ? { spec, input, done: async () => undefined } : await choose(spec, threadId, input);
      const events = siteStream.call(self, choice.spec, threadId, choice.input, options);
      for await (const event of events) {
        if (event.type === 'done') {
          await choice.done(event.result.output);
          noteBotReply(threadId, event.result.output);
        }
        yield event;
      }
    })();
  };
  proto[INSTALLED] = true;
}

/**
 * Настроить обёртку (вызывает сборка агентов). Включает буфер файлов хода и ставит обёртки на
 * рантайм; повтор вызова безопасен (обёртки не удваиваются), выключатели действуют сразу.
 */
export function configureTurnRuntimeWrap(options: TurnRuntimeWrapOptions): void {
  current.enabled = options.enabled;
  current.stepTextEnabled = options.stepTextEnabled;
  current.pricesAgentId = options.pricesAgentId;
  current.stepTextOnRun = options.stepTextOnRun === true;
  current.foreignGuard = options.foreignGuard === true;
  current.allAgents = options.allAgents === true;
  current.log = options.log;
  current.sheetMode = options.sheetMode;
  configureTurnFileBuffer({ enabled: options.enabled, log: options.log });
  // Файлы без задания в боте сайта (.70): обёртка нужна, даже когда прочие выключены.
  if (options.enabled || options.stepTextEnabled || current.foreignGuard ||
    current.sheetMode !== undefined) {
    install();
  }
}

/** Установить обёртки рантайма для перехвата файлов сайта (вызывает сборка агентов). */
export function installSiteFilesWrap(): void {
  install();
}
