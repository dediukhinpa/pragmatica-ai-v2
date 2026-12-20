import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { z } from 'zod';
import { defineTool, type AgentDeclaration, type AnyToolDefinition } from '@business-ai/core';
import { MemoryWorkflowStateStore } from '@business-ai/adapters';
import { callTool, say, scriptedRuntime } from '@business-ai/testing';
import {
  REQUIRED_FAILED_EVENT,
  TOOL_SUMMARY_FAKE_EVENT,
  TOOL_SUMMARY_FAMILIES,
  configureToolSummaryGuard,
  fakeSummaryFamily,
  withToolCallNotes,
} from '../../src/assembly/tool-summary-guard';
import {
  discoveryCallRequired,
  discoveryRouteRefusal,
  hasRepeatMarker,
  noteDiscoveryIntent,
  turnDiscoveryIntent,
} from '../../src/supplier-discovery-intent';
import { newDiscoveryState, saveDiscoveryState } from '../../src/supplier-discovery-state';
import { MODEL_ALIAS } from '../agents/support';
import { resetAssemblyGuards } from './guards-reset';

// Охраны сборки глобальны на весь процесс: после файла возвращаем исходное состояние.
afterAll(resetAssemblyGuards);

/**
 * patch-157: принуждение по ПРОСЬБЕ сотрудника («для базы», «повторно» по списку базы), а не по
 * словам ответа; после повтора с принуждением без вызова - отказ при любом тексте.
 */

const THREAD = 'order/t-157';
const NOW = new Date('2026-12-10T05:57:07Z');
/** Ответы с боя 05:57-05:58: не совпадали с шаблонами 154. */
const NONE_NEW = 'Новых подходящих поставщиков нет — все найденные ранее уже показаны.';
const STILL_NONE = 'По-прежнему нет новых кандидатов: все найденные уже есть в базе.';
const PLAIN = 'Хорошо, уточните, пожалуйста, регион.';
const REAL_ANSWER = 'Показала кандидатов выше: назовите номера, например «заведи 1, 3».';

const familyOf = (id: string) => {
  const family = TOOL_SUMMARY_FAMILIES.find((item) => item.id === id);
  if (family === undefined) throw new Error(`нет семейства ${id}`);
  return family;
};
const DISCOVERY = familyOf('discovery');

interface Entry {
  event: string;
  fields: Record<string, string | number>;
}
let entries: Entry[] = [];

const toolNamed = (name: string): AnyToolDefinition =>
  defineTool<{ query: string }, { status: string }, unknown>({
    name,
    description: name,
    inputSchema: z.object({ query: z.string() }),
    outputSchema: z.object({ status: z.string() }),
    async execute() {
      return { status: 'found' };
    },
  }) as unknown as AnyToolDefinition;

const orderCalc: AgentDeclaration = withToolCallNotes({
  id: 'order-calc',
  prompt: 'Тест 157',
  tools: [toolNamed('findSuppliersForBase'), toolNamed('showMoreSuppliers')],
  validators: [],
  model: MODEL_ALIAS,
});
const prices: AgentDeclaration = withToolCallNotes({
  id: 'prices',
  prompt: 'Тест 157 цены',
  tools: [toolNamed('editPriceFile')],
  validators: [],
  model: MODEL_ALIAS,
});

let store = new MemoryWorkflowStateStore();

/** Страховка с обязательным семейством по признакам реплики (как в сборке). */
function configure(): void {
  configureToolSummaryGuard({
    enabled: true,
    log: (event, fields = {}) => entries.push({ event, fields }),
    required: async (threadId) =>
      (await discoveryCallRequired(store, threadId, NOW)) ? 'discovery' : undefined,
  });
}

/** Показанный список базы в треде (как после прошлого поиска). */
async function shownBaseList(): Promise<void> {
  const state = newDiscoveryState({ query: 'кружки с логотипом', now: NOW });
  state.candidates.push({
    number: 1,
    name: 'ООО Пример',
    nameConfirmed: true,
    website: 'https://primer-kruzhki.example',
    domain: 'primer-kruzhki.example',
    sourceUrl: 'https://primer-kruzhki.example/about',
    phones: [],
    emails: [],
    categories: ['кружки'],
    evidence: 'синтетика',
    shown: true,
  });
  await saveDiscoveryState(store, THREAD, state);
}

/** Прошлый ход треда с выдумкой «новых нет» в истории: страховка на нём выключена. */
async function seedFake(
  runtime: ReturnType<typeof scriptedRuntime>['runtime'],
  spec: ReturnType<typeof scriptedRuntime>['spec'],
): Promise<void> {
  configureToolSummaryGuard({ enabled: false });
  expect((await runtime.run(spec, THREAD, 'кружки для базы')).output).toBe(NONE_NEW);
  configure();
}

beforeEach(() => {
  entries = [];
  store = new MemoryWorkflowStateStore();
  configure();
});
afterAll(() => configureToolSummaryGuard({ enabled: false }));

describe('отрицательные итоги поиска для базы', () => {
  test('честные «новых нет» / «уже в базе» без просьбы о поиске не ловятся (patch-166, H)', () => {
    // Такие ответы бывают и вне поиска для базы; выдумку по просьбе «для базы» / «повторно»
    // ловит обязательный вызов (тесты ниже), а не слова ответа.
    for (const text of [
      NONE_NEW,
      STILL_NONE,
      'Новых поставщиков пока нет.',
      'Я уже показала всех поставщиков по этому запросу.',
      'Все 12 компаний уже есть в базе.',
      'Проверила прайс: все позиции уже есть в базе.',
      'Все три поставщика уже есть в базе - вот их карточки.',
      'Новых компаний в договоре нет.',
      'За неделю новых поставщиков в базе нет.',
      'Этот поставщик вам уже показан в шорт-листе.',
      'Сверила счёт: 4 контрагента уже есть в нашей базе.',
    ]) {
      expect(fakeSummaryFamily(text, new Set())).toBeUndefined();
    }
  });

  test('выдуманное число найденных без вызова - поймано', () => {
    for (const text of ['Нашла 5 новых поставщиков сувениров.', 'Показала 3 кандидата.']) {
      expect(fakeSummaryFamily(text, new Set())?.id).toBe('discovery');
      expect(fakeSummaryFamily(text, new Set(['findSuppliersForBase']))).toBeUndefined();
    }
  });

  test('чужие «нет» не ловятся', () => {
    for (const text of [
      'Ответа от поставщика по-прежнему нет, напомню завтра.',
      'Новых писем нет.',
      'В заявке нет тиража: сколько штук нужно?',
      PLAIN,
    ]) {
      expect(fakeSummaryFamily(text, new Set())).toBeUndefined();
    }
  });
});

describe('признаки просьбы', () => {
  test('«для базы» - вызов обязателен, после привязки к ходу - нет', async () => {
    await noteDiscoveryIntent(store, THREAD, 'найди поставщиков по кружкам, 300шт для базы', NOW);
    expect(await discoveryCallRequired(store, THREAD, NOW)).toBe(true);
    await turnDiscoveryIntent(store, THREAD, 1, NOW);
    expect(await discoveryCallRequired(store, THREAD, NOW)).toBe(false);
  });

  test('«повторно» - только при показанном списке базы в треде', async () => {
    expect(hasRepeatMarker('найди поставщиков по кружкам повторно')).toBe(true);
    await noteDiscoveryIntent(store, THREAD, 'отправь повторно', NOW);
    expect(await discoveryCallRequired(store, THREAD, NOW)).toBe(false);
    await shownBaseList();
    expect(await discoveryCallRequired(store, THREAD, NOW)).toBe(true);
  });

  test('голое «ещё» (шорт-лист заявки) и заявка без базы - не обязывают', async () => {
    await shownBaseList();
    expect(hasRepeatMarker('покажи ещё')).toBe(false);
    await noteDiscoveryIntent(store, THREAD, 'покажи ещё', NOW);
    expect(await discoveryCallRequired(store, THREAD, NOW)).toBe(false);
    await noteDiscoveryIntent(store, THREAD, 'найди поставщиков по кружкам, 300 шт', NOW);
    expect(await discoveryCallRequired(store, THREAD, NOW)).toBe(false);
  });

  test('«повторно» по показанному списку - инструмент не отказывает not_base_request', async () => {
    await shownBaseList();
    await noteDiscoveryIntent(store, THREAD, 'отправь повторно', NOW);
    const input = { store, threadId: THREAD, turn: 7, now: NOW };
    expect(await discoveryRouteRefusal({ ...input, query: 'кружки с логотипом' })).toBeNull();
    // Другой запрос - не продолжение показанного списка.
    await noteDiscoveryIntent(store, THREAD, 'отправь повторно', NOW);
    const other = await discoveryRouteRefusal({ ...input, turn: 8, query: 'ручки' });
    expect(other?.status).toBe('not_base_request');
  });

  test('устаревшая реплика не обязывает', async () => {
    await noteDiscoveryIntent(store, THREAD, 'кружки для базы', new Date('2026-12-10T04:00:00Z'));
    expect(await discoveryCallRequired(store, THREAD, NOW)).toBe(false);
  });
});

describe('ход по просьбе о базе', () => {
  test('ответ без вызова любыми словами - повтор с принуждением, затем вызов', async () => {
    await noteDiscoveryIntent(store, THREAD, 'кружки с логотипом, 300шт для базы', NOW);
    const { gateway, runtime, spec } = scriptedRuntime(orderCalc, {}, [
      say(PLAIN),
      callTool('c1', 'findSuppliersForBase', { query: 'кружки с логотипом' }),
      say(REAL_ANSWER),
    ]);
    const result = await runtime.run(spec, THREAD, 'кружки с логотипом, 300шт для базы');
    expect(result.output).toBe(REAL_ANSWER);
    expect(JSON.stringify(gateway.requests[1])).toContain(DISCOVERY.forceText);
    expect(entries).toEqual([
      { event: TOOL_SUMMARY_FAKE_EVENT, fields: { family: 'discovery', attempt: 1 } },
    ]);
  });

  test('повтор снова без вызова - failText при любом тексте (бой 05:57:16)', async () => {
    await noteDiscoveryIntent(store, THREAD, 'кружки с логотипом, 300шт для базы', NOW);
    for (const second of [NONE_NEW, PLAIN, REAL_ANSWER]) {
      entries = [];
      await noteDiscoveryIntent(store, THREAD, 'кружки с логотипом, 300шт для базы', NOW);
      const { runtime, spec } = scriptedRuntime(orderCalc, {}, [
        say(PLAIN),
        say(second),
        say(second),
      ]);
      const result = await runtime.run(spec, THREAD, 'кружки для базы');
      expect(result.output).toBe(DISCOVERY.failText);
      expect(entries.map((entry) => entry.fields['attempt'])).toEqual([1, 2, 3]);
    }
  });

  test('stream: «повторно» по списку базы, история с прошлыми «новых нет» - отказ', async () => {
    await shownBaseList();
    await noteDiscoveryIntent(store, THREAD, 'найди поставщиков по кружкам повторно', NOW);
    const { gateway, runtime, spec } = scriptedRuntime(orderCalc, {}, [
      say(NONE_NEW),
      say(STILL_NONE),
      say(NONE_NEW),
      say(NONE_NEW),
    ]);
    // В истории треда уже есть выдуманное «новых нет» прошлого хода (страховки тогда не было).
    await seedFake(runtime, spec);
    const done: string[] = [];
    for await (const event of runtime.stream(spec, THREAD, 'найди по кружкам повторно')) {
      if (event.type === 'done') done.push(event.result.output);
    }
    expect(done).toEqual([DISCOVERY.failText]);
    expect(gateway.requests).toHaveLength(4);
    // Патч 73: поиск (не action) повторяется с историей, как раньше.
    expect(JSON.stringify(gateway.requests[1])).toContain(NONE_NEW);
    expect(JSON.stringify(gateway.requests[2])).toContain(NONE_NEW);
  });

  test('после выдуманных «новых нет» в истории вызов в первом проходе - без повтора', async () => {
    await noteDiscoveryIntent(store, THREAD, 'кружки для базы', NOW);
    const { gateway, runtime, spec } = scriptedRuntime(orderCalc, {}, [
      say(NONE_NEW),
      callTool('c1', 'findSuppliersForBase', { query: 'кружки' }),
      say(STILL_NONE),
    ]);
    // Прошлый ход: выдумка «новых нет» осталась в истории.
    await seedFake(runtime, spec);
    await noteDiscoveryIntent(store, THREAD, 'кружки для базы', NOW);
    const result = await runtime.run(spec, THREAD, 'кружки для базы');
    expect(result.output).toBe(STILL_NONE);
    expect(gateway.requests).toHaveLength(3);
    expect(entries).toEqual([]);
  });

  test('«ещё» по шорт-листу заявки не принуждает', async () => {
    await shownBaseList();
    await noteDiscoveryIntent(store, THREAD, 'покажи ещё', NOW);
    const { gateway, runtime, spec } = scriptedRuntime(orderCalc, {}, [say(PLAIN)]);
    expect((await runtime.run(spec, THREAD, 'покажи ещё')).output).toBe(PLAIN);
    expect(gateway.requests).toHaveLength(1);
  });

  test('агент без инструмента поиска для базы не принуждается', async () => {
    await noteDiscoveryIntent(store, THREAD, 'кружки для базы', NOW);
    const { gateway, runtime, spec } = scriptedRuntime(prices, {}, [say(PLAIN)]);
    expect((await runtime.run(spec, THREAD, 'кружки для базы')).output).toBe(PLAIN);
    expect(gateway.requests).toHaveLength(1);
  });

  test('сбой чтения признаков - ход без принуждения, событие в журнале', async () => {
    configureToolSummaryGuard({
      enabled: true,
      log: (event, fields = {}) => entries.push({ event, fields }),
      required: () => Promise.reject(new Error('синтетический сбой')),
    });
    const { runtime, spec } = scriptedRuntime(orderCalc, {}, [say(PLAIN)]);
    expect((await runtime.run(spec, THREAD, 'кружки для базы')).output).toBe(PLAIN);
    expect(entries).toEqual([{ event: REQUIRED_FAILED_EVENT, fields: {} }]);
  });
});
