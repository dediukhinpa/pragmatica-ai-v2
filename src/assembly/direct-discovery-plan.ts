import { z } from 'zod';
import type { JsonObject, WorkflowStateStore } from '@business-ai/core';
import { discoveryCallKind } from '../supplier-discovery-intent';
import { loadDiscoveryState } from '../supplier-discovery-state';
import type { DirectPlan } from './direct-tool-call';

/**
 * План прямого вызова `findSuppliersForBase` (patch-157): реплика «… для базы» или «повторно» по
 * показанному списку базы - инструмент вызывает код (`direct-tool-call.ts`), модель в ходе не
 * пишет. «Повторно» берёт запрос показанного списка из состояния треда; «для базы» - товар из
 * реплики извлекает модель JSON-ответом без инструментов (кодом товар из свободной реплики
 * надёжно не выделить).
 */

export const DIRECT_DISCOVERY_TOOL = 'findSuppliersForBase';

/** Пределы полей - как у входа инструмента (`findInputSchema`). */
const QUERY_MAX_CHARS = 80;
const REGION_MAX_CHARS = 60;

export const DIRECT_DISCOVERY_RULES =
  'Из реплики сотрудника выпиши, что искать в интернете для пополнения базы поставщиков. ' +
  'Ответ - только JSON без пояснений: {"query":"<товар или категория, 1-5 слов>"} и, если ' +
  'сотрудник назвал регион, "region":"<регион>". В query нет количества, тиража, слов ' +
  'команды («найди», «для базы», «повторно»), имён, телефонов и почт. Пример: «найди ' +
  'поставщиков по кружкам с логотипом, 300шт для базы» -> {"query":"кружки с логотипом"}. ' +
  'Товара в реплике нет - ответь {}.';

const extractSchema = z.object({
  query: z.string().trim().min(2).max(QUERY_MAX_CHARS),
  region: z.string().trim().min(2).max(REGION_MAX_CHARS).optional(),
});

/** Аргументы из ответа модели-извлекателя или null. */
export function parseDiscoveryArguments(value: unknown): JsonObject | null {
  const parsed = extractSchema.safeParse(value);
  if (!parsed.success) return null;
  const { query, region } = parsed.data;
  return region === undefined ? { query } : { query, region };
}

export const DIRECT_DISCOVERY_FAIL_TEXT =
  'Не получилось выполнить поиск поставщиков для базы: не понял, какой товар искать. ' +
  'Напишите, пожалуйста, товар, например: «найди поставщиков кружек для базы».';

const ANSWER_BY_STATUS: Readonly<Record<string, string>> = {
  found:
    'Новые кандидаты для базы - в списке выше. Чтобы завести их в базу, назовите номера, ' +
    'например: «заведи 1, 3».',
  none:
    'Новых подходящих поставщиков по запросу не нашлось: найденные уже есть в базе или были ' +
    'показаны раньше.',
  limited:
    'Лимит поиска в интернете сейчас исчерпан, новых кандидатов найти не удалось. Повторите ' +
    'поиск позже.',
};

const resultSchema = z.object({ status: z.string() });

/** Итог хода по результату инструмента: статус -> текст; прочее - честный отказ. */
export function discoveryAnswer(result: unknown): string {
  const parsed = resultSchema.safeParse(result);
  if (!parsed.success) return DIRECT_DISCOVERY_FAIL_TEXT;
  return ANSWER_BY_STATUS[parsed.data.status] ?? DIRECT_DISCOVERY_FAIL_TEXT;
}

/** План хода треда или undefined: просьбы о поиске для базы в реплике нет. */
export async function directDiscoveryPlan(
  store: WorkflowStateStore,
  threadId: string,
  now: Date,
): Promise<DirectPlan | undefined> {
  const required = await discoveryCallKind(store, threadId, now);
  if (required === undefined) return undefined;
  const base = { tool: DIRECT_DISCOVERY_TOOL, answer: discoveryAnswer };
  const failText = DIRECT_DISCOVERY_FAIL_TEXT;
  if (required === 'repeat') {
    const state = await loadDiscoveryState(store, threadId, now);
    if (state !== null) {
      const args: JsonObject =
        state.region === undefined
          ? { query: state.query }
          : { query: state.query, region: state.region };
      return { ...base, arguments: args, failText };
    }
  }
  return {
    ...base,
    extract: { rules: DIRECT_DISCOVERY_RULES, parse: parseDiscoveryArguments },
    failText,
  };
}
