import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { z } from 'zod';
import { defineTool, type AgentDeclaration, type AnyToolDefinition } from '@business-ai/core';
import { MemoryWorkflowStateStore } from '@business-ai/adapters';
import { say, scriptedRuntime } from '@business-ai/testing';
import { configureDirectToolCall } from '../../src/assembly/direct-tool-call';
import {
  DIRECT_CARDS_NO_LIST_TEXT,
  directCardsPlan,
} from '../../src/assembly/direct-cards-plan';
import {
  configureToolSummaryGuard,
  withToolCallNotes,
} from '../../src/assembly/tool-summary-guard';
import {
  discoveryCallRequired,
  noteDiscoveryIntent,
  parseCardCommand,
} from '../../src/supplier-discovery-intent';
import {
  loadDiscoveryState,
  newDiscoveryState,
  saveDiscoveryState,
  shownCandidateByNumber,
} from '../../src/supplier-discovery-state';
import { MODEL_ALIAS } from '../agents/support';
import { resetAssemblyGuards } from './guards-reset';

// Охраны сборки глобальны на весь процесс: после файла возвращаем исходное состояние.
afterAll(resetAssemblyGuards);

/** patch-157 (.22): «заведи N» по живому списку базы разбирает и исполняет код. */

const THREAD = 'order/t-157-cards';
const NOW = new Date('2026-12-10T06:46:00Z');
/** Выдумка боя 06:46 по старому списку из истории. */
const FAKE = 'Номер 10 выходит за пределы списка - в нём 8 кандидатов.';

let calls: number[][] = [];
let store = new MemoryWorkflowStateStore();

/** Как настоящий инструмент: номера сверяются с показанным списком треда. */
const prepareTool = defineTool<
  { numbers: number[] },
  { status: string; message: string },
  unknown
>({
  name: 'prepareDiscoveredSupplierCards',
  description: 'Карточки',
  replay: 'confirm',
  idempotencyPredecessor: async (_input, _deps, threadId, turn) => `${threadId}:${turn}`,
  inputSchema: z.object({ numbers: z.array(z.number().int().positive()).min(1).max(5) }),
  outputSchema: z.object({ status: z.string(), message: z.string() }),
  async execute(input) {
    calls.push(input.numbers);
    const state = await loadDiscoveryState(store, THREAD, NOW);
    if (state === null) return { status: 'no_list', message: 'нет списка' };
    const missing = input.numbers.filter((n) => shownCandidateByNumber(state, n) === undefined);
    if (missing.length > 0) return { status: 'invalid_numbers', message: 'нет номеров' };
    return { status: 'shown', message: 'показаны' };
  },
});

const declaration: AgentDeclaration = withToolCallNotes({
  id: 'order-calc',
  prompt: 'Тест 157 заведи',
  tools: [prepareTool as unknown as AnyToolDefinition],
  validators: [],
  model: MODEL_ALIAS,
});

/** Живой список базы из `size` показанных кандидатов. */
async function shownList(size: number): Promise<void> {
  const state = newDiscoveryState({ query: 'кружки с логотипом', now: NOW });
  for (let number = 1; number <= size; number += 1) {
    state.candidates.push({
      number,
      name: `ООО Пример ${number}`,
      nameConfirmed: true,
      website: `https://primer-${number}.example`,
      domain: `primer-${number}.example`,
      sourceUrl: `https://primer-${number}.example/about`,
      phones: [],
      emails: [],
      categories: ['кружки'],
      evidence: 'синтетика',
      shown: true,
    });
  }
  state.nextNumber = size + 1;
  await saveDiscoveryState(store, THREAD, state);
}

function enable(): void {
  configureDirectToolCall({
    enabled: true,
    planFor: (_spec, threadId) => directCardsPlan(store, threadId, NOW),
  });
}

type Scripted = ReturnType<typeof scriptedRuntime>;

async function turn(scripted: Scripted, text: string): Promise<string> {
  await noteDiscoveryIntent(store, THREAD, text, NOW);
  return (await scripted.runtime.run(scripted.spec, THREAD, text)).output;
}

beforeEach(() => {
  calls = [];
  store = new MemoryWorkflowStateStore();
  configureToolSummaryGuard({ enabled: false });
  enable();
});
afterAll(() => configureDirectToolCall({ enabled: false }));

describe('разбор команды «заведи»', () => {
  test('номера, диапазоны, «все»', () => {
    expect(parseCardCommand('заведи 10')).toEqual([10]);
    expect(parseCardCommand('Заведи 1, 3 и 5!')).toEqual([1, 3, 5]);
    expect(parseCardCommand('заведи 1-3')).toEqual([1, 2, 3]);
    expect(parseCardCommand('добавь с 2 по 4 в базу')).toEqual([2, 3, 4]);
    expect(parseCardCommand('давай заведи номера 7 и 9, пожалуйста')).toEqual([7, 9]);
    expect(parseCardCommand('заведи всех')).toBe('all');
  });

  test('patch-170: «№», порядковые, «оформи/создай»; разные товары и обороты', () => {
    expect(parseCardCommand('заведи №1')).toEqual([1]);
    expect(parseCardCommand('заведи 1 и 3-го')).toEqual([1, 3]);
    expect(parseCardCommand('добавь 2-ую и 4-й')).toEqual([2, 4]);
    expect(parseCardCommand('заведи первого и третьего')).toEqual([1, 3]);
    expect(parseCardCommand('внесите вторую карточку')).toEqual([2]);
    expect(parseCardCommand('оформи карточки 1 и 2')).toEqual([1, 2]);
    expect(parseCardCommand('создай карточки 1, 2')).toEqual([1, 2]);
    expect(parseCardCommand('внеси их все')).toBe('all');
  });

  test('patch-170: вопрос, прошедшее время, отрицание - не команда', () => {
    for (const text of [
      'добавили все?',
      'заведены все?',
      'внесли все',
      'добавь 2?',
      'не заводи 2',
      'пока не добавляй 1 и 3',
      'добавил 4',
    ]) {
      expect([text, parseCardCommand(text)]).toEqual([text, undefined]);
    }
  });

  test('не команда: другие слова, нет номеров, обратный диапазон', () => {
    for (const text of [
      'добавь 2 позиции в заявку',
      'заведи ООО Ромашка',
      'заведи',
      'заведи 5-2',
      'найди 10 поставщиков',
      'заведи 1 и ещё того с сайтом',
    ]) {
      expect(parseCardCommand(text)).toBeUndefined();
    }
  });

  test('«заведи 2 в базу» - команда, а не новый поиск для базы', async () => {
    await shownList(3);
    await noteDiscoveryIntent(store, THREAD, 'заведи 2 в базу', NOW);
    expect(await discoveryCallRequired(store, THREAD, NOW)).toBe(false);
  });
});

describe('ход отдаёт код', () => {
  test('история: список из 8, живой - из 10; «заведи 10» - карточка 10 кодом', async () => {
    const scripted = scriptedRuntime(declaration, {}, [say(FAKE), say('{"yes":true}')]);
    await shownList(8);
    configureDirectToolCall({ enabled: false });
    expect(await turn(scripted, 'заведи 10')).toBe(FAKE);
    enable();
    await shownList(10);
    const before = scripted.gateway.requests.length;
    const output = await turn(scripted, 'заведи 10');
    expect(calls).toEqual([[10]]);
    expect(output).toContain('Карточки 10 показаны выше');
    // patch-170: один запрос модели - подтверждение команды, номера разобрал код.
    expect(scripted.gateway.requests.length).toBe(before + 1);
  });

  test('«заведи все» из 10 - первые 5 и подсказка про остальные', async () => {
    await shownList(10);
    const scripted = scriptedRuntime(declaration, {}, [say('{"yes":true}')]);
    const output = await turn(scripted, 'заведи все');
    expect(calls).toEqual([[1, 2, 3, 4, 5]]);
    expect(output).toContain('«заведи 6, 7, 8, 9, 10»');
    expect(scripted.gateway.requests).toHaveLength(1);
  });

  test('patch-170: номер вне живого списка - не номер (тираж, цена), ход модели', async () => {
    await shownList(10);
    const scripted = scriptedRuntime(declaration, {}, [say('Ответ модели.'), say('Ответ модели.')]);
    expect(await turn(scripted, 'заведи 9, 12')).toBe('Ответ модели.');
    expect(await turn(scripted, 'добавь 500')).toBe('Ответ модели.');
    expect(calls).toEqual([]);
  });

  test('patch-170 stream: списка нет - ход модели, без вызова кодом', async () => {
    const scripted = scriptedRuntime(declaration, {}, [say('Ответ модели.')]);
    await noteDiscoveryIntent(store, THREAD, 'заведи 1-3', NOW);
    const done: string[] = [];
    for await (const event of scripted.runtime.stream(scripted.spec, THREAD, 'заведи 1-3')) {
      if (event.type === 'done') done.push(event.result.output);
    }
    expect(done).toEqual(['Ответ модели.']);
    expect(calls).toEqual([]);
    expect(DIRECT_CARDS_NO_LIST_TEXT).toContain('Списка кандидатов');
  });

  test('patch-170: модель не подтвердила команду - ход модели, карточек нет', async () => {
    await shownList(10);
    const scripted = scriptedRuntime(declaration, {}, [
      say('{"yes":false}'),
      say('Ответ модели.'),
    ]);
    expect(await turn(scripted, 'добавь 3')).toBe('Ответ модели.');
    expect(calls).toEqual([]);
  });

  test('команда гасится: ход без новой реплики её не повторяет', async () => {
    await shownList(10);
    const scripted = scriptedRuntime(declaration, {}, [say('{"yes":true}'), say('Обычный ответ.')]);
    await turn(scripted, 'заведи 3');
    const again = await scripted.runtime.run(scripted.spec, THREAD, 'файл');
    expect(again.output).toBe('Обычный ответ.');
    expect(calls).toEqual([[3]]);
  });

  test('не команда - ход модели', async () => {
    await shownList(10);
    const scripted = scriptedRuntime(declaration, {}, [say('Ответ модели.')]);
    expect(await turn(scripted, 'добавь 2 позиции в заявку')).toBe('Ответ модели.');
    expect(calls).toEqual([]);
  });
});
