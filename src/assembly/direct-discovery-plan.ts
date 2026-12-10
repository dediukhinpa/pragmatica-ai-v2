import { z } from 'zod';
import type { JsonObject, WorkflowStateStore } from '@business-ai/core';
import { declineDiscoveryIntent, discoveryCallKind } from '../supplier-discovery-intent';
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

/**
 * Подтверждение поиска для базы (patch-170). Слова «в базу», «повторно» бывают и в других
 * просьбах: «добавь этого поставщика в базу», «в базу пока не добавляй», «отправь повторно»,
 * «покажи письмо ещё раз». Поиск кодом - только если модель ответила, что просят именно его.
 */
export const DIRECT_DISCOVERY_CONFIRM =
  'Ответь только JSON без пояснений: {"yes":true}, если в реплике сотрудник прямо просит ' +
  'сейчас найти в интернете НОВЫХ поставщиков какого-то товара для пополнения базы ' +
  'поставщиков; {"yes":false} - если он просит добавить или сохранить конкретного уже ' +
  'названного поставщика, загрузить прайс или файл, отменяет или откладывает действие, ' +
  'спрашивает, или ты не уверен.';

/** Подтверждение повтора поиска по показанному списку базы (patch-170). */
export const DIRECT_DISCOVERY_REPEAT_CONFIRM =
  'Сотруднику недавно показали список новых кандидатов для базы поставщиков. Ответь только ' +
  'JSON без пояснений: {"yes":true}, если в реплике он просит повторить этот поиск ' +
  'кандидатов или показать новых кандидатов; {"yes":false} - если он просит повторно ' +
  'отправить или показать что-то другое (письмо, анкету, файл, шорт-лист заявки), ' +
  'спрашивает, отменяет или ты не уверен.';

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
  const base = {
    tool: DIRECT_DISCOVERY_TOOL,
    answer: discoveryAnswer,
    onDeclined: () => declineDiscoveryIntent(store, threadId),
  };
  const failText = DIRECT_DISCOVERY_FAIL_TEXT;
  if (required === 'repeat') {
    const state = await loadDiscoveryState(store, threadId, now);
    if (state !== null) {
      const args: JsonObject =
        state.region === undefined
          ? { query: state.query }
          : { query: state.query, region: state.region };
      const confirm = DIRECT_DISCOVERY_REPEAT_CONFIRM;
      return { ...base, arguments: args, failText, confirm };
    }
  }
  return {
    ...base,
    extract: { rules: DIRECT_DISCOVERY_RULES, parse: parseDiscoveryArguments },
    confirm: DIRECT_DISCOVERY_CONFIRM,
    failText,
  };
}
