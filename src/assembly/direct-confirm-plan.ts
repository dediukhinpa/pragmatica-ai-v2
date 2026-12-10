import { z } from 'zod';
import { readState } from '@business-ai/core';
import type { JsonObject, WorkflowStateStore } from '@business-ai/core';
import { cardRequestSchema, pendingSupplierRequest } from '../agents/suppliers/card-request';
import { SUPPLIER_CARD_REQUEST_NAMESPACE } from '../agents/suppliers/deps';
import { takeCardReply } from '../supplier-discovery-intent';
import { TO_MODEL, type DirectPlan } from './direct-tool-call';

/**
 * План прямого ответа на карточки базы (patch-157, .22): после «заведи N», исполненного кодом,
 * сразу следующая реплика «да» / «нет» (с «все») записывает или отменяет показанные карточки
 * кодом - `confirmSupplierRequest` с requestId каждой ждущей карточки треда. Это тот же путь
 * инструментов, что у модели: владелец, тред, агент показа и право записи проверяет инструмент,
 * идемпотентность - платформа. Модель не участвует, поэтому выдуманного «завела» нет.
 * Ждут несколько карточек, а в ответе нет «все» - код переспрашивает, ничего не записывая.
 * Другие ответы («первую да», «сохрани, но телефон другой») - ход модели, как раньше.
 */

export const DIRECT_CONFIRM_TOOL = 'confirmSupplierRequest';

export const DIRECT_CONFIRM_FAIL_TEXT =
  'Не получилось записать решение по карточкам: ничего не изменено. Повторите, пожалуйста, ' +
  'ответ.';

/** Ждущие ответа показы карточек треда: токен и название. */
export async function openCardTokens(
  store: WorkflowStateStore,
  threadId: string,
): Promise<Array<{ token: string; name: string }>> {
  const pending = await pendingSupplierRequest(store, threadId);
  const open: Array<{ token: string; name: string }> = [];
  for (const token of pending === null ? [] : (pending.tokens ?? [pending.token])) {
    const request = await readState(
      store,
      SUPPLIER_CARD_REQUEST_NAMESPACE,
      token,
      cardRequestSchema,
    );
    if (request === null || request.closedAt !== undefined || request.kind !== 'card') continue;
    open.push({ token, name: request.fields?.name ?? 'без названия' });
  }
  return open;
}

/** Переспрос: ждут несколько карточек, а в ответе не сказано, что про все. */
export function whichCardText(open: ReadonlyArray<{ name: string }>, yes: boolean): string {
  const names = open.map((item) => `«${item.name}»`).join(', ');
  const all = yes ? '«да, все»' : '«нет, все»';
  return (
    `Ждут ответа ${open.length} карточки: ${names}. Ничего не записано: ответьте ${all} или ` +
    'по каждой карточке отдельно.'
  );
}

const resultSchema = z.object({ message: z.string() });

/** Итог: сообщения инструмента по каждой карточке; ошибка любой - объясняет модель. */
export function confirmAnswer(results: unknown): string | typeof TO_MODEL {
  if (!Array.isArray(results)) return TO_MODEL;
  const messages: string[] = [];
  for (const item of results) {
    const parsed = resultSchema.safeParse(item);
    if (!parsed.success) return TO_MODEL;
    messages.push(parsed.data.message);
  }
  return messages.join('\n');
}

/**
 * Подтверждение ответа (patch-170): решение разобрал код, модель отвечает, однозначно ли
 * реплика означает его для всех ждущих карточек. «Не все», «да, кроме второй» - нет.
 */
export function confirmReplyText(decision: 'save' | 'cancel', count: number): string {
  const meaning =
    decision === 'save' ? 'записать в базу все показанные карточки' : 'не записывать ни одной';
  return (
    `Сотруднику показали ${count} карточк${count === 1 ? 'у' : 'и'} поставщиков и спросили, ` +
    'записать ли их в базу. Ответь только JSON без пояснений: {"yes":true}, если его реплика ' +
    `однозначно означает «${meaning}»; {"yes":false} - если ответ про часть карточек, с ` +
    'условием или оговоркой, вопрос или ты не уверен.'
  );
}

/** План хода или undefined: это не короткий ответ на карточки, показанные кодом. */
export async function directConfirmPlan(
  store: WorkflowStateStore,
  threadId: string,
  now: Date,
): Promise<DirectPlan | undefined> {
  const reply = await takeCardReply(store, threadId, now);
  if (reply === undefined) return undefined;
  const open = await openCardTokens(store, threadId);
  if (open.length === 0) return undefined;
  const base = {
    tool: DIRECT_CONFIRM_TOOL,
    answer: confirmAnswer,
    failText: DIRECT_CONFIRM_FAIL_TEXT,
  };
  if (open.length > 1 && !reply.all) {
    return { ...base, reply: whichCardText(open, reply.decision === 'yes') };
  }
  const decision = reply.decision === 'yes' ? 'save' : 'cancel';
  const calls: JsonObject[] = open.map((item) => ({ requestId: item.token, decision }));
  return { ...base, calls, confirm: confirmReplyText(decision, open.length) };
}
