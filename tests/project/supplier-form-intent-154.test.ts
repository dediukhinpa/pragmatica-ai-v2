import { describe, expect, test } from 'bun:test';
import { MemoryWorkflowStateStore } from '@business-ai/adapters';
import type { ChatEvent } from '@business-ai/core';
import { ORDER_CALC_AGENT_ID } from '../../src/agents/order-calc';
import { projectOnIncoming } from '../../src/chat-hooks';
import {
  FORM_INTENT_MAX_AGE_MS,
  FORM_INTENT_NAMESPACE,
  hasFormMarker,
  hasResendMarker,
  noteFormIntent,
  pendingFormRequest,
} from '../../src/supplier-form-intent';

/** patch-154: просьба об анкете распознаётся кодом, блок хода требует вызвать выгрузку. */

const THREAD = 'order/t-form';
const AT = new Date('2026-12-10T04:25:21Z');
const LATER = new Date('2026-12-10T04:26:57Z');
const MINUTE_MS = 60_000;

async function intentAfter(messages: Array<[string, Date]>): Promise<boolean> {
  const store = new MemoryWorkflowStateStore();
  for (const [text, now] of messages) await noteFormIntent(store, THREAD, text, now);
  const last = messages.at(-1)?.[1] ?? AT;
  return pendingFormRequest(store, THREAD, last);
}

describe('признаки реплики', () => {
  test('слово «анкета» в любой форме', () => {
    for (const text of ['анкета', 'Пришли анкету по всей базе', 'по анкетам вопрос']) {
      expect(hasFormMarker(text)).toBe(true);
    }
    expect(hasFormMarker('найди поставщиков кружек')).toBe(false);
  });

  test('«отправь повторно», «пришли ещё раз», «заново скинь»', () => {
    const asks = ['отправь повторно', 'Пришли ещё раз', 'заново скинь', 'отправь её повторно'];
    for (const text of asks) {
      expect(hasResendMarker(text)).toBe(true);
    }
    expect(hasResendMarker('отправь запрос поставщикам')).toBe(false);
  });
});

describe('намерение хода (бой order/2508)', () => {
  test('«анкета» - требование в этом ходе', async () => {
    expect(await intentAfter([['анкета', AT]])).toBe(true);
  });

  test('«отправь повторно» после «анкета» - тоже требование', async () => {
    expect(await intentAfter([['анкета', AT], ['отправь повторно', LATER]])).toBe(true);
  });

  test('«отправь повторно» без недавней анкеты - нет', async () => {
    const late = new Date(AT.getTime() + FORM_INTENT_MAX_AGE_MS + MINUTE_MS);
    expect(await intentAfter([['отправь повторно', AT]])).toBe(false);
    expect(await intentAfter([['анкета', AT], ['отправь повторно', late]])).toBe(false);
  });

  test('следующая реплика о другом снимает требование', async () => {
    expect(await intentAfter([['анкета', AT], ['найди поставщиков кружек', LATER]])).toBe(false);
  });

  test('старая запись не действует', async () => {
    const store = new MemoryWorkflowStateStore();
    await noteFormIntent(store, THREAD, 'анкета', AT);
    const late = new Date(AT.getTime() + FORM_INTENT_MAX_AGE_MS + MINUTE_MS);
    expect(await pendingFormRequest(store, THREAD, late)).toBe(false);
  });
});

describe('хук входящих агента заказов', () => {
  const message = (text: string): Extract<ChatEvent, { kind: 'message' }> => ({
    kind: 'message',
    threadId: THREAD,
    userId: 'u1',
    text,
  });

  test('пишет признак анкеты без текста реплики', async () => {
    const state = new MemoryWorkflowStateStore();
    const services = { state, agentId: ORDER_CALC_AGENT_ID, log: () => undefined };
    await projectOnIncoming(message('Анкета по всей базе, пожалуйста'), services);
    const raw = await state.get(FORM_INTENT_NAMESPACE, THREAD);
    expect(raw).toMatchObject({ pending: true });
    expect(JSON.stringify(raw)).not.toContain('базе');
  });
});
