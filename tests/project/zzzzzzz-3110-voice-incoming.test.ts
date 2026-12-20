import { describe, expect, test } from 'bun:test';
import {
  FixedClock,
  MemoryAuditRepository,
  MemoryIdempotencyStore,
  MemoryWorkflowStateStore,
  SystemIdGenerator,
} from '@business-ai/adapters';
import type { ChatEvent } from '@business-ai/core';
import { ChatPump } from '@business-ai/core/compose';
import { ORDER_CALC_AGENT_ID } from '../../src/agents/order-calc';
import { EMPLOYEE_TEXT_NAMESPACE } from '../../src/agents/documents/employee-messages';
import { projectOnIncoming } from '../../src/chat-hooks';
import { readEmployeeReadings } from '../../src/agents/documents/employee-messages';
import { authorTextKey } from '../../src/request-intake-grounding';
import { setIncomingReader } from '../../src/incoming-reading-model';
import { installVoiceIncoming } from '../../src/assembly/voice-incoming';
import { RecordingChannel, messageEvent, recordingRuntime, runSpec } from './chat-support';

/**
 * .82 R1 (поток 1): распознанное голосовое проходит тот же вход, что и текст: слова пишутся в
 * тред, по ним берутся критерии и режимы поиска. Синтетика.
 */
const THREAD = 'order/voice';
const WAIT_ATTEMPTS = 50;
const WAIT_STEP_MS = 20;

async function wordsOf(state: MemoryWorkflowStateStore): Promise<string> {
  // Насос обрабатывает событие асинхронно: ждём запись ограниченное время.
  for (let attempt = 0; attempt < WAIT_ATTEMPTS; attempt += 1) {
    const stored = (await state.get(EMPLOYEE_TEXT_NAMESPACE, THREAD)) as { text?: string } | null;
    if (stored?.text !== undefined) return stored.text;
    await new Promise((resolve) => setTimeout(resolve, WAIT_STEP_MS));
  }
  return '';
}
const SPOKEN = 'нужны ручки зелёные до 80 рублей';

function voiceEvent(): ChatEvent {
  return {
    kind: 'file',
    threadId: THREAD,
    userId: 'u-100',
    sourceKey: 'voice-1',
    file: { name: 'voice.ogg', mimeType: 'audio/ogg', content: new Uint8Array([1, 2, 3]) },
  } as ChatEvent;
}

/** Сколько раз платформа позвала хук входящих (повторный вызов дал бы двойную запись). */
let hookCalls = 0;

function build(state: MemoryWorkflowStateStore) {
  hookCalls = 0;
  const channel = new RecordingChannel();
  const { runtime } = recordingRuntime();
  const pump = new ChatPump({
    channel,
    access: { isAllowed: async () => true },
    runtime,
    agent: runSpec(ORDER_CALC_AGENT_ID),
    audit: new MemoryAuditRepository(),
    clock: new FixedClock(),
    ids: new SystemIdGenerator(),
    log: () => undefined,
    state,
    idempotency: new MemoryIdempotencyStore(),
    onIncoming: async (event, services) => {
      hookCalls += 1;
      await projectOnIncoming(event, services);
    },
    voice: {
      speechToText: {
        transcribe: async () => ({ text: SPOKEN, durationSec: 3 }),
      } as never,
    },
  });
  pump.attach();
  return channel;
}

describe('голосовое проходит вход чата', () => {
  test('слова голосового записаны в тред, как слова текста', async () => {
    installVoiceIncoming();
    const state = new MemoryWorkflowStateStore();
    const channel = build(state);
    await channel.emit(voiceEvent());
    expect(await wordsOf(state)).toContain('зеленые');
    // Хук вызван на расшифровку ровно один раз.
    expect(hookCalls).toBe(1);
  });

  test('текстовое сообщение записывается один раз', async () => {
    installVoiceIncoming();
    const state = new MemoryWorkflowStateStore();
    const channel = build(state);
    await channel.emit(messageEvent('нужны блокноты', { threadId: THREAD }));
    const text = await wordsOf(state);
    expect(text.split('\n').filter((line) => line.includes('блокноты'))).toHaveLength(1);
    // Обёртка текст не дублирует: хук вызван один раз, а не по разу от насоса и от обёртки.
    expect(hookCalls).toBe(1);
  });

  test('голосовое читает модель один раз, чтение лежит рядом со словами автора', async () => {
    installVoiceIncoming();
    let reads = 0;
    setIncomingReader({
      read: async () => {
        reads += 1;
        return {
          link: 'new',
          product: 'ручки',
          returnTo: null,
          maker: 'none',
          modes: {},
          city: null,
          excludedCities: [],
          budget: 80,
          budgetBasis: 'per_item',
          quantity: null,
        };
      },
    });
    try {
      const state = new MemoryWorkflowStateStore();
      const channel = build(state);
      await channel.emit(voiceEvent());
      const text = await wordsOf(state);
      expect(reads).toBe(1);
      expect(hookCalls).toBe(1);
      const readingOf = await readEmployeeReadings(state, authorTextKey(THREAD, 'u-100'));
      expect(readingOf(text.split('\n')[0] ?? '')?.budget).toBe(80);
    } finally {
      setIncomingReader(undefined);
    }
  });
});
