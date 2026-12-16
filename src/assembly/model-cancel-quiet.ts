import { AnthropicModelGateway } from '@business-ai/adapters';

/**
 * Бой 16.12: ожидание сводки сессии (`session_summary_timeout`, 3 с) отменяет запрос к модели
 * через AbortSignal, и шлюз платформы пишет `model_request_failed kind=cancelled`, а это класс
 * critical, хотя ход идёт дальше. Отмена - решение вызывающей стороны, а не сбой сервиса, поэтому
 * для `kind=cancelled` итоговое событие шлюза заменяется на `model_request_cancelled` (warning).
 * Остальные сбои идут штатным путём. Платформа не правится: подменяется итоговый отчёт шлюза
 * (`reportFailure`); нет метода или шлюз другой - ничего не ставится, событие
 * `model_cancel_quiet_unavailable` пишется один раз.
 */

/** Событие журнала: запрос к модели отменён вызывающей стороной. */
export const MODEL_REQUEST_CANCELLED_EVENT = 'model_request_cancelled';
/** Событие журнала: подмена не поставлена (платформа изменилась). */
export const MODEL_CANCEL_QUIET_UNAVAILABLE_EVENT = 'model_cancel_quiet_unavailable';

type DiagLog = (event: string, fields?: Record<string, string | number>) => void;
type Patchable = Record<string | symbol, unknown>;
type AnyMethod = (this: unknown, ...args: unknown[]) => unknown;

const INSTALLED = Symbol.for('pragmatika.modelCancelQuiet.installed');
let unavailableLogged = false;

function safeLog(log: DiagLog | undefined, event: string, fields?: Record<string, string>): void {
  try {
    log?.(event, fields);
  } catch {
    // Журнал вторичен.
  }
}

/** Сбой шлюза от отмены запроса. */
export function isCancelledFailure(error: unknown): boolean {
  return ((error ?? {}) as { kind?: unknown }).kind === 'cancelled';
}

/**
 * Поставить подмену (один раз за процесс).
 * @param target прототип шлюза; по умолчанию прототип AnthropicModelGateway (для тестов).
 */
export function installModelCancelQuiet(log?: DiagLog, target?: object): void {
  const proto = (target ?? AnthropicModelGateway?.prototype) as Patchable | undefined;
  const original = proto?.['reportFailure'];
  if (proto === undefined || proto === null || typeof original !== 'function') {
    if (!unavailableLogged) {
      unavailableLogged = true;
      safeLog(log, MODEL_CANCEL_QUIET_UNAVAILABLE_EVENT, { reason: 'method_missing' });
    }
    return;
  }
  if (proto[INSTALLED] === true) return;
  const base = original as AnyMethod;
  proto['reportFailure'] = function quietReportFailure(this: unknown, error: unknown): unknown {
    if (isCancelledFailure(error)) {
      safeLog(log, MODEL_REQUEST_CANCELLED_EVENT, { kind: 'cancelled' });
      return undefined;
    }
    return base.call(this, error);
  };
  proto[INSTALLED] = true;
}

/** Сброс состояния для тестов. */
export function resetModelCancelQuietForTests(): void {
  unavailableLogged = false;
}
