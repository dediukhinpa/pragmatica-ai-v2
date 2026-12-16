import { beforeEach, describe, expect, test } from 'bun:test';
import {
  installModelFormatRetry,
  resetModelFormatRetryForTests,
} from '../../src/assembly/model-format-retry';

type Entry = { event: string; fields: Record<string, string | number> };
type Proto = {
  streamOnce?: (...a: unknown[]) => unknown;
  completeOnce?: (...a: unknown[]) => unknown;
};

const formatError = (): Error =>
  Object.assign(new Error('format'), { kind: 'format', retryable: false });

let entries: Entry[] = [];
const logger = (event: string, fields: Record<string, string | number> = {}): void => {
  entries.push({ event, fields });
};

async function drain(it: unknown): Promise<string[]> {
  const out: string[] = [];
  for await (const e of it as AsyncIterable<string>) out.push(e);
  return out;
}

beforeEach(() => {
  entries = [];
  resetModelFormatRetryForTests();
});

describe('model-format-retry: защита от смены платформы', () => {
  test('нет методов: обёртка не ставится, событие unavailable пишется один раз', () => {
    const proto: Proto = {};
    installModelFormatRetry(logger, proto);
    installModelFormatRetry(logger, {});
    expect(proto.streamOnce).toBeUndefined();
    expect(entries.map((e) => e.event)).toEqual(['model_format_retry_unavailable']);
  });

  test('streamOnce не поток: результат отдаётся как есть', () => {
    const sentinel = { plain: true };
    const proto: Proto = { streamOnce: () => sentinel, completeOnce: async () => 1 };
    installModelFormatRetry(logger, proto);
    expect(proto.streamOnce?.()).toBe(sentinel);
    expect(entries[0]?.event).toBe('model_format_retry_unavailable');
  });
});

describe('model-format-retry: границы повтора', () => {
  test('сбой до первого события: ровно один повтор, второй сбой идёт дальше', async () => {
    let calls = 0;
    const proto: Proto = {
      completeOnce: async () => 1,
      streamOnce: async function* () {
        calls += 1;
        throw formatError();
      },
    };
    installModelFormatRetry(logger, proto);
    await expect(drain(proto.streamOnce?.({}, {}))).rejects.toThrow('format');
    expect(calls).toBe(2);
    expect(entries.filter((e) => e.event === 'model_format_retry')).toHaveLength(1);
  });

  test('успех со второй попытки без дублей', async () => {
    let calls = 0;
    const proto: Proto = {
      completeOnce: async () => 1,
      streamOnce: async function* () {
        calls += 1;
        if (calls === 1) throw formatError();
        yield 'a';
      },
    };
    installModelFormatRetry(logger, proto);
    expect(await drain(proto.streamOnce?.({}, {}))).toEqual(['a']);
  });

  test('после отданного события повтора нет (нет задвоения вызовов инструментов)', async () => {
    let calls = 0;
    const proto: Proto = {
      completeOnce: async () => 1,
      streamOnce: async function* () {
        calls += 1;
        yield 'tool_call';
        throw formatError();
      },
    };
    installModelFormatRetry(logger, proto);
    const seen: string[] = [];
    await expect(
      (async () => {
        for await (const e of proto.streamOnce?.({}, {}) as AsyncIterable<string>) seen.push(e);
      })(),
    ).rejects.toThrow('format');
    expect(calls).toBe(1);
    expect(seen).toEqual(['tool_call']);
  });

  test('отмена и повторяемая ошибка не повторяются; complete повторяется один раз', async () => {
    const controller = new AbortController();
    controller.abort();
    let streamCalls = 0;
    let completeCalls = 0;
    const proto: Proto = {
      streamOnce: async function* () {
        streamCalls += 1;
        throw formatError();
      },
      completeOnce: async () => {
        completeCalls += 1;
        throw formatError();
      },
    };
    installModelFormatRetry(logger, proto);
    await expect(drain(proto.streamOnce?.({}, { signal: controller.signal }))).rejects.toThrow();
    expect(streamCalls).toBe(1);
    await expect(proto.completeOnce?.({}, {})).rejects.toThrow();
    expect(completeCalls).toBe(2);
  });
});
