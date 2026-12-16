import { beforeEach, describe, expect, test } from 'bun:test';
import {
  installModelCancelQuiet,
  resetModelCancelQuietForTests,
} from '../../src/assembly/model-cancel-quiet';
import { PROJECT_EVENT_SEVERITY } from '../../src/event-severity';

type Entry = { event: string; fields?: Record<string, string | number> | undefined };
let entries: Entry[] = [];
const log = (event: string, fields?: Record<string, string | number>): void => {
  entries.push({ event, fields });
};

function gateway(): { reportFailure?: (e: unknown) => void; reported: unknown[] } {
  const reported: unknown[] = [];
  return { reported, reportFailure: (e: unknown) => void reported.push(e) };
}

beforeEach(() => {
  entries = [];
  resetModelCancelQuietForTests();
});

describe('model-cancel-quiet', () => {
  test('отмена идёт отдельным warning-событием, штатный отчёт шлюза не вызывается', () => {
    const proto = gateway();
    installModelCancelQuiet(log, proto);
    proto.reportFailure?.call(proto, { kind: 'cancelled' });
    expect(proto.reported).toHaveLength(0);
    expect(entries.map((e) => e.event)).toEqual(['model_request_cancelled']);
    expect(PROJECT_EVENT_SEVERITY['model_request_cancelled']).toBe('warning');
  });

  test('другие сбои идут штатным путём', () => {
    const proto = gateway();
    installModelCancelQuiet(log, proto);
    const err = { kind: 'server' };
    proto.reportFailure?.call(proto, err);
    expect(proto.reported).toEqual([err]);
    expect(entries).toHaveLength(0);
  });

  test('нет метода: не ставится, событие unavailable один раз', () => {
    installModelCancelQuiet(log, {});
    installModelCancelQuiet(log, {});
    expect(entries.map((e) => e.event)).toEqual(['model_cancel_quiet_unavailable']);
  });
});
