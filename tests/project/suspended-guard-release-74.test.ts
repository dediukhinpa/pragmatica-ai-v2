import { beforeAll, describe, expect, test } from 'bun:test';
import { z } from 'zod';
import { MemoryThreadStore } from '@business-ai/adapters';
import {
  DomainError,
  ToolSuspension,
  defineTool,
  type AgentDeclaration,
  type AnyToolDefinition,
} from '@business-ai/core';
import { callTool, say, scriptedRuntime } from '@business-ai/testing';
import { RepeatCallGuard, repeatQuestionText } from '../../src/assembly/repeat-call-guard';
import {
  SUSPENSION_RELEASED_EVENT,
  configureSuspendedRelease,
} from '../../src/assembly/suspended-thread-release';
import { MODEL_ALIAS } from '../agents/support';

/**
 * patch-74: тред, приостановленный защитой от повторов, не возобновляет старый сбойный вызов:
 * новое сообщение с новым файлом идёт новым ходом. Настоящие вопросы возобновляются как раньше.
 */

const THREAD = 'site/u-74';
const READ_TOOL = 'readFilePaged';
const ASK_TOOL = 'askSuppliers';
const BAD_NAME = 'прайс_ПОРЧЕНО.xlsx';
const NEW_FILE = 'price-sample.xlsx';
const FILE_ANSWER = 'Прайс получен';
const QUESTION_ANSWER = 'Беру поставщиков из вашего ответа';
/** Вызовов с искажённым именем до остановки защитой: 3 ошибки и 4-й заканчивает код. */
const LOOP_CALLS = 4;

interface Deps {
  files: string[];
}

const readFile = defineTool<{ name: string }, { files: string[] }, Deps>({
  name: READ_TOOL,
  description: 'Прочитать вложения',
  inputSchema: z.object({ name: z.string() }),
  outputSchema: z.object({ files: z.array(z.string()) }),
  async execute(input, deps) {
    if (!deps.files.includes(input.name)) {
      throw new DomainError('not_found', `Файл «${input.name}» не найден в чате.`);
    }
    return { files: deps.files };
  },
});
const askSuppliers = defineTool<{ q: string }, { ok: boolean }, Deps>({
  name: ASK_TOOL,
  description: 'Спросить, каких поставщиков брать',
  inputSchema: z.object({ q: z.string() }),
  outputSchema: z.object({ ok: z.boolean() }),
  async execute() {
    throw new ToolSuspension('Каких поставщиков взять: первого или второго?');
  },
});

const guarded = (): AgentDeclaration =>
  new RepeatCallGuard().wrapDeclaration({
    id: 'agent-74',
    prompt: 'Тест',
    tools: [readFile, askSuppliers] as unknown as AnyToolDefinition[],
    validators: [],
    model: MODEL_ALIAS,
  });

const events: string[] = [];
beforeAll(() => configureSuspendedRelease({ log: (event) => events.push(event) }));

/** Ход, который упирается в защиту: тред приостановлен вопросом защиты. */
async function suspendedByGuard(threads: MemoryThreadStore, deps: Deps) {
  const steps = Array.from({ length: LOOP_CALLS }, (_, index) =>
    callTool(`c${index}`, READ_TOOL, { name: BAD_NAME }),
  );
  const first = scriptedRuntime(guarded(), deps, steps, { runtime: { threads } });
  const result = await first.runtime.run(first.spec, THREAD, 'Посмотри файл');
  expect(result.status).toBe('suspended');
  return result;
}

describe('приостановка защитой от повторов', () => {
  test('новый файл новым сообщением: ход идёт с новыми вложениями', async () => {
    events.length = 0;
    const threads = new MemoryThreadStore();
    const deps: Deps = { files: [] };
    await suspendedByGuard(threads, deps);
    deps.files.push(NEW_FILE);
    const next = scriptedRuntime(
      guarded(),
      deps,
      [callTool('n1', READ_TOOL, { name: NEW_FILE }), say(FILE_ANSWER)],
      { runtime: { threads } },
    );
    const result = await next.runtime.resume(THREAD, 'Вот новый прайс, сравни цены');
    expect(result.status).toBe('completed');
    expect(result.output).toContain(FILE_ANSWER);
    expect(JSON.stringify(next.gateway.requests.at(-1))).toContain(NEW_FILE);
    expect((await threads.load(THREAD))?.suspension).toBeUndefined();
    expect(events).toContain(SUSPENSION_RELEASED_EVENT);
  });

  test('потоковый ход: то же самое', async () => {
    const threads = new MemoryThreadStore();
    const deps: Deps = { files: [] };
    await suspendedByGuard(threads, deps);
    deps.files.push(NEW_FILE);
    const next = scriptedRuntime(guarded(), deps, [say(FILE_ANSWER)], { runtime: { threads } });
    let text = '';
    for await (const event of next.runtime.streamResume(THREAD, 'Новый прайс')) {
      if (event.type === 'text_delta') text += event.text;
    }
    expect(text).toContain(FILE_ANSWER);
    expect((await threads.load(THREAD))?.suspension).toBeUndefined();
  });
});

describe('настоящий вопрос сотруднику', () => {
  test('ответ на вопрос возобновляет ход как раньше, приостановка не снимается силой', async () => {
    events.length = 0;
    const threads = new MemoryThreadStore();
    const deps: Deps = { files: [] };
    const first = scriptedRuntime(guarded(), deps, [callTool('q1', ASK_TOOL, { q: 'x' })], {
      runtime: { threads },
    });
    const asked = await first.runtime.run(first.spec, THREAD, 'Найди поставщиков');
    expect(asked.status).toBe('suspended');
    const next = scriptedRuntime(guarded(), deps, [say(QUESTION_ANSWER)], { runtime: { threads } });
    const result = await next.runtime.resume(THREAD, 'Второго');
    expect(result.output).toContain(QUESTION_ANSWER);
    expect(events).not.toContain(SUSPENSION_RELEASED_EVENT);
  });
});

describe('тексты отказа сотруднику', () => {
  test('без внутренних имён инструментов и без «..» на конце', () => {
    const text = repeatQuestionText(READ_TOOL, `Вызов readChatAttachmentsPaged: файл не найден..`);
    expect(text).not.toContain('readChatAttachmentsPaged');
    expect(text).not.toContain('..');
    expect(text).toContain('файл не найден');
    expect(repeatQuestionText(READ_TOOL, 'Нет файла.')).not.toContain('..');
    expect(repeatQuestionText(READ_TOOL, '').endsWith('..')).toBe(false);
  });
});
