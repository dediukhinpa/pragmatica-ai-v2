import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { z } from 'zod';
import { defineTool, type AgentDeclaration, type AnyToolDefinition } from '@business-ai/core';
import { MemoryWorkflowStateStore } from '@business-ai/adapters';
import { callTool, say, scriptedRuntime } from '@business-ai/testing';
import { configureDirectToolCall } from '../../src/assembly/direct-tool-call';
import {
  directShortlistPlan,
  type ShortlistSource,
} from '../../src/assembly/direct-shortlist-plan';
import {
  configureToolSummaryGuard,
  withToolCallNotes,
} from '../../src/assembly/tool-summary-guard';
import {
  clearReshow,
  markReshow,
  noteProductWords,
  productStems,
  takeSameProduct,
  withShortlistReshow,
} from '../../src/shortlist-reshow';
import { MODEL_ALIAS } from '../agents/support';
import { resetAssemblyGuards } from './guards-reset';

// Охраны сборки глобальны на весь процесс: после файла возвращаем исходное состояние.
afterAll(resetAssemblyGuards);

/** patch-163: повторная просьба по тому же товару - сохранённый шорт-лист показывает код. */

const THREAD = 'order/t-163-reshow';
const NOW = new Date('2026-12-10T06:23:00Z');
const REQUEST = 'req-163';
const SHOWN =
  'Шорт-лист по заявке: 1. ООО Пример Фарфор; 2. ООО Пример Посуда. Кому готовить запросы?';
/** Пересказ по памяти (бой 06:23) и ответ по старой заявке другого товара. */
const FAKE = 'Шорт-лист прежний: Пример Фарфор - 120 ₽, Пример Посуда - 135 ₽.';
const OLD_OTHER = 'По заявке на постельное бельё шорт-лист собран: 4 поставщика.';

let store = new MemoryWorkflowStateStore();
let shows: Array<{ requestId: string; version: string }> = [];
let items: readonly string[] = ['Вазы фарфоровые'];
let version: string | null = 'v3';

const askTool = defineTool<
  { requestId: string; version: string },
  { asked: boolean },
  unknown
>({
  name: 'askManagerToChoose',
  description: 'Показ шорт-листа',
  sideEffect: true,
  endsTurn: true,
  endsTurnWhen: (output) => output.asked,
  inputSchema: z.object({ requestId: z.string(), version: z.string() }),
  outputSchema: z.object({ asked: z.boolean() }),
  idempotencyKey: (input) => `order-ask:${input.requestId}:${input.version}`,
  async execute(input, _deps, context) {
    shows.push(input);
    context.noteShown?.(SHOWN);
    return { asked: true };
  },
});

const declaration: AgentDeclaration = withToolCallNotes(
  withShortlistReshow({
    id: 'order-calc',
    prompt: 'Тест 163 шорт-лист',
    tools: [askTool as unknown as AnyToolDefinition],
    validators: [],
    model: MODEL_ALIAS,
  }),
);

const source: ShortlistSource = {
  activeRequest: async () => REQUEST,
  itemNames: async () => items,
  shortlistVersion: async () => version,
};

type Scripted = ReturnType<typeof scriptedRuntime>;

async function turn(scripted: Scripted, text: string): Promise<string> {
  await noteProductWords(store, THREAD, text, NOW);
  return (await scripted.runtime.run(scripted.spec, THREAD, text)).output;
}

beforeEach(() => {
  store = new MemoryWorkflowStateStore();
  shows = [];
  items = ['Вазы фарфоровые'];
  version = 'v3';
  configureToolSummaryGuard({ enabled: false });
  configureDirectToolCall({
    enabled: true,
    planFor: (_spec, threadId) => {
      clearReshow(threadId);
      return directShortlistPlan(store, threadId, NOW, source);
    },
  });
});
afterAll(() => configureDirectToolCall({ enabled: false }));

describe('слова товара', () => {
  test('просьба и позиция - одни слова; числа и служебные слова не мешают', () => {
    const item = productStems('Вазы фарфоровые');
    expect(productStems('нужны вазы фарфоровые')).toEqual(item);
    expect(productStems('Найди поставщиков: вазы фарфоровые, 300 шт')).toEqual(item);
    expect(productStems('вазы фарфоровых')).toEqual(item);
    expect(productStems('нужны вазы стеклянные')).not.toEqual(item);
    expect(productStems('нужны вазы')).not.toEqual(item);
  });

  test('patch-170: служебные слова - целыми словами; другие товары не выпадают', () => {
    expect(productStems('нужны хлопковые шторы')).toEqual(productStems('шторы хлопковые'));
    expect(productStems('нужны хлопковые шторы')).not.toEqual(productStems('хлопковые'));
    expect(productStems('наматрасники хлопковые')).toContain('наматрасни');
    expect(productStems('постельное белье')).toContain('постельн');
    expect(productStems('ваза фарфоровая')).toEqual(productStems('вазы фарфоровые'));
    expect(productStems('нужен картофель')).not.toEqual(productStems('картон'));
    expect(productStems('нужны термокружки')).not.toEqual(productStems('термосы'));
  });

  test('patch-170: отрицание, вопрос, другой тираж или размер - не повтор списка', async () => {
    for (const said of [
      'не нужны вазы фарфоровые',
      'а где вазы фарфоровые?',
      'вазы фарфоровые 40 см',
      'вазы фарфоровые, 500 штук',
    ]) {
      await noteProductWords(store, THREAD, said, NOW);
      expect([said, await takeSameProduct(store, THREAD, NOW, items)]).toEqual([said, false]);
    }
    await noteProductWords(store, THREAD, 'вазы фарфоровые пожалуйста нужны', NOW);
    expect(await takeSameProduct(store, THREAD, NOW, items)).toBe(true);
  });

  test('совпадение гасится: второй раз без новой реплики - нет', async () => {
    await noteProductWords(store, THREAD, 'нужны вазы фарфоровые', NOW);
    expect(await takeSameProduct(store, THREAD, NOW, items)).toBe(true);
    expect(await takeSameProduct(store, THREAD, NOW, items)).toBe(false);
  });

  test('ключ показа меняется только при отметке повторного показа', () => {
    const tool = declaration.tools[0];
    if (tool?.idempotencyKey === undefined) throw new Error('нет ключа');
    const input = { requestId: REQUEST, version: 'v3' };
    const plain = tool.idempotencyKey(input);
    expect(plain).toBe('order-ask:req-163:v3');
    markReshow(THREAD, REQUEST);
    expect(tool.idempotencyKey(input)).not.toBe(plain);
    clearReshow(THREAD);
    expect(tool.idempotencyKey(input)).toBe(plain);
  });
});

describe('ход отдаёт код', () => {
  test('история: старая заявка другого товара и пересказ; тот же товар - показ кодом', async () => {
    const scripted = scriptedRuntime(declaration, {}, [
      say(OLD_OTHER),
      callTool('c1', 'askManagerToChoose', { requestId: REQUEST, version: 'v3' }),
      say(FAKE),
      say('{"yes":true}'),
    ]);
    configureDirectToolCall({ enabled: false });
    expect(await turn(scripted, 'что с бельём?')).toBe(OLD_OTHER);
    // Первый показ - моделью; затем пересказ по памяти (страховки тогда не было).
    expect(await turn(scripted, 'собери шорт-лист')).toBe(SHOWN);
    expect(await turn(scripted, 'напомни список')).toBe(FAKE);
    configureDirectToolCall({
      enabled: true,
      planFor: (_spec, threadId) => {
        clearReshow(threadId);
        return directShortlistPlan(store, threadId, NOW, source);
      },
    });
    const before = scripted.gateway.requests.length;
    expect(await turn(scripted, 'нужны вазы фарфоровые')).toBe(SHOWN);
    // Та же версия показана снова (не ответ из хранилища ключей); модель только подтвердила.
    expect(shows).toEqual([
      { requestId: REQUEST, version: 'v3' },
      { requestId: REQUEST, version: 'v3' },
    ]);
    expect(scripted.gateway.requests.length).toBe(before + 1);
  });

  test('patch-170: модель не подтвердила повторный показ - ход модели, показа нет', async () => {
    const scripted = scriptedRuntime(declaration, {}, [
      say('{"yes":false}'),
      say('Уточню условия.'),
    ]);
    configureDirectToolCall({
      enabled: true,
      planFor: (_spec, threadId) => directShortlistPlan(store, threadId, NOW, source),
    });
    expect(await turn(scripted, 'вазы фарфоровые')).toBe('Уточню условия.');
    expect(shows).toEqual([]);
  });

  test('другой товар, шорт-лист не собран, другие слова - ход модели', async () => {
    const scripted = scriptedRuntime(declaration, {}, [
      say('Сохраню заявку на вазы стеклянные.'),
      say('Шорт-лист ещё не собран.'),
      say('Уточню.'),
    ]);
    expect(await turn(scripted, 'нужны вазы стеклянные')).toBe(
      'Сохраню заявку на вазы стеклянные.',
    );
    version = null;
    expect(await turn(scripted, 'нужны вазы фарфоровые')).toBe('Шорт-лист ещё не собран.');
    // Без шорт-листа код ничего не вызывал: в запросе модели нет результата инструмента.
    expect(JSON.stringify(scripted.gateway.requests.at(-1)?.messages)).not.toContain('"tool"');
    version = 'v3';
    expect(await turn(scripted, 'вазы фарфоровые, но с ручками')).toBe('Уточню.');
    expect(shows).toEqual([]);
  });
});
