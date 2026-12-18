import { z } from 'zod';
import { readState, stableHash, writeState } from '@business-ai/core';
import type {
  AgentDeclaration,
  AnyToolDefinition,
  ToolContext,
  WorkflowStateStore,
} from '@business-ai/core';
import { hasNegation, isQuestion } from './intent-strictness';
import { normalizeIntentText } from './supplier-discovery-intent';

/**
 * Повторная просьба по тому же товару - сохранённый шорт-лист показывает код (patch-163, .28).
 * Бой 06:23: «нужны вазы фарфоровые» при уже собранном шорт-листе - модель за один шаг без
 * инструмента пересказала список и цены по памяти. Код сравнивает слова товара реплики со
 * словами позиций активной заявки треда: совпали ровно - `askManagerToChoose` с сохранённой
 * версией шорт-листа вызывает код (тот же показ, вопрос выбора и учёт, что у модели); другой
 * товар или лишние слова - обычный путь.
 *
 * Текст реплики не хранится: хук входящих пишет только хэши основ слов товара (без чисел и
 * служебных слов «нужны», «найди», «шт»). Сравнение - по множествам хэшей.
 */

/** Пространство состояния: хэши слов товара последней реплики; ключ - тред чата. */
export const PRODUCT_WORDS_NAMESPACE = 'order-calc:product-words';

const MINUTE_MS = 60_000;
/** Сколько действует запись: самый долгий ход с ожиданием очередей - до 45 мин. */
export const PRODUCT_WORDS_MAX_AGE_MS = 45 * MINUTE_MS;
/**
 * Основа слова - слово без окончания (patch-170): у длинных слов - без двух последних букв, у
 * коротких - без одной. Прежняя основа из пяти первых букв сливала разные слова с общим началом
 * («термокружки» и «термосы»). Ошибка в другую сторону («вазами» и «вазы») безопасна: это не
 * повтор, ход идёт к модели.
 */
const LONG_WORD = 6;
function stemOf(word: string): string {
  return word.slice(0, word.length - (word.length >= LONG_WORD ? 2 : 1));
}
/** Короче - не слово товара («и», «с», «по»). */
const MIN_WORD_LENGTH = 3;

/**
 * Служебные слова просьбы: не товар. Целыми словами, а не началом слова (patch-170): начало
 * «шт» съедало «шторы», «нам» - «наматрасники», «поста» - «постельное».
 */
const SERVICE_WORDS = new RegExp(
  '^(?:' +
    [
      'нужн\\p{L}*', 'нужен', 'надо', 'найд\\p{L}*', 'найти', 'подбер\\p{L}*', 'подобр\\p{L}*',
      'ищем', 'ищу', 'поищ\\p{L}*', 'пожалуйста', 'поставщик\\p{L}*', 'штук\\p{L}*', 'шт',
      'тираж\\p{L}*', 'хочу', 'хотим', 'хотелось', 'нам', 'мне', 'для', 'еще', 'опять',
      'снова', 'тоже', 'есть', 'покаж\\p{L}*', 'дайте', 'дай',
    ].join('|') +
    ')$',
  'u',
);

/** Основы слов товара: без чисел, коротких и служебных слов. */
export function productStems(text: string): string[] {
  const stems = normalizeIntentText(text)
    .split(' ')
    .filter((word) => word.length >= MIN_WORD_LENGTH && !/\d/u.test(word))
    .filter((word) => !SERVICE_WORDS.test(word))
    .map(stemOf);
  return [...new Set(stems)].sort();
}

/** Хэши основ: текст слов не хранится. */
function hashed(stems: readonly string[]): string[] {
  return stems.map((stem) => stableHash(stem)).sort();
}

const recordSchema = z.object({
  hashes: z.array(z.string()),
  at: z.string().min(1),
  /**
   * Реплика - просьба без отрицания, вопроса и чисел (patch-170): «не нужны вазы», «а где
   * вазы?», другой тираж или размер - не повтор прежнего списка. Старые записи без поля - нет.
   */
  plain: z.boolean().optional(),
});

/** Записать слова товара реплики (зовёт хук входящих). Каждая реплика перезаписывает. */
export async function noteProductWords(
  store: WorkflowStateStore,
  threadId: string,
  text: string,
  now: Date,
): Promise<void> {
  if (threadId === '') return;
  const plain = !hasNegation(text) && !isQuestion(text) && !/\d/u.test(text);
  const record = { hashes: hashed(productStems(text)), at: now.toISOString(), plain };
  await writeState(store, PRODUCT_WORDS_NAMESPACE, threadId, record, { done: true });
}

/**
 * Реплика хода - ровно те же слова товара, что у позиций заявки (свежая запись хука); запись
 * сразу гасится: ход без новой реплики показ не повторит.
 */
export async function takeSameProduct(
  store: WorkflowStateStore,
  threadId: string,
  now: Date,
  itemNames: readonly string[],
): Promise<boolean> {
  const record = await readState(store, PRODUCT_WORDS_NAMESPACE, threadId, recordSchema);
  if (record === null || record.hashes.length === 0 || record.plain !== true) return false;
  if (now.getTime() - Date.parse(record.at) > PRODUCT_WORDS_MAX_AGE_MS) return false;
  const wanted = hashed([...new Set(itemNames.flatMap(productStems))]);
  const same =
    wanted.length === record.hashes.length &&
    wanted.every((hash, index) => hash === record.hashes[index]);
  if (same) {
    await writeState(
      store,
      PRODUCT_WORDS_NAMESPACE,
      threadId,
      { hashes: [], at: record.at },
      { done: true },
    );
  }
  return same;
}

/**
 * Слова товара реплики хода и позиции заявки пересекаются «по смыслу» (бой 17.12, order/2508:
 * просьба длиннее названия позиции, точного совпадения нет, а модель трижды отвечает «уже
 * собран»): целиком названа хотя бы одна позиция заявки ЛИБО вся просьба состоит из слов позиций.
 * Другой товар («керамические изделия» при заявке «вязаные изделия») - не совпадение.
 */
export async function looselySameProduct(
  store: WorkflowStateStore,
  threadId: string,
  now: Date,
  itemNames: readonly string[],
): Promise<boolean> {
  const record = await readState(store, PRODUCT_WORDS_NAMESPACE, threadId, recordSchema);
  if (record === null || record.hashes.length === 0) return false;
  if (now.getTime() - Date.parse(record.at) > PRODUCT_WORDS_MAX_AGE_MS) return false;
  const asked = new Set(record.hashes);
  const perItem = itemNames.map((name) => hashed(productStems(name)));
  const named = perItem.some((hashes) => hashes.length > 0 && hashes.every((h) => asked.has(h)));
  const all = new Set(perItem.flat());
  return named || record.hashes.every((hash) => all.has(hash));
}

/** Треды, где охрана итога повторяет ход после отговорки «список уже собран». */
const duplicateRetries = new Set<string>();

/** Отметить: идёт повтор хода после отговорки; план показа может сработать по смыслу. */
export function markDuplicateRetry(threadId: string): void {
  duplicateRetries.add(threadId);
}

/** Снять отметку повтора. */
export function clearDuplicateRetry(threadId: string): void {
  duplicateRetries.delete(threadId);
}

/** Идёт ли повтор после отговорки в треде. */
export function isDuplicateRetry(threadId: string): boolean {
  return duplicateRetries.has(threadId);
}

/** Инструмент показа сохранённого шорт-листа. */
export const RESHOW_TOOL = 'askManagerToChoose';

/**
 * Заявки, шорт-лист которых код в этом ходе показывает повторно: метка показа. Ключ операции
 * показа - заявка и версия: повтор той же версии вернул бы ответ из хранилища и ничего не
 * показал. Для такого показа ключ дополняется меткой; обычные вызовы модели не меняются.
 * Разметка инструмента (заданные поля) та же: меняется только сама функция ключа.
 */
const reshowRequests = new Map<string, string>();
let reshowCounter = 0;
/** Тред -> заявка повторного показа: метка снимается в начале следующего хода треда. */
const reshowByThread = new Map<string, string>();

/** Отметить повторный показ заявки в ходе треда. */
export function markReshow(threadId: string, requestId: string): void {
  reshowCounter += 1;
  reshowRequests.set(requestId, `${Date.now()}-${reshowCounter}`);
  reshowByThread.set(threadId, requestId);
}

/** Снять метку прошлого хода треда (начало плана следующего хода). */
export function clearReshow(threadId: string): void {
  const requestId = reshowByThread.get(threadId);
  if (requestId === undefined) return;
  reshowRequests.delete(requestId);
  reshowByThread.delete(threadId);
}

const keyInputSchema = z.object({ requestId: z.string() });

/**
 * Канал с меткой повторного показа в ключах отправки (бой/стенд 17.12 .74: канал Битрикса не шлёт
 * сообщение с уже виденным ключом, и повторный показ той же версии уходил в тишину). Остальное -
 * методы самого канала без изменений.
 */
function reshowChannel<T extends object>(chat: T, mark: string): T {
  const suffixed = (key: string): string => `${key}:reshow:${mark}`;
  return new Proxy(chat, {
    get(target, property, receiver) {
      const value: unknown = Reflect.get(target, property, receiver);
      if (typeof value !== 'function') return value;
      const method = value as (...args: unknown[]) => unknown;
      if (property === 'reply' || property === 'sendFile') {
        return (threadId: unknown, payload: unknown, key: unknown) =>
          method.call(target, threadId, payload, typeof key === 'string' ? suffixed(key) : key);
      }
      return method.bind(target);
    },
  });
}

/** Обернуть показ шорт-листа: при повторном показе кодом - свой ключ операции и отправок. */
export function withShortlistReshow(declaration: AgentDeclaration): AgentDeclaration {
  return {
    ...declaration,
    tools: declaration.tools.map((tool): AnyToolDefinition => {
      const key = tool.idempotencyKey;
      if (tool.name !== RESHOW_TOOL || key === undefined) return tool;
      return {
        ...tool,
        // Метка читается один раз в начале показа: все отправки хода получают одну метку.
        execute: (input: unknown, deps: unknown, context: ToolContext): Promise<unknown> => {
          const parsed = keyInputSchema.safeParse(input);
          const mark = parsed.success ? reshowRequests.get(parsed.data.requestId) : undefined;
          const chat = (deps as { chat?: object } | null)?.chat;
          if (mark === undefined || chat === undefined) return tool.execute(input, deps, context);
          const wrapped = Object.create(deps as object, {
            chat: { value: reshowChannel(chat, mark), enumerable: true },
          }) as unknown;
          return tool.execute(input, wrapped, context);
        },
        idempotencyKey: (input) => {
          const base = key.call(tool, input);
          const parsed = keyInputSchema.safeParse(input);
          const mark = parsed.success ? reshowRequests.get(parsed.data.requestId) : undefined;
          return mark === undefined ? base : `${base}:reshow:${mark}`;
        },
      };
    }),
  };
}
