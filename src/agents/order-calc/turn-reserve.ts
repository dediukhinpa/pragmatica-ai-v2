import { liveDeadlineMs, type Clock, type ToolContext } from '@business-ai/core';

/**
 * Запас времени хода (список 01.12.2026, п.9: до 10 минут, не успели - готовое с пометкой).
 * Работа с сайтами останавливается раньше конца хода, чтобы шорт-лист успел собраться,
 * сохраниться и уйти сотруднику. Что не успели проверить, говорит пометка.
 */

/**
 * Сколько времени оставить после дополнения строк, мс: проверка сайтов, шаг модели и отправка
 * сообщений с файлами. На бою весь ход - 10 минут.
 */
export const SHORTLIST_TIME_RESERVE_MS = 120_000;
/**
 * Сколько оставить после поиска в интернете, мс: впереди ещё шаг модели и сравнение поставщиков
 * (до 120 с), затем сборка и показ с запасом выше.
 */
export const SEARCH_TIME_RESERVE_MS = SHORTLIST_TIME_RESERVE_MS + 120_000;
/** Причина неполного результата источника: сайты части кандидатов не успели прочитать. */
export const TIME_RESERVE_REASON = 'time_reserve';
/** Предел таймера среды (32 бита): больше он сработал бы сразу. */
const TIMER_MAX_MS = 2_147_483_647;

/** Итог: готово или время вышло. */
export type ReserveOutcome<T> = { done: true; value: T } | { done: false };

/**
 * Сколько мс осталось до начала запаса; нет срока хода - бесконечность. Часы те же, по которым
 * платформа считает срок (`TurnClock` берёт их из сборки), а не `Date.now()`.
 */
export function reserveLeftMs(clock: Clock, context: ToolContext, reserveMs: number): number {
  const deadline = liveDeadlineMs(context);
  return deadline === undefined
    ? Number.POSITIVE_INFINITY
    : deadline - reserveMs - clock.now().getTime();
}

/**
 * Сигнал для шага, который сам умеет обходиться без ответа модели: срабатывает вместе с
 * отменой хода или в начале запаса. Срока у хода нет - сигнал хода как есть.
 */
export function reserveSignal(clock: Clock, context: ToolContext): AbortSignal | undefined {
  const left = reserveLeftMs(clock, context, SHORTLIST_TIME_RESERVE_MS);
  if (left > TIMER_MAX_MS) return context.signal;
  const timer = AbortSignal.timeout(Math.max(left, 0));
  return context.signal === undefined ? timer : AbortSignal.any([context.signal, timer]);
}

/**
 * Выполнить действие не дольше, чем до начала запаса. Время вышло - `done: false`, а не ошибка.
 * Отмена самого хода пробрасывается: её нельзя выдать за нехватку времени. Действие получает
 * сигнал и обязано по нему остановиться, но ждать его после срока не нужно: иначе зависший
 * запрос съел бы запас.
 */
export async function withinTurnReserve<T>(
  clock: Clock,
  context: ToolContext,
  run: (bounded: ToolContext) => Promise<T>,
  reserveMs: number = SHORTLIST_TIME_RESERVE_MS,
): Promise<ReserveOutcome<T>> {
  const left = reserveLeftMs(clock, context, reserveMs);
  if (left <= 0) return { done: false };
  if (left > TIMER_MAX_MS) return { done: true, value: await run(context) };
  const timer = new AbortController();
  const timeout = setTimeout(() => timer.abort(new Error('turn_reserve')), left);
  const stopped = new Promise<'stopped'>((resolve) => {
    timer.signal.addEventListener('abort', () => resolve('stopped'), { once: true });
  });
  const signal =
    context.signal === undefined
      ? timer.signal
      : AbortSignal.any([context.signal, timer.signal]);
  try {
    const work = run({ ...context, signal }).then((value) => ({ value }));
    // После срока результата никто не ждёт: его ошибка не должна стать необработанной.
    work.catch(() => undefined);
    const first = await Promise.race([work, stopped]);
    if (first === 'stopped') {
      context.signal?.throwIfAborted();
      return { done: false };
    }
    return { done: true, value: first.value };
  } catch (error) {
    if (context.signal?.aborted === true) throw error;
    if (timer.signal.aborted) return { done: false };
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}
