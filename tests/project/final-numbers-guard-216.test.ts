import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { z } from 'zod';
import { defineTool, type AgentDeclaration, type AnyToolDefinition } from '@business-ai/core';
import { callTool, say, scriptedRuntime } from '@business-ai/testing';
import {
  FINAL_NUMBERS_REPLACED_EVENT,
  configureFinalNumbersGuard,
  mismatchOf,
  summaryOf,
} from '../../src/assembly/final-numbers-guard';
import { noteWorkbook } from '../../src/assembly/model-failure-salvage';
import {
  noteTransfer,
  resetTransferTally,
  transferTallyOf,
} from '../../src/assembly/site-budget-guard';
import { MODEL_ALIAS } from '../agents/support';

/** Числа и причины итога переноса берёт код из книги (бой b5 стенда, дословная фраза). */

const AGENT_ID = 'numbers-agent';
const THREAD = 'site/t-numbers';
const BOOK = 'wb-numbers-1';
/** Дословный ложный итог из b5: реально перенесено 20 из 20. */
const WRONG_TEXT =
  'Готово. Перенесено строк: 25 из 30, 5 не перенесены, потому что у них нет фото в каталоге. ' +
  'Файл отправлен.';
const TRUE_TEXT = 'Готово. Перенесено строк: 20 из 20. Файл отправлен.';

interface Entry {
  event: string;
  fields: Record<string, string | number>;
}
let entries: Entry[] = [];

/** Инструмент-двойник переноса: записывает итог в журнал книги, как обёртка бюджета. */
const transfer = defineTool<{ id: string }, { status: string }, unknown>({
  name: 'transferTemplateRows',
  description: 'Перенос',
  inputSchema: z.object({ id: z.string() }),
  outputSchema: z.object({ status: z.string() }),
  async execute(input) {
    noteWorkbook(THREAD, BOOK);
    noteTransfer(BOOK, { ...RESULT.current, input });
    return { status: 'ok' };
  },
});
const RESULT: { current: Record<string, unknown> } = {
  current: { rowsRead: 20, rowsTransferred: 20, rowsNotTransferred: 0 },
};
const declaration: AgentDeclaration = {
  id: AGENT_ID,
  prompt: 'Тест итога переноса',
  tools: [transfer as unknown as AnyToolDefinition],
  validators: [],
  model: MODEL_ALIAS,
};

beforeEach(() => {
  entries = [];
  resetTransferTally();
  RESULT.current = { rowsRead: 20, rowsTransferred: 20, rowsNotTransferred: 0 };
  configureFinalNumbersGuard({
    enabled: true,
    agentId: AGENT_ID,
    log: (event, fields = {}) => entries.push({ event, fields }),
  });
});
afterAll(() => configureFinalNumbersGuard({ enabled: false }));

describe('сверка итога переноса с журналом книги', () => {
  test('дословный ложный итог b5 расходится с книгой 20 из 20', () => {
    noteTransfer(BOOK, RESULT.current);
    const tally = transferTallyOf(BOOK);
    expect(tally).toBeDefined();
    if (tally === undefined) return;
    expect(mismatchOf(WRONG_TEXT, tally, 0)).toBe('rows');
    expect(mismatchOf(TRUE_TEXT, tally, 0)).toBeUndefined();
  });

  test('честные не перенесённые строки с названной кодом причиной проходят', () => {
    noteTransfer(BOOK, {
      rowsRead: 30,
      rowsTransferred: 25,
      rowsNotTransferred: 5,
      notTransferredByReason: [{ reason: 'нет фото в каталоге', count: 5 }],
    });
    const tally = transferTallyOf(BOOK);
    if (tally === undefined) throw new Error('нет журнала');
    expect(mismatchOf(WRONG_TEXT, tally, 0)).toBeUndefined();
    const invented = 'Перенесено 25 из 30, 5 не перенесены, потому что строки были пустыми.';
    expect(mismatchOf(invented, tally, 0)).toBe('reason');
    expect(mismatchOf('Перенесено 25 из 30, 4 не перенесены.', tally, 0)).toBe('not_moved');
  });

  test('«3 из 5 колонок» и текст без чисел итогом переноса не считаются', () => {
    noteTransfer(BOOK, RESULT.current);
    const tally = transferTallyOf(BOOK);
    if (tally === undefined) throw new Error('нет журнала');
    expect(mismatchOf('Заполнено 3 из 5 колонок.', tally, 0)).toBeUndefined();
    expect(mismatchOf('Всё готово, файл отправлен.', tally, 0)).toBeUndefined();
  });

  test('сводка кода называет числа и причины журнала', () => {
    noteTransfer(BOOK, {
      rowsRead: 30,
      rowsTransferred: 25,
      rowsNotTransferred: 5,
      notTransferredByReason: [{ reason: 'нет фото в каталоге', count: 5 }],
    });
    const tally = transferTallyOf(BOOK);
    if (tally === undefined) throw new Error('нет журнала');
    expect(summaryOf(tally)).toBe(
      'Перенесено 25 из 30 строк источника, не перенесено 5: нет фото в каталоге.',
    );
  });
});

describe('ход агента сайта', () => {
  test('run: ложный итог заменяется сводкой кода', async () => {
    const { runtime, spec } = scriptedRuntime(declaration, {}, [
      callTool('c0', 'transferTemplateRows', { id: BOOK }),
      say(WRONG_TEXT),
    ]);
    const result = await runtime.run(spec, THREAD, 'перенеси');
    expect(result.output).toBe('Перенесено 20 из 20 строк источника, пропусков нет.');
    expect(entries).toEqual([
      { event: FINAL_NUMBERS_REPLACED_EVENT, fields: { agent: AGENT_ID, kind: 'rows' } },
    ]);
  });

  test('run: верный итог не трогается', async () => {
    const { runtime, spec } = scriptedRuntime(declaration, {}, [
      callTool('c0', 'transferTemplateRows', { id: BOOK }),
      say(TRUE_TEXT),
    ]);
    const result = await runtime.run(spec, THREAD, 'перенеси');
    expect(result.output).toBe(TRUE_TEXT);
    expect(entries).toHaveLength(0);
  });

  test('stream: ложные числа не уходят дельтами, done несёт сводку', async () => {
    const { runtime, spec } = scriptedRuntime(declaration, {}, [
      callTool('c0', 'transferTemplateRows', { id: BOOK }),
      say(WRONG_TEXT),
    ]);
    const texts: string[] = [];
    let done = '';
    for await (const event of runtime.stream(spec, THREAD, 'перенеси')) {
      if (event.type === 'text_delta') texts.push(event.text);
      if (event.type === 'done') done = event.result.output;
    }
    expect(done).toBe('Перенесено 20 из 20 строк источника, пропусков нет.');
    expect(texts.join('')).not.toContain('25 из 30');
  });

  test('ход без переноса: любой текст проходит', async () => {
    const { runtime, spec } = scriptedRuntime(declaration, {}, [say(WRONG_TEXT)]);
    const result = await runtime.run(spec, 'site/t-none', 'привет');
    expect(result.output).toBe(WRONG_TEXT);
  });
});
