/**
 * Занятый шлюз модели (429), patch-186. Платформа делает два повтора с паузами меньше секунды и
 * вовсе не повторяет, если `Retry-After` больше 10 с: при коротком всплеске ход сотрудника падал.
 * Её код не меняем, а настройки повторов клиенту модели сборка не передаёт, поэтому ждём в сети
 * клиента (`fetchFn`, как `model-usage.ts`): повтор идёт по `Retry-After`, секундам из тела или
 * растущей паузе, всего не дольше {@link MODEL_BUSY_MAX_TOTAL_WAIT_MS} на запрос. Ответ 429
 * значит, что модель запрос не выполняла, поэтому повтор лишних трат не даёт.
 */
import { PlatformModelGateway } from '../model-clients';

/** Сколько всего ждать освобождения шлюза на один запрос, мс. */
export const MODEL_BUSY_MAX_TOTAL_WAIT_MS = 60_000;
/** Первая пауза без подсказки сервера, мс; дальше удваивается. */
const BASE_DELAY_MS = 2_000;
/** Предел повторов: защита от череды нулевых подсказок. */
const MAX_RETRIES = 6;
/** Меньше этого не ждём, даже если сервер подсказал ноль, мс. */
const MIN_DELAY_MS = 500;
const MS_PER_SECOND = 1_000;
const SECONDS_PER_MINUTE = 60;
const MINUTES_PER_HOUR = 60;
const HOURS_PER_DAY = 24;
const MS_PER_MINUTE = SECONDS_PER_MINUTE * MS_PER_SECOND;
const MS_PER_HOUR = MINUTES_PER_HOUR * MS_PER_MINUTE;
const STATUS_BUSY = 429;
/**
 * `Retry-After` отданного платформе ответа после исчерпания ожидания, с: он больше её предела,
 * поэтому свои повторы она не делает и общий предел не умножается.
 */
const GIVE_UP_RETRY_AFTER = '3600';
/** Отказ по деньгам ждать бессмысленно: ответ уходит платформе как есть, она его распознает. */
const QUOTA_MARKERS =
  /credit balance is too low|purchase credits|billing_error|spend(ing)? limit|usage limit|budget/i;
/** «try again in 7.5s», «retry after 20 seconds», «retry_after: 3»: начало подсказки. */
const BODY_HINT = /(?:retry[ _-]?after|try again in|retry in)\D{0,12}?(?=\d)/i;
/** Часть срока с единицей: «5m», «2 hours»; составной срок («6m0s») - несколько частей подряд. */
const DURATION_UNIT = 'milliseconds?|ms|seconds?|secs?|s|minutes?|mins?|m|hours?|hrs?|h|days?|d';
const DURATION_PART = new RegExp(
  `(\\d+(?:\\.\\d+)?)(?:\\s*(${DURATION_UNIT})(?![a-z]))?(?:,?\\s*(?:and\\s+)?(?=\\d))?`,
  'iy',
);
/** Миллисекунд в единице по первой букве (`ms` разбирается отдельно). */
const UNIT_MS: Record<string, number> = {
  s: MS_PER_SECOND,
  m: MS_PER_MINUTE,
  h: MS_PER_HOUR,
  d: HOURS_PER_DAY * MS_PER_HOUR,
};

const INSTALLED = Symbol.for('pragmatika.modelBusyRetry.installed');

type ModelFetch = (input: string, init: RequestInit) => Promise<Response>;
type Sleep = (ms: number, signal: AbortSignal | undefined) => Promise<void>;
type BusyLog = (event: string, fields?: Record<string, number>) => void;

/** Настройка ожидания (журнал службы; пауза подменяется в тестах). */
export interface ModelBusyOptions {
  log?: BusyLog | undefined;
  sleep?: Sleep | undefined;
}

/** Пауза, которую прерывает отмена запроса (так же, как она прерывает сам `fetch`). */
const abortableSleep: Sleep = (ms, signal) =>
  new Promise<void>((resolve, reject) => {
    if (signal?.aborted === true) {
      reject(signal.reason);
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });

const current: ModelBusyOptions = {};

/** Срок из текста тела в мс; число без единицы - секунды. */
function bodyHintMs(body: string): number | undefined {
  const start = BODY_HINT.exec(body);
  if (start === null) return undefined;
  DURATION_PART.lastIndex = start.index + start[0].length;
  let total: number | undefined;
  for (let part = DURATION_PART.exec(body); part !== null; part = DURATION_PART.exec(body)) {
    const unit = part[2]?.toLowerCase();
    // Число без единицы после первой части сроку не принадлежит («in 5s, 3 requests»).
    if (unit === undefined && total !== undefined) break;
    const isMillis = unit === 'ms' || unit?.startsWith('milli') === true;
    const scale = isMillis ? 1 : (UNIT_MS[unit?.charAt(0) ?? 's'] ?? MS_PER_SECOND);
    total = (total ?? 0) + Number(part[1]) * scale;
    if (unit === undefined) break;
  }
  return total;
}

/** Подсказка сервера в мс: заголовки, затем текст тела; `undefined` - подсказки нет. */
export function busyHintMs(headers: Headers, body: string): number | undefined {
  const millis = Number(headers.get('retry-after-ms') ?? Number.NaN);
  if (Number.isFinite(millis)) return millis;
  const header = headers.get('retry-after')?.trim() ?? '';
  if (header !== '') {
    const seconds = Number(header);
    if (Number.isFinite(seconds)) return seconds * MS_PER_SECOND;
    const at = Date.parse(header);
    if (!Number.isNaN(at)) return Math.max(0, at - Date.now());
  }
  return bodyHintMs(body);
}

/** Копия ответа с уже прочитанным телом; при отказе от ожидания - с дальним `Retry-After`. */
function rebuilt(response: Response, body: string, giveUp: boolean): Response {
  const headers = new Headers(response.headers);
  // Тело отдаётся раскодированным: прежние длина и сжатие к нему не относятся.
  headers.delete('content-encoding');
  headers.delete('content-length');
  if (giveUp) {
    headers.delete('retry-after-ms');
    headers.set('retry-after', GIVE_UP_RETRY_AFTER);
  }
  return new Response(body, { status: response.status, headers });
}

/** Сеть клиента модели с ожиданием занятого шлюза. */
export function withBusyRetry(inner: ModelFetch): ModelFetch {
  const wrapped: ModelFetch = async (input, init) => {
    let waited = 0;
    for (let retry = 0; ; retry += 1) {
      const response = await inner(input, init);
      if (response.status !== STATUS_BUSY) return response;
      const body = await response.text().catch(() => '');
      // Квота раньше подсказки из тела: «retry after» в тексте отказа по деньгам не повод ждать,
      // иначе оператор не узнает о балансе. С заголовком `Retry-After` это временный лимит - так
      // же различает и платформа.
      if (!response.headers.has('retry-after') && QUOTA_MARKERS.test(body)) {
        return rebuilt(response, body, false);
      }
      const hint = busyHintMs(response.headers, body);
      const delay = Math.max(MIN_DELAY_MS, hint ?? BASE_DELAY_MS * 2 ** retry);
      if (retry >= MAX_RETRIES || waited + delay > MODEL_BUSY_MAX_TOTAL_WAIT_MS) {
        current.log?.('model_busy_gave_up', { retries: retry, waitedMs: Math.round(waited) });
        return rebuilt(response, body, true);
      }
      current.log?.('model_busy_wait', { attempt: retry + 1, delayMs: Math.round(delay) });
      await (current.sleep ?? abortableSleep)(delay, init.signal ?? undefined);
      waited += delay;
    }
  };
  // Метки других обёрток сети (учёт расхода) переносятся: иначе они обернули бы сеть заново.
  for (const mark of Object.getOwnPropertySymbols(inner)) {
    Object.defineProperty(wrapped, mark, { value: Reflect.get(inner, mark) });
  }
  return wrapped;
}

type AnyMethod = (this: unknown, ...args: unknown[]) => unknown;
type Patchable = Record<string | symbol, unknown>;

const wrappedClients = new WeakSet<object>();

/** Обернуть сеть клиента один раз; нет поля `fetchFn` (платформа сменилась) - ошибка. */
function ensureWrapped(gateway: unknown): void {
  const target = gateway as { fetchFn?: unknown };
  if (wrappedClients.has(target)) return;
  if (typeof target.fetchFn !== 'function') {
    throw new Error('Ожидание занятой модели: у клиента модели платформы нет поля fetchFn.');
  }
  target.fetchFn = withBusyRetry(target.fetchFn as ModelFetch);
  wrappedClients.add(target);
}

/** Поставить ожидание клиенту модели платформы (один раз за процесс). */
export function installModelBusyRetry(): void {
  const proto = PlatformModelGateway.prototype as unknown as Patchable;
  if (proto[INSTALLED] === true) return;
  for (const name of ['complete', 'stream']) {
    const method = proto[name];
    if (typeof method !== 'function') {
      throw new Error(`Ожидание занятой модели: в платформе нет метода ${name}.`);
    }
    proto[name] = function patientCall(this: unknown, ...args: unknown[]): unknown {
      ensureWrapped(this);
      return (method as AnyMethod).apply(this, args);
    };
  }
  proto[INSTALLED] = true;
}

/** Настроить журнал и паузу (вызывает сборка агентов). */
export function configureModelBusyRetry(options: ModelBusyOptions): void {
  current.log = options.log;
  current.sleep = options.sleep;
}
