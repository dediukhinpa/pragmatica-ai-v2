import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { z } from 'zod';
import {
  createToolContext,
  defineTool,
  toRunSpec,
  type AgentDeclaration,
  type AnyToolDefinition,
} from '@business-ai/core';
import { MemoryWorkflowStateStore } from '@business-ai/adapters';
import { callTool, say, scriptedRuntime, type Step } from '@business-ai/testing';
import {
  TOOL_SUMMARY_FAKE_EVENT,
  TOOL_SUMMARY_FAMILIES,
  configureToolSummaryGuard,
  fakeSummaryFamily,
  summaryGuardCovers,
  toolsCalledInTurn,
  withToolCallNotes,
} from '../../src/assembly/tool-summary-guard';
import {
  noteDiscoveryIntent,
  pendingBaseRequest,
  turnDiscoveryIntent,
} from '../../src/supplier-discovery-intent';
import { MODEL_ALIAS } from '../agents/support';
import { buildPragmatika } from './support';
import { configureTurnRuntimeWrap } from '../../src/assembly/turn-runtime-wrap';
import { resetAssemblyGuards } from './guards-reset';

// Охраны сборки глобальны на весь процесс: после файла возвращаем исходное состояние.
afterAll(resetAssemblyGuards);

/** patch-154: итог инструмента без вызова инструмента не уходит сотруднику. */

const THREAD = 'order/t-154';
/** Ответ с боя (числа и формулировки - как в выдуманной концовке). */
const FAKE_DISCOVERY =
  'Показала 4 новых кандидата; 15 компаний уже есть в базе. Чтобы завести, напишите ' +
  '«заведи 1, 3». Предупреждения: сводки не по всем.';
const FAKE_SHORTLIST = 'Готово: из 21 сравнённого кандидата лучшие цены у трёх поставщиков.';
const REAL_ANSWER = 'Показала кандидатов выше: назовите номера, например «заведи 1, 3».';
const familyOf = (id: string) => {
  const family = TOOL_SUMMARY_FAMILIES.find((item) => item.id === id);
  if (family === undefined) throw new Error(`нет семейства ${id}`);
  return family;
};
const DISCOVERY = familyOf('discovery');
const SHORTLIST = familyOf('shortlist');

interface Entry {
  event: string;
  fields: Record<string, string | number>;
}
let entries: Entry[] = [];

const findSuppliersForBase = defineTool<{ query: string }, { status: string }, unknown>({
  name: 'findSuppliersForBase',
  description: 'Поиск для базы',
  inputSchema: z.object({ query: z.string() }),
  outputSchema: z.object({ status: z.string() }),
  async execute() {
    return { status: 'found' };
  },
});
const declaration: AgentDeclaration = withToolCallNotes({
  id: 'order-calc',
  prompt: 'Тест',
  tools: [findSuppliersForBase as unknown as AnyToolDefinition],
  validators: [],
  model: MODEL_ALIAS,
});

/** Текст всех сообщений запроса модели (системные блоки входят). */
const requestText = (request: unknown): string => JSON.stringify(request);

beforeEach(() => {
  entries = [];
  configureToolSummaryGuard({
    enabled: true,
    log: (event, fields = {}) => entries.push({ event, fields }),
  });
});
afterAll(() => configureToolSummaryGuard({ enabled: false }));

describe('признаки итога без вызова', () => {
  test('концовка поиска для базы с боя без вызова - поймана', () => {
    expect(fakeSummaryFamily(FAKE_DISCOVERY, new Set())?.id).toBe('discovery');
  });

  test('тот же текст после вызова инструмента - законный итог', () => {
    expect(fakeSummaryFamily(FAKE_DISCOVERY, new Set(['findSuppliersForBase']))).toBeUndefined();
  });

  test('шорт-лист «из N сравнённых» без buildShortlist - пойман, с ним - нет', () => {
    expect(fakeSummaryFamily(FAKE_SHORTLIST, new Set())?.id).toBe('shortlist');
    expect(fakeSummaryFamily(FAKE_SHORTLIST, new Set(['buildShortlist']))).toBeUndefined();
  });

  test('patch-155: итог «ещё в интернете» после showMoreSuppliers - законный', () => {
    const text = 'В интернете нашла 0 новых поставщиков: все найденные уже показаны.';
    expect(fakeSummaryFamily(text, new Set(['showMoreSuppliers']))).toBeUndefined();
    // Без вызова - по-прежнему подделка.
    expect(fakeSummaryFamily(text, new Set())?.id).toBe('discovery');
  });

  test('обычные ответы и справки не срабатывают', () => {
    const ordinary = [
      REAL_ANSWER,
      'Чтобы пополнить базу, напишите «найди поставщиков кружек для базы», затем «заведи 1, 3».',
      'В базе есть поставщики кружек, могу собрать шорт-лист по заявке.',
      'Шорт-лист - до 10 карточек; в заявке 300 шт кружек с логотипом.',
      'Нашла 2 письма от поставщика по заявке.',
      'Заявка сохранена: кружки с логотипом, 300 шт.',
    ];
    for (const text of ordinary) expect(fakeSummaryFamily(text, new Set())).toBeUndefined();
  });

  test('анкета «отправлена» без выгрузки (бой 04:25 и 04:26) - поймана, с выгрузкой - нет', () => {
    const fakes = [
      'Анкета по всей базе отправлена повторно: 1093 поставщика, 3 файла.',
      'Я вам уже отправляла анкету по всей базе сегодня.',
    ];
    for (const text of fakes) {
      expect(fakeSummaryFamily(text, new Set())?.id).toBe('supplier_form');
      expect(fakeSummaryFamily(text, new Set(['issueSupplierUpdateForm']))).toBeUndefined();
      // Другой инструмент хода (поиск карточек) анкету не оправдывает.
      expect(fakeSummaryFamily(text, new Set(['searchSupplierCards']))?.id).toBe('supplier_form');
    }
  });

  test('«отправила файл» без единого вызова - поймано, после любого инструмента - нет', () => {
    const text = 'Отправила вам файл с обновлёнными ценами.';
    expect(fakeSummaryFamily(text, new Set())?.id).toBe('action');
    expect(fakeSummaryFamily(text, new Set(['editPriceFile']))).toBeUndefined();
  });

  test('действия сотрудника и просьбы не срабатывают', () => {
    const ordinary = [
      'Анкету, которую вы отправили, проверю после загрузки.',
      'Пришлите заполненную анкету в этот чат.',
      'Вы отправили файл без листа цен: пришлите, пожалуйста, полный.',
      'Могу отправить анкету по всей базе - сделать?',
    ];
    for (const text of ordinary) expect(fakeSummaryFamily(text, new Set())).toBeUndefined();
  });

  test('семейства покрывают поиск для базы и шорт-лист', () => {
    expect(DISCOVERY.tools).toContain('findSuppliersForBase');
    expect(SHORTLIST.tools).toContain('buildShortlist');
  });
});

describe('ход с итогом без вызова', () => {
  test('run: один повтор с принуждением, модель вызывает инструмент - итог повтора', async () => {
    const steps: Step[] = [
      say(FAKE_DISCOVERY),
      callTool('c1', 'findSuppliersForBase', { query: 'кружки с логотипом' }),
      say(REAL_ANSWER),
    ];
    const { gateway, runtime, spec } = scriptedRuntime(declaration, {}, steps);
    const result = await runtime.run(spec, THREAD, 'найди поставщиков по кружкам для базы');
    expect(result.output).toBe(REAL_ANSWER);
    expect(requestText(gateway.requests[0])).not.toContain(DISCOVERY.forceText);
    expect(requestText(gateway.requests[1])).toContain('findSuppliersForBase по реплике');
    expect(entries).toEqual([
      { event: TOOL_SUMMARY_FAKE_EVENT, fields: { family: 'discovery', attempt: 1 } },
    ]);
  });

  test('run: повтор снова без вызова - честное «не получилось», не выдуманные числа', async () => {
    const { gateway, runtime, spec } = scriptedRuntime(declaration, {}, [
      say(FAKE_DISCOVERY),
      say(FAKE_DISCOVERY),
      say(FAKE_DISCOVERY),
    ]);
    const result = await runtime.run(spec, THREAD, 'найди поставщиков по кружкам для базы');
    expect(result.output).toBe(DISCOVERY.failText);
    expect(gateway.requests).toHaveLength(3);
    expect(entries.map((entry) => entry.fields['attempt'])).toEqual([1, 2, 3]);
  });

  test('stream: подделка не уходит, итог - после повтора с вызовом', async () => {
    const { runtime, spec } = scriptedRuntime(declaration, {}, [
      say(FAKE_DISCOVERY),
      callTool('c1', 'findSuppliersForBase', { query: 'кружки' }),
      say(REAL_ANSWER),
    ]);
    const done: string[] = [];
    for await (const event of runtime.stream(spec, THREAD, 'для базы кружки')) {
      if (event.type === 'done') done.push(event.result.output);
    }
    expect(done).toEqual([REAL_ANSWER]);
  });

  test('обычный ответ без вызова - один шаг, без повтора', async () => {
    const { gateway, runtime, spec } = scriptedRuntime(declaration, {}, [
      say('Пополнить базу можно анкетой Excel или «найди поставщиков X для базы».'),
    ]);
    const result = await runtime.run(spec, THREAD, 'как мне обновить базу поставщиков?');
    expect(result.output).toContain('анкетой');
    expect(gateway.requests).toHaveLength(1);
    expect(entries).toHaveLength(0);
  });

  test('законный итог после вызова в первом проходе не трогается', async () => {
    const { gateway, runtime, spec } = scriptedRuntime(declaration, {}, [
      callTool('c1', 'findSuppliersForBase', { query: 'кружки' }),
      say(FAKE_DISCOVERY),
    ]);
    const result = await runtime.run(spec, THREAD, 'для базы кружки');
    expect(result.output).toBe(FAKE_DISCOVERY);
    expect(gateway.requests).toHaveLength(2);
  });

  test('выключатель и дочерний ход: итог как есть', async () => {
    configureToolSummaryGuard({ enabled: false });
    const off = scriptedRuntime(declaration, {}, [say(FAKE_DISCOVERY)]);
    expect((await off.runtime.run(off.spec, THREAD, 'x')).output).toBe(FAKE_DISCOVERY);
    configureToolSummaryGuard({ enabled: true });
    const child = scriptedRuntime(declaration, {}, [say(FAKE_DISCOVERY)]);
    const result = await child.runtime.run(child.spec, THREAD, 'x', {
      context: { mode: 'call' },
    });
    expect(result.output).toBe(FAKE_DISCOVERY);
  });
});

describe('блок-принуждение по реплике хода', () => {
  const now = new Date('2026-12-10T04:05:25Z');

  test('просьба о базе в реплике - блок нужен, до привязки к ходу', async () => {
    const store = new MemoryWorkflowStateStore();
    await noteDiscoveryIntent(store, THREAD, 'найди поставщиков по кружкам, 300шт для базы', now);
    expect(await pendingBaseRequest(store, THREAD, now)).toBe(true);
    await turnDiscoveryIntent(store, THREAD, 1, now);
    expect(await pendingBaseRequest(store, THREAD, now)).toBe(false);
  });

  test('заявка без слов о базе - блока нет', async () => {
    const store = new MemoryWorkflowStateStore();
    await noteDiscoveryIntent(store, THREAD, 'найди поставщиков по кружкам, 300 шт', now);
    expect(await pendingBaseRequest(store, THREAD, now)).toBe(false);
  });
});

describe('сборка проекта', () => {
  test('инструменты собранных агентов отмечают вызов в ходе', async () => {
    const { app } = buildPragmatika({ ORDER_CALC_INTAKE_ENABLED: 'true' });
    const tool = app.registry.get('order-calc').tools.find((t) => t.name === 'saveIntakeRequest');
    if (tool === undefined) throw new Error('нет saveIntakeRequest');
    const threadId = 'order/assembly-154';
    const context = createToolContext({ threadId, agentId: 'order-calc', operationId: 'o' });
    // Отказ формы ввода случается до зависимостей: вызов всё равно отмечен.
    await tool.execute({ source: 'text' }, {}, context).catch(() => undefined);
    expect(toolsCalledInTurn(threadId).has('saveIntakeRequest')).toBe(true);
  });

  test('страховка покрывает ходы всех собранных агентов (спецификация как у рантайма)', () => {
    const { app } = buildPragmatika({ ORDER_CALC_INTAKE_ENABLED: 'true' });
    for (const agentId of ['order-calc', 'prices', 'documents', 'site-export']) {
      expect(summaryGuardCovers(toRunSpec(app.registry.get(agentId)))).toBe(true);
    }
  });
});

// Сборка проекта включает обёртки рантайма (текст шагов всех агентов) на весь процесс:
// возвращаем прежнее поведение, чтобы соседние файлы тестов его не унаследовали.
afterAll(() =>
  configureTurnRuntimeWrap({ enabled: false, stepTextEnabled: false, pricesAgentId: '' }),
);
