import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { z } from 'zod';
import {
  defineTool,
  writeState,
  type AgentDeclaration,
  type AnyToolDefinition,
} from '@business-ai/core';
import { MemoryWorkflowStateStore } from '@business-ai/adapters';
import { callTool, say, scriptedRuntime } from '@business-ai/testing';
import { configureDirectToolCall } from '../../src/assembly/direct-tool-call';
import {
  REFINE_FAIL_TEXT,
  REFINE_FAMILY_ID,
  clearRefineRetry,
  directRefinePlan,
  markRefineRetry,
  refineRebuildRequired,
} from '../../src/assembly/refine-rebuild';
import {
  TOOL_SUMMARY_FAMILIES,
  configureToolSummaryGuard,
  withToolCallNotes,
} from '../../src/assembly/tool-summary-guard';
import { saveProposal } from '../../src/agents/order-calc/state';
import { SEARCH_MODE_NAMESPACE } from '../../src/search-mode-intent';
import { MODEL_ALIAS } from '../agents/support';
import { buildOrderDeps, type OrderTestDeps } from '../agents/order-support';
import { resetAssemblyGuards } from './guards-reset';

// Охраны сборки глобальны на весь процесс: после файла возвращаем исходное состояние.
afterAll(resetAssemblyGuards);

/**
 * S6.3 (живой прогон): «ищем, кто делает по индивидуальному дизайну, а не продает готовые».
 * Чтение верное, справка «пересобери подбор» поставлена, но модель позвала searchDiskContent и
 * пересказала старый список. Ход не заканчивается без buildShortlist по заявке; старый пересказ
 * сотруднику не уходит; повтор один. S6.5: список «только база» по тем же условиям уже показан.
 */
const THREAD = 'order/s63';
const REQUEST_ID = 'req-s63';
const NOW = new Date('2026-12-20T20:00:00Z');
const OLD_LIST = 'Вот список поставщиков, который я собрала раньше: 1. 3D Folio, 2. Астарта.';
const NEW_LIST = 'Пересобрала подбор: 1. Мастерская Пример (под заказ).';
const FAMILY = TOOL_SUMMARY_FAMILIES.find((item) => item.id === REFINE_FAMILY_ID);

let deps: OrderTestDeps;
let calls: string[] = [];

const tool = (name: string, endsTurn = false): AnyToolDefinition =>
  defineTool<Record<string, unknown>, Record<string, unknown>, unknown>({
    name,
    description: name,
    inputSchema: z.object({}).passthrough(),
    outputSchema: z.object({}).passthrough(),
    ...(endsTurn ? { endsTurn: true } : {}),
    async execute(input) {
      calls.push(`${name}:${JSON.stringify(input)}`);
      if (name === 'buildShortlist') return { requestId: REQUEST_ID, version: 'v1' };
      return name === 'askManagerToChoose' ? { asked: true } : { status: 'ok' };
    },
  }) as unknown as AnyToolDefinition;

const orderCalc: AgentDeclaration = withToolCallNotes({
  id: 'order-calc',
  prompt: 'Тест S6.3',
  tools: [
    tool('searchDiskContent'),
    tool('searchKnowledgeSuppliers'),
    tool('searchWeb'),
    tool('buildShortlist'),
    tool('askManagerToChoose', true),
  ],
  validators: [],
  model: MODEL_ALIAS,
});

async function pend(kind: 'refine' | 'web' | 'base', extra: Record<string, unknown> = {}) {
  await writeState(deps.state, SEARCH_MODE_NAMESPACE, THREAD, {
    requestId: REQUEST_ID,
    kind,
    at: NOW.toISOString(),
    ...extra,
  });
}

function configure(): void {
  configureToolSummaryGuard({
    enabled: true,
    required: async () =>
      (await refineRebuildRequired(deps.state, deps, THREAD, NOW)) === undefined
        ? undefined
        : REFINE_FAMILY_ID,
  });
}

beforeEach(async () => {
  deps = await buildOrderDeps({ request: null });
  calls = [];
  clearRefineRetry(THREAD);
  configureDirectToolCall({ enabled: false });
  configure();
});

describe('S6.3: ход по уточнению заявки обязан пересобрать подбор', () => {
  test('посторонний инструмент и пересказ старого списка - повтор, новый список', async () => {
    await pend('refine');
    const { gateway, runtime, spec } = scriptedRuntime(orderCalc, {}, [
      callTool('c1', 'searchDiskContent', { query: 'календари' }),
      say(OLD_LIST),
      callTool('c2', 'buildShortlist', { requestId: REQUEST_ID }),
      say(NEW_LIST),
    ]);
    const result = await runtime.run(spec, THREAD, 'ищем, кто делает по индивидуальному дизайну');
    expect(result.output).toBe(NEW_LIST);
    expect(result.output).not.toContain('3D Folio');
    expect(JSON.stringify(gateway.requests[2])).toContain(FAMILY?.forceText ?? 'нет семейства');
    expect(calls.some((line) => line.startsWith('buildShortlist'))).toBe(true);
  });

  test('stream: пересказ старого списка сотруднику не уходит дельтами', async () => {
    await pend('refine');
    const { runtime, spec } = scriptedRuntime(orderCalc, {}, [
      callTool('c1', 'searchDiskContent', { query: 'календари' }),
      say(OLD_LIST),
      callTool('c2', 'buildShortlist', { requestId: REQUEST_ID }),
      say(NEW_LIST),
    ]);
    const shown: string[] = [];
    for await (const event of runtime.stream(spec, THREAD, 'ищем, кто делает под заказ')) {
      if (event.type === 'text_delta') shown.push(event.text);
    }
    expect(shown.join('')).not.toContain('3D Folio');
  });

  test('повтор снова без пересбора - честная фраза, не больше одного повтора', async () => {
    await pend('refine');
    const { gateway, runtime, spec } = scriptedRuntime(orderCalc, {}, [
      callTool('c1', 'searchDiskContent', { query: 'календари' }),
      say(OLD_LIST),
      say(OLD_LIST),
      say(OLD_LIST),
    ]);
    const result = await runtime.run(spec, THREAD, 'ищем, кто делает под заказ');
    expect(result.output).toBe(REFINE_FAIL_TEXT);
    expect(gateway.requests).toHaveLength(3);
  });

  test('модель сама пересобрала - повтора нет', async () => {
    await pend('refine');
    const { gateway, runtime, spec } = scriptedRuntime(orderCalc, {}, [
      callTool('c1', 'buildShortlist', { requestId: REQUEST_ID }),
      say(NEW_LIST),
    ]);
    const result = await runtime.run(spec, THREAD, 'ищем, кто делает под заказ');
    expect(result.output).toBe(NEW_LIST);
    expect(gateway.requests).toHaveLength(2);
  });

  test('нет уточнения (вопрос, выбор, файл, контакты, «ещё») - не принуждает', async () => {
    const { gateway, runtime, spec } = scriptedRuntime(orderCalc, {}, [say('Берём 1 и 3.')]);
    const result = await runtime.run(spec, THREAD, 'берём 1 и 3');
    expect(result.output).toBe('Берём 1 и 3.');
    expect(gateway.requests).toHaveLength(1);
  });

  test('уточнение устарело - не принуждает', async () => {
    await writeState(deps.state, SEARCH_MODE_NAMESPACE, THREAD, {
      requestId: REQUEST_ID,
      kind: 'refine',
      at: new Date(NOW.getTime() - 3_600_000).toISOString(),
    });
    expect(await refineRebuildRequired(deps.state, deps, THREAD, NOW)).toBeUndefined();
  });
});

describe('повтор отдаёт пересбор коду', () => {
  const names = (...items: string[]): ReadonlySet<string> => new Set(items);

  test('без отметки повтора плана нет', async () => {
    await pend('refine');
    expect(
      await directRefinePlan(deps.state, THREAD, NOW, names('buildShortlist')),
    ).toBeUndefined();
  });

  test('refine: база, интернет, список, показ; список без source', async () => {
    await pend('refine');
    markRefineRetry(THREAD);
    const plan = await directRefinePlan(
      deps.state,
      THREAD,
      NOW,
      names('searchKnowledgeSuppliers', 'searchWeb', 'buildShortlist', 'askManagerToChoose'),
    );
    expect(plan?.tool).toBe('searchKnowledgeSuppliers');
    const next = plan?.next;
    expect(await next?.([{}])).toEqual({ tool: 'searchWeb', arguments: { requestId: REQUEST_ID } });
    expect(await next?.([{}, {}])).toEqual({
      tool: 'buildShortlist',
      arguments: { requestId: REQUEST_ID },
    });
    expect(await next?.([{}, {}, { version: 'v9' }])).toEqual({
      tool: 'askManagerToChoose',
      arguments: { requestId: REQUEST_ID, version: 'v9' },
    });
    expect(await next?.([{}, {}, { version: 'v9' }, {}])).toBeUndefined();
  });

  test('web и base: свой источник и source в buildShortlist', async () => {
    markRefineRetry(THREAD);
    await pend('web');
    const webTools = names('searchWeb', 'buildShortlist', 'askManagerToChoose');
    const web = await directRefinePlan(deps.state, THREAD, NOW, webTools);
    expect(web?.tool).toBe('searchWeb');
    expect(await web?.next?.([{}])).toEqual({
      tool: 'buildShortlist',
      arguments: { requestId: REQUEST_ID, source: 'web' },
    });
    await pend('base');
    const baseTools = names('searchKnowledgeSuppliers', 'buildShortlist', 'askManagerToChoose');
    const base = await directRefinePlan(deps.state, THREAD, NOW, baseTools);
    expect(await base?.next?.([{}])).toEqual({
      tool: 'buildShortlist',
      arguments: { requestId: REQUEST_ID, source: 'base' },
    });
  });

  test('ход: пересбор вызовами кода, модель не пишет, старый пересказ не показан', async () => {
    await pend('refine');
    configureDirectToolCall({
      enabled: true,
      planFor: async (spec, threadId) =>
        directRefinePlan(
          deps.state,
          threadId,
          NOW,
          new Set(spec.tools.map((item) => item.name)),
        ),
    });
    const { runtime, spec } = scriptedRuntime(orderCalc, {}, [
      callTool('c1', 'searchDiskContent', { query: 'календари' }),
      say(OLD_LIST),
      say('Запас сценария: итог после показа списка кодом.'),
    ]);
    const result = await runtime.run(spec, THREAD, 'ищем, кто делает под заказ');
    expect(result.output).not.toContain('3D Folio');
    const names = calls.map((line) => line.split(':')[0]);
    expect(names).toEqual([
      'searchDiskContent',
      'searchKnowledgeSuppliers',
      'searchWeb',
      'buildShortlist',
      'askManagerToChoose',
    ]);
  });
});

describe('S6.5: список «только база» по тем же условиям уже показан', () => {
  async function shownBaseList(webStatus: string): Promise<void> {
    await saveProposal(deps, {
      requestId: REQUEST_ID,
      version: 'v1',
      createdAt: NOW.toISOString(),
      managerThreadId: 'mgr',
      truncated: 0,
      compared: 1,
      sources: [
        { source: 'knowledge', status: 'ok' },
        { source: 'web', status: webStatus },
      ],
      entries: [
        { supplierId: 's1', name: 'Поставщик', sources: ['knowledge'], score: 1, references: [] },
      ],
    } as never);
  }

  test('только источник, список из базы показан - пересбор не обязателен', async () => {
    await shownBaseList('not_searched');
    await pend('base', { oneC: true, sourceOnly: true });
    expect(await refineRebuildRequired(deps.state, deps, THREAD, NOW)).toBeUndefined();
  });

  test('показанный список не только из базы - пересбор обязателен', async () => {
    await shownBaseList('ok');
    await pend('base', { oneC: true, sourceOnly: true });
    expect(await refineRebuildRequired(deps.state, deps, THREAD, NOW)).toBe(REQUEST_ID);
  });

  test('списка нет - пересбор обязателен', async () => {
    await pend('base', { oneC: true, sourceOnly: true });
    expect(await refineRebuildRequired(deps.state, deps, THREAD, NOW)).toBe(REQUEST_ID);
  });

  test('реплика меняла и условия (нет sourceOnly) - пересбор обязателен', async () => {
    await shownBaseList('not_searched');
    await pend('base', { oneC: true });
    expect(await refineRebuildRequired(deps.state, deps, THREAD, NOW)).toBe(REQUEST_ID);
  });

  test('ход без инструментов проходит без повтора', async () => {
    await shownBaseList('not_searched');
    await pend('base', { oneC: true, sourceOnly: true });
    const { gateway, runtime, spec } = scriptedRuntime(orderCalc, {}, [
      say('1С у нас не подключена, поиск идёт по нашей базе; список выше собран по ней.'),
    ]);
    const result = await runtime.run(spec, THREAD, 'давай начнем с 1С');
    expect(result.output).toContain('1С у нас не подключена');
    expect(gateway.requests).toHaveLength(1);
  });
});
