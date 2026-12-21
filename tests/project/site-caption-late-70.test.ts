import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { MemoryIntakeStore, MemoryWorkflowStateStore } from '@business-ai/adapters';
import type { AgentRuntime, ChatEvent, Clock } from '@business-ai/core';
import {
  SITE_FILES_ACK,
  SITE_FILES_QUESTION,
  configureSiteFilesFirst,
  decideSiteTurn,
  finishSiteTurn,
  observeSiteIncoming,
  resetSiteIncoming,
} from '../../src/site-files-first';
import { RecordingChannel, buildPump, messageEvent, recordingRuntime } from './chat-support';
import { resetAssemblyGuards } from './guards-reset';

// Охраны сборки глобальны на весь процесс: после файла возвращаем исходное состояние.
afterAll(resetAssemblyGuards);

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
const WAIT_MS = 400;
/** Запас на отсутствие события: не меньше пятикратного ожидания. */
const SETTLE_MS = WAIT_MS * 5;
const MERGE_MAX_EVENTS = 3;
const LONG_WAIT_MS = 1_000;
const WAIT_SLACK_MS = 100;
const CHECK_STEP_MS = 20;
const SERIES_STEP_DIVISOR = 4;
const TEST_TIMEOUT_MS = 30_000;
const CEILING_FACTOR = 3;
const CEILING_SLACK_MS = 500;
const clock: Clock = { now: () => new Date('2026-12-17T08:00:00Z') };

let files: string[] = [];
let signature = '';

function configure(waitMs = WAIT_MS, ceilingMs?: number): void {
  resetSiteIncoming();
  signature = '';
  files = [];
  configureSiteFilesFirst({
    agentId: SITE,
    state: new MemoryWorkflowStateStore(),
    clock,
    recentFiles: () => files.map((name) => ({ key: name, name })),
    hasOpenTask: async () => false,
    sendSignature: async () => signature,
    captionWaitMs: waitMs,
    ...(ceilingMs === undefined ? {} : { captionCeilingMs: ceilingMs }),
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
      const { channel, site, names, questions } = await deliver(count, CAPTION);
      expect(questions).toBe(0);
      // 1-2 файла склеены с подписью в один ход (подтверждения нет); с 3-го ход из одних файлов.
      const acks = channel.texts.filter((entry) => entry.text === SITE_FILES_ACK).length;
      expect(acks).toBe(count >= MERGE_MAX_EVENTS ? 1 : 0);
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

  test('текст раньше файлов: файлы идут в ход модели, без вопроса', async () => {
    configure();
    const channel = new RecordingChannel();
    observeSiteIncoming(channel);
    const site = siteRuntime();
    buildPump({ channel, runtime: site.runtime, agent: SITE, intake: new MemoryIntakeStore() });
    await channel.emit(messageEvent('Старый текст', { threadId: THREAD }));
    for (const name of ['а.txt', 'б.txt', 'в.txt']) await channel.emit(fileEvent(name));
    await sleep(SETTLE_MS);
    const questions = channel.texts.filter((entry) => entry.text === SITE_FILES_QUESTION);
    expect(questions).toHaveLength(0);
    // Файлы дошли до модели ходом без текста: они не потеряны.
    expect(site.modelInputs.some((input) => input.includes('а.txt'))).toBe(true);
  });

  /** Ответ кодом на файлы: подтверждение или вопрос (точные константы, не префикс). */
  const answeredByCode = (channel: RecordingChannel): boolean =>
    channel.texts.some(
      (entry) => entry.text === SITE_FILES_ACK || entry.text === SITE_FILES_QUESTION,
    );

  test('ожидание только перед вопросом: с подписью без задержки, без - после срока', async () => {
    const waitedUntil = async (caption: boolean): Promise<number> => {
      configure(LONG_WAIT_MS);
      const channel = new RecordingChannel();
      observeSiteIncoming(channel);
      const site = siteRuntime();
      buildPump({ channel, runtime: site.runtime, agent: SITE, intake: new MemoryIntakeStore() });
      const started = Date.now();
      for (const name of ['а.txt', 'б.txt', 'в.txt']) await channel.emit(fileEvent(name));
      if (caption) await channel.emit(messageEvent(CAPTION, { threadId: THREAD }));
      while (!answeredByCode(channel)) await sleep(CHECK_STEP_MS);
      return Date.now() - started;
    };
    expect(await waitedUntil(true)).toBeLessThan(LONG_WAIT_MS / 2);
    expect(await waitedUntil(false)).toBeGreaterThanOrEqual(LONG_WAIT_MS - WAIT_SLACK_MS);
  });

  // Файлы портала идут с шагом около секунды при ожидании 2 с; в тесте шаг в четыре раза меньше
  // ожидания, чтобы на загруженной машине запас не исчезал.
  const stepMs = WAIT_MS / SERIES_STEP_DIVISOR;
  const ceilingMs = WAIT_MS * CEILING_FACTOR;

  async function slowSeries(count: number, caption: boolean) {
    configure(WAIT_MS, ceilingMs);
    const channel = new RecordingChannel();
    observeSiteIncoming(channel);
    const site = siteRuntime();
    buildPump({ channel, runtime: site.runtime, agent: SITE, intake: new MemoryIntakeStore() });
    for (let index = 0; index < count; index += 1) {
      await channel.emit(fileEvent(`слайс-${index + 1}.txt`));
      if (index < count - 1) await sleep(stepMs);
    }
    if (caption) await channel.emit(messageEvent(CAPTION, { threadId: THREAD }));
    await sleep(ceilingMs + SETTLE_MS);
    return {
      questions: channel.texts.filter((entry) => entry.text === SITE_FILES_QUESTION).length,
      taskRuns: site.modelInputs.filter((input) => input.includes(CAPTION)),
    };
  }

  test('5 файлов с шагом портала и подпись: вопроса нет, задание со всеми файлами', async () => {
    const result = await slowSeries(5, true);
    expect(result.questions).toBe(0);
    expect(result.taskRuns).toHaveLength(1);
    for (let index = 1; index <= 5; index += 1) {
      expect(result.taskRuns[0]).toContain(`слайс-${index}.txt`);
    }
  });

  test('5 файлов с шагом портала без подписи: ровно один вопрос', async () => {
    const result = await slowSeries(5, false);
    expect(result.questions).toBe(1);
  });

  test('файлы идут дольше потолка: вопрос не позже потолка с запасом', async () => {
    configure(WAIT_MS, ceilingMs);
    const channel = new RecordingChannel();
    observeSiteIncoming(channel);
    const site = siteRuntime();
    buildPump({ channel, runtime: site.runtime, agent: SITE, intake: new MemoryIntakeStore() });
    const started = Date.now();
    let questionAt = 0;
    // Серия тянется втрое дольше потолка; шаг меньше ожидания, поэтому без потолка вопроса нет.
    const total = Math.ceil((ceilingMs * 3) / stepMs);
    for (let index = 0; index < total; index += 1) {
      await channel.emit(fileEvent(`длинная-${index + 1}.txt`));
      if (questionAt === 0 && channel.texts.some((e) => e.text === SITE_FILES_QUESTION)) {
        questionAt = Date.now() - started;
      }
      await sleep(stepMs);
    }
    await sleep(SETTLE_MS);
    const first = channel.texts.findIndex((entry) => entry.text === SITE_FILES_QUESTION);
    expect(first).toBeGreaterThanOrEqual(0);
    expect(questionAt).toBeGreaterThan(0);
    expect(questionAt).toBeLessThanOrEqual(ceilingMs + CEILING_SLACK_MS);
    expect(site.modelInputs).toHaveLength(0);
  }, TEST_TIMEOUT_MS);

  test('два сотрудника в одном треде: файл второго не вешает ожидание, итог - вопрос', async () => {
    // Известное ограничение: подпись ждётся от автора ПОСЛЕДНЕГО файла треда, поэтому при
    // файлах двоих ожидание первого заканчивается вопросом по сроку, без зависания.
    configure(WAIT_MS, ceilingMs);
    const channel = new RecordingChannel();
    observeSiteIncoming(channel);
    const site = siteRuntime();
    buildPump({ channel, runtime: site.runtime, agent: SITE, intake: new MemoryIntakeStore() });
    for (const name of ['а.txt', 'б.txt', 'в.txt']) await channel.emit(fileEvent(name));
    await channel.emit(fileEvent('чужой.txt', OTHER_USER));
    await sleep(ceilingMs + SETTLE_MS);
    const questions = channel.texts.filter((entry) => entry.text === SITE_FILES_QUESTION);
    expect(questions.length).toBeGreaterThanOrEqual(1);
    expect(site.modelInputs).toHaveLength(0);
  });

  test('повторные файлы после выполненного задания: снова ровно один вопрос', async () => {
    configure();
    const channel = new RecordingChannel();
    observeSiteIncoming(channel);
    const site = siteRuntime();
    buildPump({ channel, runtime: site.runtime, agent: SITE, intake: new MemoryIntakeStore() });
    for (const name of ['а.txt', 'б.txt', 'в.txt']) await channel.emit(fileEvent(name));
    await channel.emit(messageEvent(CAPTION, { threadId: THREAD }));
    await sleep(SETTLE_MS);
    // Модель отправила книгу: дело закрыто, следующие файлы без текста получают вопрос.
    signature = 'sent';
    await finishSiteTurn(SITE, THREAD);
    for (const name of ['г.txt', 'д.txt', 'е.txt']) await channel.emit(fileEvent(name));
    await sleep(SETTLE_MS);
    const questions = channel.texts.filter((entry) => entry.text === SITE_FILES_QUESTION);
    expect(questions).toHaveLength(1);
  });
});
