import {
  CancelledError,
  DomainError,
  ToolSuspension,
  isDomainError,
  stableHash,
  type AgentDeclaration,
  type AnyToolDefinition,
} from '@business-ai/core';
import { employeeReasonOf } from '../employee-reason';

/**
 * Защита от петли одинаковых вызовов инструмента (patch-152), для всех агентов проекта.
 *
 * Платформа (`loop-guard.ts` в `@business-ai/adapters`) на 3-м одинаковом вызове только пишет
 * `agent_repeated_tool_call`, цикл не останавливает: модель 60 раз звала saveIntakeRequest с
 * теми же аргументами, получала ту же ошибку и упиралась в лимит шагов («Не получилось»).
 * Платформу не правим (node_modules - общие жёсткие ссылки), поэтому обёртка на инструментах
 * проекта:
 * 1. 3-й вызов (тот же инструмент, те же аргументы, тот же ход), который снова закончился той же
 *    ошибкой, получает вместо неё жёсткое «остановитесь: задайте вопрос сотруднику»;
 * 2. если модель всё же повторит его ещё раз, ход заканчивает код: приостановка с уточняющим
 *    вопросом сотруднику (`ToolSuspension`), ответ сотрудника вернётся модели результатом.
 * Законные повторы не трогаются: успешный ответ сбрасывает счёт (поллинг статусов), другие
 * аргументы - другой счёт, другая ошибка - счёт заново.
 * Инструмент с побочным эффектом и ключом-предшественником (saveIntakeRequest) считается и на
 * успехе: повтор уже выполненного действия возвращает ответ из хранилища ключей, не доходя до
 * `execute`, поэтому петля «тот же успешный вызов» видна только в `idempotencyPredecessor`. Для
 * действия повтор с теми же аргументами за ход законным не бывает: эффекта он не даёт.
 */

/** На каком одинаковом вызове с той же ошибкой модель получает «остановитесь». */
export const REPEAT_STOP_AT = 3;
/** Событие журнала: модели отдано «остановитесь» вместо повторной ошибки. */
export const REPEAT_STOPPED_EVENT = 'agent_repeated_call_stopped';
/** Событие журнала: ход закончен кодом уточняющим вопросом сотруднику. */
export const REPEAT_ASKED_EVENT = 'agent_repeated_call_asked';
/** Сколько ходов помним (старые вытесняются первыми): память не растёт без предела. */
const MAX_TRACKED_TURNS = 500;
/** Предел длины текста ошибки в вопросе сотруднику, знаков. */
const MAX_REASON_CHARS = 300;
const KEY_SEPARATOR = '\u0000';
/** Подпись не-доменной ошибки: её текст модели не показывается, сравниваем по классу. */
const UNEXPECTED_SIGNATURE = 'unexpected';
/** Подпись успешно выполненного действия (только для инструментов с побочным эффектом). */
const DONE_SIGNATURE = 'done';
/** Вопрос сотруднику, если петля шла по уже выполненному действию. */
const DONE_QUESTION_TEXT =
  'Это действие уже выполнено, но дальше продвинуться не получилось. Напишите, пожалуйста, ' +
  'что сделать дальше - и я продолжу.';

/** Уточняющие вопросы сотруднику по инструментам, где недостающее известно заранее. */
const TOOL_QUESTIONS: Readonly<Record<string, string>> = {
  saveIntakeRequest:
    'Не получилось сохранить заявку: не хватает позиций. Напишите, пожалуйста, одним ' +
    'сообщением, какой товар нужен и сколько штук (например, «мёд, 200 шт»).',
};

/** Журнал защиты: только коды, имена агента и инструмента. */
export type RepeatGuardLog = (event: string, fields?: Record<string, string | number>) => void;

/** Запись о неудачных одинаковых вызовах. */
interface FailureRecord {
  /** Код и текст ошибки: «та же ошибка» - совпадение подписи. */
  signature: string;
  /** Текст доменной ошибки (для вопроса сотруднику); у чужой ошибки пусто. */
  message: string;
  /** Причина словами для сотрудника, если её приложил инструмент: идёт в вопрос вместо текста. */
  reason?: string | undefined;
  count: number;
}

/** Текст для модели вместо 3-й одинаковой ошибки. */
export function repeatStopText(toolName: string, message: string): string {
  return (
    `ОСТАНОВИТЕСЬ: ${toolName} с этими же аргументами уже ${REPEAT_STOP_AT} раза вернул ` +
    `одну и ту же ошибку${message === '' ? '' : `: «${message}»`}. Не вызывайте этот ` +
    'инструмент снова с теми же аргументами. Исправьте аргументы по тексту ошибки или задайте ' +
    'сотруднику вопрос о недостающем и закончите ход.'
  );
}

/** Текст для модели вместо 3-го повтора уже выполненного действия. */
export function repeatDoneText(toolName: string): string {
  return (
    `ОСТАНОВИТЕСЬ: ${toolName} с этими же аргументами уже выполнен в этом ходе, повтор вернёт ` +
    'тот же результат. Не вызывайте его снова: переходите к следующему шагу по полученному ' +
    'ответу или задайте сотруднику вопрос и закончите ход.'
  );
}

/** Начало вопроса защиты по общей ошибке: по нему тред опознаётся как приостановленный защитой. */
const GENERIC_QUESTION_PREFIX = 'Не получается продолжить: ';
/** Конец вопроса защиты по общей ошибке. */
const GENERIC_QUESTION_SUFFIX =
  'Уточните, пожалуйста, недостающие данные одним сообщением - и я продолжу.';
/** Имя инструмента в тексте ошибки (camelCase): сотруднику внутренние имена не показываем. */
const INTERNAL_NAME = /\b[a-z]+(?:[A-Z][A-Za-z0-9]*)+\b/gu;
/** Хвостовые знаки препинания причины: после них код сам ставит точку. */
const TRAILING_PUNCTUATION = /[\s.,;:!?…]+$/u;

/** Причина отказа для сотрудника: без внутренних имён инструментов и без точек на конце. */
function cleanReason(message: string): string {
  return message
    .replace(INTERNAL_NAME, '')
    .replace(/\s{2,}/gu, ' ')
    .slice(0, MAX_REASON_CHARS)
    .trim()
    .replace(TRAILING_PUNCTUATION, '')
    .trim();
}

/** Вопрос сотруднику, которым код заканчивает ход после «остановитесь». */
export function repeatQuestionText(toolName: string, message: string): string {
  const known = TOOL_QUESTIONS[toolName];
  if (known !== undefined) return known;
  const reason = cleanReason(message);
  return (
    `${GENERIC_QUESTION_PREFIX}${reason === '' ? 'действие не выполняется' : reason}. ` +
    GENERIC_QUESTION_SUFFIX
  );
}

/**
 * Приостановка треда вызвана защитой от повторов (а не настоящим вопросом агента): опознаётся
 * по тексту причины. Работает и для тредов, приостановленных до выкатки.
 */
export function isRepeatGuardQuestion(reason: string | undefined): boolean {
  if (reason === undefined) return false;
  const text = reason.trim();
  return (
    text === DONE_QUESTION_TEXT ||
    Object.values(TOOL_QUESTIONS).includes(text) ||
    (text.startsWith(GENERIC_QUESTION_PREFIX) && text.endsWith(GENERIC_QUESTION_SUFFIX))
  );
}

/** Подпись ошибки; undefined - не считаем (приостановка, отмена хода). */
function signatureOf(error: unknown): { signature: string; message: string } | undefined {
  // Приостановка и отмена хода (таймаут) - не повтор модели, а остановка работы.
  if (error instanceof ToolSuspension || error instanceof CancelledError) return undefined;
  if (isDomainError(error)) {
    return { signature: `${error.code}${KEY_SEPARATOR}${error.message}`, message: error.message };
  }
  return { signature: UNEXPECTED_SIGNATURE, message: '' };
}

/** Счёт одинаковых неудачных вызовов по ходам. Один на процесс (сборку агентов). */
export class RepeatCallGuard {
  private readonly turns = new Map<string, Map<string, FailureRecord>>();
  /** Входы вызовов, учтённых в `idempotencyPredecessor`: `execute` того же вызова их не считает. */
  private readonly counted = new WeakSet<object>();

  /**
   * @param log журнал защиты.
   * @param onAsked ход треда закончен вопросом защиты (часть 2 patch-152: агент заказов
   *   отмечает прерванный ход по активной заявке); сбой отметки вопрос не отменяет.
   */
  constructor(
    private readonly log?: RepeatGuardLog,
    private readonly onAsked?: (threadId: string) => Promise<void>,
  ) {}

  /** Обернуть инструменты декларации; поля и флаги инструментов не меняются. */
  wrapDeclaration(declaration: AgentDeclaration): AgentDeclaration {
    return {
      ...declaration,
      tools: declaration.tools.map((tool) => this.wrapTool(declaration.id, tool)),
    };
  }

  /** Обёртка одного инструмента: проверка до вызова и учёт ошибки после. */
  wrapTool(agentId: string, tool: AnyToolDefinition): AnyToolDefinition {
    const predecessor = tool.idempotencyPredecessor;
    const wrapped: AnyToolDefinition = {
      ...tool,
      execute: async (input, deps, context) => {
        const where = { agentId, threadId: context.threadId, turn: context.turnNumber };
        await this.precheck(where, tool.name, input);
        try {
          const output = await tool.execute(input, deps, context);
          this.succeeded(where, tool, input);
          return output;
        } catch (error) {
          throw this.failure(where, tool.name, input, error);
        }
      },
    };
    if (predecessor !== undefined) {
      // Ключ операции считается до `execute` и тоже бросает ошибку ввода (saveIntakeRequest:
      // «Не хватает полей заявки» шла отсюда): её учитываем так же.
      wrapped.idempotencyPredecessor = async (input, deps, threadId, turnNumber) => {
        const where = { agentId, threadId, turn: turnNumber ?? 1 };
        await this.precheck(where, tool.name, input);
        if (tool.sideEffect === true) this.noteRepeatOfDone(where, tool.name, input);
        try {
          return await predecessor.call(tool, input, deps, threadId, turnNumber);
        } catch (error) {
          throw this.failure(where, tool.name, input, error);
        }
      };
    }
    return wrapped;
  }

  /** Вызов после «остановитесь» с теми же аргументами: ход заканчивается вопросом сотруднику. */
  private async precheck(where: TurnWhere, toolName: string, input: unknown): Promise<void> {
    const record = this.recordsOf(where, false)?.get(callKeyOf(toolName, input) ?? '');
    if (record === undefined || record.count < REPEAT_STOP_AT) return;
    this.log?.(REPEAT_ASKED_EVENT, { agent: where.agentId, tool: toolName });
    try {
      await this.onAsked?.(where.threadId);
    } catch {
      // Отметка вторична: вопрос сотруднику важнее.
    }
    const question =
      record.signature === DONE_SIGNATURE
        ? DONE_QUESTION_TEXT
        : repeatQuestionText(toolName, record.reason ?? record.message);
    throw new ToolSuspension(question);
  }

  /**
   * Успешный вызов. Чтение: счёт пары сбрасывается (законный повтор, поллинг). Действие:
   * запоминается как выполненное (первый успех; повторы из хранилища считает предшественник).
   */
  private succeeded(where: TurnWhere, tool: AnyToolDefinition, input: unknown): void {
    const key = callKeyOf(tool.name, input);
    if (key === undefined) return;
    if (tool.sideEffect !== true || tool.idempotencyPredecessor === undefined) {
      this.recordsOf(where, false)?.delete(key);
      return;
    }
    if (typeof input === 'object' && input !== null && this.counted.has(input)) return;
    this.recordsOf(where, true)?.set(key, { signature: DONE_SIGNATURE, message: '', count: 1 });
  }

  /** Повтор уже выполненного действия с теми же аргументами: на пороге - «остановитесь». */
  private noteRepeatOfDone(where: TurnWhere, toolName: string, input: unknown): void {
    const key = callKeyOf(toolName, input);
    if (key === undefined) return;
    const records = this.recordsOf(where, false);
    const previous = records?.get(key);
    if (records === undefined || previous?.signature !== DONE_SIGNATURE) return;
    const count = previous.count + 1;
    records.set(key, { ...previous, count });
    if (typeof input === 'object' && input !== null) this.counted.add(input);
    if (count !== REPEAT_STOP_AT) return;
    this.log?.(REPEAT_STOPPED_EVENT, { agent: where.agentId, tool: toolName, count });
    throw new DomainError('invalid_input', repeatDoneText(toolName));
  }

  /** Учесть ошибку; вернуть, что бросить: исходную ошибку или «остановитесь» на пороге. */
  private failure(where: TurnWhere, toolName: string, input: unknown, error: unknown): unknown {
    const key = callKeyOf(toolName, input);
    const seen = signatureOf(error);
    if (key === undefined || seen === undefined) return error;
    const records = this.recordsOf(where, true);
    const previous = records?.get(key);
    const count = previous?.signature === seen.signature ? previous.count + 1 : 1;
    records?.set(key, { ...seen, reason: employeeReasonOf(error), count });
    if (count !== REPEAT_STOP_AT) return error;
    this.log?.(REPEAT_STOPPED_EVENT, { agent: where.agentId, tool: toolName, count });
    return new DomainError('invalid_input', repeatStopText(toolName, seen.message));
  }

  private recordsOf(
    where: TurnWhere,
    create: boolean,
  ): Map<string, FailureRecord> | undefined {
    const key = [where.agentId, where.threadId, String(where.turn)].join(KEY_SEPARATOR);
    const known = this.turns.get(key);
    if (known !== undefined || !create) return known;
    const fresh = new Map<string, FailureRecord>();
    this.turns.set(key, fresh);
    // Map хранит порядок вставки: первым вытесняется самый старый ход.
    if (this.turns.size > MAX_TRACKED_TURNS) {
      const oldest = this.turns.keys().next().value;
      if (oldest !== undefined) this.turns.delete(oldest);
    }
    return fresh;
  }
}

/** Ход, в котором идёт вызов: агент, тред и номер реплики сотрудника. */
interface TurnWhere {
  agentId: string;
  threadId: string;
  turn: number;
}

/** Ключ пары «инструмент + аргументы»; сбой хэширования - пара не отслеживается. */
function callKeyOf(toolName: string, input: unknown): string | undefined {
  try {
    return `${toolName}${KEY_SEPARATOR}${stableHash(input ?? null)}`;
  } catch {
    // Защита вторична: необычные аргументы не должны ронять вызов инструмента.
    return undefined;
  }
}
