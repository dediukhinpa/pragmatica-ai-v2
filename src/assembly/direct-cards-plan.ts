import { z } from 'zod';
import type { WorkflowStateStore } from '@business-ai/core';
import { DISCOVERY_PREPARE_MAX } from '../supplier-discovery';
import {
  peekCardCommand,
  takeCardCommand,
} from '../supplier-discovery-intent';
import { openCardTokens } from './direct-confirm-plan';
import { loadDiscoveryState } from '../supplier-discovery-state';
import {
  SHORTLIST_CARDS_TOOL,
  WHICH_LIST_TEXT,
  lastShownList,
  shortlistCardsPlan,
} from './direct-shortlist-cards-plan';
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

/**
 * Подтверждение команды (patch-170): номера разобрал код, модель отвечает, просит ли сотрудник
 * сейчас завести в базу кандидатов показанного списка с этими номерами.
 */
export function cardsConfirmText(numbers: readonly number[]): string {
  return (
    'Сотруднику показан нумерованный список кандидатов для базы поставщиков. Ответь только ' +
    'JSON без пояснений: {"yes":true}, если реплика - просьба сейчас завести (добавить, ' +
    `внести) в базу кандидатов с номерами ${listOf(numbers)} из этого списка; {"yes":false} - ` +
    'если числа в ней означают другое (количество, тираж, цену, позиции заявки), если это ' +
    'вопрос, отказ или ты не уверен.'
  );
}

/**
 * Реплика - «… все» без номеров, и последним в чате показаны карточки, а не нумерованный
 * список: тогда это ответ на карточки (план ответа). Список (шорт-лист, кандидаты для базы)
 * показан позже ждущих карточек - «добавь все» относится к нему (1952).
 */
async function allAfterFreshShow(
  store: WorkflowStateStore,
  threadId: string,
  now: Date,
): Promise<boolean> {
  if ((await peekCardCommand(store, threadId)) !== 'all') return false;
  const open = await openCardTokens(store, threadId, now);
  const lastCard = open.at(-1);
  if (lastCard === undefined) return false;
  const state = await loadDiscoveryState(store, threadId, now);
  const discoveryAt = state === null ? Number.NaN : Date.parse(state.createdAt);
  const list = await lastShownList(
    store,
    threadId,
    Number.isNaN(discoveryAt) ? null : discoveryAt,
    now,
  );
  if (list === null || list.kind === 'ambiguous') return true;
  return Date.parse(lastCard.requestedAt) >= list.at;
}

/** Подтверждение «заведи всех» без номеров (переспрос, какой список). */
const ALL_CONFIRM_TEXT =
  'Сотруднику показан нумерованный список поставщиков. Ответь только JSON без пояснений: ' +
  '{"yes":true}, если реплика - просьба сейчас завести (добавить, внести) в базу поставщиков ' +
  'всех из списка; {"yes":false} - если это вопрос, отказ, другое или ты не уверен.';

/**
 * План хода или undefined: в реплике нет команды «заведи …», списка нет или номера не из него
 * (patch-170: «добавь 500» - тираж, а не номер; ход у модели).
 */
export async function directCardsPlan(
  store: WorkflowStateStore,
  threadId: string,
  now: Date,
): Promise<DirectPlan | undefined> {
  // 1952: «добавь все» сразу после показа карточек - ответ на них, а не новый показ всего
  // списка: команду не берём, её разберёт план ответа.
  if (await allAfterFreshShow(store, threadId, now)) return undefined;
  const command = await takeCardCommand(store, threadId, now);
  if (command === undefined) return undefined;
  const state = await loadDiscoveryState(store, threadId, now);
  // 1952: номера относятся к списку, показанному последним: шорт-лист заявки или кандидаты
  // для базы; одинаково свежие - переспрос.
  const discoveryAt = state === null ? null : Date.parse(state.createdAt);
  const list = await lastShownList(
    store,
    threadId,
    Number.isNaN(discoveryAt) ? null : discoveryAt,
    now,
  );
  if (list?.kind === 'shortlist') return shortlistCardsPlan(list.proposal, command);
  if (list?.kind === 'ambiguous') {
    // Инструмент показа карточек есть у агента всегда (список базы - только под опцией).
    return {
      tool: SHORTLIST_CARDS_TOOL,
      failText: DIRECT_CARDS_FAIL_TEXT,
      confirm: command === 'all' ? ALL_CONFIRM_TEXT : cardsConfirmText(command),
      reply: WHICH_LIST_TEXT,
      answer: () => TO_MODEL,
    };
  }
  const shownNumbers = (state?.candidates ?? [])
    .filter((item) => item.shown)
    .map((item) => item.number)
    .sort((a, b) => a - b);
  const wanted = command === 'all' ? shownNumbers : command;
  if (state === null || wanted.length === 0) return undefined;
  if (wanted.some((number) => !shownNumbers.includes(number))) return undefined;
  const base = { tool: DIRECT_CARDS_TOOL, failText: DIRECT_CARDS_FAIL_TEXT };
  const asked = wanted.slice(0, DISCOVERY_PREPARE_MAX);
  const rest = wanted.slice(DISCOVERY_PREPARE_MAX);
  return {
    ...base,
    arguments: { numbers: asked },
    confirm: cardsConfirmText(wanted),
    answer: (result) => cardsAnswer(result, asked, rest, shownNumbers),
  };
}
