import { z } from 'zod';
import { MastraAgentRuntime } from '@business-ai/adapters';
import type {
  AgentEvent,
  AgentRunOptions,
  AgentRunResult,
  AgentRunSpec,
  AgentRuntime,
  JsonObject,
  ModelGateway,
  ModelMessage,
  ModelRequest,
  ModelResponse,
  ModelStreamEvent,
  ModelStreamOptions,
} from '@business-ai/core';
import { extractModelJson } from '../kit/domain/model-answer';

/**
 * Прямой вызов инструмента кодом (patch-157). Бой 05:57-05:58: на «… для базы» и «…повторно»
 * модель трижды не вызвала `findSuppliersForBase` и выдумала итог; промпт и блок-принуждение
 * она игнорирует, выбора инструмента (`tool_choice`) в платформе нет, node_modules не правим.
 *
 * Поэтому на ходе, где код распознал просьбу (признаки реплики пишет хук входящих), шаги
 * «модели» отдаёт код - обёртка шлюза модели рантайма:
 * 1. первый шаг - вызов инструмента с аргументами плана (`planFor`): тот же путь платформы, что
 *    у вызова моделью (проверки доступа, идемпотентность, показ списка сотруднику, учёт);
 * 2. шаг после результата инструмента - короткий итог по статусу результата, его пишет код.
 * Модель в ходе не пишет ни слова; аргументы без модели не извлечь надёжно (товар в свободной
 * реплике), поэтому план может попросить модель ТОЛЬКО извлечь их JSON-ответом без инструментов.
 * В истории треда остаётся настоящий вызов инструмента и его результат, а не выдумка.
 * Не трогаются: дочерние ходы, плановые запуски, агенты без инструмента плана.
 */

/** Событие журнала: ход отдан коду (инструмент и исход), без текста реплики. */
export const DIRECT_TOOL_CALL_EVENT = 'direct_tool_call';
/** Префикс id вызова, который выдал код (по нему шаг итога находит свой результат). */
export const DIRECT_CALL_ID_PREFIX = 'direct_call_';
/** Предел ответа модели-извлекателя аргументов (токены): JSON из двух полей. */
const EXTRACT_MAX_TOKENS = 200;

/** Ответ разбора извлечения: действия не просили, ход отдаётся модели. */
export const TO_MODEL = 'to_model';

/** Вызов инструмента в цепочке хода (patch-171). */
export interface DirectCall {
  tool: string;
  arguments: JsonObject;
}

/** Что сделать в ходе вместо модели. */
export interface DirectPlan {
  /** Инструмент, который вызывает код. */
  tool: string;
  /** Готовые аргументы; без них - извлечение моделью (`extract`). */
  arguments?: JsonObject | undefined;
  /**
   * Несколько вызовов одним шагом (ответ «да, все» по нескольким карточкам): `answer` получает
   * массив результатов в том же порядке (patch-157, .22).
   */
  calls?: readonly JsonObject[] | undefined;
  /**
   * Подтверждение намерения моделью до любого действия кода (patch-170): правила вопроса, ответ
   * - JSON {"yes":true|false}. Регулярка реплики только отбирает кандидата; нет уверенного
   * `true` (false, не JSON, сбой) - ход у модели, как обычно. Нет поля - без подтверждения.
   */
  confirm?: string | undefined;
  /**
   * Модель не подтвердила намерение (patch-170): снять признаки реплики, чтобы и страховка
   * итога не требовала того же вызова от модели. Сбой не мешает ходу.
   */
  onDeclined?: (() => Promise<void>) | undefined;
  /**
   * Цепочка вызовов (patch-171): по результатам уже сделанных вызовов (в порядке вызова) -
   * следующий вызов или undefined (итог `answer` по последнему результату). Сбой цепочки -
   * `failText`. Только для одиночного вызова (без `calls`).
   */
  next?: ((results: readonly unknown[]) => Promise<DirectCall | undefined>) | undefined;
  /** Ответ кода без вызова (переспрос «по какой карточке?»): инструмент не зовётся. */
  reply?: string | undefined;
  /**
   * Извлечение аргументов из реплики: системные правила и разбор ответа. `TO_MODEL` - реплика
   * не просит действия (вопрос об анкете): ход идёт к модели как обычно (patch-157, .22).
   */
  extract?:
    | { rules: string; parse: (value: unknown) => JsonObject | null | typeof TO_MODEL }
    | undefined;
  /**
   * Итог хода по результату инструмента (разобранный JSON). `TO_MODEL` - итог пишет модель по
   * результату (письмо: отказ инструмента объясняет она).
   */
  answer: (result: unknown) => string | typeof TO_MODEL;
  /** Честный отказ: аргументы не извлечены или результат не разобран. */
  failText: string;
}

/** План хода треда для агента или undefined (ход обычный). */
export type DirectPlanOf = (
  spec: AgentRunSpec,
  threadId: string,
) => Promise<DirectPlan | undefined>;

type DirectLog = (event: string, fields?: Record<string, string | number>) => void;

interface DirectOptions {
  enabled: boolean;
  planFor?: DirectPlanOf | undefined;
  log?: DirectLog | undefined;
}

const current: DirectOptions = { enabled: false, planFor: undefined, log: undefined };

/** Ход треда, отданный коду: план и стадия. */
interface DirectTurn {
  plan: DirectPlan;
  /** `failed` - аргументов нет: любой следующий шаг хода (повтор страховки) - тот же отказ. */
  stage: 'call' | 'answer' | 'done' | 'failed';
  callId: string;
  /** Id вызовов шага (`calls`); для одного вызова - `[callId]`. */
  callIds: string[];
  /** Результаты цепочки (`next`) до текущего шага, в порядке вызова. */
  chain: unknown[];
}

/** Ответ подтверждения: только явное `true` открывает действие кода. */
const confirmSchema = z.object({ yes: z.literal(true) });

/** Предел ответа подтверждения (токены): JSON из одного поля. */
const CONFIRM_MAX_TOKENS = 50;

/** Подтвердила ли модель намерение реплики; сомнение и сбой - нет. */
async function confirmedByModel(
  inner: ModelGateway,
  request: ModelRequest,
  rules: string,
  options: ModelStreamOptions | undefined,
): Promise<boolean> {
  try {
    const reply = await inner.complete(
      {
        model: request.model,
        threadId: request.threadId,
        messages: [
          { role: 'system', content: rules },
          { role: 'user', content: lastUserText(request.messages) },
        ],
        maxTokens: CONFIRM_MAX_TOKENS,
      },
      options,
    );
    return confirmSchema.safeParse(extractModelJson(reply.content)).success;
  } catch {
    return false;
  }
}

const turns = new Map<string, DirectTurn>();
let callCounter = 0;

function emit(tool: string, outcome: string): void {
  try {
    current.log?.(DIRECT_TOOL_CALL_EVENT, { tool, outcome });
  } catch {
    // Журнал вторичен.
  }
}

/** Текст последней реплики сотрудника в запросе. */
function lastUserText(messages: readonly ModelMessage[]): string {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message?.role === 'user') return message.content;
  }
  return '';
}

/** Результат инструмента по id вызова (JSON или null). */
function toolResultOf(messages: readonly ModelMessage[], callId: string): unknown {
  const message = messages.find((item) => item.role === 'tool' && item.toolCallId === callId);
  return message === undefined ? null : extractModelJson(message.content);
}

/** Аргументы плана: готовые или извлечённые моделью из реплики; null - не вышло. */
async function argumentsOf(
  inner: ModelGateway,
  request: ModelRequest,
  plan: DirectPlan,
  options: ModelStreamOptions | undefined,
): Promise<JsonObject | null | typeof TO_MODEL> {
  if (plan.arguments !== undefined) return plan.arguments;
  if (plan.extract === undefined) return null;
  try {
    const reply = await inner.complete(
      {
        model: request.model,
        threadId: request.threadId,
        messages: [
          { role: 'system', content: plan.extract.rules },
          { role: 'user', content: lastUserText(request.messages) },
        ],
        maxTokens: EXTRACT_MAX_TOKENS,
      },
      options,
    );
    return plan.extract.parse(extractModelJson(reply.content));
  } catch {
    return null;
  }
}

/**
 * Следующий вызов цепочки (patch-171) или null - цепочка закончена, итог как обычно. Нет
 * результата или сбой цепочки - честный отказ.
 */
async function nextCall(request: ModelRequest, turn: DirectTurn): Promise<ModelResponse | null> {
  const { plan } = turn;
  const result = toolResultOf(request.messages, turn.callId);
  if (result === null || plan.next === undefined) return null;
  turn.chain.push(result);
  let call: DirectCall | undefined;
  try {
    call = await plan.next(turn.chain);
  } catch {
    turn.stage = 'failed';
    emit(plan.tool, 'chain_failed');
    return { model: request.model, content: plan.failText, stopReason: 'end_turn' };
  }
  if (call === undefined) return null;
  callCounter += 1;
  turn.callId = `${DIRECT_CALL_ID_PREFIX}${callCounter}`;
  turn.callIds = [turn.callId];
  emit(call.tool, 'chained');
  return {
    model: request.model,
    content: '',
    toolCalls: [{ id: turn.callId, name: call.tool, arguments: call.arguments }],
    stopReason: 'tool_use',
  };
}

/** Ответ кода на шаг хода, отданного коду; null - шаг (и весь ход) идёт к модели. */
async function directStep(
  inner: ModelGateway,
  request: ModelRequest,
  turn: DirectTurn,
  options: ModelStreamOptions | undefined,
): Promise<ModelResponse | null> {
  const { plan } = turn;
  if (turn.stage === 'failed') {
    return { model: request.model, content: plan.failText, stopReason: 'end_turn' };
  }
  if (turn.stage === 'call' && plan.confirm !== undefined) {
    if (!(await confirmedByModel(inner, request, plan.confirm, options))) {
      turn.stage = 'done';
      emit(plan.tool, 'not_confirmed');
      await plan.onDeclined?.().catch(() => undefined);
      return null;
    }
  }
  if (turn.stage === 'call' && plan.reply !== undefined) {
    turn.stage = 'done';
    emit(plan.tool, 'replied');
    return { model: request.model, content: plan.reply, stopReason: 'end_turn' };
  }
  if (turn.stage === 'call' && plan.calls !== undefined) {
    turn.stage = 'answer';
    turn.callIds = plan.calls.map((_, index) => `${turn.callId}_${index + 1}`);
    return {
      model: request.model,
      content: '',
      toolCalls: plan.calls.map((args, index) => ({
        id: turn.callIds[index] ?? turn.callId,
        name: plan.tool,
        arguments: args,
      })),
      stopReason: 'tool_use',
    };
  }
  if (turn.stage === 'call') {
    const args = await argumentsOf(inner, request, plan, options);
    if (args === TO_MODEL) {
      turn.stage = 'done';
      emit(plan.tool, TO_MODEL);
      return null;
    }
    if (args === null) {
      turn.stage = 'failed';
      emit(plan.tool, 'no_arguments');
      return { model: request.model, content: plan.failText, stopReason: 'end_turn' };
    }
    turn.stage = 'answer';
    return {
      model: request.model,
      content: '',
      toolCalls: [{ id: turn.callId, name: plan.tool, arguments: args }],
      stopReason: 'tool_use',
    };
  }
  if (plan.next !== undefined && plan.calls === undefined) {
    const chained = await nextCall(request, turn);
    if (chained !== null) return chained;
  }
  turn.stage = 'done';
  const results = turn.callIds.map((id) => toolResultOf(request.messages, id));
  const result = results.some((item) => item === null)
    ? null
    : plan.calls !== undefined
      ? results
      : results[0];
  const text = result === null ? plan.failText : plan.answer(result);
  if (text === TO_MODEL) {
    emit(plan.tool, 'answer_to_model');
    return null;
  }
  emit(plan.tool, result === null ? 'no_result' : 'answered');
  return { model: request.model, content: text, stopReason: 'end_turn' };
}

/** Поток из готового ответа: те же события, что у шлюза. */
async function* eventsOf(response: ModelResponse): AsyncGenerator<ModelStreamEvent> {
  if (response.content !== '') yield { type: 'text_delta', text: response.content };
  for (const call of response.toolCalls ?? []) {
    yield { type: 'tool_call_start', id: call.id, name: call.name };
    yield { type: 'tool_call_end', call };
  }
  yield { type: 'stop', model: response.model, reason: response.stopReason ?? 'end_turn' };
}

/** Активный ход треда, отданный коду (и ещё не законченный). */
function activeTurn(threadId: string): DirectTurn | undefined {
  const turn = turns.get(threadId);
  return turn !== undefined && turn.stage !== 'done' ? turn : undefined;
}

/** Самый длинный ответ бота, который считается отговоркой (настоящие ответы длиннее или иные). */
const EXCUSE_MAX_CHARS = 700;

/** Заголовок настоящего списка: ответ с ним отговоркой не считается (список от 977 знаков). */
const REAL_LIST_HEADER = 'Шорт-лист поставщиков';

let excuseMatcher: ((text: string) => boolean) | undefined;

/** Задать признак отговорки «список уже собран» (его ставит охрана итога; `undefined` - выкл.). */
export function setExcuseMatcher(matcher: ((text: string) => boolean) | undefined): void {
  excuseMatcher = matcher;
}

const same = (a: string, b: string): boolean => a.trim() === b.trim();

/**
 * Убрать из истории, которую видит модель, отговорки «шорт-лист уже собран и показан выше» и
 * стоящую перед ними копию просьбы, если следом идёт такая же просьба (бой order/2508: три
 * отговорки в базе учили модель отговариваться дальше). Хранилище не трогается: его запись
 * платформа сопоставляет со сдвигом хвоста, и чистка базы портила историю. Реплики текущего
 * хода (после последней реплики сотрудника), настоящие ответы и сам список не затрагиваются.
 */
export function dropExcuseReplies(
  messages: readonly ModelMessage[],
  isExcuse: (text: string) => boolean,
): ModelMessage[] {
  const lastUser = messages.map((m) => m.role).lastIndexOf('user');
  const drop = new Set<number>();
  for (let at = 1; at < lastUser; at += 1) {
    const message = messages[at] as ModelMessage;
    const asked = messages[at - 1] as ModelMessage;
    const next = messages[at + 1] as ModelMessage | undefined;
    const isReply =
      message.role === 'assistant' &&
      (message.toolCalls ?? []).length === 0 &&
      message.content.length <= EXCUSE_MAX_CHARS &&
      !message.content.includes(REAL_LIST_HEADER) &&
      isExcuse(message.content);
    if (!isReply || asked.role !== 'user') continue;
    drop.add(at);
    if (next?.role === 'user' && same(next.content, asked.content)) drop.add(at - 1);
  }
  return drop.size === 0 ? [...messages] : messages.filter((_, at) => !drop.has(at));
}

function cleaned(request: ModelRequest): ModelRequest {
  if (excuseMatcher === undefined) return request;
  const messages = dropExcuseReplies(request.messages, excuseMatcher);
  return messages.length === request.messages.length ? request : { ...request, messages };
}

/** Обёртка шлюза рантайма: шаги хода, отданного коду, отвечает код; прочее - как было. */
export class DirectCallGateway implements ModelGateway {
  constructor(readonly inner: ModelGateway) {}

  complete(request: ModelRequest, options?: ModelStreamOptions): Promise<ModelResponse> {
    const turn = activeTurn(request.threadId);
    if (turn === undefined) return this.inner.complete(cleaned(request), options);
    const inner = this.inner;
    return directStep(inner, request, turn, options).then(
      (response) => response ?? inner.complete(cleaned(request), options),
    );
  }

  stream(request: ModelRequest, options?: ModelStreamOptions): AsyncIterable<ModelStreamEvent> {
    const turn = activeTurn(request.threadId);
    if (turn === undefined) return this.inner.stream(cleaned(request), options);
    const inner = this.inner;
    return (async function* direct(): AsyncGenerator<ModelStreamEvent> {
      const response = await directStep(inner, request, turn, options);
      if (response === null) yield* inner.stream(request, options);
      else yield* eventsOf(response);
    })();
  }
}

/** Ход сотрудника (то же правило, что у страховки итога). */
function isEmployeeTurn(options: AgentRunOptions | undefined): boolean {
  const context = options?.context;
  if (context === undefined) return true;
  if (context.mode === 'call') return false;
  if ((context.depth ?? 0) > 0) return false;
  return context.initiator?.kind !== 'scheduler';
}

/** Поставить обёртку шлюза экземпляру рантайма (поле `models` платформы). */
function ensureGateway(runtime: unknown): boolean {
  const target = runtime as { models?: unknown };
  const models = target.models;
  if (models instanceof DirectCallGateway) return true;
  if (typeof models !== 'object' || models === null) return false;
  target.models = new DirectCallGateway(models as ModelGateway);
  return true;
}

/**
 * Открыть ход, отданный коду, если для него есть план. Охрана итога зовёт и сама перед повтором
 * (.74): её повтор получает прямой вызов независимо от порядка обёрток на рантайме.
 */
export async function openDirectTurn(
  runtime: unknown,
  spec: AgentRunSpec,
  threadId: string,
  options: AgentRunOptions | undefined,
): Promise<boolean> {
  turns.delete(threadId);
  if (!current.enabled || !isEmployeeTurn(options) || current.planFor === undefined) return false;
  let plan: DirectPlan | undefined;
  try {
    plan = await current.planFor(spec, threadId);
  } catch {
    emit('unknown', 'plan_failed');
    return false;
  }
  if (plan === undefined) return false;
  const tool = plan.tool;
  if (!spec.tools.some((item) => item.name === tool)) return false;
  if (!ensureGateway(runtime)) {
    emit(tool, 'no_gateway');
    return false;
  }
  callCounter += 1;
  const callId = `${DIRECT_CALL_ID_PREFIX}${callCounter}`;
  turns.set(threadId, { plan, stage: 'call', callId, callIds: [callId], chain: [] });
  return true;
}

type WrappedMethods = Pick<AgentRuntime, 'run' | 'stream'>;
const INSTALLED = Symbol.for('pragmatika.directToolCall.installed');

function install(): void {
  const proto = MastraAgentRuntime.prototype as unknown as WrappedMethods &
    Record<symbol, boolean | undefined>;
  if (proto[INSTALLED] === true) return;
  const { run, stream } = proto;
  proto.run = async function directRun(
    this: AgentRuntime,
    spec: AgentRunSpec,
    threadId: string,
    input: string,
    options?: AgentRunOptions,
  ): Promise<AgentRunResult> {
    if (isEmployeeTurn(options)) ensureGateway(this);
    await openDirectTurn(this, spec, threadId, options);
    try {
      return await run.call(this, spec, threadId, input, options);
    } finally {
      turns.delete(threadId);
    }
  };
  proto.stream = function directStream(
    this: AgentRuntime,
    spec: AgentRunSpec,
    threadId: string,
    input: string,
    options?: AgentRunOptions,
  ): AsyncIterable<AgentEvent> {
    const self = this;
    return (async function* direct(): AsyncGenerator<AgentEvent> {
      if (isEmployeeTurn(options)) ensureGateway(self);
      await openDirectTurn(self, spec, threadId, options);
      try {
        yield* stream.call(self, spec, threadId, input, options);
      } finally {
        turns.delete(threadId);
      }
    })();
  };
  proto[INSTALLED] = true;
}

/** Настроить прямой вызов (сборка агентов); выключатель действует сразу. */
export function configureDirectToolCall(options: DirectOptions): void {
  current.enabled = options.enabled;
  current.planFor = options.planFor;
  current.log = options.log;
  install();
}
