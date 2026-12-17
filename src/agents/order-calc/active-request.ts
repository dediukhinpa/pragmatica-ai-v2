import { z } from 'zod';
import { DomainError } from '@business-ai/core';
import { readState, writeState } from '@business-ai/core';
import type { SystemContextBlock } from '@business-ai/core';
import { ORDER_CLOSED_NAMESPACE, type OrderCalcDeps } from './deps';
import { titledRequest } from './request-title';
import { REMINDER_BLOCK_ID, reminderContextLines } from './reminder-reply';
import { loadCompleteness, loadProposal, loadSelection, loadSent } from './state';
import {
  INTERRUPTED_TURN_LINE,
  saveInterruptedTurn,
  takeInterruptedTurn,
} from './interrupted-turn';

/**
 * Активная заявка треда (этап 135). История диалога хранит только тексты, без вызовов
 * инструментов, поэтому на втором ходу модель не знает `requestId` и заводит заявку заново
 * (бой 29.10: две заявки за 4 минуты). Код помнит заявку сам: запись ключом - тред, значение -
 * последняя принятая в нём заявка. Пространство в `WORKFLOW_STATE_STALE_SCOPE` не входит:
 * запись одна на тред и перезаписывается новой заявкой.
 */
export const ACTIVE_REQUEST_NAMESPACE = 'order-calc:active-request';
/** Стабильное имя системного блока хода (для журнала счётчиков). */
export const ACTIVE_REQUEST_BLOCK_ID = 'active_request';
/** Сколько позиций показываем модели в блоке: остальное она увидит инструментами. */
const BLOCK_ITEMS_MAX = 20;
/** Длина названия позиции в блоке, знаков. */
const BLOCK_ITEM_NAME_MAX_CHARS = 120;

const activeRequestSchema = z.object({ requestId: z.string().min(1), updatedAt: z.string() });

/** Запомнить заявку как активную в треде (новый приём перезаписывает прежнюю). */
export async function setActiveRequest(
  deps: Pick<OrderCalcDeps, 'state' | 'clock'>,
  threadId: string,
  requestId: string,
): Promise<void> {
  await writeState(deps.state, ACTIVE_REQUEST_NAMESPACE, threadId, {
    requestId,
    updatedAt: deps.clock.now().toISOString(),
  });
}

/** Id активной заявки треда, если она ещё есть в репозитории заявок; иначе null. */
export async function activeRequestId(
  deps: Pick<OrderCalcDeps, 'state' | 'requests'>,
  threadId: string,
): Promise<string | null> {
  const record = await readState(
    deps.state,
    ACTIVE_REQUEST_NAMESPACE,
    threadId,
    activeRequestSchema,
  );
  if (record === null) return null;
  return (await deps.requests.get(record.requestId)) === null ? null : record.requestId;
}

/**
 * Ход треда прерван (ошибка, предел шагов, вопрос защиты от повторов): если в треде есть
 * активная заявка, следующий ход узнает об этом из блока (patch-152). Нет заявки - ничего.
 */
export async function markTurnInterrupted(
  deps: Pick<OrderCalcDeps, 'state' | 'requests' | 'clock'>,
  threadId: string,
): Promise<void> {
  const requestId = await activeRequestId(deps, threadId);
  if (requestId !== null) await saveInterruptedTurn(deps, threadId, requestId);
}

/** Этап заявки словами для модели: самый поздний из достигнутых. */
async function stageOf(deps: OrderCalcDeps, requestId: string): Promise<string> {
  const closed = await readState(deps.state, ORDER_CLOSED_NAMESPACE, requestId, z.unknown());
  if (closed !== null) return 'заказ закрыт сотрудником';
  const sent = await loadSent(deps, requestId);
  if (sent !== null) return 'текст запроса поставщикам подготовлен, идёт ожидание ответов';
  if ((await loadSelection(deps, requestId)) !== null) {
    return 'менеджер выбрал поставщиков, нужен текст запроса (prepareSupplierRequestText)';
  }
  if ((await loadProposal(deps, requestId)) !== null) {
    return 'шорт-лист собран, ждёт выбора менеджера (askManagerToChoose)';
  }
  if ((await loadCompleteness(deps, requestId)) !== null) {
    return 'заявка сохранена, полнота проверена, шорт-лист ещё не собран';
  }
  return 'заявка сохранена, шорт-лист ещё не собран';
}

/**
 * Системный блок хода с активной заявкой треда: id, название, этап и позиции. Нет активной
 * заявки (или её нет в репозитории) - null. Подаётся модели отдельным сообщением на каждый ход
 * и в историю треда не попадает: этап всегда свежий, а не пересказ старого сообщения.
 */
export async function activeRequestBlock(
  deps: OrderCalcDeps,
  threadId: string,
): Promise<SystemContextBlock | null> {
  const text = await activeRequestText(deps, threadId);
  return text === null ? null : { id: ACTIVE_REQUEST_BLOCK_ID, text };
}

/**
 * Системные блоки хода агента заказов: активная заявка треда и (этап 226, при включённом
 * ответе на напоминание) справка о недавней утренней сводке. Справка - отдельный блок, и её
 * сбой (запись состояния, схема) блок активной заявки не убивает: без справки ход идёт как
 * раньше, в журнал уходит только код ошибки. Сводку отправляет код мимо истории, поэтому без
 * справки ответ на неё модель не свяжет.
 */
export async function activeRequestBlocks(
  deps: OrderCalcDeps,
  threadId: string,
): Promise<SystemContextBlock[]> {
  const blocks: SystemContextBlock[] = [];
  const active = await activeRequestBlock(deps, threadId);
  if (active !== null) blocks.push(active);
  try {
    const reminder = await reminderContextLines(deps, threadId);
    if (reminder !== null) blocks.push({ id: REMINDER_BLOCK_ID, text: reminder.join('\n') });
  } catch (error) {
    deps.log?.('order_reminder_context_failed', {
      code: error instanceof DomainError ? error.code : 'unexpected',
    });
  }
  return blocks;
}

/** Текст блока активной заявки треда: id, название, этап и позиции; нет заявки - null. */
async function activeRequestText(deps: OrderCalcDeps, threadId: string): Promise<string | null> {
  const requestId = await activeRequestId(deps, threadId);
  if (requestId === null) return null;
  const request = await deps.requests.get(requestId);
  if (request === null) return null;
  const title = (await titledRequest(deps, requestId))?.title ?? '';
  const quantityText = (item: { quantity?: number | undefined }): string =>
    item.quantity === undefined ? 'количество не указано,' : String(item.quantity);
  const shown = request.items.slice(0, BLOCK_ITEMS_MAX).map((item, index) => {
    const name = item.name.length > BLOCK_ITEM_NAME_MAX_CHARS
      ? `${item.name.slice(0, BLOCK_ITEM_NAME_MAX_CHARS)}…`
      : item.name;
    return `${index + 1}. ${name} - ${quantityText(item)} ${item.unit}`;
  });
  const more = request.items.length - shown.length;
  const interrupted = await takeInterruptedTurn(deps, threadId, requestId);
  const lines = [
    '[Справка системы: активная заявка этого диалога; это не просьба сотрудника.]',
    `requestId: ${requestId}`,
    ...(title === '' ? [] : [`Название: ${title}`]),
    `Этап: ${await stageOf(deps, requestId)}`,
    ...(interrupted ? [INTERRUPTED_TURN_LINE] : []),
    'Позиции:',
    ...shown,
    ...(more > 0 ? [`... и ещё ${more}`] : []),
    // patch-152: справка - не задание. Вопрос сотрудника без данных заявки модель продолжением
    // заявки не считает (бой: «как мне обновить базу поставщиков?» получил шорт-лист мёда).
    'Это справка, а не задание. Если сообщение сотрудника - вопрос («как…», «что…», «можно ' +
      'ли…») или другая тема без новых данных этой заявки, ответь на него и заявку не ' +
      'продолжай; в конце можно спросить, продолжить ли заявку (по названию). Продолжай ' +
      'заявку только по явной просьбе («продолжай», «да», «дальше») или если сообщение ' +
      'дополняет её данные.',
    'Если сообщение - самостоятельный поисковый запрос («найди N поставщиков X», «сделай ' +
      'шорт-лист X», «собери», «составь», «нужен шорт-лист X», «подбери X»), это НОВАЯ заявка, даже когда товар тот же, что выше: ' +
      'сразу заведи её ' +
      'через saveIntakeRequest (source=text, без requestId, items - только товар и числа из ' +
      'слов этого сообщения; количество, требования и условия прежней заявки НЕ переноси) и ' +
      'собирай шорт-лист по ней, без вопросов «по какой заявке» и без уточнений до списка ' +
      '(недостающее - одной строкой после него). Прежняя заявка не меняется и остаётся ' +
      'отложенной. К ней возвращайся только по явной отсылке («вернись к», «по той заявке») - ' +
      'тогда передавай её requestId. «Ещё», «не подходят» и номера строк относятся к заявке, ' +
      'чей шорт-лист показан последним (активной выше): её requestId и передавай, ' +
      'какая заявка - не спрашивай. Если товар тот же, последней ' +
      'строкой ответа предложи: «Есть прежняя заявка «<название>» - вернуться к ней?»; если ' +
      'другой, начни ответ строкой «Новая задача: <что>; прежняя «<что>» отложена - вернусь, ' +
      'если напишете». Уточнение сотрудника к показанному списку («делают под заказ», «с ' +
      'логотипом», «из Битрикса») сохрани через saveIntakeRequest с requestId заявки, чей ' +
      'шорт-лист показан последним, и comment - его слова как есть, без items: текст ' +
      'дописывается к заявке, вид подбора и источник пересчитаются в buildShortlist ' +
      '(пересоберите шорт-лист после уточнения).',
  ];
  return lines.join('\n');
}
