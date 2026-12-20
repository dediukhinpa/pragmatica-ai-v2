import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { z } from 'zod';
import { defineTool, type AgentDeclaration, type AnyToolDefinition } from '@business-ai/core';
import { callTool, say, scriptedRuntime } from '@business-ai/testing';
import {
  FINAL_NUMBERS_REPLACED_EVENT,
  NOT_MOVED_SILENT_EVENT,
  configureFinalNumbersGuard,
  guardedStream,
  mismatchOf,
  remainderNote,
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
import { writeTransferAttempt } from '../../src/agents/site-export/photo-rows';
import { transferredRows } from '../../src/assembly/site-failure-salvage';
import { noteSend } from '../../src/assembly/site-budget-guard';
import { buildTemplateWorld } from '../agents/site-template-support';
import { MODEL_ALIAS } from '../agents/support';
import { resetAssemblyGuards } from './guards-reset';

// Охраны сборки глобальны на весь процесс: после файла возвращаем исходное состояние.
afterAll(resetAssemblyGuards);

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
    noteTransfer(BOOK, { ...(RESULT.queue.shift() ?? RESULT.current), input });
    return { status: 'ok' };
  },
});
const RESULT: { current: Record<string, unknown>; queue: Array<Record<string, unknown>> } = {
  queue: [],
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
  RESULT.queue = [];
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

describe('строки-примеры шаблона не входят в число перенесённых (бой: 23 вместо 20)', () => {
  const EXAMPLES = [12, 13, 14];
  const FIRST_TRANSFER_ROW = 15;
  const MOVED = 20;
  const attemptOf = (rows: number[]) => ({
    turnNumber: 1,
    source: 'прайс.xlsx#0',
    attempt: 1,
    rows,
    sourceRows: rows.map((row) => row - 8),
    pairs: rows.map((row): [number, number] => [row - 8, row]),
    coverage: [],
  });
  const rowsFrom = (first: number, count: number) =>
    Array.from({ length: count }, (_, index) => first + index);

  test('учёт попытки: 20 строк переноса при трёх примерах под шапкой - 20, не 23', async () => {
    const world = await buildTemplateWorld();
    await writeTransferAttempt(
      world.deps,
      BOOK,
      attemptOf([...rowsFrom(FIRST_TRANSFER_ROW, MOVED)]),
    );
    expect(EXAMPLES).toHaveLength(3);
    expect(await transferredRows(world.deps, BOOK)).toBe(MOVED);
  });

  test('после замены повтором учёт держит только живые строки: 20', async () => {
    const world = await buildTemplateWorld();
    await writeTransferAttempt(world.deps, BOOK, attemptOf(rowsFrom(FIRST_TRANSFER_ROW, MOVED)));
    expect(await transferredRows(world.deps, BOOK)).toBe(MOVED);
  });

  test('нет учёта попытки - null (числа не называем)', async () => {
    const world = await buildTemplateWorld();
    expect(await transferredRows(world.deps, 'wb-none')).toBeNull();
  });

  test('сводка «20 из 20» по учёту, а не «23 из 23»', async () => {
    const world = await buildTemplateWorld();
    await writeTransferAttempt(world.deps, BOOK, attemptOf(rowsFrom(FIRST_TRANSFER_ROW, MOVED)));
    configureFinalNumbersGuard({
      enabled: true,
      agentId: AGENT_ID,
      log: () => undefined,
      bookRows: (threadId) => transferredRows(world.deps, threadId === THREAD ? BOOK : ''),
    });
    const { runtime, spec } = scriptedRuntime(declaration, {}, [
      callTool('c0', 'transferTemplateRows', { id: BOOK }),
      say('Готово. Перенесено 23 из 23 строк.'),
    ]);
    const result = await runtime.run(spec, THREAD, 'перенеси');
    expect(result.output).toBe('Перенесено 20 из 20 строк источника, пропусков нет.');
  });
});

describe('сводка кода несёт факт выдачи файла и предупреждения', () => {
  const WEIGHT_WARNING = '440 г в прайсе, 540 г в каталоге';
  const sendTool = defineTool<{ id: string }, { delivered: boolean }, unknown>({
    name: 'sendTemplateFile',
    description: 'Отправка',
    inputSchema: z.object({ id: z.string() }),
    outputSchema: z.object({ delivered: z.boolean() }),
    async execute(input) {
      noteSend(BOOK, { delivered: true, warnings: [WEIGHT_WARNING], input });
      return { delivered: true };
    },
  });
  const withSend: AgentDeclaration = {
    ...declaration,
    tools: [...declaration.tools, sendTool as unknown as AnyToolDefinition],
  };

  test('файл выдан в этом ходе: «Файл отправлен» и предупреждение о весе', async () => {
    const { runtime, spec } = scriptedRuntime(withSend, {}, [
      callTool('c0', 'transferTemplateRows', { id: BOOK }),
      callTool('c1', 'sendTemplateFile', { id: BOOK }),
      say(WRONG_TEXT),
    ]);
    const result = await runtime.run(spec, THREAD, 'перенеси');
    expect(result.output).toBe(
      'Перенесено 20 из 20 строк источника, пропусков нет. Файл отправлен.\n\n' +
        `Предупреждения:\n- ${WEIGHT_WARNING}`,
    );
  });

  test('файл не выдан: сводка без слов об отправке (пояснение ставит внешняя охрана)', async () => {
    const { runtime, spec } = scriptedRuntime(declaration, {}, [
      callTool('c0', 'transferTemplateRows', { id: BOOK }),
      say(WRONG_TEXT),
    ]);
    const result = await runtime.run(spec, THREAD, 'перенеси');
    expect(result.output).toBe('Перенесено 20 из 20 строк источника, пропусков нет.');
  });
});

describe('неполный перенос при молчании модели (бой start_on_examples)', () => {
  const PARTIAL = {
    rowsRead: 20,
    rowsTransferred: 17,
    rowsNotTransferred: 3,
    notTransferredByReason: [{ reason: 'cell_not_empty', count: 3 }],
  };
  const FULL = { rowsRead: 3, rowsTransferred: 3, rowsNotTransferred: 0 };
  const SILENT = 'Готово. Файл отправлен.';
  const NOTE =
    'Внимание: не перенесено 3 из 20 строк источника: ячейки строки шаблона уже заняты.';
  const script = (text: string, queue: Array<Record<string, unknown>> = [PARTIAL]) => {
    RESULT.queue = [...queue];
    return scriptedRuntime(declaration, {}, [
      ...queue.map((_, index) => callTool(`c${index}`, 'transferTemplateRows', { id: BOOK })),
      say(text),
    ]);
  };

  test('run: «Готово. Файл отправлен.» при 17 из 20 - текст цел, абзац дописан', async () => {
    const { runtime, spec } = script(SILENT);
    const result = await runtime.run(spec, THREAD, 'перенеси');
    expect(result.output).toBe(`${SILENT}\n\n${NOTE}`);
    expect(entries.map((entry) => entry.event)).toEqual([NOT_MOVED_SILENT_EVENT]);
  });

  test('stream: то же, итог в done и в дельте', async () => {
    const { runtime, spec } = script(SILENT);
    let done = '';
    const deltas: string[] = [];
    for await (const event of runtime.stream(spec, THREAD, 'перенеси')) {
      if (event.type === 'text_delta') deltas.push(event.text);
      if (event.type === 'done') done = event.result.output;
    }
    expect(done).toBe(`${SILENT}\n\n${NOTE}`);
    expect(deltas.join('')).toContain('Внимание: не перенесено 3 из 20');
  });

  test('честный ответ модели про 3 пропуска не меняется', async () => {
    const honest = 'Перенесено 17 из 20. Не перенесено 3 строки, ячейки в шаблоне заняты.';
    const { runtime, spec } = script(honest);
    const result = await runtime.run(spec, THREAD, 'перенеси');
    expect(result.output).toBe(honest);
    expect(entries).toHaveLength(0);
  });

  test('20 из 20: текст не тронут', async () => {
    const { runtime, spec } = script(SILENT, [{ rowsRead: 20, rowsTransferred: 20 }]);
    const result = await runtime.run(spec, THREAD, 'перенеси');
    expect(result.output).toBe(SILENT);
  });

  test('повтор дописал недостающие: последний вызов полный - абзаца нет', async () => {
    const { runtime, spec } = script(SILENT, [PARTIAL, FULL]);
    const result = await runtime.run(spec, THREAD, 'перенеси');
    expect(result.output).toBe(SILENT);
    expect(entries).toHaveLength(0);
  });

  test('сводка кода при расхождении чисел не дублируется абзацем', async () => {
    const { runtime, spec } = script('Готово. Перенесено 25 из 30 строк.');
    const result = await runtime.run(spec, THREAD, 'перенеси');
    expect(result.output).toContain('Перенесено 17 из 20');
    expect(result.output).not.toContain('Внимание');
  });
});

describe('абзац о не перенесённом: ложные заявления исключены', () => {
  const SILENT = 'Готово. Файл отправлен.';
  const PORTION = { rowsRead: 20, rowsTransferred: 17, rowsNotTransferred: 3 };
  const run = async (text: string, queue: Array<Record<string, unknown>>) => {
    RESULT.queue = [...queue];
    const { runtime, spec } = scriptedRuntime(declaration, {}, [
      ...queue.map((_, index) => callTool(`c${index}`, 'transferTemplateRows', { id: BOOK })),
      say(text),
    ]);
    return runtime.run(spec, THREAD, 'перенеси');
  };

  test('already_written: честный «20 из 20», последний вызов дал дубли - абзаца нет', async () => {
    const duplicates = {
      rowsRead: 3,
      rowsTransferred: 0,
      rowsNotTransferred: 3,
      notTransferredByReason: [{ reason: 'already_written', count: 3 }],
    };
    // Предыдущие вызовы хода записали все 20 строк книги: по учёту попытки их 20.
    configureFinalNumbersGuard({
      enabled: true,
      agentId: AGENT_ID,
      log: (event, fields = {}) => entries.push({ event, fields }),
      bookRows: async () => 20,
    });
    const result = await run('Готово. Перенесено 20 из 20 строк.', [duplicates]);
    expect(result.output).toBe('Готово. Перенесено 20 из 20 строк.');
    expect(entries.map((entry) => entry.event)).not.toContain(NOT_MOVED_SILENT_EVENT);
  });

  test('already_written вперемешку с настоящим пропуском: считается только настоящий', async () => {
    const mixed = {
      rowsRead: 20,
      rowsTransferred: 15,
      rowsNotTransferred: 5,
      notTransferredByReason: [
        { reason: 'already_written', count: 3 },
        { reason: 'cell_not_empty', count: 2 },
      ],
    };
    const result = await run(SILENT, [mixed]);
    expect(result.output).toContain(
      'Внимание: не перенесено 2 из 17 строк источника: ячейки строки шаблона уже заняты.',
    );
  });

  test('«Перенесено 17 из 20 строк.» без отрицания - модель итог назвала, абзаца нет', async () => {
    const result = await run('Перенесено 17 из 20 строк. Файл отправлен.', [PORTION]);
    expect(result.output).toBe('Перенесено 17 из 20 строк. Файл отправлен.');
  });

  test('другие формулировки честного ответа не получают абзац', async () => {
    for (const honest of [
      'Не удалось перенести 3 строки.',
      'Файл готов, без 3 строк.',
      'Осталось 3 пустых строки.',
      'Три из них: 3 строки остались в источнике.',
    ]) {
      const result = await run(honest, [PORTION]);
      expect(result.output).toBe(honest);
    }
  });

  test('случайное число рядом не гасит абзац: «3 колонки»', async () => {
    const result = await run('Готово. Заполнено 3 колонки. Файл отправлен.', [PORTION]);
    expect(result.output).toContain('Внимание: не перенесено 3 из 20 строк источника');
  });

  test('неизвестная причина - общая фраза, известные - словами', async () => {
    const strange = {
      ...PORTION,
      notTransferredByReason: [{ reason: 'weird_code', count: 2 }, { reason: 'value_too_long' }],
    };
    const result = await run(SILENT, [strange]);
    expect(result.output).toContain('причина в таблице; значение слишком длинное');
  });

  test('перенос порциями: неполная порция не последняя - абзац сохраняется', async () => {
    const first = { ...PORTION, rowsRead: 10, rowsTransferred: 7, source: range(7, 16) };
    const second = {
      rowsRead: 10,
      rowsTransferred: 10,
      rowsNotTransferred: 0,
      source: range(17, 26),
    };
    const result = await run(SILENT, [first, second]);
    expect(result.output).toContain('Внимание: не перенесено 3 из 20 строк источника');
  });

  test('повтор того же диапазона закрыл остаток - абзаца нет', async () => {
    const first = { ...PORTION, rowsRead: 10, rowsTransferred: 7, source: range(7, 16) };
    const retry = {
      rowsRead: 10,
      rowsTransferred: 10,
      rowsNotTransferred: 0,
      source: range(7, 16),
    };
    const result = await run(SILENT, [first, retry]);
    expect(result.output).toBe(SILENT);
  });

  test('stream: тот же абзац в done', async () => {
    RESULT.queue = [PORTION];
    const { runtime, spec } = scriptedRuntime(declaration, {}, [
      callTool('c0', 'transferTemplateRows', { id: BOOK }),
      say(SILENT),
    ]);
    let done = '';
    for await (const event of runtime.stream(spec, THREAD, 'перенеси')) {
      if (event.type === 'done') done = event.result.output;
    }
    expect(done).toContain('Внимание: не перенесено 3 из 20 строк источника');
  });
});

function range(first: number, last: number): Record<string, unknown> {
  return { name: 'прайс.xlsx', tableIndex: 0, dataRows: 20, firstRow: first, lastRow: last };
}

describe('незаконченный перенос и строки книги (стенд transfer_then_fill)', () => {
  const OPEN = {
    rowsRead: 6,
    rowsTransferred: 6,
    rowsNotTransferred: 0,
    nextRow: 15,
    source: { dataRows: 20 },
  };

  test('«8 из 8» при 6 строках книги исправляется и при открытом переносе', () => {
    noteTransfer(BOOK, OPEN);
    const tally = transferTallyOf(BOOK);
    if (tally === undefined) throw new Error('нет журнала');
    const wrong = 'Готово. Перенесено 8 из 8 строк. Файл отправлен.';
    expect(mismatchOf(wrong, tally, 0, 6)).toBe('rows');
    expect(mismatchOf('Перенесено 6 из 6 строк.', tally, 0, 6)).toBeUndefined();
    expect(mismatchOf('Перенесено 6 из 20 строк.', tally, 0, 6)).toBeUndefined();
  });

  test('к итогу дописывается остаток с номером строки и «продолжи»', () => {
    noteTransfer(BOOK, OPEN);
    const tally = transferTallyOf(BOOK);
    if (tally === undefined) throw new Error('нет журнала');
    const note = remainderNote(tally);
    expect(note).toContain('начиная со строки 15');
    expect(note).toContain('«продолжи»');
  });

  test('порция дошла до конца: остатка нет', () => {
    noteTransfer(BOOK, OPEN);
    noteTransfer(BOOK, { rowsRead: 14, rowsTransferred: 14, rowsNotTransferred: 0 });
    const tally = transferTallyOf(BOOK);
    if (tally === undefined) throw new Error('нет журнала');
    expect(remainderNote(tally)).toBe('');
  });

  test('«Готово. Файл отправлен.» при незаконченном переносе: остаток дописан', async () => {
    const text = 'Готово. Файл отправлен.';
    const result = { threadId: THREAD, status: 'completed', output: text } as AgentRunResult;
    const out = await collect(
      guardedStream(SPEC, THREAD, (async function* () {
        // Перенос внутри хода: журнал пишется после старта охраны (sinceSeq).
        noteWorkbook(THREAD, BOOK);
        noteTransfer(BOOK, { ...OPEN, rowsRead: 200, rowsTransferred: 200, nextRow: 201 });
        yield { type: 'done', result } as AgentEvent;
      })()),
    );
    const done = out.events.find((event) => event.type === 'done');
    const output = done?.type === 'done' ? done.result.output : '';
    expect(output.startsWith(text)).toBe(true);
    expect(output).toContain('начиная со строки 201');
  });

  test('перенос до конца: «Готово. Файл отправлен.» не тронут', async () => {
    const text = 'Готово. Файл отправлен.';
    const result = { threadId: THREAD, status: 'completed', output: text } as AgentRunResult;
    const out = await collect(
      guardedStream(SPEC, THREAD, (async function* () {
        noteWorkbook(THREAD, BOOK);
        noteTransfer(BOOK, { rowsRead: 20, rowsTransferred: 20, rowsNotTransferred: 0 });
        yield { type: 'done', result } as AgentEvent;
      })()),
    );
    const done = out.events.find((event) => event.type === 'done');
    expect(done?.type === 'done' ? done.result.output : '').toBe(text);
  });
});
