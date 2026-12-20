import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { z } from 'zod';
import { defineTool, type AgentDeclaration, type AnyToolDefinition } from '@business-ai/core';
import { MemoryWorkflowStateStore } from '@business-ai/adapters';
import { say, scriptedRuntime } from '@business-ai/testing';
import {
  DIRECT_TOOL_CALL_EVENT,
  configureDirectToolCall,
} from '../../src/assembly/direct-tool-call';
import {
  DIRECT_DISCOVERY_FAIL_TEXT,
  DIRECT_DISCOVERY_CONFIRM,
  DIRECT_DISCOVERY_RULES,
  discoveryAnswer,
  directDiscoveryPlan,
  parseDiscoveryArguments,
} from '../../src/assembly/direct-discovery-plan';
import {
  TOOL_SUMMARY_FAMILIES,
  configureToolSummaryGuard,
  withToolCallNotes,
} from '../../src/assembly/tool-summary-guard';
import { discoveryCallRequired, noteDiscoveryIntent } from '../../src/supplier-discovery-intent';
import { newDiscoveryState, saveDiscoveryState } from '../../src/supplier-discovery-state';
import { MODEL_ALIAS } from '../agents/support';
import { resetAssemblyGuards } from './guards-reset';

// Охраны сборки глобальны на весь процесс: после файла возвращаем исходное состояние.
afterAll(resetAssemblyGuards);

/** patch-157: «… для базы» / «повторно» - findSuppliersForBase вызывает код, модель не пишет. */

const THREAD = 'order/t-157-direct';
const NOW = new Date('2026-12-10T05:58:07Z');
const DISCOVERY_FAIL = TOOL_SUMMARY_FAMILIES.find((f) => f.id === 'discovery')?.failText ?? '';
/** Выдуманные ответы боя 05:57-05:58 (в истории треда). */
const FAKES = [
  'Показала 3 новых кандидата; 12 компаний уже есть в базе.',
  'Новых подходящих поставщиков нет — все найденные ранее уже показаны.',
];

interface Call {
  query: string;
  region?: string | undefined;
}
let calls: Call[] = [];
let status = 'found';
let entries: Array<{ event: string; fields: Record<string, string | number> }> = [];
let store = new MemoryWorkflowStateStore();

const findSuppliersForBase = defineTool<Call, { status: string; message: string }, unknown>({
  name: 'findSuppliersForBase',
  description: 'Поиск для базы',
  inputSchema: z.object({ query: z.string(), region: z.string().optional() }),
  outputSchema: z.object({ status: z.string(), message: z.string() }),
  async execute(input) {
    calls.push(input);
    return { status, message: 'Список показан системой.' };
  },
});
const plainTool = (name: string): AnyToolDefinition =>
  defineTool<{ q: string }, { ok: boolean }, unknown>({
    name,
    description: name,
    inputSchema: z.object({ q: z.string() }),
    outputSchema: z.object({ ok: z.boolean() }),
    async execute() {
      return { ok: true };
    },
  }) as unknown as AnyToolDefinition;

const orderCalc: AgentDeclaration = withToolCallNotes({
  id: 'order-calc',
  prompt: 'Тест 157 прямой',
  tools: [
    findSuppliersForBase as unknown as AnyToolDefinition,
    plainTool('showMoreSuppliers'),
  ],
  validators: [],
  model: MODEL_ALIAS,
});
const prices: AgentDeclaration = withToolCallNotes({
  id: 'prices',
  prompt: 'Тест 157 прямой цены',
  tools: [plainTool('editPriceFile')],
  validators: [],
  model: MODEL_ALIAS,
});

const log = (event: string, fields: Record<string, string | number> = {}): void => {
  entries.push({ event, fields });
};

function enableAll(): void {
  // Как в сборке: прямой вызов, затем страховка итога.
  configureDirectToolCall({
    enabled: true,
    planFor: (_spec, threadId) => directDiscoveryPlan(store, threadId, NOW),
    log,
  });
  configureToolSummaryGuard({
    enabled: true,
    log,
    required: async (threadId) =>
      (await discoveryCallRequired(store, threadId, NOW)) ? 'discovery' : undefined,
  });
}

function disableAll(): void {
  configureDirectToolCall({ enabled: false });
  configureToolSummaryGuard({ enabled: false });
}

/** Показанный список базы в треде (прошлый настоящий поиск). */
async function shownBaseList(query: string, region?: string): Promise<void> {
  const state = newDiscoveryState({ query, region, now: NOW });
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

type Scripted = ReturnType<typeof scriptedRuntime>;

/** История треда с выдуманными ответами прошлых ходов (страховок тогда не было). */
async function seedFakes({ runtime, spec }: Scripted): Promise<void> {
  disableAll();
  for (const fake of FAKES) {
    expect((await runtime.run(spec, THREAD, 'кружки для базы')).output).toBe(fake);
  }
  enableAll();
}

beforeEach(() => {
  calls = [];
  status = 'found';
  entries = [];
  store = new MemoryWorkflowStateStore();
  enableAll();
});
afterAll(disableAll);

describe('план прямого вызова', () => {
  test('аргументы извлекателя: товар и регион; пусто и мусор - null', () => {
    expect(parseDiscoveryArguments({ query: 'кружки с логотипом' })).toEqual({
      query: 'кружки с логотипом',
    });
    expect(parseDiscoveryArguments({ query: 'кружки', region: 'Москва' })).toEqual({
      query: 'кружки',
      region: 'Москва',
    });
    expect(parseDiscoveryArguments({})).toBeNull();
    expect(parseDiscoveryArguments(null)).toBeNull();
  });

  test('итог по статусу результата; неизвестный статус и отказ маршрута - честный отказ', () => {
    expect(discoveryAnswer({ status: 'found' })).toContain('заведи 1, 3');
    expect(discoveryAnswer({ status: 'none' })).toContain('не нашлось');
    expect(discoveryAnswer({ status: 'not_base_request' })).toBe(DIRECT_DISCOVERY_FAIL_TEXT);
    expect(discoveryAnswer('ошибка')).toBe(DIRECT_DISCOVERY_FAIL_TEXT);
  });

  test('нет просьбы - нет плана; «повторно» - запрос из показанного списка', async () => {
    await noteDiscoveryIntent(store, THREAD, 'спасибо', NOW);
    expect(await directDiscoveryPlan(store, THREAD, NOW)).toBeUndefined();
    await shownBaseList('кружки с логотипом', 'Москва');
    await noteDiscoveryIntent(store, THREAD, 'отправь повторно', NOW);
    const plan = await directDiscoveryPlan(store, THREAD, NOW);
    expect(plan?.arguments).toEqual({ query: 'кружки с логотипом', region: 'Москва' });
  });
});

describe('ход отдаёт код', () => {
  test('история с выдумками + «для базы»: поиск вызван кодом, модель извлекла товар', async () => {
    const scripted = scriptedRuntime(orderCalc, {}, [
      ...FAKES.map(say),
      say('{"yes":true}'),
      say('{"query":"кружки с логотипом"}'),
    ]);
    await seedFakes(scripted);
    const before = scripted.gateway.requests.length;
    const text = 'найди поставщиков по кружкам с логотипом, 300шт для базы';
    await noteDiscoveryIntent(store, THREAD, text, NOW);
    const result = await scripted.runtime.run(scripted.spec, THREAD, text);
    expect(calls).toEqual([{ query: 'кружки с логотипом' }]);
    expect(result.output).toContain('заведи 1, 3');
    // Два запроса к модели - подтверждение (patch-170) и извлечение: только правила и реплика,
    // без инструментов и истории.
    const requests = scripted.gateway.requests.slice(before);
    expect(requests).toHaveLength(2);
    expect(requests.every((request) => request.tools === undefined)).toBe(true);
    expect(requests[0]?.messages).toEqual([
      { role: 'system', content: DIRECT_DISCOVERY_CONFIRM },
      { role: 'user', content: text },
    ]);
    expect(requests[1]?.messages).toEqual([
      { role: 'system', content: DIRECT_DISCOVERY_RULES },
      { role: 'user', content: text },
    ]);
    expect(entries).toEqual([
      {
        event: DIRECT_TOOL_CALL_EVENT,
        fields: { tool: 'findSuppliersForBase', outcome: 'answered' },
      },
    ]);
  });

  test('stream: «повторно» по списку базы - вызов кодом, модель только подтверждает', async () => {
    const scripted = scriptedRuntime(orderCalc, {}, [
      ...FAKES.map(say),
      say('{"yes":true}'),
      say('Обычный ответ.'),
    ]);
    await seedFakes(scripted);
    await shownBaseList('кружки с логотипом');
    status = 'none';
    const before = scripted.gateway.requests.length;
    await noteDiscoveryIntent(store, THREAD, 'найди по кружкам повторно', NOW);
    const done: string[] = [];
    for await (const event of scripted.runtime.stream(scripted.spec, THREAD, 'найди повторно')) {
      if (event.type === 'done') done.push(event.result.output);
    }
    expect(calls).toEqual([{ query: 'кружки с логотипом' }]);
    expect(done).toHaveLength(1);
    expect(done[0]).toContain('не нашлось');
    expect(scripted.gateway.requests.length).toBe(before + 1);
    // Следующий ход: в истории этого хода - итог кода по результату инструмента (история
    // платформы хранит тексты реплик), а не новая выдумка модели.
    await noteDiscoveryIntent(store, THREAD, 'спасибо', NOW);
    await scripted.runtime.run(scripted.spec, THREAD, 'спасибо');
    const next = scripted.gateway.requests.at(-1)?.messages ?? [];
    expect(next.at(-2)).toEqual({ role: 'assistant', content: done[0] ?? '' });
  });

  test('товар не извлечён - честный отказ, модель больше не вызывается', async () => {
    const scripted = scriptedRuntime(orderCalc, {}, [
      say('{"yes":true}'),
      say('{}'),
      say('{"yes":true}'),
      say('{}'),
      say('{"yes":true}'),
      say('{}'),
    ]);
    await noteDiscoveryIntent(store, THREAD, 'для базы', NOW);
    const result = await scripted.runtime.run(scripted.spec, THREAD, 'для базы');
    expect(calls).toEqual([]);
    // Отказ кода, затем повтор страховки (снова через прямой вызов) - её честный отказ.
    expect(result.output).toBe(DISCOVERY_FAIL);
    // Извлечение и повтор страховки - только JSON-запросы без инструментов.
    // Порядок обёрток в процессе тестов зависит от файла: повтор либо снова извлекает, либо
    // сразу получает отказ хода - но к модели с инструментами не идёт никогда.
    expect(scripted.gateway.requests.length).toBeLessThanOrEqual(6);
    for (const request of scripted.gateway.requests) expect(request.tools).toBeUndefined();
  });

  test('patch-170: «в базу», «повторно» не про поиск - не подтверждено, поиска нет', async () => {
    await shownBaseList('пледы шерстяные');
    for (const said of [
      'добавь этого поставщика в базу: ООО Север, +7 900 000-00-00',
      'в базу пока не добавляй',
      'отправь повторно',
      'покажи письмо ещё раз',
    ]) {
      calls = [];
      const scripted = scriptedRuntime(orderCalc, {}, [say('{"yes":false}'), say('Ответ модели.')]);
      await noteDiscoveryIntent(store, THREAD, said, NOW);
      const plan = await directDiscoveryPlan(store, THREAD, NOW);
      expect([said, plan?.confirm !== undefined]).toEqual([said, true]);
      const result = await scripted.runtime.run(scripted.spec, THREAD, said);
      expect([said, result.output, calls]).toEqual([said, 'Ответ модели.', []]);
    }
  });

  test('«ещё» по шорт-листу и обычная заявка не перехватываются', async () => {
    await shownBaseList('кружки с логотипом');
    for (const text of ['покажи ещё', 'найди поставщиков по кружкам, 300 шт']) {
      const scripted = scriptedRuntime(orderCalc, {}, [say('Ответ модели.')]);
      await noteDiscoveryIntent(store, THREAD, text, NOW);
      const result = await scripted.runtime.run(scripted.spec, THREAD, text);
      expect(result.output).toBe('Ответ модели.');
      expect(calls).toEqual([]);
    }
  });

  test('агент без инструмента, дочерний ход и выключатель - модель как обычно', async () => {
    await noteDiscoveryIntent(store, THREAD, 'кружки для базы', NOW);
    const other = scriptedRuntime(prices, {}, [say('Цены.')]);
    expect((await other.runtime.run(other.spec, THREAD, 'кружки для базы')).output).toBe('Цены.');
    const child = scriptedRuntime(orderCalc, {}, [say('Дочерний.')]);
    const childResult = await child.runtime.run(child.spec, THREAD, 'кружки для базы', {
      context: { mode: 'call' },
    });
    expect(childResult.output).toBe('Дочерний.');
    configureDirectToolCall({ enabled: false });
    configureToolSummaryGuard({ enabled: false });
    const off = scriptedRuntime(orderCalc, {}, [say('Выключено.')]);
    expect((await off.runtime.run(off.spec, THREAD, 'кружки для базы')).output).toBe('Выключено.');
    expect(calls).toEqual([]);
  });
});
