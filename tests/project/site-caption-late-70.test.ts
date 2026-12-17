import { afterEach, describe, expect, test } from 'bun:test';
import { MemoryIntakeStore, MemoryWorkflowStateStore } from '@business-ai/adapters';
import type { AgentRuntime, ChatEvent, Clock } from '@business-ai/core';
import {
  SITE_FILES_ACK,
  SITE_FILES_QUESTION,
  configureSiteFilesFirst,
  decideSiteTurn,
  observeSiteIncoming,
} from '../../src/site-files-first';
import { RecordingChannel, buildPump, messageEvent, recordingRuntime } from './chat-support';

/**
 * Подпись того же сообщения (.70): платформенный насос склеивает не больше трёх событий в ход,
 * поэтому «файлы + подпись» от адаптера портала (файловые события подряд, затем текст) идёт
 * ходом из одних файлов, а подпись - следующим. Вопрос «что с ними сделать?» там лишний.
 * Насос и заглушка модели настоящие, перехват включён как в сборке агентов.
 */

const SITE = 'site-export';
const THREAD = 'thread-1';
const OTHER_USER = 'u-200';
const CAPTION = 'Заполни шаблон данными из прайса';
const WAIT_MS = 300;
const SETTLE_MS = 600;
const clock: Clock = { now: () => new Date('2026-12-17T08:00:00Z') };

let files: string[] = [];

function configure(): void {
  files = [];
  configureSiteFilesFirst({
    agentId: SITE,
    state: new MemoryWorkflowStateStore(),
    clock,
    recentFiles: () => files.map((name) => ({ key: name, name })),
    hasOpenTask: async () => false,
    sendSignature: async () => '',
    captionWaitMs: WAIT_MS,
  });
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Рантайм, как в сборке: решение по файлам кодом, остальное - заглушке модели. */
function siteRuntime(): { runtime: AgentRuntime; modelInputs: string[] } {
  const { runtime: inner, inputs } = recordingRuntime();
  const runtime: AgentRuntime = {
    ...inner,
    run: async (spec, threadId, input, options) => {
      const decision = await decideSiteTurn(inner, spec.id, threadId, input, options);
      if (decision.kind === 'answer') {
        return { threadId, status: 'completed', output: decision.text };
      }
      return inner.run(spec, threadId, decision.input, options);
    },
  };
  return {
    runtime,
    get modelInputs() {
      return inputs.map((entry) => entry.input);
    },
  };
}

function fileEvent(name: string, userId = 'u-100'): ChatEvent {
  files.push(name);
  return {
    kind: 'file',
    threadId: THREAD,
    userId,
    file: { name, mimeType: 'text/plain', content: new TextEncoder().encode(name) },
  };
}

/** Подача адаптера портала: файловые события подряд, затем текст; пауза до текста - `gapMs`. */
async function deliver(count: number, caption: string | undefined, gapMs = 0) {
  configure();
  const channel = new RecordingChannel();
  observeSiteIncoming(channel);
  const site = siteRuntime();
  buildPump({ channel, runtime: site.runtime, agent: SITE, intake: new MemoryIntakeStore() });
  const names = Array.from({ length: count }, (_, index) => `прайс-${index + 1}.txt`);
  for (const name of names) await channel.emit(fileEvent(name));
  if (caption !== undefined) {
    if (gapMs > 0) await sleep(gapMs);
    await channel.emit(messageEvent(caption, { threadId: THREAD }));
  }
  await sleep(SETTLE_MS + gapMs);
  const questions = channel.texts.filter((entry) => entry.text === SITE_FILES_QUESTION).length;
  return { channel, site, names, questions };
}

afterEach(() => configureSiteFilesFirst(undefined));

describe('подпись того же сообщения не получает лишнего вопроса', () => {
  for (const count of [1, 2, 3, 5]) {
    test(`${count} файл(ов) и подпись: вопросов нет, задание со всеми файлами`, async () => {
      const { site, names, questions } = await deliver(count, CAPTION);
      expect(questions).toBe(0);
      const taskRuns = site.modelInputs.filter((input) => input.includes(CAPTION));
      expect(taskRuns).toHaveLength(1);
      // Файлы не теряются: в запросе хода по подписи названы все, в том числе из прежнего хода.
      for (const name of names) expect(taskRuns[0]).toContain(name);
    });
  }

  test('3 файла без подписи: ровно один вопрос, модель не запущена', async () => {
    const { channel, site, questions } = await deliver(3, undefined);
    expect(questions).toBe(1);
    expect(channel.texts.filter((entry) => entry.text === SITE_FILES_ACK)).toHaveLength(0);
    expect(site.modelInputs).toHaveLength(0);
  });

  test('подпись позже ожидания: вопрос допустим, затем задание со всеми файлами', async () => {
    const { site, names, questions } = await deliver(3, CAPTION, WAIT_MS * 2);
    expect(questions).toBe(1);
    const taskRuns = site.modelInputs.filter((input) => input.includes(CAPTION));
    expect(taskRuns).toHaveLength(1);
    for (const name of names) expect(taskRuns[0]).toContain(name);
  });

  test('чужой текст в том же треде вопрос не отменяет', async () => {
    configure();
    const channel = new RecordingChannel();
    observeSiteIncoming(channel);
    const site = siteRuntime();
    buildPump({ channel, runtime: site.runtime, agent: SITE, intake: new MemoryIntakeStore() });
    for (const name of ['а.txt', 'б.txt', 'в.txt']) await channel.emit(fileEvent(name));
    await channel.emit(messageEvent('Другой вопрос', { threadId: THREAD, userId: OTHER_USER }));
    await sleep(SETTLE_MS);
    const questions = channel.texts.filter((entry) => entry.text === SITE_FILES_QUESTION);
    expect(questions).toHaveLength(1);
  });
});
