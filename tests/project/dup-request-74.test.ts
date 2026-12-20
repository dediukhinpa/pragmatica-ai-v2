import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { z } from 'zod';
import { defineTool, type AgentDeclaration, type AnyToolDefinition } from '@business-ai/core';
import { callTool, say, scriptedRuntime } from '@business-ai/testing';
import {
  TOOL_SUMMARY_FAKE_EVENT,
  TOOL_SUMMARY_FAMILIES,
  configureToolSummaryGuard,
  withToolCallNotes,
} from '../../src/assembly/tool-summary-guard';
import { MODEL_ALIAS } from '../agents/support';
import { resetAssemblyGuards } from './guards-reset';

// Охраны сборки глобальны на весь процесс: после файла возвращаем исходное состояние.
afterAll(resetAssemblyGuards);

/**
 * Патч 74: тот же запрос на подбор второй раз - ответ «шорт-лист уже собран и показан выше» / «у
 * вас уже есть активная заявка» без инструментов. Запросы дословные из переписки (обезличены).
 */

const THREAD = 'order/t-74';
const ASK =
  'собери шорт-лист на поставщиков вязаных индивидуальных изделий из базы , которые делают ' +
  'изделия индивидуальные под заказ. корпоративные, с логотипом';
const ASK_2 = 'Найди 5 поставщиков из базы вязаные изделия';
const LIST = 'Шорт-лист: 1. Вязаный мир, 2. Нитка.';
const DUP_TEXT = 'Шорт-лист по этой заявке уже собран и показан выше.';
const ACTIVE_TEXT = 'У вас уже есть активная заявка, список показан выше.';

interface Entry {
  event: string;
  fields: Record<string, string | number>;
}
let entries: Entry[] = [];

const tool = (name: string) =>
  defineTool<{ q: string }, { status: string }, unknown>({
    name,
    description: name,
    inputSchema: z.object({ q: z.string() }),
    outputSchema: z.object({ status: z.string() }),
    async execute() {
      return { status: 'ok' };
    },
  }) as unknown as AnyToolDefinition;

const declaration: AgentDeclaration = withToolCallNotes({
  id: 'order-calc',
  prompt: 'Тест',
  tools: [tool('saveIntakeRequest'), tool('buildShortlist'), tool('askManagerToChoose')],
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

describe('повтор запроса на подбор', () => {
  test.each([
    [ASK, DUP_TEXT],
    [ASK_2, ACTIVE_TEXT],
  ])('«%s» дважды подряд: список приходит оба раза', async (ask, fake) => {
    const { runtime, spec } = scriptedRuntime(declaration, {}, [
      callTool('c0', 'buildShortlist', { q: 'a' }),
      say(LIST),
      say(fake),
      callTool('c1', 'saveIntakeRequest', { q: 'b' }),
      callTool('c2', 'buildShortlist', { q: 'b' }),
      say(LIST),
    ]);
    expect((await runtime.run(spec, THREAD, ask)).output).toBe(LIST);
    expect((await runtime.run(spec, THREAD, ask)).output).toBe(LIST);
    expect(entries).toEqual([
      { event: TOOL_SUMMARY_FAKE_EVENT, fields: { family: 'shortlist_duplicate', attempt: 1 } },
    ]);
  });

  test('подделка во всех попытках - честный отказ', async () => {
    const { runtime, spec } = scriptedRuntime(declaration, {}, [
      say(DUP_TEXT),
      say(DUP_TEXT),
      say(DUP_TEXT),
    ]);
    const result = await runtime.run(spec, THREAD, ASK);
    expect(result.output).toBe('Не получилось собрать шорт-лист. Повторите, пожалуйста, запрос.');
  });
});

const PICK_ASKS = [
  'собери шорт-лист на поставщиков вязаных индивидуальных изделий из базы',
  'Найди 5 поставщиков из базы вязаные изделия',
  'сделай шорт лист поставщиков вязаных изделий из Битрикса привет. спасибо',
  'нужен шорт-лист по вазам',
  'подбери поставщиков пледов',
];
const NOT_PICK_ASKS = [
  'найди ещё поставщиков',
  'собери шорт-лист ещё раз',
  '1 и 2 не подходят, найди ещё поставщиков',
  'дай контакты поставщика 3',
  'покажи досье поставщика',
  'нужно письмо поставщику',
  'спасибо',
  'подготовь запрос, нужны сроки от поставщика 2',
  'заведи этих поставщиков, дай знать',
];
const FAKE_ANSWERS = [
  'Шорт-лист по этой заявке уже собран и показан выше',
  'у вас уже есть активная заявка «вязаные изделия» (req-1), по которой шорт-лист ещё не собран',
  'Я уже собрала шорт-лист по этому запросу, он выше',
  'Список уже есть в чате, посмотрите выше',
];
const family = () => TOOL_SUMMARY_FAMILIES.find((f) => f.id === 'shortlist_duplicate')!;
const norm = (text: string) => text.toLowerCase().replaceAll('ё', 'е');

describe('границы признака просьбы и ответа', () => {
  test.each(PICK_ASKS)('просьба о подборе: %s', (ask) => {
    expect(family().whenAsked!(norm(ask))).toBe(true);
  });
  test.each(NOT_PICK_ASKS)('не просьба о подборе: %s', (ask) => {
    expect(family().whenAsked!(norm(ask))).toBe(false);
  });
  test.each(FAKE_ANSWERS)('ответ-отговорка: %s', (answer) => {
    expect(family().patterns.some((p) => p.test(norm(answer)))).toBe(true);
  });
});

describe('вопросы и реплики после списка не затрагиваются', () => {
  test.each(['что с заявкой?', 'какой список ты показывал', 'берём 1 и 3', 'найди ещё шорт-лист'])(
    '«%s»: ответ про уже показанный список проходит',
    async (ask) => {
      const { gateway, runtime, spec } = scriptedRuntime(declaration, {}, [say(DUP_TEXT)]);
      expect((await runtime.run(spec, THREAD, ask)).output).toBe(DUP_TEXT);
      expect(gateway.requests).toHaveLength(1);
      expect(entries).toHaveLength(0);
    },
  );

  test('«спасибо» после списка - обычный ответ', async () => {
    const { gateway, runtime, spec } = scriptedRuntime(declaration, {}, [say('Пожалуйста.')]);
    expect((await runtime.run(spec, THREAD, 'спасибо')).output).toBe('Пожалуйста.');
    expect(gateway.requests).toHaveLength(1);
  });
});

describe('черновик отговорки не уходит потоком', () => {
  const asks = [ASK, 'шорт-лист вязаных изделий'];
  test.each(asks)('«%s»: в потоке только настоящий список', async (ask) => {
    const { runtime, spec } = scriptedRuntime(declaration, {}, [
      say(DUP_TEXT),
      callTool('c1', 'saveIntakeRequest', { q: 'b' }),
      callTool('c2', 'buildShortlist', { q: 'b' }),
      say(LIST),
    ]);
    let text = '';
    for await (const event of runtime.stream(spec, THREAD, ask)) {
      if (event.type === 'text_delta') text += event.text;
    }
    expect(text).toContain(LIST);
    expect(text).not.toContain('уже собран');
  });
});
