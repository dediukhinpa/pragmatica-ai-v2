import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { z } from 'zod';
import { defineTool, type AgentDeclaration, type AnyToolDefinition } from '@business-ai/core';
import { MemoryWorkflowStateStore } from '@business-ai/adapters';
import { say, scriptedRuntime } from '@business-ai/testing';
import {
  DIRECT_TOOL_CALL_EVENT,
  TO_MODEL,
  configureDirectToolCall,
} from '../../src/assembly/direct-tool-call';
import {
  DIRECT_FORM_FAIL_TEXT,
  DIRECT_FORM_RESEND_CONFIRM,
  DIRECT_FORM_RULES,
  directFormPlan,
  formAnswer,
  parseFormArguments,
  withFormArgsMemory,
} from '../../src/assembly/direct-form-plan';
import {
  configureToolSummaryGuard,
  withToolCallNotes,
} from '../../src/assembly/tool-summary-guard';
import { noteFormIntent } from '../../src/supplier-form-intent';
import { MODEL_ALIAS } from '../agents/support';
import { resetAssemblyGuards } from './guards-reset';

// Охраны сборки глобальны на весь процесс: после файла возвращаем исходное состояние.
afterAll(resetAssemblyGuards);

/** patch-157 (.22): «анкета» / «отправь повторно» - выгрузку анкеты вызывает код. */

const THREAD = 'order/t-157-form';
const NOW = new Date('2026-12-10T04:25:00Z');
const clock = { now: (): Date => NOW };
/** Выдуманные ответы боя 04:25-04:26 (в истории треда). */
const FAKES = [
  'Я вам уже отправляла анкету по всей базе сегодня.',
  'Анкета по всей базе отправлена повторно: 1093 поставщика, 3 файла.',
];
const SENT_TEXT = 'Анкета поставщиков отправлена: 12 поставщиков, 1 файл.';

let calls: Array<Record<string, unknown>> = [];
let entries: Array<{ event: string; fields: Record<string, string | number> }> = [];
let store = new MemoryWorkflowStateStore();

const formTool = defineTool<
  Record<string, unknown>,
  { status: 'sent'; message: string; suppliers: number; files: number },
  unknown
>({
  name: 'issueSupplierUpdateForm',
  description: 'Анкета',
  sideEffect: true,
  endsTurn: true,
  endsTurnWhen: (output) => output.status === 'sent',
  // Как у настоящей выгрузки: ключ по треду и ходу, повтор в новом ходе отправляет снова.
  idempotencyPredecessor: async (_input, _deps, threadId, turn) => `${threadId}:${turn}`,
  inputSchema: z.object({ category: z.string().optional() }).passthrough(),
  outputSchema: z.object({
    status: z.literal('sent'),
    message: z.string(),
    suppliers: z.number(),
    files: z.number(),
  }),
  async execute(input) {
    calls.push(input);
    return { status: 'sent', message: SENT_TEXT, suppliers: 12, files: 1 };
  },
});

function declarationOf(id: string): AgentDeclaration {
  return withToolCallNotes(
    withFormArgsMemory(
      {
        id,
        prompt: `Тест 157 анкета ${id}`,
        tools: [formTool as unknown as AnyToolDefinition],
        validators: [],
        model: MODEL_ALIAS,
      },
      store,
      clock,
    ),
  );
}

function enable(): void {
  configureDirectToolCall({
    enabled: true,
    planFor: (spec, threadId) =>
      spec.id === 'order-calc' ? directFormPlan(store, threadId, NOW) : Promise.resolve(undefined),
    log: (event, fields = {}) => entries.push({ event, fields }),
  });
}

/** Реплика хода: признаки пишет хук входящих, затем ход. */
async function turn(scripted: ReturnType<typeof scriptedRuntime>, text: string): Promise<string> {
  await noteFormIntent(store, THREAD, text, NOW);
  return (await scripted.runtime.run(scripted.spec, THREAD, text)).output;
}

/** История с выдумками прошлых ходов (прямого вызова тогда не было). */
async function seedFakes(scripted: ReturnType<typeof scriptedRuntime>): Promise<void> {
  configureDirectToolCall({ enabled: false });
  configureToolSummaryGuard({ enabled: false });
  for (const fake of FAKES) expect(await turn(scripted, 'анкета')).toBe(fake);
  enable();
}

beforeEach(() => {
  calls = [];
  entries = [];
  store = new MemoryWorkflowStateStore();
  configureToolSummaryGuard({ enabled: false });
  enable();
});
afterAll(() => configureDirectToolCall({ enabled: false }));

describe('разбор просьбы об анкете', () => {
  test('send=true - условия по схеме инструмента; send=false - ход модели; мусор - null', () => {
    expect(parseFormArguments({ send: true })).toEqual({});
    expect(parseFormArguments({ send: true, category: 'текстиль' })).toEqual({
      category: 'текстиль',
    });
    expect(parseFormArguments({ send: false })).toBe(TO_MODEL);
    expect(parseFormArguments({ send: true, status: 'нет такого' })).toBeNull();
    expect(parseFormArguments({})).toBeNull();
  });

  test('итог после отказа инструмента - честный отказ, без «отправлено»', () => {
    expect(formAnswer({ status: 'sent', message: SENT_TEXT })).toBe(SENT_TEXT);
    expect(formAnswer({ error: 'access_denied' })).toBe(DIRECT_FORM_FAIL_TEXT);
  });

  test('без слова «анкета» и без недавней анкеты - плана нет', async () => {
    await noteFormIntent(store, THREAD, 'отправь повторно', NOW);
    expect(await directFormPlan(store, THREAD, NOW)).toBeUndefined();
  });
});

describe('ход отдаёт код', () => {
  test('история с выдумками + «анкета»: выгрузку вызвал код, модель - только send', async () => {
    const scripted = scriptedRuntime(declarationOf('order-calc'), {}, [
      ...FAKES.map(say),
      say('{"send":true}'),
    ]);
    await seedFakes(scripted);
    const before = scripted.gateway.requests.length;
    expect(await turn(scripted, 'анкета')).toContain(SENT_TEXT);
    expect(calls).toEqual([{}]);
    const requests = scripted.gateway.requests.slice(before);
    expect(requests).toHaveLength(1);
    expect(requests[0]?.tools).toBeUndefined();
    expect(requests[0]?.messages).toEqual([
      { role: 'system', content: DIRECT_FORM_RULES },
      { role: 'user', content: 'анкета' },
    ]);
  });

  test('«отправь повторно» - прежние условия; модель только подтверждает повтор', async () => {
    const scripted = scriptedRuntime(declarationOf('order-calc'), {}, [
      say('{"send":true,"category":"текстиль"}'),
      say('{"yes":true}'),
    ]);
    await turn(scripted, 'пришли анкету по текстилю');
    expect(calls).toEqual([{ category: 'текстиль' }]);
    const before = scripted.gateway.requests.length;
    expect(await turn(scripted, 'отправь повторно')).toContain(SENT_TEXT);
    expect(calls).toEqual([{ category: 'текстиль' }, { category: 'текстиль' }]);
    // patch-170: один запрос - подтверждение повтора; аргументы - прежние, не от модели.
    const confirm = scripted.gateway.requests.slice(before);
    expect(confirm.map((request) => request.messages[0]?.content)).toEqual([
      DIRECT_FORM_RESEND_CONFIRM,
    ]);
  });

  test('stream: модель ответила send=false - ход у модели, выгрузки нет', async () => {
    const answer = 'Заполните пустые поля и пришлите файл обратно в этот чат.';
    const scripted = scriptedRuntime(declarationOf('order-calc'), {}, [
      say('{"send":false}'),
      say(answer),
    ]);
    // Без вопроса и отрицания: кандидат на отправку, но модель отвечает send=false.
    await noteFormIntent(store, THREAD, 'анкета у меня, спасибо', NOW);
    const done: string[] = [];
    const said = 'анкета у меня, спасибо';
    for await (const event of scripted.runtime.stream(scripted.spec, THREAD, said)) {
      if (event.type === 'done') done.push(event.result.output);
    }
    expect(done).toEqual([answer]);
    expect(calls).toEqual([]);
    // Второй запрос - обычный ход модели с инструментами.
    expect(scripted.gateway.requests[1]?.tools?.length).toBe(1);
    expect(entries.map((entry) => entry.fields['outcome'])).toEqual([TO_MODEL]);
  });

  test('извлечение не разобрано - честный отказ, выгрузки нет', async () => {
    const scripted = scriptedRuntime(declarationOf('order-calc'), {}, [say('не знаю')]);
    expect(await turn(scripted, 'анкета')).toBe(DIRECT_FORM_FAIL_TEXT);
    expect(calls).toEqual([]);
    expect(entries).toEqual([
      {
        event: DIRECT_TOOL_CALL_EVENT,
        fields: { tool: 'issueSupplierUpdateForm', outcome: 'no_arguments' },
      },
    ]);
  });

  test('patch-170: отрицание, вопрос, прошедшее время - анкета кодом не уходит', async () => {
    const scripted = scriptedRuntime(declarationOf('order-calc'), {}, [
      say('{"send":true,"category":"посуда"}'),
    ]);
    await turn(scripted, 'пришли анкету по посуде');
    for (const said of [
      'не отправляй повторно',
      'почему отправила повторно?',
      'анкету заново не надо',
      'зачем ещё раз скинула',
      'нет, повторно не высылай',
    ]) {
      await noteFormIntent(store, THREAD, said, NOW);
      expect(await directFormPlan(store, THREAD, NOW)).toBeUndefined();
    }
    // Утверждение со словом «анкета» - решает модель (send), готовых аргументов у плана нет.
    await noteFormIntent(store, THREAD, 'вы отправили анкету повторно', NOW);
    const told = await directFormPlan(store, THREAD, NOW);
    expect(told?.arguments).toBeUndefined();
    expect(told?.extract?.rules).toBe(DIRECT_FORM_RULES);
    for (const said of ['вышли ещё раз', 'пришлите повторно, пожалуйста', 'скинь заново']) {
      await noteFormIntent(store, THREAD, said, NOW);
      expect((await directFormPlan(store, THREAD, NOW))?.confirm).toBe(DIRECT_FORM_RESEND_CONFIRM);
    }
  });

  test('patch-170: модель не подтвердила повтор - ход у модели, выгрузки нет', async () => {
    const answer = 'Поняла, повторно не отправляю.';
    const scripted = scriptedRuntime(declarationOf('order-calc'), {}, [
      say('{"send":true}'),
      say('{"yes":false}'),
      say(answer),
    ]);
    await turn(scripted, 'пришли анкету');
    expect(await turn(scripted, 'скинь заново')).toBe(answer);
    expect(calls).toEqual([{}]);
  });

  test('другой агент (цены) с тем же инструментом - не перехватывается', async () => {
    const scripted = scriptedRuntime(declarationOf('prices'), {}, [say('Ответ цен.')]);
    expect(await turn(scripted, 'анкета')).toBe('Ответ цен.');
    expect(calls).toEqual([]);
  });
});
