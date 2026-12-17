import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { z } from 'zod';
import { defineTool, type AgentDeclaration, type AnyToolDefinition } from '@business-ai/core';
import { callTool, say, scriptedRuntime } from '@business-ai/testing';
import {
  FINAL_NUMBERS_REPLACED_EVENT,
  configureFinalNumbersGuard,
  guardedStream,
  mismatchOf,
  summaryOf,
} from '../../src/assembly/final-numbers-guard';
import { noteWorkbook } from '../../src/assembly/model-failure-salvage';
import {
  noteTransfer,
  resetTransferTally,
  transferTallyOf,
  type TransferTally,
} from '../../src/assembly/site-budget-guard';
import type { AgentEvent, AgentRunResult, AgentRunSpec } from '@business-ai/core';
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

/** Журнал книги с итогом переноса `row` (после сброса). */
function tallyWith(...rows: Array<Record<string, unknown>>): TransferTally {
  for (const row of rows) noteTransfer(BOOK, row);
  const tally = transferTallyOf(BOOK);
  if (tally === undefined) throw new Error('нет журнала');
  return tally;
}

describe('ложные срабатывания: честный итог не заменяется', () => {
  test('«3 из 5 колонок в каждой строке» и «из N файлов» - не итог переноса', () => {
    const tally = tallyWith({ rowsRead: 20, rowsTransferred: 20, rowsNotTransferred: 0 });
    for (const text of [
      'Заполнено 3 из 5 колонок в каждой строке.',
      'Перенесено 20 строк. Обработано 2 из 3 листов.',
      'Прочитано 1 из 2 файлов со строками товаров.',
    ]) {
      expect(mismatchOf(text, tally, 0)).toBeUndefined();
    }
  });

  test('номера строк и столбцов рядом с «не перенесено» - не счётчик', () => {
    const tally = tallyWith({ rowsRead: 20, rowsTransferred: 20, rowsNotTransferred: 0 });
    for (const text of [
      'Не перенесены строки 5, 9.',
      'Столбец 4 не перенесён.',
      'Пропущено: строка 12.',
      'Не перенесены позиции 7 и 11.',
    ]) {
      expect(mismatchOf(text, tally, 0)).toBeUndefined();
    }
  });

  test('«25 строк из 30» сверяется, верная форма проходит', () => {
    const tally = tallyWith({ rowsRead: 30, rowsTransferred: 25, rowsNotTransferred: 5 });
    expect(mismatchOf('Перенесено 25 строк из 30.', tally, 0)).toBeUndefined();
    expect(mismatchOf('Перенесено 25 из 30 строк.', tally, 0)).toBeUndefined();
    expect(mismatchOf('Перенесено 24 из 30 строк.', tally, 0)).toBe('rows');
  });

  test('перенос по частям: «150 из 214, осталось 64» не заменяется', () => {
    const tally = tallyWith({
      rowsRead: 150,
      rowsTransferred: 150,
      rowsNotTransferred: 0,
      nextRow: 151,
    });
    const text = 'Перенесено 150 из 214, осталось 64. Напишите «продолжи».';
    expect(mismatchOf(text, tally, 0)).toBeUndefined();
  });

  test('итог по нескольким ходам: всего 50 из 60 по сумме вызовов', () => {
    const tally = tallyWith(
      { rowsRead: 30, rowsTransferred: 25, rowsNotTransferred: 5, nextRow: 31 },
      { rowsRead: 30, rowsTransferred: 25, rowsNotTransferred: 5 },
    );
    expect(mismatchOf('Всего перенесено 50 из 60 строк.', tally, 0)).toBeUndefined();
    expect(mismatchOf('В этом ходе перенесено 25 из 30 строк.', tally, 1)).toBeUndefined();
    expect(mismatchOf('Всего перенесено 55 из 60 строк.', tally, 0)).toBe('rows');
  });
});

const SPEC = { id: AGENT_ID } as unknown as AgentRunSpec;
const DONE_RESULT = { threadId: THREAD, status: 'completed', output: TRUE_TEXT } as AgentRunResult;

async function collect(
  source: AsyncIterable<AgentEvent>,
): Promise<{ events: AgentEvent[]; error?: unknown }> {
  const events: AgentEvent[] = [];
  try {
    for await (const event of source) events.push(event);
  } catch (error) {
    return { events, error };
  }
  return { events };
}

describe('поток охраны', () => {
  test('верный итог: дельты проходят как были', async () => {
    noteWorkbook(THREAD, BOOK);
    noteTransfer(BOOK, RESULT.current);
    const inner = (async function* () {
      yield { type: 'text_delta', text: 'Готово. ' } as AgentEvent;
      yield { type: 'text_delta', text: 'Перенесено 20 из 20 строк.' } as AgentEvent;
      yield { type: 'done', result: { ...DONE_RESULT, output: TRUE_TEXT } } as AgentEvent;
    })();
    const { events } = await collect(guardedStream(SPEC, THREAD, inner));
    expect(events.map((event) => event.type)).toEqual(['text_delta', 'text_delta', 'done']);
  });

  test('ошибка рантайма: удержанный текст отдаётся, исключение идёт дальше', async () => {
    const inner = (async function* () {
      yield { type: 'text_delta', text: 'Часть ответа' } as AgentEvent;
      throw new Error('сбой');
    })();
    const { events, error } = await collect(guardedStream(SPEC, THREAD, inner));
    expect(events.map((event) => event.type)).toEqual(['text_delta']);
    expect(error).toBeInstanceOf(Error);
  });

  test('отмена потребителем не виснет', async () => {
    const inner = (async function* () {
      yield { type: 'text_delta', text: 'a' } as AgentEvent;
      yield { type: 'text_delta', text: 'b' } as AgentEvent;
    })();
    for await (const event of guardedStream(SPEC, THREAD, inner)) {
      expect(event.type).toBeDefined();
      break;
    }
  });
});

describe('повторы переноса (retry): сверка с числом строк книги', () => {
  const retried = (): TransferTally =>
    tallyWith(
      { rowsRead: 6, rowsTransferred: 6, rowsNotTransferred: 0 },
      { rowsRead: 20, rowsTransferred: 20, rowsNotTransferred: 0 },
    );

  test('«6 из 6» замещённой попытки не проходит при 20 строках в книге', () => {
    const tally = retried();
    expect(mismatchOf('Перенесено 6 из 6 строк.', tally, 0, 20)).toBe('rows');
    expect(mismatchOf('Перенесено 20 из 20 строк.', tally, 0, 20)).toBeUndefined();
  });

  test('сводка берёт строки книги, а не сумму попыток', () => {
    expect(summaryOf(retried(), 20)).toBe('Перенесено 20 из 20 строк источника, пропусков нет.');
  });

  test('без числа строк книги работает прежняя сверка', () => {
    expect(mismatchOf('Перенесено 6 из 6 строк.', retried(), 0)).toBeUndefined();
  });

  test('run: итог с числом попытки заменяется сводкой 20 из 20', async () => {
    configureFinalNumbersGuard({
      enabled: true,
      agentId: AGENT_ID,
      log: (event, fields = {}) => entries.push({ event, fields }),
      bookRows: async () => 20,
    });
    // Первая попытка (6 строк) замещена повтором в этом же ходе (20 строк).
    noteTransfer(BOOK, { rowsRead: 6, rowsTransferred: 6, rowsNotTransferred: 0 });
    const { runtime, spec } = scriptedRuntime(declaration, {}, [
      callTool('c0', 'transferTemplateRows', { id: BOOK }),
      say('Готово. Перенесено 6 из 6 строк.'),
    ]);
    const result = await runtime.run(spec, THREAD, 'перенеси');
    expect(result.output).toBe('Перенесено 20 из 20 строк источника, пропусков нет.');
  });
});
