import { z } from 'zod';
import type { WorkflowStateStore } from '@business-ai/core';
import { DISCOVERY_PREPARE_MAX } from '../supplier-discovery';
import { takeCardCommand } from '../supplier-discovery-intent';
import { loadDiscoveryState } from '../supplier-discovery-state';
import { TO_MODEL, type DirectPlan } from './direct-tool-call';

/**
 * План прямого вызова «заведи N» по списку базы (patch-157, .22). Бой 06:46: после показа 10
 * кандидатов на «заведи 10» модель без вызова ответила по старому списку из истории («номер 10
 * выходит за пределы - в нём 8 кандидатов»). Номера разбирает код (`parseCardCommand`), список
 * - живое состояние треда, `prepareDiscoveredSupplierCards` вызывает код: тот же путь
 * платформы (доступ к записи, показ карточек, подтверждение каждой сотрудником). Модель в ходе
 * не участвует; итог - по статусу инструмента и тому же состоянию списка.
 */

export const DIRECT_CARDS_TOOL = 'prepareDiscoveredSupplierCards';

export const DIRECT_CARDS_FAIL_TEXT =
  'Не получилось подготовить карточки. Повторите, пожалуйста, номера из списка.';
export const DIRECT_CARDS_NO_LIST_TEXT =
  'Списка кандидатов для базы в этом чате нет или он устарел: сначала найдите поставщиков ' +
  'для базы, например: «найди поставщиков кружек для базы».';

const resultSchema = z.object({ status: z.string() });

/** Номера списком для сотрудника: «1, 2, 3». */
const listOf = (numbers: readonly number[]): string => numbers.join(', ');

/** Итог по статусу инструмента; `shownNumbers` - номера показанного списка на начало хода. */
export function cardsAnswer(
  result: unknown,
  asked: readonly number[],
  rest: readonly number[],
  shownNumbers: readonly number[],
): string | typeof TO_MODEL {
  const parsed = resultSchema.safeParse(result);
  // Отказ доступа и прочие ошибки инструмента объясняет модель по его результату.
  if (!parsed.success) return TO_MODEL;
  if (parsed.data.status === 'no_list') return DIRECT_CARDS_NO_LIST_TEXT;
  if (parsed.data.status === 'invalid_numbers') {
    const missing = asked.filter((n) => !shownNumbers.includes(n));
    return (
      `Номеров ${listOf(missing)} нет в показанном списке: в нём ${shownNumbers.length} ` +
      `кандидатов (${listOf(shownNumbers)}). Назовите номера из списка.`
    );
  }
  if (parsed.data.status !== 'shown') return TO_MODEL;
  const more =
    rest.length > 0
      ? ` За раз показываю до ${DISCOVERY_PREPARE_MAX} карточек: остальные - «заведи ` +
        `${listOf(rest)}».`
      : '';
  return (
    `Карточки ${listOf(asked)} показаны выше, в базе пока ничего не записано: ответьте по ` +
    `каждой, записать её или нет.${more}`
  );
}

/** План хода или undefined: в реплике нет команды «заведи …». */
export async function directCardsPlan(
  store: WorkflowStateStore,
  threadId: string,
  now: Date,
): Promise<DirectPlan | undefined> {
  const command = await takeCardCommand(store, threadId, now);
  if (command === undefined) return undefined;
  const state = await loadDiscoveryState(store, threadId, now);
  const shownNumbers = (state?.candidates ?? [])
    .filter((item) => item.shown)
    .map((item) => item.number)
    .sort((a, b) => a - b);
  const wanted = command === 'all' ? shownNumbers : command;
  const base = { tool: DIRECT_CARDS_TOOL, failText: DIRECT_CARDS_FAIL_TEXT };
  if (state === null || wanted.length === 0) {
    // Списка нет: инструмент сам ответит no_list - путь тот же, что у вызова моделью.
    const asked = wanted.length === 0 ? [1] : wanted.slice(0, DISCOVERY_PREPARE_MAX);
    return {
      ...base,
      arguments: { numbers: asked },
      answer: (result) => cardsAnswer(result, asked, [], shownNumbers),
    };
  }
  const asked = wanted.slice(0, DISCOVERY_PREPARE_MAX);
  const rest = wanted.slice(DISCOVERY_PREPARE_MAX);
  return {
    ...base,
    arguments: { numbers: asked },
    answer: (result) => cardsAnswer(result, asked, rest, shownNumbers),
  };
}
