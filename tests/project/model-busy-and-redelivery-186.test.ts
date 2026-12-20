import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
  FixedClock,
  MemoryAuditRepository,
  MemoryChatChannel,
  MemoryCrm,
  MemoryIdempotencyStore,
  MemoryWorkflowStateStore,
  SystemIdGenerator,
} from '@business-ai/adapters';
import { toRunSpec, type ModelRequest } from '@business-ai/core';
import {
  ChatPump,
  TurnDedupChannel,
  composeProduction,
  loadProductionConfig,
} from '@business-ai/core/compose';
import { removeTempDirs } from '@business-ai/testing';
import { pragmatikaProject } from '../../src';
import { applyChatReplyRedelivery } from '../../src/assembly/chat-reply-redelivery';
import { PlatformModelGateway } from '../../src/model-clients';
import {
  MODEL_BUSY_MAX_TOTAL_WAIT_MS,
  busyHintMs,
  configureModelBusyRetry,
  installModelBusyRetry,
} from '../../src/assembly/model-busy-retry';
import { installModelUsageAccounting } from '../../src/assembly/model-usage';
import { IMAGE_CAPABILITY_PROMPT } from '../../src/assembly/image-capability-prompt';
import { RecordingChannel, buildPump, messageEvent, recordingRuntime } from './chat-support';
import { nullDb, pragmatikaEnv } from './support';
import { resetAssemblyGuards } from './guards-reset';

// Охраны сборки глобальны на весь процесс: после файла возвращаем исходное состояние.
afterAll(resetAssemblyGuards);

/**
 * patch-186: занятый шлюз модели (429) пережидается по подсказке сервера; ответ сотруднику,
 * не доставленный сразу, досылается; агенты знают, что изображения они не создают и не правят.
 */

const BUSY = 429;
const waits: number[] = [];
const events: string[] = [];

const ok = (text: string): Response =>
  Response.json({ model: 'm', stop_reason: 'end_turn', content: [{ type: 'text', text }] });
const busy = (body = '{}', headers: Record<string, string> = {}): Response =>
  new Response(body, { status: BUSY, headers });

/** Сеть модели: ответы по очереди, последний повторяется. */
function network(...answers: Array<() => Response>) {
  let calls = 0;
  const fetchFn = async (): Promise<Response> => {
    const make = answers[Math.min(calls, answers.length - 1)];
    calls += 1;
    if (make === undefined) throw new Error('нет ответа');
    return make();
  };
  return { fetchFn, calls: () => calls };
}

const request: ModelRequest = {
  threadId: 't-186',
  model: 'm',
  messages: [{ role: 'user', content: 'привет' }],
};

function gatewayOf(net: ReturnType<typeof network>): PlatformModelGateway {
  return new PlatformModelGateway({
    baseUrl: 'http://litellm.test',
    apiKey: 'k',
    fetchFn: net.fetchFn,
    log: () => undefined,
    retry: { sleep: async () => undefined },
  });
}

/** Модульные проверки: ожидание ставится и без сборки, паузы записываются. */
function patientGateway(): void {
  installModelBusyRetry();
  configureModelBusyRetry({
    sleep: async (ms) => {
      waits.push(ms);
    },
    log: (event) => events.push(event),
  });
}

afterAll(() => {
  configureModelBusyRetry({});
  removeTempDirs();
});

async function textOfStream(gateway: PlatformModelGateway): Promise<string> {
  let text = '';
  for await (const event of gateway.stream(request)) {
    if (event.type === 'text_delta') text += event.text;
  }
  return text;
}

describe('боевая сборка: ход сотрудника при 429', () => {
  async function turn(...model: Array<() => Response>): Promise<string[]> {
    const net = network(...model);
    const fetchFn = async (url: string, init: RequestInit): Promise<Response> => {
      if (!url.includes('pseudonymizer')) return net.fetchFn();
      const body = JSON.parse(String(init.body ?? '{}'));
      if (url.endsWith('_batch')) {
        const items = body.texts.map((text: string) => ({ text, entities: [] }));
        return Response.json({ items });
      }
      if (url.endsWith('/check')) return Response.json({ has_pii: false, types: [] });
      return Response.json({ text: body.text, entities: [] });
    };
    const env = pragmatikaEnv({ CHAT_DRAFT_STREAMING: 'false' });
    const config = loadProductionConfig(env, pragmatikaProject);
    const db = nullDb();
    const extra = pragmatikaProject.ports?.({ config, portal: undefined, db });
    const memory = new MemoryChatChannel();
    const app = composeProduction(
      config,
      { chat: memory, crm: new MemoryCrm(new Map()), ...(extra ? { extra } : {}) },
      pragmatikaProject,
      { db, fetchFn },
    );
    configureModelBusyRetry({ sleep: async () => undefined });
    const pump = new ChatPump({
      channel: app.chat,
      access: { isAllowed: async () => true },
      runtime: app.runtime,
      agent: toRunSpec(app.registry.get('site-export')),
      audit: new MemoryAuditRepository(),
      clock: new FixedClock(),
      ids: new SystemIdGenerator(),
      log: () => undefined,
      state: new MemoryWorkflowStateStore(),
      idempotency: new MemoryIdempotencyStore(),
    });
    pump.attach();
    await memory.emit(messageEvent('перечисли позиции из перечня', { threadId: 't-186' }));
    await pump.whenIdle();
    return memory.outboxOf('t-186').flatMap((entry) => entry.message?.text ?? []);
  }

  test('шлюз просит подождать - сотрудник получает ответ, а не отказ', async () => {
    const replies = await turn(
      () => busy('{}', { 'retry-after': '15' }),
      () => ok('Вот перечень.'),
    );
    expect(replies).toEqual(['Вот перечень.']);
  });

  test('шлюз занят окончательно - сотрудник получает просьбу повторить', async () => {
    const replies = await turn(busy);
    expect(replies).toHaveLength(1);
    expect(replies[0]).toContain('Повторите запрос');
  });
});

describe('429 модели', () => {
  beforeAll(patientGateway);

  test('Retry-After дольше платформенных 10 с выдерживается', async () => {
    waits.length = 0;
    const net = network(
      () => busy('{}', { 'retry-after': '20' }),
      () => ok('готово'),
    );
    expect((await gatewayOf(net).complete(request)).content).toBe('готово');
    expect(waits).toEqual([20_000]);
  });

  test('секунды из тела ответа, поток', async () => {
    waits.length = 0;
    const body = JSON.stringify({ error: { message: 'Rate limited, try again in 7.5s' } });
    const net = network(
      () => busy(body),
      () => ok('да'),
    );
    expect(await textOfStream(gatewayOf(net))).toBe('да');
    expect(waits).toEqual([7_500]);
  });

  test('без подсказки - растущая пауза, больше двух повторов платформы', async () => {
    waits.length = 0;
    const net = network(busy, busy, busy, busy, () => ok('ок'));
    expect((await gatewayOf(net).complete(request)).content).toBe('ок');
    expect(waits.length).toBe(4);
    expect(waits).toEqual([...waits].sort((a, b) => a - b));
  });

  test('общий предел: ожидание ограничено, повторы платформы его не умножают', async () => {
    waits.length = 0;
    events.length = 0;
    const net = network(busy);
    await expect(gatewayOf(net).complete(request)).rejects.toMatchObject({ retryable: true });
    const total = waits.reduce((sum, ms) => sum + ms, 0);
    expect(total).toBeLessThanOrEqual(MODEL_BUSY_MAX_TOTAL_WAIT_MS);
    expect(net.calls()).toBe(waits.length + 1);
    expect(events).toContain('model_busy_gave_up');
  });

  test('подсказка дольше предела - без ожидания и без повторов', async () => {
    waits.length = 0;
    const net = network(() => busy('{}', { 'retry-after': '900' }));
    await expect(gatewayOf(net).complete(request)).rejects.toMatchObject({ retryable: true });
    expect(waits).toEqual([]);
    expect(net.calls()).toBe(1);
  });

  test('исчерпанный лимит оплаты не ждём', async () => {
    waits.length = 0;
    const net = network(() => busy('{"error":{"message":"monthly spend limit reached"}}'));
    await expect(gatewayOf(net).complete(request)).rejects.toMatchObject({
      kind: 'quota_exhausted',
    });
    expect(waits).toEqual([]);
  });

  test.each(['retry after 3 seconds', 'try again in 5m', 'retry_after: 2'])(
    'квота с подсказкой «%s» в теле без Retry-After - сразу сигнал о балансе',
    async (hint) => {
      waits.length = 0;
      const message = `Your credit balance is too low, ${hint}`;
      const net = network(() => busy(JSON.stringify({ error: { message } })));
      await expect(gatewayOf(net).complete(request)).rejects.toMatchObject({
        kind: 'quota_exhausted',
      });
      expect(waits).toEqual([]);
      expect(net.calls()).toBe(1);
    },
  );

  test('с заголовком Retry-After это временный лимит: ждём, хотя в теле usage limit', async () => {
    waits.length = 0;
    const net = network(
      () => busy('{"error":{"message":"usage limit per minute"}}', { 'retry-after': '5' }),
      () => ok('ок'),
    );
    expect((await gatewayOf(net).complete(request)).content).toBe('ок');
    expect(waits).toEqual([5_000]);
  });

  test.each([
    ['try again in 250ms', 250],
    ['try again in 250 milliseconds', 250],
    ['retry after 20', 20_000],
    ['retry after 20 seconds', 20_000],
    ['try again in 5m', 300_000],
    ['try again in 5 minutes', 300_000],
    ['retry in 2 mins', 120_000],
    ['retry after 2 hours', 7_200_000],
    ['retry in 1h', 3_600_000],
    ['try again in 6m0s', 360_000],
    ['try again in 1h30m', 5_400_000],
    ['retry after 1 hour and 5 minutes', 3_900_000],
    ['retry after 1 day', 86_400_000],
    ['try again in 5s, 3 requests left', 5_000],
    ['try again later', undefined],
  ])('срок из тела «%s»', (body, expected) => {
    expect(busyHintMs(new Headers(), body)).toBe(expected);
  });

  test('отмена хода прерывает ожидание', async () => {
    const abort = new AbortController();
    configureModelBusyRetry({});
    const net = network(() => busy('{}', { 'retry-after': '30' }));
    const call = gatewayOf(net).complete(request, { signal: abort.signal });
    setTimeout(() => abort.abort(), 20);
    await expect(call).rejects.toMatchObject({ kind: 'cancelled' });
    expect(net.calls()).toBe(1);
    configureModelBusyRetry({
      sleep: async (ms) => {
        waits.push(ms);
      },
      log: (event) => events.push(event),
    });
  });

  test('вместе с учётом расхода сеть не оборачивается повторно на каждом вызове', async () => {
    installModelUsageAccounting({});
    const gateway = gatewayOf(network(() => ok('ок')));
    const current = () => (gateway as unknown as { fetchFn: unknown }).fetchFn;
    await gateway.complete(request);
    const first = current();
    await gateway.complete(request);
    expect(current()).toBe(first);
  });
});

describe('недоставленный ответ досылается', () => {
  /** Канал, у которого первые `failures` отправок не проходят. */
  class FlakyChannel extends RecordingChannel {
    constructor(private failures: number) {
      super();
    }

    override async reply(threadId: string, message: { text: string }): Promise<void> {
      if (this.failures > 0) {
        this.failures -= 1;
        throw new Error('портал недоступен');
      }
      await super.reply(threadId, message);
    }
  }

  async function run(failures: number) {
    const channel = new FlakyChannel(failures);
    const chat = new TurnDedupChannel(channel, () => undefined);
    const scheduled: Array<() => Promise<void>> = [];
    const log: string[] = [];
    applyChatReplyRedelivery(chat, (event) => log.push(event), (work) => {
      scheduled.push(work);
    });
    const pump = buildPump({ channel: chat, runtime: recordingRuntime().runtime, agent: 'a' });
    await channel.emit(messageEvent('вопрос'));
    await pump.whenIdle();
    for (let index = 0; index < scheduled.length; index += 1) await scheduled[index]?.();
    return { texts: channel.texts.map((entry) => entry.text), scheduled, log };
  }

  test('все попытки насоса не прошли - ответ уходит позже, один раз', async () => {
    const result = await run(4);
    expect(result.texts).toEqual(['готово']);
    expect(result.log).toContain('chat_reply_redelivered');
  });

  test('портал не отвечает совсем - число досылок ограничено, потеря в журнале', async () => {
    const result = await run(100);
    expect(result.texts).toEqual([]);
    expect(result.scheduled).toHaveLength(3);
    expect(result.log).toContain('chat_reply_lost');
  });

  test('насос дослал сам - повторной отправки нет', async () => {
    const result = await run(1);
    expect(result.texts).toEqual(['готово']);
  });
});

describe('изображения', () => {
  test('запрет только на создание и правку: готовые фото читать и пересылать можно', () => {
    const text = IMAGE_CAPABILITY_PROMPT.replace(/\s+/g, ' ');
    expect(text).toContain('только на создание и правку изображений');
    expect(text).toContain('Читать и пересылать готовые фото (из КП, портфолио');
  });

  test('правило в промпте всех четырёх агентов', () => {
    const config = loadProductionConfig(pragmatikaEnv(), pragmatikaProject);
    const db = nullDb();
    const extra = pragmatikaProject.ports?.({ config, portal: undefined, db });
    const app = composeProduction(
      config,
      {
        chat: new MemoryChatChannel(),
        crm: new MemoryCrm(new Map()),
        ...(extra ? { extra } : {}),
      },
      pragmatikaProject,
      { db },
    );
    const agents = app.registry.list();
    expect(agents).toHaveLength(4);
    for (const agent of agents) expect(agent.prompt).toContain(IMAGE_CAPABILITY_PROMPT);
    // Досылка стоит на канале насоса.
    expect(Object.hasOwn(app.chat, 'reply')).toBe(true);
  });
});
