import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { z } from 'zod';
import { defineTool, type AgentDeclaration, type AnyToolDefinition } from '@business-ai/core';
import { callTool, say, scriptedRuntime } from '@business-ai/testing';
import {
  TOOL_SUMMARY_FAKE_EVENT,
  TOOL_SUMMARY_FAMILIES,
  configureToolSummaryGuard,
  fakeSummaryFamily,
  withToolCallNotes,
} from '../../src/assembly/tool-summary-guard';
import { MODEL_ALIAS } from '../agents/support';
import { resetAssemblyGuards } from './guards-reset';

// Охраны сборки глобальны на весь процесс: после файла возвращаем исходное состояние.
afterAll(resetAssemblyGuards);

/** Бой site/1952, 16.12: «это не шаблон, пришлите шаблон» без попытки открыть книгу. */

const THREAD = 'order/t-refusal-194';
const FAMILY = TOOL_SUMMARY_FAMILIES.find((item) => item.id === 'template_refusal');
const REFUSAL = 'Это не шаблон, пришлите, пожалуйста, шаблон для заполнения.';
const SITE_TOOLS = new Set(['openChatTemplate', 'prepareCleanTemplate', 'reopenLastWorkbook']);
const DOCS_TOOLS = new Set(['createFile']);

interface Entry {
  event: string;
  fields: Record<string, string | number>;
}
let entries: Entry[] = [];

function stub(name: string): AnyToolDefinition {
  return defineTool<Record<string, never>, { status: string }, unknown>({
    name,
    description: name,
    inputSchema: z.object({}),
    outputSchema: z.object({ status: z.string() }),
    async execute() {
      return { status: 'not_found' };
    },
  }) as unknown as AnyToolDefinition;
}
function declare(id: string, names: string[]): AgentDeclaration {
  return withToolCallNotes({
    id,
    prompt: `Тест ${id}`,
    tools: names.map(stub),
    validators: [],
    model: MODEL_ALIAS,
  });
}
const siteAgent = declare('refusal-site', [...SITE_TOOLS]);
const docsAgent = declare('refusal-docs', [...DOCS_TOOLS]);

beforeEach(() => {
  entries = [];
  configureToolSummaryGuard({
    enabled: true,
    log: (event, fields = {}) => entries.push({ event, fields }),
  });
});
afterAll(() => configureToolSummaryGuard({ enabled: false }));

describe('признак отказа «пришлите шаблон»', () => {
  test('формулировки отказа ловятся у агента с инструментами книги', () => {
    const texts = [
      REFUSAL,
      'Пришлите шаблон, и я заполню 30 позиций.',
      'Не вижу присланный файл, отправьте его ещё раз.',
      'Загрузите, пожалуйста, нужный шаблон сайта.',
    ];
    for (const text of texts) {
      expect(fakeSummaryFamily(text, new Set(), undefined, SITE_TOOLS)?.id).toBe(
        'template_refusal',
      );
    }
  });

  test('вызов любого из трёх инструментов оправдывает отказ', () => {
    for (const tool of SITE_TOOLS) {
      expect(fakeSummaryFamily(REFUSAL, new Set([tool]), undefined, SITE_TOOLS)).toBeUndefined();
    }
    // Вызов постороннего инструмента не оправдывает.
    expect(
      fakeSummaryFamily(REFUSAL, new Set(['readThing']), undefined, SITE_TOOLS)?.id,
    ).toBe('template_refusal');
  });

  test('агент без инструментов книги не затрагивается; обычный отчёт не отказ', () => {
    expect(fakeSummaryFamily(REFUSAL, new Set(), undefined, DOCS_TOOLS)).toBeUndefined();
    expect(fakeSummaryFamily(REFUSAL, new Set())).toBeUndefined();
    const report = 'Добавила 30 позиций в тот же файл, строки 32-61.';
    expect(fakeSummaryFamily(report, new Set(), undefined, SITE_TOOLS)).toBeUndefined();
    expect(FAMILY).toBeDefined();
  });
});

describe('ход с отказом без вызова', () => {
  test('run: повтор с принуждением зовёт reopenLastWorkbook - итог повтора', async () => {
    const { gateway, runtime, spec } = scriptedRuntime(siteAgent, {}, [
      say(REFUSAL),
      callTool('c1', 'reopenLastWorkbook', {}),
      say('Открыла прежний файл, дописала 30 позиций.'),
    ]);
    const result = await runtime.run(spec, THREAD, 'заполни 30 шт');
    expect(result.output).toContain('дописала 30 позиций');
    expect(JSON.stringify(gateway.requests[gateway.requests.length - 1])).toContain(
      'reopenLastWorkbook',
    );
    expect(entries).toEqual([
      { event: TOOL_SUMMARY_FAKE_EVENT, fields: { family: 'template_refusal', attempt: 1 } },
    ]);
  });

  test('run: повтор снова без вызова - честный отказ кодом, ход повторён дважды', async () => {
    const { runtime, spec } = scriptedRuntime(siteAgent, {}, [
      say(REFUSAL),
      say(REFUSAL),
      say(REFUSAL),
    ]);
    const result = await runtime.run(spec, THREAD, 'заполни 30 шт');
    expect(result.output).toBe(FAMILY?.failText ?? '');
    expect(entries.map((entry) => entry.fields['attempt'])).toEqual([1, 2, 3]);
  });

  test('run: вызвал reopenLastWorkbook, получил not_found - просьба прислать законна', async () => {
    const { runtime, spec } = scriptedRuntime(siteAgent, {}, [
      callTool('c0', 'reopenLastWorkbook', {}),
      say('Прежнего файла нет. Пришлите, пожалуйста, шаблон.'),
    ]);
    const result = await runtime.run(spec, THREAD, 'заполни 30 шт');
    expect(result.output).toContain('Пришлите, пожалуйста, шаблон');
    expect(entries).toEqual([]);
  });

  test('run: агент без инструментов книги - просьба прислать шаблон проходит', async () => {
    const { runtime, spec } = scriptedRuntime(docsAgent, {}, [say(REFUSAL)]);
    const result = await runtime.run(spec, THREAD, 'нужен договор');
    expect(result.output).toBe(REFUSAL);
    expect(entries).toEqual([]);
  });

  test('stream: отказ не уходит сотруднику', async () => {
    const { runtime, spec } = scriptedRuntime(siteAgent, {}, [
      say(REFUSAL),
      callTool('c1', 'reopenLastWorkbook', {}),
      say('Готово: дописала позиции.'),
    ]);
    const done: string[] = [];
    for await (const event of runtime.stream(spec, THREAD, 'заполни 30 шт')) {
      if (event.type === 'done') done.push(event.result.output);
    }
    expect(done).toEqual(['Готово: дописала позиции.']);
  });
});
