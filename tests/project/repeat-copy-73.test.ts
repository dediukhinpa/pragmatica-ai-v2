import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { z } from 'zod';
import { defineTool, type AgentDeclaration, type AnyToolDefinition } from '@business-ai/core';
import { callTool, say, scriptedRuntime } from '@business-ai/testing';
import { noteWorkbook } from '../../src/assembly/model-failure-salvage';
import {
  noteTransfer,
  resetTransferTally,
} from '../../src/assembly/site-budget-guard';
import {
  TOOL_SUMMARY_FAKE_EVENT,
  configureToolSummaryGuard,
  withToolCallNotes,
} from '../../src/assembly/tool-summary-guard';
import { MODEL_ALIAS } from '../agents/support';

/**
 * Патч 73 (бой site/2508): тот же запрос с теми же файлами второй раз - модель копирует прошлый
 * итог из истории. Первая попытка получает блок «прошлые итоги не относятся», повторы идут без
 * истории (граница сессии) и с блоком фактов из кода; до двух повторов, затем честный отказ.
 * Запросы и файлы выдуманные.
 */

const THREAD = 'site/t-73';
const BOOK = 'wb-73';
const PAST_RESULT = 'ПРОШЛЫЙ-ИТОГ-73: файл отправлен, 20 позиций.';
const FAKE = 'Отправила вам файл с обновлёнными ценами.';
const REAL = 'Готово, файл с заполненным шаблоном отправлен выше.';
const ATTACHED =
  'заполни шаблон по файлам. Сотрудник прислал в чат файл «прайс-пример.xlsx» (16.12 10:00).';
const FRESH_MARK = 'к ЭТОМУ запросу не относятся';
const FACTS_MARK = 'Повтор идёт без прошлых ответов бота';

interface Entry {
  event: string;
  fields: Record<string, string | number>;
}
let entries: Entry[] = [];

const sendTemplateFile = defineTool<{ name: string }, { status: string }, unknown>({
  name: 'sendTemplateFile',
  description: 'Отправка файла',
  inputSchema: z.object({ name: z.string() }),
  outputSchema: z.object({ status: z.string() }),
  async execute() {
    return { status: 'sent' };
  },
});

const declarationOf = (id: string): AgentDeclaration =>
  withToolCallNotes({
    id,
    prompt: 'Тест',
    tools: [sendTemplateFile as unknown as AnyToolDefinition],
    validators: [],
    model: MODEL_ALIAS,
  });

const text = (request: unknown): string => JSON.stringify(request);

beforeEach(() => {
  entries = [];
  resetTransferTally();
  configureToolSummaryGuard({
    enabled: true,
    log: (event, fields = {}) => entries.push({ event, fields }),
  });
});
afterAll(() => configureToolSummaryGuard({ enabled: false }));

describe('тот же запрос с теми же файлами подряд', () => {
  test('1-я и 2-я попытки пересказывают, 3-я без истории идёт в инструмент', async () => {
    const { gateway, runtime, spec } = scriptedRuntime(declarationOf('site-export'), {}, [
      callTool('c0', 'sendTemplateFile', { name: 'a' }),
      say(PAST_RESULT),
      say(FAKE),
      say(FAKE),
      callTool('c1', 'sendTemplateFile', { name: 'b' }),
      say(REAL),
    ]);
    await runtime.run(spec, THREAD, ATTACHED);
    const second = await runtime.run(spec, THREAD, ATTACHED);
    expect(second.output).toBe(REAL);
    // Первая попытка 2-го запроса: история на месте + блок «прошлые итоги не относятся».
    const first = text(gateway.requests[2]);
    expect(first).toContain(PAST_RESULT);
    expect(first).toContain(FRESH_MARK);
    // Повторы: прошлых итогов бота нет, факты из кода и текущий запрос с файлом есть.
    for (const index of [3, 4]) {
      const retry = text(gateway.requests[index]);
      expect(retry).not.toContain(PAST_RESULT);
      expect(retry).toContain(FACTS_MARK);
      expect(retry).toContain('прайс-пример.xlsx');
    }
    expect(entries.map((entry) => entry.fields['attempt'])).toEqual([1, 2]);
    expect(entries[0]?.event).toBe(TOOL_SUMMARY_FAKE_EVENT);
  });

  test('подделка во всех попытках: честный отказ после трёх', async () => {
    const { gateway, runtime, spec } = scriptedRuntime(declarationOf('site-export'), {}, [
      say(FAKE),
      say(FAKE),
      say(FAKE),
    ]);
    const result = await runtime.run(spec, THREAD, ATTACHED);
    expect(result.output).toContain('Не получилось');
    expect(gateway.requests).toHaveLength(3);
    expect(entries.map((entry) => entry.fields['attempt'])).toEqual([1, 2, 3]);
  });
});

describe('короткие реплики после отправленного файла', () => {
  test('«покажи файл»: блок первой попытки, повтор с прошлой репликой сотрудника', async () => {
    const { gateway, runtime, spec } = scriptedRuntime(declarationOf('site-export'), {}, [
      callTool('c0', 'sendTemplateFile', { name: 'a' }),
      say(PAST_RESULT),
      say(FAKE),
      callTool('c1', 'sendTemplateFile', { name: 'b' }),
      say(REAL),
    ]);
    await runtime.run(spec, THREAD, ATTACHED);
    const result = await runtime.run(spec, THREAD, 'покажи файл');
    expect(result.output).toBe(REAL);
    expect(text(gateway.requests[2])).toContain(FRESH_MARK);
    const retry = text(gateway.requests[3]);
    expect(retry).not.toContain(PAST_RESULT);
    expect(retry).toContain('покажи файл');
    expect(retry).toContain('прайс-пример.xlsx');
  });

  test('«продолжай» после 200 из 214: в повторе строка продолжения из кода', async () => {
    noteWorkbook(THREAD, BOOK);
    noteTransfer(BOOK, {
      rowsRead: 200,
      rowsTransferred: 200,
      rowsNotTransferred: 0,
      nextRow: 201,
    });
    const { gateway, runtime, spec } = scriptedRuntime(declarationOf('site-export'), {}, [
      say(FAKE),
      callTool('c1', 'sendTemplateFile', { name: 'b' }),
      say(REAL),
    ]);
    const result = await runtime.run(spec, THREAD, 'продолжай');
    expect(result.output).toBe(REAL);
    expect(text(gateway.requests[1])).toContain('продолжить со строки 201');
  });
});

describe('обычные ходы не меняются', () => {
  test.each(['prices', 'order-calc'])('%s: ответ без инструмента - один шаг', async (id) => {
    const { gateway, runtime, spec } = scriptedRuntime(declarationOf(id), {}, [
      say('Сейчас в базе три поставщика, остальное уточните.'),
    ]);
    const result = await runtime.run(spec, `${id}/t-73`, 'сколько у нас поставщиков?');
    expect(result.output).toContain('три поставщика');
    expect(gateway.requests).toHaveLength(1);
    expect(text(gateway.requests[0])).not.toContain(FRESH_MARK);
    expect(entries).toHaveLength(0);
  });

  test('без вложений и без просьбы про файл блока первой попытки нет', async () => {
    const { gateway, runtime, spec } = scriptedRuntime(declarationOf('site-export'), {}, [
      say('Пожалуйста.'),
    ]);
    await runtime.run(spec, THREAD, 'спасибо');
    expect(text(gateway.requests[0])).not.toContain(FRESH_MARK);
  });
});
