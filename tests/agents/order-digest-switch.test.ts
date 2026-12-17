import { beforeEach, describe, expect, test } from 'bun:test';
import { FixedClock } from '@business-ai/adapters';
import { bindingThreadId, createToolContext, type ToolContext } from '@business-ai/core';
import { createOrderCalcAgent } from '../../src/agents/order-calc/declaration';
import {
  DIGEST_OFF_REPLY,
  DIGEST_ON_REPLY,
  ORDER_CALC_DIGEST_SWITCH_PROMPT,
  isDigestOff,
  isServiceRequestText,
  setDigestEnabled,
  writeDigestSwitch,
} from '../../src/agents/order-calc/digest-switch';
import { runOrdersDigest } from '../../src/agents/order-calc/orders-digest';
import { saveIntakeRequest } from '../../src/agents/order-calc/save-intake-request';
import { saveSent } from '../../src/agents/order-calc/state';
import { MAIL_OWNER, ORDER_REQUEST, buildOrderDeps, type OrderTestDeps } from './order-support';

const BOT = 'order-bot';
const THREAD_A = bindingThreadId({ botId: BOT, userId: 'ivanov' });
const THREAD_B = bindingThreadId({ botId: BOT, userId: 'petrov' });
const TIMEZONE = 'Europe/Moscow';
/** Понедельник 09:30 по Москве; запросы отправлены в пятницу. */
const MONDAY_MORNING = '2026-10-12T06:30:00.000Z';
const FRIDAY_SENT = '2026-10-09T08:00:00.000Z';
/** Просьбы сотрудников дословно (бой order/1952 и симметричное включение). */
const PHRASE_STOP_PLANS = 'не отправляй мне эти планы каждый день';
const PHRASE_STOP = 'не присылай сводку';
const PHRASE_START = 'включи сводку';
/** Мусорная запись боя: «планы каждый них нет необходимости». */
const PHRASE_GARBLED = 'планы каждый них нет необходимости';

function chatCtx(threadId: string): ToolContext {
  return createToolContext({
    threadId,
    agentId: 'test-agent',
    operationId: `op-${threadId}`,
    initiator: { kind: 'user', userId: MAIL_OWNER },
    turnNumber: 1,
  });
}

let deps: OrderTestDeps;
let events: Array<{ event: string; fields: unknown }>;

/** Запрос отправлен, владелец заявки - тред. */
async function openOrder(requestId: string, thread: string): Promise<void> {
  await deps.requests.save({
    ...ORDER_REQUEST,
    id: requestId,
    items: [{ name: `товар ${requestId}`, quantity: 1, unit: 'шт' }],
  });
  await saveSent(deps, {
    requestId,
    supplierIds: ['s1'],
    sentAt: FRIDAY_SENT,
    sentBySupplier: { s1: FRIDAY_SENT },
    mailboxOwnerId: MAIL_OWNER,
    state: 'prepared',
  });
  const { recordWorkOwner } = await import('@business-ai/core');
  const { workSubject } = await import('../../src/agents/shared/work-owner.owned');
  await recordWorkOwner(deps.state, workSubject.order(requestId), chatCtx(thread));
}

beforeEach(async () => {
  deps = await buildOrderDeps();
  deps.clock = new FixedClock(new Date(MONDAY_MORNING));
  events = [];
  deps.log = (event: string, fields?: unknown) => {
    events.push({ event, fields });
  };
});

describe('Служебная просьба про сводку: признак класса', () => {
  test.each([PHRASE_STOP_PLANS, PHRASE_STOP, PHRASE_START, PHRASE_GARBLED])(
    'служебная: «%s»',
    (text) => {
      expect(isServiceRequestText(text)).toBe(true);
    },
  );

  test.each(['нужны вазы 200 шт', 'нужен план этажа для заказа', 'какие планы на сегодня?'])(
    'заявка или вопрос, не служебная: «%s»',
    (text) => {
      expect(isServiceRequestText(text)).toBe(false);
    },
  );

  test('заявка по служебной просьбе не создаётся', async () => {
    const raw = { source: 'text' as const, items: [{ name: PHRASE_GARBLED, quantity: 1 }] };
    await expect(saveIntakeRequest.execute(raw, deps, chatCtx(THREAD_A))).rejects.toThrow(
      'служебная просьба',
    );
    const plain = { source: 'text' as const, name: PHRASE_STOP_PLANS };
    await expect(saveIntakeRequest.execute(plain, deps, chatCtx(THREAD_A))).rejects.toThrow(
      'служебная просьба',
    );
  });
});

describe('setDigestEnabled: выключатель сводки', () => {
  test('«не присылай сводку»: сразу выключено, ответ одной фразой', async () => {
    const out = await setDigestEnabled.execute({ enabled: false }, deps, chatCtx(THREAD_A));
    expect(out).toEqual({ status: 'disabled', changed: true, message: DIGEST_OFF_REPLY });
    expect(DIGEST_OFF_REPLY).toBe('Отключил, вернуть: „включи сводку“');
    expect(await isDigestOff(deps, THREAD_A)).toBe(true);
    expect(await isDigestOff(deps, THREAD_B)).toBe(false);
  });

  test('«включи сводку»: признак снят', async () => {
    await setDigestEnabled.execute({ enabled: false }, deps, chatCtx(THREAD_A));
    const out = await setDigestEnabled.execute({ enabled: true }, deps, chatCtx(THREAD_A));
    expect(out).toEqual({ status: 'enabled', changed: true, message: DIGEST_ON_REPLY });
    expect(await isDigestOff(deps, THREAD_A)).toBe(false);
  });

  test('идемпотентно: повтор не меняет состояние и время выставления', async () => {
    await setDigestEnabled.execute({ enabled: false }, deps, chatCtx(THREAD_A));
    const first = await deps.state.get('order-calc:digest-off', THREAD_A);
    deps.clock.advance(60_000);
    const again = await setDigestEnabled.execute({ enabled: false }, deps, chatCtx(THREAD_A));
    expect(again).toEqual({ status: 'disabled', changed: false, message: DIGEST_OFF_REPLY });
    expect(await deps.state.get('order-calc:digest-off', THREAD_A)).toEqual(first);
    const on = await setDigestEnabled.execute({ enabled: true }, deps, chatCtx(THREAD_A));
    expect(on.changed).toBe(true);
    expect((await setDigestEnabled.execute({ enabled: true }, deps, chatCtx(THREAD_A))).changed)
      .toBe(false);
  });

  test('ключ идемпотентности различает включение и выключение', () => {
    const key = setDigestEnabled.idempotencyKey;
    expect(key?.({ enabled: false })).not.toBe(key?.({ enabled: true }));
  });

  test('объявлен и описан только вместе со сводкой', () => {
    const on = createOrderCalcAgent({ model: 'm', mailbox: true, dailyDigest: true });
    const off = createOrderCalcAgent({ model: 'm', mailbox: true });
    expect(on.tools.some((tool) => tool.name === 'setDigestEnabled')).toBe(true);
    expect(on.prompt).toContain(ORDER_CALC_DIGEST_SWITCH_PROMPT);
    expect(off.tools.some((tool) => tool.name === 'setDigestEnabled')).toBe(false);
    expect(off.prompt).not.toContain('setDigestEnabled');
  });
});

describe('Сводка пропускает треды с выключенной сводкой', () => {
  const run = () => runOrdersDigest(deps, { timezone: TIMEZONE });

  test('выключенный тред пропущен, остальным уходит; событие без ПДн', async () => {
    await openOrder('req-a', THREAD_A);
    await openOrder('req-b', THREAD_B);
    await setDigestEnabled.execute({ enabled: false }, deps, chatCtx(THREAD_A));
    const result = await run();
    expect(result).toEqual({ status: 'sent', messages: 1, orders: 2 });
    expect(deps.chat.outboxOf(THREAD_A)).toHaveLength(0);
    expect(deps.chat.outboxOf(THREAD_B)).toHaveLength(1);
    const skipped = events.find((entry) => entry.event === 'order_digest_thread_off_skipped');
    expect(skipped?.fields).toEqual({ threads: 1 });
    expect(JSON.stringify(events)).not.toContain('ivanov');
  });

  test('признак на треде менеджера по умолчанию не гасит сводку другим получателям', async () => {
    await openOrder('req-a', THREAD_A);
    await openOrder('req-b', THREAD_B);
    await writeDigestSwitch(deps.state, deps.managerThreadId, true, {
      now: new Date(),
      by: 'operator',
    });
    expect(await run()).toEqual({ status: 'sent', messages: 2, orders: 2 });
    expect(deps.chat.outboxOf(THREAD_A)).toHaveLength(1);
    expect(deps.chat.outboxOf(THREAD_B)).toHaveLength(1);
  });

  test('признак на треде-получателе: он пропущен, остальные получают', async () => {
    await openOrder('req-a', THREAD_A);
    await openOrder('req-b', THREAD_B);
    await writeDigestSwitch(deps.state, THREAD_B, true, { now: new Date(), by: 'operator' });
    expect(await run()).toEqual({ status: 'sent', messages: 1, orders: 2 });
    expect(deps.chat.outboxOf(THREAD_A)).toHaveLength(1);
    expect(deps.chat.outboxOf(THREAD_B)).toHaveLength(0);
  });

  test('все выключены: ничего не уходит, слот занят, повтор не шлёт', async () => {
    await openOrder('req-a', THREAD_A);
    await setDigestEnabled.execute({ enabled: false }, deps, chatCtx(THREAD_A));
    expect((await run()).status).toBe('nothing_to_report');
    expect((await run()).status).toBe('already_done');
    expect(deps.chat.outbox).toHaveLength(0);
  });

  test('включили обратно: следующая сводка уходит', async () => {
    await openOrder('req-a', THREAD_A);
    await writeDigestSwitch(deps.state, THREAD_A, true, { now: new Date(), by: 'operator' });
    await writeDigestSwitch(deps.state, THREAD_A, false, { now: new Date(), by: 'operator' });
    expect(await run()).toEqual({ status: 'sent', messages: 1, orders: 1 });
  });
});
