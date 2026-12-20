import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { z } from 'zod';
import { defineTool, type AgentDeclaration, type AnyToolDefinition } from '@business-ai/core';
import { callTool, say, scriptedRuntime } from '@business-ai/testing';
import {
  TOOL_SUMMARY_FAKE_EVENT,
  TOOL_SUMMARY_FAMILIES,
  configureToolSummaryGuard,
  endsWithPromise,
  fakeSummaryFamily,
  withToolCallNotes,
} from '../../src/assembly/tool-summary-guard';
import { MODEL_ALIAS } from '../agents/support';
import { resetAssemblyGuards } from './guards-reset';

// Охраны сборки глобальны на весь процесс: после файла возвращаем исходное состояние.
afterAll(resetAssemblyGuards);

/** Общее правило: ход не кончается обещанием «проверю» / «сейчас сделаю» без действия. */

const THREAD = 'order/t-promise';
const PROMISE = TOOL_SUMMARY_FAMILIES.find((item) => item.id === 'promise');
const PROMISE_TEXT = 'Шаблон у меня есть. Проверю структуру заново.';
const QUESTION_TEXT = 'Не вижу колонку «Срок»: она называется иначе или её нет в файле?';

interface Entry {
  event: string;
  fields: Record<string, string | number>;
}
let entries: Entry[] = [];

const readThing = defineTool<{ id: string }, { status: string }, unknown>({
  name: 'readThing',
  description: 'Прочитать',
  inputSchema: z.object({ id: z.string() }),
  outputSchema: z.object({ status: z.string() }),
  async execute() {
    return { status: 'ok' };
  },
});
const declaration: AgentDeclaration = withToolCallNotes({
  id: 'promise-agent',
  prompt: 'Тест обещаний',
  tools: [readThing as unknown as AnyToolDefinition],
  validators: [],
  model: MODEL_ALIAS,
});

beforeEach(() => {
  entries = [];
  configureToolSummaryGuard({
    enabled: true,
    log: (event, fields = {}) => entries.push({ event, fields }),
  });
});
afterAll(() => configureToolSummaryGuard({ enabled: false }));

describe('признак обещания в конце хода', () => {
  test('обещание без вопроса ловится, в разных формулировках', () => {
    const promises = [
      'Шаблон у меня есть. Проверю структуру заново.',
      'Сейчас перечитаю файл.',
      'Понял, заполню остальные позиции и отдам файл.',
      'Приступаю к расчёту цены.',
      'Сейчас проверяю список допустимых значений.',
      'Хорошо, найду контакты поставщика.',
    ];
    for (const text of promises) expect(endsWithPromise(text.toLowerCase())).toBe(true);
  });

  test('вопрос, условие, отчёт и обычный ответ - не обещание', () => {
    const fine = [
      QUESTION_TEXT,
      'Заполнила 5 позиций, файл отправлен. Предупреждения: цена без НДС.',
      'Отправлю файл после вашего подтверждения.',
      'Если пришлёте артикулы, заполню колонку.',
      'Проверю, когда вы подтвердите список.',
      'Для расчёта нужен тираж. Какой тираж?',
      'Я проверила структуру: шапка в строке 11, колонок 17.',
      'Проверю остальное позже? Или сейчас?',
    ];
    for (const text of fine) expect(endsWithPromise(text.toLowerCase())).toBe(false);
  });

  test('промежуточное «проверю» в середине отчёта не считается', () => {
    const text = 'Сначала проверю список, это уже сделано. Записано 3 позиции в строки 12-14.';
    expect(endsWithPromise(text.toLowerCase())).toBe(false);
  });

  test('семейство не оправдывается вызовами хода', () => {
    expect(PROMISE).toBeDefined();
    expect(fakeSummaryFamily(PROMISE_TEXT, new Set())?.id).toBe('promise');
    expect(fakeSummaryFamily(PROMISE_TEXT, new Set(['readThing']))?.id).toBe('promise');
    expect(fakeSummaryFamily(QUESTION_TEXT, new Set(['readThing']))).toBeUndefined();
  });
});

describe('ход с обещанием вместо действия', () => {
  test('run: повтор с принуждением, модель вызывает инструмент - итог повтора', async () => {
    const { gateway, runtime, spec } = scriptedRuntime(declaration, {}, [
      callTool('c0', 'readThing', { id: 'a' }),
      say(PROMISE_TEXT),
      callTool('c1', 'readThing', { id: 'b' }),
      say('Структура прочитана: шапка в строке 11, 17 колонок.'),
    ]);
    const result = await runtime.run(spec, THREAD, 'шаблон у тебя есть, заполни');
    expect(result.output).toContain('шапка в строке 11');
    expect(JSON.stringify(gateway.requests[gateway.requests.length - 1])).toContain(
      'закончился обещанием',
    );
    expect(entries).toEqual([
      { event: TOOL_SUMMARY_FAKE_EVENT, fields: { family: 'promise', attempt: 1 } },
    ]);
  });

  test('run: повтор снова обещает - честный текст, не пустое обещание', async () => {
    const { runtime, spec } = scriptedRuntime(declaration, {}, [
      say(PROMISE_TEXT),
      say('Сейчас проверю ещё раз.'),
      say('Сейчас проверю ещё раз.'),
    ]);
    const result = await runtime.run(spec, THREAD, 'заполни');
    expect(result.output).toBe(PROMISE?.failText ?? '');
    expect(entries.map((entry) => entry.fields['attempt'])).toEqual([1, 2, 3]);
  });

  test('run: повтор задаёт вопрос сотруднику - это допустимый конец хода', async () => {
    const { runtime, spec } = scriptedRuntime(declaration, {}, [
      say(PROMISE_TEXT),
      say(QUESTION_TEXT),
    ]);
    const result = await runtime.run(spec, THREAD, 'заполни');
    expect(result.output).toBe(QUESTION_TEXT);
    expect(entries.map((entry) => entry.fields['attempt'])).toEqual([1]);
  });

  test('stream: обещание не уходит сотруднику', async () => {
    const { runtime, spec } = scriptedRuntime(declaration, {}, [
      say(PROMISE_TEXT),
      callTool('c1', 'readThing', { id: 'a' }),
      say('Готово: структура прочитана.'),
    ]);
    const done: string[] = [];
    for await (const event of runtime.stream(spec, THREAD, 'заполни')) {
      if (event.type === 'done') done.push(event.result.output);
    }
    expect(done).toEqual(['Готово: структура прочитана.']);
  });

  test('обычный ответ без обещания - один шаг', async () => {
    const { gateway, runtime, spec } = scriptedRuntime(declaration, {}, [say(QUESTION_TEXT)]);
    const result = await runtime.run(spec, THREAD, 'заполни');
    expect(result.output).toBe(QUESTION_TEXT);
    expect(gateway.requests).toHaveLength(1);
    expect(entries).toHaveLength(0);
  });
});
