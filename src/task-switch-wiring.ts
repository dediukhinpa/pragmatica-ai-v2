import type { IncomingReading } from './incoming-reading';
import { authorTextKey } from './request-intake-grounding';
import { writeState } from '@business-ai/core';
import type { SystemContextBlock, WorkflowStateStore } from '@business-ai/core';
import { ORDER_CALC_AGENT_ID } from './agents/order-calc';
import {
  ACTIVE_REQUEST_NAMESPACE,
  activeRequestId,
} from './agents/order-calc/active-request';
import type { OrderCalcDeps } from './agents/order-calc/deps';
import { SITE_EXPORT_AGENT_ID } from './agents/site-export/deps';
import { subjectOf, type TaskBoard } from './task-switch';
import {
  attachTaskRef,
  type IncomingOutcome,
  loadBoard,
  noteIncoming,
  saveBoard,
  takeTaskBlock,
} from './task-switch-state';

/**
 * Подключение смены задачи к ботам проекта (fix/urgent-215). Правило общее; здесь только
 * список ботов и их служебные слова. Новому боту достаточно строки в `TASK_SWITCH_AGENTS`.
 * Платных вызовов нет: хук входящих классифицирует правилами, блок хода сообщает модели
 * предмет текущей задачи, отложенные и (на ходе смены) строку-объявление.
 */

/** Идентификатор блока хода для журнала счётчиков. */
export const TASK_SWITCH_BLOCK_ID = 'task_switch';
/** Ключ ресурса заявки в задаче агента заказов. */
export const REQUEST_REF_KEY = 'requestId';
/**
 * Заявка отложенной задачи не должна быть «активной» в треде: активной записывается заявка,
 * которой нет в репозитории (`activeRequestId` читает её как отсутствующую).
 */
export const NO_ACTIVE_REQUEST = 'task-switch-parked';

/** Настройки бота: слова его объектов, не являющиеся предметом задачи. */
export interface TaskSwitchAgent {
  ignoreWords?: RegExp;
}

/** Боты со сменой задачи. Остальные (прайсы, документы) пока не подключены. */
export const TASK_SWITCH_AGENTS: Readonly<Record<string, TaskSwitchAgent>> = {
  [ORDER_CALC_AGENT_ID]: {},
  [SITE_EXPORT_AGENT_ID]: {
    ignoreWords: /^(?:книг\p{L}*|шаблон\p{L}*|заполн\p{L}*|таблиц\p{L}*|сайт\p{L}*|выгруз\p{L}*)$/u,
  },
};

/** Записать активную заявку треда (как `setActiveRequest`, но без зависимости от часов). */
async function writeActiveRequest(
  store: WorkflowStateStore,
  threadId: string,
  requestId: string,
  now: Date,
): Promise<void> {
  await writeState(store, ACTIVE_REQUEST_NAMESPACE, threadId, {
    requestId,
    updatedAt: now.toISOString(),
  });
}

/**
 * Заявка активной связки треда принадлежит текущей задаче: привязать её; доски ещё нет, а
 * заявка есть (диалог начат до подключения) - завести текущую задачу с предметом по позициям.
 */
async function syncOrderTask(
  deps: OrderCalcDeps,
  threadId: string,
  now: Date,
): Promise<void> {
  const requestId = await activeRequestId(deps, threadId);
  if (requestId === null) return;
  const stored = await loadBoard(deps.state, threadId, now);
  const { current } = stored.board;
  if (current !== null) {
    if (current.refs[REQUEST_REF_KEY] === undefined) {
      await attachTaskRef(deps.state, threadId, REQUEST_REF_KEY, requestId, now);
    }
    return;
  }
  const request = await deps.requests.get(requestId);
  const subject = subjectOf((request?.items ?? []).map((item) => item.name).join(' '));
  const stamp = now.toISOString();
  const board: TaskBoard = {
    current: {
      id: `task-${now.getTime().toString(36)}-seed`,
      subject: subject ?? { label: '', stems: [] },
      refs: { [REQUEST_REF_KEY]: requestId },
      createdAt: stamp,
      updatedAt: stamp,
    },
    parked: [],
  };
  await saveBoard(deps.state, threadId, { board, announce: null }, now);
}

/**
 * Хук входящих: классифицировать реплику и применить смену. Агент заказов: новая задача
 * отключает прежнюю заявку (модель заведёт новую), возврат включает отложенную. Бот не из
 * списка - ничего не делает. Возвращает итог классификации (для режимов поиска), `null` - реплика
 * доску не трогала.
 */
export async function noteTaskSwitch(
  store: WorkflowStateStore,
  orderDeps: OrderCalcDeps | undefined,
  agentId: string,
  threadId: string,
  text: string,
  now: Date,
  userId = '',
  reading?: IncomingReading,
): Promise<IncomingOutcome | null> {
  const agent = TASK_SWITCH_AGENTS[agentId];
  if (agent === undefined) return null;
  const isOrder = agentId === ORDER_CALC_AGENT_ID && orderDeps !== undefined;
  if (isOrder) await syncOrderTask(orderDeps, threadId, now);
  const outcome = await noteIncoming(store, threadId, text, now, {
    ...(agent.ignoreWords === undefined ? {} : { ignoreWords: agent.ignoreWords }),
    ...(reading === undefined ? {} : { reading }),
  });
  if (!isOrder || outcome === null) return outcome;
  const { change } = outcome;
  // R37: смену задачи делает автор реплики, поэтому его запись о своей заявке идёт за тредом:
  // в личном чате они совпадают, а в общем чужая заявка автора не подменяется.
  const authorKey = userId === '' ? null : authorTextKey(threadId, userId);
  if (change.kind === 'switched') {
    await writeActiveRequest(store, threadId, NO_ACTIVE_REQUEST, now);
    if (authorKey !== null) await writeActiveRequest(store, authorKey, NO_ACTIVE_REQUEST, now);
  } else if (change.kind === 'resumed') {
    const target = change.to.refs[REQUEST_REF_KEY] ?? NO_ACTIVE_REQUEST;
    await writeActiveRequest(store, threadId, target, now);
    if (authorKey !== null) await writeActiveRequest(store, authorKey, target, now);
  }
  return outcome;
}

/** Блоки хода по смене задачи: предмет текущей, отложенные, объявление смены. */
export async function taskSwitchBlocks(
  store: WorkflowStateStore,
  agentId: string,
  threadId: string,
  now: Date,
): Promise<SystemContextBlock[]> {
  if (TASK_SWITCH_AGENTS[agentId] === undefined) return [];
  const text = await takeTaskBlock(store, threadId, now);
  return text === null ? [] : [{ id: TASK_SWITCH_BLOCK_ID, text }];
}
