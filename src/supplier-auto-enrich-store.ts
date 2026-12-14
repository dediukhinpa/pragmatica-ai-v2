import { z } from 'zod';

import { readState, toStoredJson, type WorkflowStateStore } from '@business-ai/core';

import type { RequestBudget } from './egrul-client';

/*
 * Состояние ночного дообогащения поставщиков (patch-143, Z4) - в хранилище состояния
 * платформы, без новой таблицы и миграции:
 * - очередь новых карточек: ключ - id карточки, поэтому повторная постановка дублей не даёт;
 * - отметка попытки по карточке: после неё карточка ждёт повтора не меньше
 *   `AUTO_ENRICH_RETRY_DAYS` дней;
 * - расход ночи (поиски, чтения, запросы ЕГРЮЛ) по местной дате: бюджет общий на все тики ночи;
 * - курсор обхода базы: следующая ночь продолжает с места, где остановилась прежняя.
 * В записях только id, моменты и числа - имён и контактов нет.
 */

/** Очередь новых карточек. */
export const AUTO_ENRICH_QUEUE_NAMESPACE = 'suppliers:auto-enrich-queue';
/** Последняя законченная попытка по карточке. */
export const AUTO_ENRICH_ATTEMPT_NAMESPACE = 'suppliers:auto-enrich-attempt';
/** Расход ночи по местной дате. */
export const AUTO_ENRICH_NIGHT_NAMESPACE = 'suppliers:auto-enrich-night';
/** Курсор обхода базы (один ключ). */
export const AUTO_ENRICH_CURSOR_NAMESPACE = 'suppliers:auto-enrich-cursor';
const CURSOR_KEY = 'base';

/** Виды расхода ночи. */
export const NIGHT_SPEND_KINDS = ['searches', 'reads', 'egrul'] as const;
export type NightSpendKind = (typeof NIGHT_SPEND_KINDS)[number];
export type NightSpend = Record<NightSpendKind, number>;

/**
 * Бюджет одной ночи (константы, решение координатора: не в `.env`). Поиск Яндекса платный
 * (~0,49 руб. за запрос): 1000 поисков - не дороже 490 руб. за ночь (решение владельца 14.12:
 * поиски и чтения x10; запросы к ЕГРЮЛ - внешний предел, не менялся). Чтения
 * страниц (реестры и сайты поставщиков) и запросы к ЕГРЮЛ бесплатны, их предел -
 * вежливость к чужим сайтам: ЕГРЮЛ отвечает на поиск двумя запросами, 240 запросов - около
 * 120 поставщиков с темпом 1 запрос в 3 с.
 */
export const AUTO_ENRICH_NIGHT_LIMITS: Readonly<NightSpend> = {
  searches: 1000,
  reads: 4000,
  egrul: 240,
};

/** Через сколько дней повторяется попытка по карточке, где что-то осталось пустым. */
export const AUTO_ENRICH_RETRY_DAYS = 7;

const count = z.number().int().nonnegative();
const nightSchema = z.object({
  searches: count,
  reads: count,
  egrul: count,
  /** Обход базы этой ночью дошёл до конца: дальше до утра - только очередь. */
  baseDone: z.boolean().optional(),
});
const queueSchema = z.object({ enqueuedAt: z.string().min(1) });
/** Итог попытки: что-то записано или ничего не нашлось (оба ждут повтора). */
const attemptSchema = z.object({ at: z.string().min(1), result: z.enum(['filled', 'nothing']) });
const cursorSchema = z.object({ afterId: z.string().min(1).nullable() });

export type AttemptResult = z.infer<typeof attemptSchema>['result'];

/** Записать значение; `done` - запись уходит по сроку хранения платформы. */
async function put(
  state: WorkflowStateStore,
  namespace: string,
  key: string,
  value: unknown,
  done = false,
): Promise<void> {
  await state.put(namespace, key, toStoredJson(value), done ? { done: true } : undefined);
}

/** Поставить карточку в очередь; уже в очереди или уже обогащалась - `false`. */
export async function enqueueCard(
  state: WorkflowStateStore,
  supplierId: string,
  now: Date,
): Promise<boolean> {
  if ((await state.get(AUTO_ENRICH_QUEUE_NAMESPACE, supplierId)) !== null) return false;
  if ((await state.get(AUTO_ENRICH_ATTEMPT_NAMESPACE, supplierId)) !== null) return false;
  await put(state, AUTO_ENRICH_QUEUE_NAMESPACE, supplierId, { enqueuedAt: now.toISOString() });
  return true;
}

/** id карточек в очереди (не больше `limit`). */
export async function queuedCards(state: WorkflowStateStore, limit: number): Promise<string[]> {
  return (await state.list(AUTO_ENRICH_QUEUE_NAMESPACE, null, limit)).map((entry) => entry.key);
}

/** Убрать карточку из очереди. */
export async function dequeueCard(state: WorkflowStateStore, supplierId: string): Promise<void> {
  await state.delete(AUTO_ENRICH_QUEUE_NAMESPACE, supplierId);
}

/** Отметить законченную попытку по карточке. */
export async function recordAttempt(
  state: WorkflowStateStore,
  supplierId: string,
  at: Date,
  result: AttemptResult,
): Promise<void> {
  await put(state, AUTO_ENRICH_ATTEMPT_NAMESPACE, supplierId, { at: at.toISOString(), result });
}

/** Можно ли снова пробовать карточку: попытки не было или с неё прошло `RETRY_DAYS` дней. */
export async function attemptDue(
  state: WorkflowStateStore,
  supplierId: string,
  now: Date,
  retryMs: number,
): Promise<boolean> {
  const last = await readState(state, AUTO_ENRICH_ATTEMPT_NAMESPACE, supplierId, attemptSchema);
  if (last === null) return true;
  const at = Date.parse(last.at);
  // Испорченная отметка - как будто попытки не было: карточка не должна застрять навсегда.
  return !Number.isFinite(at) || now.getTime() - at >= retryMs;
}

/** Расход ночи и отметка конца обхода базы. */
export interface NightRecord extends NightSpend {
  baseDone?: boolean | undefined;
}

/** Расход ночи; ночи ещё не было - нули. */
export async function loadNight(state: WorkflowStateStore, night: string): Promise<NightRecord> {
  return (
    (await readState(state, AUTO_ENRICH_NIGHT_NAMESPACE, night, nightSchema)) ?? {
      searches: 0,
      reads: 0,
      egrul: 0,
    }
  );
}

/** Сохранить расход ночи (запись уходит по сроку хранения: прошлые ночи не нужны). */
export async function saveNight(
  state: WorkflowStateStore,
  night: string,
  record: NightRecord,
): Promise<void> {
  await put(state, AUTO_ENRICH_NIGHT_NAMESPACE, night, record, true);
}

/** Курсор обхода базы: id последней пройденной карточки; `null` - с начала. */
export async function loadCursor(state: WorkflowStateStore): Promise<string | null> {
  const cursor = await readState(state, AUTO_ENRICH_CURSOR_NAMESPACE, CURSOR_KEY, cursorSchema);
  return cursor?.afterId ?? null;
}

/** Сохранить курсор обхода базы. */
export async function saveCursor(state: WorkflowStateStore, afterId: string | null): Promise<void> {
  await put(state, AUTO_ENRICH_CURSOR_NAMESPACE, CURSOR_KEY, { afterId });
}

/** Бюджет ночи: расход растёт по ходу тика и сохраняется после каждой карточки. */
export class NightBudget {
  constructor(
    readonly spent: NightRecord,
    private readonly limits: Readonly<NightSpend> = AUTO_ENRICH_NIGHT_LIMITS,
  ) {}

  /** Остаток вида расхода. */
  remaining(kind: NightSpendKind): number {
    return Math.max(0, this.limits[kind] - this.spent[kind]);
  }

  /** Хватит ли остатка на наибольший расход карточки по каждому виду. */
  affords(cost: Readonly<Partial<NightSpend>>): boolean {
    return NIGHT_SPEND_KINDS.every((kind) => (cost[kind] ?? 0) <= this.remaining(kind));
  }

  /** Записать расход (фактический, после обращения). */
  spend(kind: NightSpendKind, amount: number): void {
    this.spent[kind] += amount;
  }

  /** Взять одну единицу, если она есть (предел запросов клиента ЕГРЮЛ). */
  take(kind: NightSpendKind): boolean {
    if (this.remaining(kind) < 1) return false;
    this.spend(kind, 1);
    return true;
  }
}

/**
 * Предел запросов клиента ЕГРЮЛ, который ночной проход переключает на бюджет текущей ночи.
 * Клиент один на процесс: его кэш по ИНН и пауза после капчи переживают тики и ночи. Вне
 * прохода предел закрыт - клиент ночного прохода в ЕГРЮЛ не ходит.
 */
export class SwitchableRequestBudget implements RequestBudget {
  private current: () => boolean = () => false;

  /** Подключить предел (на время тика) или закрыть его (`undefined`). */
  use(take: (() => boolean) | undefined): void {
    this.current = take ?? ((): boolean => false);
  }

  take(): boolean {
    return this.current();
  }
}
