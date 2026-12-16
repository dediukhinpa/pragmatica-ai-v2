import { describe, expect, test } from 'bun:test';
import type { AuditEntry, AuditRepository } from '@business-ai/core';
import {
  CHAT_MESSAGE_FAILED_EVENT,
  CHAT_MESSAGE_FAILED_REPEAT_EVENT,
  OPERATOR_THROTTLE_MS,
  watchChatFailures,
} from '../../src/chat-failure-watch';

/** patch-199: отказы на сообщения сотрудников видны в журнале и доходят до оператора. */

const T0 = 1_800_000_000_000;

function setup() {
  const written: AuditEntry[] = [];
  const audit = {
    async append(entry: AuditEntry) {
      written.push(entry);
    },
  } as unknown as AuditRepository;
  const events: Array<[string, Record<string, string | number> | undefined]> = [];
  const alerts: string[] = [];
  let clock = T0;
  watchChatFailures(audit, {
    log: (event, fields) => events.push([event, fields]),
    alertOperator: async (text) => {
      alerts.push(text);
    },
    now: () => clock,
  });
  const send = async (actor: string, result: string, action = 'chat.message') =>
    audit.append(
      { at: '2026-12-16T05:07:47Z', actor, action, details: 'thread=x', agent: 'a', result },
      'k',
    );
  return { written, events, alerts, send, advance: (ms: number) => (clock += ms) };
}

describe('сигнал об отказах на сообщения', () => {
  test('conflict - событие с кодом, аудит записан как прежде, текстов и id нет', async () => {
    const { written, events, send } = setup();
    await send('user-77', 'conflict');
    expect(written).toHaveLength(1);
    expect(events).toHaveLength(1);
    const [event, fields] = events[0] ?? ['', undefined];
    expect(event).toBe(CHAT_MESSAGE_FAILED_EVENT);
    expect(fields).toMatchObject({ agent: 'a', code: 'conflict', in_row: 1 });
    expect(JSON.stringify(fields)).not.toContain('user-77');
  });

  test('штатные результаты и чужие действия не шумят', async () => {
    const { events, send } = setup();
    await send('u', 'ok');
    await send('u', 'merged_into_turn');
    await send('u', 'conflict', 'chat.button');
    expect(events).toHaveLength(0);
  });

  test('дважды подряд у одного сотрудника - отдельное событие и сообщение оператору', async () => {
    const { events, alerts, send, advance } = setup();
    await send('u1', 'conflict');
    await send('u1', 'conflict');
    expect(events.map(([name]) => name)).toEqual([
      CHAT_MESSAGE_FAILED_EVENT,
      CHAT_MESSAGE_FAILED_EVENT,
      CHAT_MESSAGE_FAILED_REPEAT_EVENT,
    ]);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toContain('conflict');
    expect(alerts[0]).not.toContain('u1');
    // Троттлинг: тот же сотрудник в окне - второго сообщения оператору нет, после окна есть.
    await send('u1', 'conflict');
    expect(alerts).toHaveLength(1);
    advance(OPERATOR_THROTTLE_MS + 1);
    await send('u1', 'conflict');
    expect(alerts).toHaveLength(2);
  });

  test('успех сбрасывает счёт подряд; другой сотрудник считается отдельно', async () => {
    const { events, send } = setup();
    await send('u1', 'conflict');
    await send('u1', 'ok');
    await send('u1', 'conflict');
    await send('u2', 'external_failure');
    expect(events.some(([name]) => name === CHAT_MESSAGE_FAILED_REPEAT_EVENT)).toBe(false);
  });
});
