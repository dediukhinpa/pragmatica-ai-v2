import { afterEach, describe, expect, test } from 'bun:test';
import { MemoryIntakeStore, MemoryWorkflowStateStore } from '@business-ai/adapters';
import type { AgentRuntime, Clock } from '@business-ai/core';
import {
  SITE_FILES_ASK_TTL_MS,
  SITE_FILES_MORE,
  SITE_FILES_QUESTION,
  configureSiteFilesFirst,
  decideSiteTurn,
} from '../../src/site-files-first';
import { RecordingChannel, buildPump, messageEvent, recordingRuntime } from './chat-support';

/** Файлы без задания в боте сайта (.70): вопрос кодом, один запуск на текст со всеми файлами. */

const SITE = 'site-export';
const OTHER = 'order-calc';
const THREAD = 'thread-1';
const T0 = new Date('2026-12-17T08:00:00Z');
const MINUTE_MS = 60_000;

let now = T0;
const clock: Clock = { now: () => now };
let openTask = false;
let files: string[] = [];
/** Файлы реестра по порядку прихода: имя служит и ключом. */
const registry = (): { key: string; name: string }[] =>
  files.map((name) => ({ key: name, name }));

function setup(): void {
  now = T0;
  openTask = false;
  files = [];
  configureSiteFilesFirst({
    agentId: SITE,
    state: new MemoryWorkflowStateStore(),
    clock,
    recentFiles: registry,
    hasOpenTask: async () => openTask,
  });
}

/** Рантайм-заглушка с историей: последняя реплика агента задаётся тестом. */
function runtimeWithLast(text: string | null): AgentRuntime {
  return {
    ...recordingRuntime().runtime,
    async getThread() {
      return text === null
        ? null
        : {
            threadId: THREAD,
            agentId: SITE,
            status: 'completed',
            messages: [{ role: 'agent', text }],
          };
    },
  };
}

/**
 * Запрос хода, который насос собирает из файлов (подпись, если есть, идёт с ними одним ходом).
 * Три события склеиваются без ожидания окна, поэтому файл без подписи подаём тремя файлами.
 */
async function pumpFileInput(name: string, caption?: string): Promise<string> {
  const channel = new RecordingChannel();
  const { runtime, inputs } = recordingRuntime();
  buildPump({ channel, runtime, agent: SITE, intake: new MemoryIntakeStore() });
  const file = (title: string) => ({
    kind: 'file' as const,
    threadId: THREAD,
    userId: 'u-100',
    file: { name: title, mimeType: 'text/plain', content: new TextEncoder().encode(title) },
  });
  if (caption === undefined) {
    for (const title of [name, `2-${name}`, `3-${name}`]) await channel.emit(file(title));
  } else {
    await channel.emit(file(name));
    await channel.emit(messageEvent(caption, { threadId: THREAD }));
  }
  const attempts = 300;
  for (let attempt = 0; attempt < attempts && inputs.length === 0; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  const last = inputs[inputs.length - 1];
  if (last === undefined) throw new Error('насос не запустил ход');
  return last.input;
}

const decide = (input: string, runtime = runtimeWithLast(null), agent = SITE) =>
  decideSiteTurn(runtime, agent, THREAD, input, undefined);

afterEach(() => configureSiteFilesFirst(undefined));

describe('файлы без задания в боте сайта', () => {
  test('служебная строка насоса распознаётся как «только файл»', async () => {
    setup();
    // Упадёт, если насос сменит формулировку строки о файле.
    const input = await pumpFileInput('прайс.txt');
    expect(await decide(input)).toEqual({ kind: 'answer', text: SITE_FILES_QUESTION });
  });

  test('три файла, затем текст: один вопрос и запуск, старые файлы не берутся', async () => {
    setup();
    // Прошлая задача: старый файл уже отдан ходу.
    files = ['старый.txt'];
    await decide('Сделай прошлую выгрузку');
    const file = await pumpFileInput('а.txt');
    files = ['старый.txt', 'а.txt'];
    expect(await decide(file)).toEqual({ kind: 'answer', text: SITE_FILES_QUESTION });
    files = ['старый.txt', 'а.txt', 'б.txt'];
    expect(await decide(file)).toEqual({ kind: 'answer', text: SITE_FILES_MORE });
    files = ['старый.txt', 'а.txt', 'б.txt', 'в.txt'];
    expect(await decide(file)).toEqual({ kind: 'answer', text: SITE_FILES_MORE });
    const turn = await decide('Сделай выгрузку');
    expect(turn.kind).toBe('pass');
    if (turn.kind === 'pass') {
      expect(turn.input).toContain('Сделай выгрузку');
      expect(turn.input).toContain('«а.txt», «б.txt», «в.txt»');
      expect(turn.input).not.toContain('старый');
    }
    // Состояние снято: следующий текст идёт без дополнений.
    expect(await decide('ещё')).toEqual({ kind: 'pass', input: 'ещё' });
  });

  test('файл в ответ на вопрос бота идёт в модель как раньше', async () => {
    setup();
    const file = await pumpFileInput('а.txt');
    const result = await decide(file, runtimeWithLast('Пришлите файл с товарами?'));
    expect(result).toEqual({ kind: 'pass', input: file });
  });

  test('файл вместе с текстом в одном сообщении идёт как раньше', async () => {
    setup();
    const input = await pumpFileInput('а.txt', 'Сделай выгрузку');
    expect(input).toContain('Сделай выгрузку');
    expect(await decide(input)).toEqual({ kind: 'pass', input });
  });

  test('файлы при открытой задаче идут в модель', async () => {
    setup();
    openTask = true;
    const file = await pumpFileInput('а.txt');
    expect(await decide(file)).toEqual({ kind: 'pass', input: file });
  });

  test('после завершённой задачи файлы получают вопрос', async () => {
    setup();
    openTask = false;
    const file = await pumpFileInput('а.txt');
    expect(await decide(file)).toEqual({ kind: 'answer', text: SITE_FILES_QUESTION });
  });

  test('вопрос просрочен: новый файл снова получает вопрос', async () => {
    setup();
    const file = await pumpFileInput('а.txt');
    await decide(file);
    now = new Date(T0.getTime() + SITE_FILES_ASK_TTL_MS + MINUTE_MS);
    expect(await decide(file)).toEqual({ kind: 'answer', text: SITE_FILES_QUESTION });
  });

  test('другие боты и выключенный перехват не затронуты', async () => {
    setup();
    const file = await pumpFileInput('а.txt');
    expect(await decide(file, runtimeWithLast(null), OTHER)).toEqual({ kind: 'pass', input: file });
    configureSiteFilesFirst(undefined);
    expect(await decide(file)).toEqual({ kind: 'pass', input: file });
  });
});
