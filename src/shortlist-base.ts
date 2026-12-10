import { z } from 'zod';
import { writeState } from '@business-ai/core';
import type {
  AgentDeclaration,
  AnyToolDefinition,
  Clock,
  WorkflowStateStore,
} from '@business-ai/core';
import { isStrictImperative } from './intent-strictness';
import { normalizeIntentText } from './supplier-discovery-intent';

/**
 * «Вышли шорт-лист» после списка карточек из базы (patch-171). Сотрудник искал в базе
 * поставщиков товара (`findSupplierCard`), а активной в треде оставалась старая заявка: модель
 * просила оформить заявку или строила шорт-лист по старой. Код помнит слова последнего поиска
 * по базе (только category/query поиска, без значений карточек) и признак реплики (без
 * текста); прямой вызов (`direct-shortlist-base-plan.ts`) заводит по ним новую заявку.
 */

/** Пространство состояния: слова последнего поиска карточек по базе; ключ - тред. */
export const BASE_SEARCH_NAMESPACE = 'order-calc:base-search';
/** Пространство состояния: признак реплики «шорт-лист»; ключ - тред. */
export const SHORTLIST_BASE_INTENT_NAMESPACE = 'order-calc:shortlist-base-intent';
/** Инструмент поиска карточек в базе, слова которого запоминаются. */
export const BASE_SEARCH_TOOL = 'findSupplierCard';

const MINUTE_MS = 60_000;
/** Сколько действует признак реплики: самый долгий ход с ожиданием очередей - до 45 мин. */
export const SHORTLIST_BASE_INTENT_MAX_AGE_MS = 45 * MINUTE_MS;
/** Сколько поиск по базе считается «только что показанным». */
export const BASE_SEARCH_MAX_AGE_MS = 60 * MINUTE_MS;
/** Предел длины слов поиска: это товар («пледы флисовые»), а не текст. */
export const BASE_SEARCH_WORDS_MAX = 60;

/** «Шорт-лист», «шорт лист», «шортлист», «short list» в любой форме. */
const SHORTLIST_MARKER = /(?<!\p{L})(?:шорт ?лист|short ?list)\p{L}*/u;
/** «Из базы», «по базе», «только база». */
const FROM_BASE_MARKER = /(?<!\p{L})(?:из|по|только) баз\p{L}*/u;
/** Поиск не по товару: ИНН, телефон, почта - такие слова товаром не считаются. */
const NOT_PRODUCT = /\d{5,}|@/u;

const baseSearchSchema = z.object({ words: z.string().min(1), at: z.string().min(1) });
const intentSchema = z.object({
  pending: z.boolean(),
  strict: z.boolean(),
  fromBase: z.boolean(),
  at: z.string().min(1),
});

/** Последний поиск по базе в треде. */
export interface BaseSearch {
  /** Слова поиска (category или query), как их передала модель. */
  words: string;
  at: Date;
}

/** Признак реплики, по которому код заводит заявку. */
export interface ShortlistBaseIntent {
  /** «Из базы»: шорт-лист только из базы, без интернета. */
  fromBase: boolean;
}

/** Слова товара из ввода поиска; поиск по id, ИНН, почте и бренду - не товар. */
export function productWordsOf(input: unknown): string | undefined {
  if (typeof input !== 'object' || input === null) return undefined;
  const fields = input as Record<string, unknown>;
  if (fields.id !== undefined || fields.inn !== undefined || fields.email !== undefined) {
    return undefined;
  }
  const raw = typeof fields.category === 'string' ? fields.category : fields.query;
  if (typeof raw !== 'string') return undefined;
  const words = raw.trim().replace(/\s+/gu, ' ');
  if (words === '' || words.length > BASE_SEARCH_WORDS_MAX || NOT_PRODUCT.test(words)) {
    return undefined;
  }
  return words;
}

/** Нашёл ли поиск хоть одну карточку (иначе показывать было нечего). */
function foundAny(output: unknown): boolean {
  if (typeof output !== 'object' || output === null) return false;
  const count = (output as Record<string, unknown>).count;
  return typeof count === 'number' && count > 0;
}

/** Запомнить слова поиска по базе (обёртка инструмента). */
export async function saveBaseSearch(
  store: WorkflowStateStore,
  threadId: string,
  words: string,
  now: Date,
): Promise<void> {
  if (threadId === '') return;
  await writeState(
    store,
    BASE_SEARCH_NAMESPACE,
    threadId,
    { words, at: now.toISOString() },
    { done: true },
  );
}

/** Свежий поиск по базе в треде или null. */
export async function lastBaseSearch(
  store: WorkflowStateStore,
  threadId: string,
  now: Date,
): Promise<BaseSearch | null> {
  const parsed = baseSearchSchema.safeParse(await store.get(BASE_SEARCH_NAMESPACE, threadId));
  if (!parsed.success) return null;
  const at = new Date(parsed.data.at);
  if (Number.isNaN(at.getTime()) || now.getTime() - at.getTime() > BASE_SEARCH_MAX_AGE_MS) {
    return null;
  }
  return { words: parsed.data.words, at };
}

/** Событие журнала: слова поиска не записались (поиск при этом не ломается). */
export const BASE_SEARCH_SAVE_FAILED_EVENT = 'base_search_save_failed';

/** Обернуть поиск карточек: удачный поиск по товару запоминается по треду. */
export function withBaseSearchMemory(
  declaration: AgentDeclaration,
  store: WorkflowStateStore,
  clock: Clock,
  log?: (event: string, fields?: Record<string, string | number>) => void,
): AgentDeclaration {
  return {
    ...declaration,
    tools: declaration.tools.map((tool): AnyToolDefinition => {
      if (tool.name !== BASE_SEARCH_TOOL) return tool;
      return {
        ...tool,
        execute: async (input, deps, context) => {
          const output: unknown = await tool.execute(input, deps, context);
          const words = productWordsOf(input);
          if (words !== undefined && foundAny(output)) {
            try {
              await saveBaseSearch(store, context.threadId, words, clock.now());
            } catch {
              log?.(BASE_SEARCH_SAVE_FAILED_EVENT, {});
            }
          }
          return output;
        },
      };
    }),
  };
}

/** Есть ли в реплике просьба о шорт-листе. */
export function hasShortlistMarker(text: string): boolean {
  return SHORTLIST_MARKER.test(normalizeIntentText(text));
}

/** Просят ли шорт-лист только из базы. */
export function hasFromBaseMarker(text: string): boolean {
  return FROM_BASE_MARKER.test(normalizeIntentText(text));
}

/** Записать признак реплики (хук входящих). Каждая реплика перезаписывает прежнюю. */
export async function noteShortlistBaseIntent(
  store: WorkflowStateStore,
  threadId: string,
  text: string,
  now: Date,
): Promise<void> {
  if (threadId === '') return;
  const record = {
    pending: hasShortlistMarker(text),
    strict: isStrictImperative(text),
    fromBase: hasFromBaseMarker(text),
    at: now.toISOString(),
  };
  await writeState(store, SHORTLIST_BASE_INTENT_NAMESPACE, threadId, record, { done: true });
}

/** Признак текущей реплики: свежая строгая просьба о шорт-листе; иначе null. */
export async function pendingShortlistBase(
  store: WorkflowStateStore,
  threadId: string,
  now: Date,
): Promise<ShortlistBaseIntent | null> {
  const parsed = intentSchema.safeParse(
    await store.get(SHORTLIST_BASE_INTENT_NAMESPACE, threadId),
  );
  if (!parsed.success || !parsed.data.pending || !parsed.data.strict) return null;
  if (now.getTime() - Date.parse(parsed.data.at) > SHORTLIST_BASE_INTENT_MAX_AGE_MS) return null;
  return { fromBase: parsed.data.fromBase };
}

/** Снять признак (модель не подтвердила просьбу): ход идёт обычным путём. */
export async function declineShortlistBase(
  store: WorkflowStateStore,
  threadId: string,
): Promise<void> {
  if (threadId === '') return;
  const record = { pending: false, strict: false, fromBase: false, at: new Date(0).toISOString() };
  await writeState(store, SHORTLIST_BASE_INTENT_NAMESPACE, threadId, record, { done: true });
}
