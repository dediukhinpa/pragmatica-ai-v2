import { describe, expect, test } from 'bun:test';
import {
  FixedClock,
  MemoryAuditRepository,
  MemoryIdempotencyStore,
  MemoryWorkflowStateStore,
  SystemIdGenerator,
} from '@business-ai/adapters';
import { ChatEventNotAcceptedError, ChatTurnJournal, isEventNotAccepted } from '@business-ai/core';
import { ChatPump } from '@business-ai/core/compose';
import { RecordingChannel, messageEvent, recordingRuntime, runSpec } from './chat-support';

/**
 * patch-202: сообщение, пришедшее во время остановки службы (drain).
 * Без журнала хода событие теряется (курсор источника двигается, сотрудник видит «Сервис
 * перезапускается»); с CHAT_TURN_JOURNAL_ENABLED=true насос отказывается его принять
 * (ChatEventNotAcceptedError), источник выдаёт событие снова после старта, и оно обрабатывается
 * один раз. Синтетика: канал и рантайм-заглушки, общее хранилище состояния между «процессами».
 */

const SOURCE_KEY = 'src-0001';
const DRAIN_MS = 50;
const AGENT = 'order-calc';
/** Текст платформы при остановке без журнала (chat-pump.ts: CHAT_STOPPING_TEXT). */
const CHAT_STOPPING_TEXT = 'Сервис перезапускается. Повторите запрос через минуту.';

interface World {
  channel: RecordingChannel;
  pump: ChatPump;
  inputs: Array<{ input: string }>;
}

function start(state: MemoryWorkflowStateStore, journaled: boolean): World {
  const channel = new RecordingChannel();
  const { runtime, inputs } = recordingRuntime();
  const clock = new FixedClock();
  const pump = new ChatPump({
    channel,
    access: { isAllowed: async () => true },
    runtime,
    agent: runSpec(AGENT),
    audit: new MemoryAuditRepository(),
    clock,
    ids: new SystemIdGenerator(),
    log: () => undefined,
    state,
    idempotency: new MemoryIdempotencyStore(),
    ...(journaled ? { journal: new ChatTurnJournal(state, clock) } : {}),
  });
  pump.attach();
  return { channel, pump, inputs };
}

const incoming = () => ({ ...messageEvent('подбери поставщика'), sourceKey: SOURCE_KEY });

describe('сообщение во время остановки службы', () => {
  test('без журнала: событие потеряно, сотрудник видит «перезапускается»', async () => {
    const state = new MemoryWorkflowStateStore();
    const first = start(state, false);
    await first.pump.drain(DRAIN_MS);
    await first.channel.emit(incoming());
    await first.pump.whenIdle();
    expect(first.inputs).toHaveLength(0);
    expect(first.channel.texts.map((item) => item.text)).toContain(CHAT_STOPPING_TEXT);
    // Новый процесс событие не получит: курсор источника уже сдвинут, оно нигде не записано.
    const second = start(state, false);
    await second.pump.whenIdle();
    expect(second.inputs).toHaveLength(0);
  });

  test('с журналом: отказ принять, после старта обработано один раз, дубля нет', async () => {
    const state = new MemoryWorkflowStateStore();
    const first = start(state, true);
    await first.pump.drain(DRAIN_MS);
    let refused: unknown;
    try {
      await first.channel.emit(incoming());
    } catch (error) {
      refused = error;
    }
    expect(refused).toBeInstanceOf(ChatEventNotAcceptedError);
    expect(isEventNotAccepted(refused)).toBe(true);
    expect(first.inputs).toHaveLength(0);
    // Ответа «перезапускается» нет: событие не потеряно, источник выдаст его снова.
    expect(first.channel.texts.map((item) => item.text)).not.toContain(CHAT_STOPPING_TEXT);

    // Новый процесс: тот же журнал, источник выдаёт событие повторно.
    const second = start(state, true);
    await second.pump.recover();
    await second.channel.emit(incoming());
    await second.pump.whenIdle();
    expect(second.inputs.map((item) => item.input)).toEqual(['подбери поставщика']);

    // Ещё одна повторная выдача того же события (курсор отстал): второго хода нет.
    await second.channel.emit(incoming());
    await second.pump.whenIdle();
    expect(second.inputs).toHaveLength(1);
  });
});
