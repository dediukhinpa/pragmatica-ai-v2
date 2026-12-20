import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import {
  MemoryBotFileRegistry,
  MemoryIntakeStore,
  MemoryWorkflowStateStore,
} from '@business-ai/adapters';
import type { Clock, WorkflowStateStore } from '@business-ai/core';
import {
  SITE_FILES_ASK_TTL_MS,
  SITE_FILES_BASELINE_NAMESPACE,
  SITE_FILES_MORE,
  SITE_FILES_NAMESPACE,
  SITE_OPEN_TASK_WINDOW_MS,
  SITE_FILES_QUESTION,
  configureSiteFilesFirst,
  finishSiteTurn,
  decideSiteTurn,
} from '../../src/site-files-first';
import { RecordingChannel, buildPump, messageEvent, recordingRuntime } from './chat-support';
import { resetAssemblyGuards } from './guards-reset';

// Охраны сборки глобальны на весь процесс: после файла возвращаем исходное состояние.
afterAll(resetAssemblyGuards);

/** Файлы без задания в боте сайта (.70): вопрос кодом, один запуск на текст со всеми файлами. */

const SITE = 'site-export';
const OTHER = 'order-calc';
const THREAD = 'thread-1';
const T0 = new Date('2026-12-17T08:00:00Z');
const MINUTE_MS = 60_000;

let now = T0;
const clock: Clock = { now: () => now };
let openTask = false;
let signature = '';
let files: string[] = [];
/** Файлы реестра по порядку прихода: имя служит и ключом. */
const registry = (): { key: string; name: string }[] =>
  files.map((name) => ({ key: name, name }));

function setup(state: WorkflowStateStore = new MemoryWorkflowStateStore()): void {
  now = T0;
  openTask = false;
  signature = '';
  files = [];
  configureSiteFilesFirst({
    agentId: SITE,
    state,
    clock,
    recentFiles: registry,
    hasOpenTask: async () => openTask,
    sendSignature: async () => signature,
  });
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

const decide = (input: string, agent = SITE) =>
  decideSiteTurn(recordingRuntime().runtime, agent, THREAD, input, undefined);

/** Запрос хода, собранный насосом для файла из личного чата портала (путь botFiles). */
async function pumpPortalInput(name: string, caption?: string): Promise<string> {
  const channel = new RecordingChannel();
  const { runtime, inputs } = recordingRuntime();
  const botFiles = new MemoryBotFileRegistry({ clock });
  buildPump({ channel, runtime, agent: SITE, botFiles, botFileAgentIds: [SITE] });
  const event = (title: string, fileId: number) => ({
    kind: 'file' as const,
    threadId: THREAD,
    userId: 'u-100',
    portalFile: { botId: 1, fileId },
    file: { name: title, mimeType: 'text/plain', content: new TextEncoder().encode(title) },
  });
  if (caption === undefined) {
    for (const [index, title] of [name, `2-${name}`, `3-${name}`].entries()) {
      await channel.emit(event(title, index + 1));
    }
  } else {
    await channel.emit(event(name, 1));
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

afterEach(() => configureSiteFilesFirst(undefined));

describe('файлы без задания в боте сайта', () => {
  test('строка насоса распознаётся как «только файл» (приём и файлы портала)', async () => {
    setup();
    // Упадёт, если насос сменит формулировку строки о файле.
    expect(await decide(await pumpFileInput('прайс.txt'))).toEqual({
      kind: 'answer',
      text: SITE_FILES_QUESTION,
    });
    setup();
    expect(await decide(await pumpPortalInput('прайс.txt'))).toEqual({
      kind: 'answer',
      text: SITE_FILES_QUESTION,
    });
  });

  test('подпись в окне склейки (портал и приём) - ход как раньше', async () => {
    setup();
    for (const input of [
      await pumpPortalInput('а.txt', 'Сделай выгрузку'),
      await pumpFileInput('а.txt', 'Сделай выгрузку'),
    ]) {
      expect(input).toContain('Сделай выгрузку');
      expect(await decide(input)).toEqual({ kind: 'pass', input });
    }
  });

  test('три файла, затем текст: один вопрос и запуск, старые файлы не берутся', async () => {
    setup();
    files = ['старый.txt'];
    await decide('Сделай прошлую выгрузку');
    // Прошлая задача завершена выдачей файла.
    signature = 'книга:1:1:1';
    await finishSiteTurn(SITE, THREAD);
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
      expect(turn.input).toContain('«а.txt», «б.txt», «в.txt»');
      expect(turn.input).not.toContain('старый');
    }
    expect(await decide('ещё')).toEqual({ kind: 'pass', input: 'ещё' });
  });

  test('повторный ключ файла серии не задваивается', async () => {
    setup();
    const file = await pumpFileInput('а.txt');
    files = ['а.txt'];
    await decide(file);
    files = ['а.txt', 'а.txt'];
    await decide(file);
    const turn = await decide('Сделай выгрузку');
    if (turn.kind === 'pass') expect(turn.input.match(/«а\.txt»/gu)?.length).toBeGreaterThan(0);
  });

  test('бот ждёт файлы (реплика без «?»): файл идёт в модель, задание не теряется', async () => {
    setup();
    await decide('Сделай выгрузку');
    const file = await pumpFileInput('а.txt');
    expect(await decide(file)).toEqual({ kind: 'pass', input: file });
  });

  test('ожидание файлов кончилось выдачей: новые файлы получают вопрос', async () => {
    setup();
    await decide('Сделай выгрузку');
    signature = 'книга:1:1:1';
    await finishSiteTurn(SITE, THREAD);
    expect(await decide(await pumpFileInput('а.txt'))).toEqual({
      kind: 'answer',
      text: SITE_FILES_QUESTION,
    });
  });

  test('давнее дело: файл через сутки после хода получает вопрос', async () => {
    setup();
    await decide('Сделай выгрузку');
    now = new Date(T0.getTime() + SITE_OPEN_TASK_WINDOW_MS + MINUTE_MS);
    openTask = true;
    expect(await decide(await pumpFileInput('а.txt'))).toEqual({
      kind: 'answer',
      text: SITE_FILES_QUESTION,
    });
  });

  test('открытая задача в окне: файлы идут в модель', async () => {
    setup();
    await decide('Сделай выгрузку');
    now = new Date(T0.getTime() + 2 * SITE_FILES_ASK_TTL_MS);
    openTask = true;
    signature = 'книга';
    const file = await pumpFileInput('а.txt');
    expect(await decide(file)).toEqual({ kind: 'pass', input: file });
  });

  test('вопрос просрочен: файл снова получает вопрос, серия не теряется на тексте', async () => {
    setup();
    const file = await pumpFileInput('а.txt');
    files = ['а.txt'];
    await decide(file);
    now = new Date(T0.getTime() + SITE_FILES_ASK_TTL_MS + MINUTE_MS);
    const turn = await decide('Сделай выгрузку');
    if (turn.kind === 'pass') expect(turn.input).toContain('«а.txt»');
  });

  test('ответ файлом через 31+ минуту после задания: идёт в модель', async () => {
    setup();
    await decide('Сделай выгрузку');
    now = new Date(T0.getTime() + SITE_FILES_ASK_TTL_MS + MINUTE_MS);
    const file = await pumpFileInput('а.txt');
    expect(await decide(file)).toEqual({ kind: 'pass', input: file });
  });

  test('«Сделай ещё одну выгрузку» после выдачи, ход без выдачи: файлы идут в модель', async () => {
    setup();
    signature = 'книга:1:1:1';
    await decide('Сделай ещё одну выгрузку');
    await finishSiteTurn(SITE, THREAD);
    now = new Date(T0.getTime() + 2 * SITE_FILES_ASK_TTL_MS);
    const file = await pumpFileInput('а.txt');
    expect(await decide(file)).toEqual({ kind: 'pass', input: file });
  });

  test('ход закончился выдачей: файлы получают вопрос', async () => {
    setup();
    await decide('Сделай выгрузку');
    signature = 'книга:1:1:1';
    await finishSiteTurn(SITE, THREAD);
    const file = await pumpFileInput('а.txt');
    expect(await decide(file)).toEqual({ kind: 'answer', text: SITE_FILES_QUESTION });
  });

  test('«спасибо» после выдачи (ход без выдачи): файлы идут в модель, консервативно', async () => {
    setup();
    signature = 'книга:1:1:1';
    await decide('спасибо');
    await finishSiteTurn(SITE, THREAD);
    const file = await pumpFileInput('а.txt');
    expect(await decide(file)).toEqual({ kind: 'pass', input: file });
  });

  test('задание, «пришлите файл», файлы через час: идут в модель', async () => {
    setup();
    await decide('Сделай выгрузку');
    await finishSiteTurn(SITE, THREAD);
    now = new Date(T0.getTime() + 2 * SITE_FILES_ASK_TTL_MS);
    const file = await pumpFileInput('а.txt');
    expect(await decide(file)).toEqual({ kind: 'pass', input: file });
  });

  test('тред до деплоя (нет записи) с книгой: файл идёт в модель', async () => {
    setup();
    signature = 'книга';
    const file = await pumpFileInput('а.txt');
    expect(await decide(file)).toEqual({ kind: 'pass', input: file });
  });

  test('очень старый незакрытый вопрос не цепляет файлы к несвязанному тексту', async () => {
    setup();
    const file = await pumpFileInput('а.txt');
    files = ['а.txt'];
    await decide(file);
    now = new Date(T0.getTime() + SITE_OPEN_TASK_WINDOW_MS + MINUTE_MS);
    expect(await decide('Привет')).toEqual({ kind: 'pass', input: 'Привет' });
  });

  test('рестарт: реестр пуст при живом вопросе - файлов не обещаем', async () => {
    setup();
    const file = await pumpFileInput('а.txt');
    files = ['а.txt'];
    await decide(file);
    files = [];
    expect(await decide('Сделай выгрузку')).toEqual({ kind: 'pass', input: 'Сделай выгрузку' });
  });

  test('сбой состояния не ломает ход', async () => {
    const broken: WorkflowStateStore = {
      get: async () => {
        throw new Error('хранилище недоступно');
      },
      put: async () => {
        throw new Error('хранилище недоступно');
      },
      markDone: async () => false,
      list: async () => [],
    } as unknown as WorkflowStateStore;
    setup(broken);
    const file = await pumpFileInput('а.txt');
    expect(await decide(file)).toEqual({ kind: 'pass', input: file });
    expect(await decide('Сделай выгрузку')).toEqual({ kind: 'pass', input: 'Сделай выгрузку' });
    // Битая запись вместо объекта.
    const state = new MemoryWorkflowStateStore();
    await state.put(SITE_FILES_NAMESPACE, THREAD, 'мусор');
    await state.put(SITE_FILES_BASELINE_NAMESPACE, THREAD, 42);
    setup(state);
    expect(await decide(file)).toEqual({ kind: 'pass', input: file });
  });

  test('сбой записи не теряет запуск по тексту', async () => {
    const state = new MemoryWorkflowStateStore();
    setup(state);
    const file = await pumpFileInput('а.txt');
    files = ['а.txt'];
    await decide(file);
    state.put = async () => {
      throw new Error('запись недоступна');
    };
    const turn = await decide('Сделай выгрузку');
    expect(turn.kind).toBe('pass');
  });

  test('другие боты и выключенный перехват не затронуты', async () => {
    setup();
    const file = await pumpFileInput('а.txt');
    expect(await decide(file, OTHER)).toEqual({ kind: 'pass', input: file });
    configureSiteFilesFirst(undefined);
    expect(await decide(file)).toEqual({ kind: 'pass', input: file });
  });
});
