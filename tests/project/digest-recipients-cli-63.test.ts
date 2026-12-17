import { describe, expect, test } from 'bun:test';
import { MemoryWorkflowStateStore } from '@business-ai/adapters';
import { createToolContext, recordWorkOwner, writeState } from '@business-ai/core';
import { SENT_NAMESPACE } from '../../src/agents/order-calc/deps';
import { writeDigestSwitch } from '../../src/agents/order-calc/digest-switch';
import { workSubject } from '../../src/agents/shared/work-owner.owned';
import { BACKGROUND_COMMAND_NAMES } from '../../src/background-cli';
import {
  collectDigestRecipients,
  runDigestRecipients,
} from '../../src/background-digest-recipients';

/** Команда оператора «кому уйдёт сводка» - только чтение (проверка до утра). */

const NOW = new Date('2026-12-17T10:00:00Z');
const SENT_AT = '2026-12-16T09:00:00.000Z';

/** Заявка `req-<id>` с владельцем в треде `thread`. */
async function addOrder(state: MemoryWorkflowStateStore, id: string, thread: string) {
  await writeState(state, SENT_NAMESPACE, `req-${id}`, {
    requestId: `req-${id}`,
    supplierIds: ['s1'],
    sentAt: SENT_AT,
    sentBySupplier: { s1: SENT_AT },
    state: 'prepared',
  });
  await recordWorkOwner(
    state,
    workSubject.order(`req-${id}`),
    createToolContext({
      threadId: thread,
      agentId: 'test-agent',
      operationId: 'op',
      initiator: { kind: 'user', userId: thread },
    }),
  );
}

describe('orders-digest-recipients', () => {
  test('команда зарегистрирована', () => {
    expect(BACKGROUND_COMMAND_NAMES).toContain('orders-digest-recipients');
  });

  test('выключенный тред помечен, второй получатель остаётся, состояние не меняется', async () => {
    const state = new MemoryWorkflowStateStore();
    await addOrder(state, '1', 'order/1952');
    await addOrder(state, '2', 'order/1952');
    await addOrder(state, '3', 'order/2000');
    await writeDigestSwitch(state, 'order/1952', true, { now: NOW, by: 'operator' });
    const before = JSON.stringify(await collectDigestRecipients(state));
    const lines: string[] = [];
    const code = await runDigestRecipients(state, (line) => lines.push(line));
    expect(code).toBe(0);
    expect(await collectDigestRecipients(state)).toEqual([
      { threadId: 'order/1952', orders: 2, off: true },
      { threadId: 'order/2000', orders: 1, off: false },
    ]);
    expect(JSON.stringify(await collectDigestRecipients(state))).toBe(before);
    expect(lines.join('\n')).toContain('order/1952\t2\tпропущен (выключена)');
    expect(lines.join('\n')).toContain('order/2000\t1\tуйдёт');
  });

  test('без записей: пустая таблица', async () => {
    const lines: string[] = [];
    await runDigestRecipients(new MemoryWorkflowStateStore(), (line) => lines.push(line));
    expect(lines[0]).toBe('тред\tзаявок\tсводка');
    expect(lines[1]).toContain('всего тредов: 0');
  });
});
