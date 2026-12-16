import { describe, expect, test } from 'bun:test';
import { MemoryWorkflowStateStore } from '@business-ai/adapters';
import { PROJECT_EVENT_SEVERITY } from '../../src/event-severity';
import {
  RUNNING_RELEASE_AFTER_HOURS,
  STALE_THREADS_EVENT,
  STALE_THREADS_PENDING_EVENT,
  SUSPENDED_ALERT_AFTER_HOURS,
  SUSPENDED_RELEASE_AFTER_HOURS,
  healThreads,
  pgThreadHealth,
  runThreadHealthDuty,
  type ThreadHealthStore,
} from '../../src/thread-health';

/** patch-199: самоисцеление застрявших тредов (синтетика, без базы). */

const severityOf = (event: string): string | undefined => PROJECT_EVENT_SEVERITY[event];

const NOW = new Date('2026-12-16T12:00:00.000Z');
const MS_PER_HOUR = 3_600_000;
const hoursBefore = (hours: number): number => NOW.getTime() - hours * MS_PER_HOUR;

/** Хранилище-двойник: треды с возрастом в часах; снимает то, что старше границы. */
function fakeStore(suspendedAges: number[], runningAges: number[]) {
  const calls = { suspended: 0, running: 0 };
  const store: ThreadHealthStore = {
    async releaseSuspended(before) {
      calls.suspended += 1;
      const old = suspendedAges.filter((age) => hoursBefore(age) < before.getTime());
      suspendedAges = suspendedAges.filter((age) => !old.includes(age));
      return old.length;
    },
    async releaseRunning(before) {
      calls.running += 1;
      const old = runningAges.filter((age) => hoursBefore(age) < before.getTime());
      runningAges = runningAges.filter((age) => !old.includes(age));
      return old.length;
    },
    async countSuspended(before) {
      return suspendedAges.filter((age) => hoursBefore(age) < before.getTime()).length;
    },
  };
  return { store, calls };
}

describe('самоисцеление тредов', () => {
  test('снимаются приостановки старше суток и running старше порога, свежие остаются', async () => {
    const { store } = fakeStore(
      [SUSPENDED_RELEASE_AFTER_HOURS + 5, SUSPENDED_ALERT_AFTER_HOURS + 1, 1],
      [RUNNING_RELEASE_AFTER_HOURS + 1, 1],
    );
    const report = await healThreads(store, NOW);
    expect(report).toEqual({ releasedSuspended: 1, releasedRunning: 1, pendingSuspended: 1 });
  });

  test('проход раз в час: повтор в тот же час ничего не делает, следующий час идёт', async () => {
    const { store, calls } = fakeStore([], []);
    const state = new MemoryWorkflowStateStore();
    const deps = { store, state, log: () => undefined, signal: async () => undefined };
    expect(await runThreadHealthDuty(deps, NOW)).toBe('clean');
    expect(await runThreadHealthDuty(deps, new Date(NOW.getTime() + 600_000))).toBe(
      'already_done',
    );
    expect(await runThreadHealthDuty(deps, new Date(NOW.getTime() + MS_PER_HOUR))).toBe('clean');
    expect(calls.suspended).toBe(2);
  });

  test('всё снято: событие info с числами, ни сигнала сбоя, ни сообщения', async () => {
    const { store } = fakeStore(
      [SUSPENDED_RELEASE_AFTER_HOURS + 1],
      [RUNNING_RELEASE_AFTER_HOURS + 1],
    );
    const logged: Array<[string, Record<string, string | number> | undefined]> = [];
    const signals: string[] = [];
    const result = await runThreadHealthDuty(
      {
        store,
        state: new MemoryWorkflowStateStore(),
        log: (event, fields) => logged.push([event, fields]),
        signal: async (code) => {
          signals.push(code);
        },
      },
      NOW,
    );
    expect(result).toBe('released');
    expect(logged).toEqual([
      [
        STALE_THREADS_EVENT,
        { released_suspended: 1, released_running: 1, pending_suspended: 0 },
      ],
    ]);
    expect(signals).toEqual([]);
    expect(severityOf(STALE_THREADS_EVENT)).toBe('info');
  });

  test('остались неснятые: событие serious и сигнал сбоя оператору', async () => {
    const { store } = fakeStore([SUSPENDED_ALERT_AFTER_HOURS + 1], []);
    const logged: string[] = [];
    const signals: string[] = [];
    const result = await runThreadHealthDuty(
      {
        store,
        state: new MemoryWorkflowStateStore(),
        log: (event) => logged.push(event),
        signal: async (code) => {
          signals.push(code);
        },
      },
      NOW,
    );
    expect(result).toBe('found');
    expect(logged).toEqual([STALE_THREADS_PENDING_EVENT]);
    expect(signals).toEqual(['stale_threads']);
    expect(severityOf(STALE_THREADS_PENDING_EVENT)).toBe('serious');
  });

  test('запросы к базе: статус и граница по updated_at, число снятых', async () => {
    const seen: Array<{ text: string; params: readonly unknown[] }> = [];
    const db = {
      async query(text: string, params: readonly unknown[] = []) {
        seen.push({ text, params });
        return text.startsWith('SELECT') ? [{ n: 2 }] : [{ id: 'bot/u-1' }, { id: 'bot/u-2' }];
      },
    };
    const store = pgThreadHealth(db as never);
    expect(await store.releaseSuspended(NOW)).toBe(2);
    expect(await store.releaseRunning(NOW)).toBe(2);
    expect(await store.countSuspended(NOW)).toBe(2);
    expect(seen[0]?.text).toContain("status = 'suspended'");
    expect(seen[0]?.text).toContain("suspension = NULL");
    expect(seen[1]?.text).toContain("status = 'running'");
    expect(seen.every((item) => item.params[0] === NOW.toISOString())).toBe(true);
  });
});
