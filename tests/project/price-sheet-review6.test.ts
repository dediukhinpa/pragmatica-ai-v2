import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { removeTempDirs } from '@business-ai/testing';
import { createToolContext } from '@business-ai/core';
import type { AgentDeclaration, ChatEvent, ToolContext } from '@business-ai/core';
import { PRICES_AGENT_ID } from '../../src/agents/prices/deps';
import { projectOnIncoming } from '../../src/chat-hooks';
import { PriceWorkbook } from '../../src/price-sheet/workbook';
import { updatePriceSheet } from '../../src/price-sheet-tool';
import { SHEET_MODE_PROMPT, SHEET_MODE_TOOLS } from '../../src/price-sheet-mode';
import { withPriceRecap } from '../../src/price-turn-recap';
import {
  clearPragmatikaRuntime, setPragmatikaRuntime, type PragmatikaRuntime,
} from '../../src/runtime';
import {
  configureTurnFileBuffer, createTurnFileStore, flushTurnFiles, resetTurnFileBufferForTests,
  runInTurnFileStore, turnFileChat,
} from '../../src/turn-file-buffer';
import {
  EMPLOYEE_THREAD, buildFullPricesDeps, type FullPricesDeps,
} from '../agents/prices-support';
import { messageEvent } from './chat-support';
import { book, type Value } from './price-rows-fixture';

afterAll(removeTempDirs);

/** Ревью 231-6: цена части строк - в самом updatePriceSheet, весь столбец - без лишних слов. */

const HUMAN_MS = 2000;
const HEAD = 4;

function catalogue(): Uint8Array<ArrayBuffer> {
  const rows: Value[][] = [['Наименование', 'Вес', 'Цена']];
  for (let i = 0; i < HEAD; i += 1) rows.push([`Мармелад ${i + 1}`, '1 кг', 100 + i]);
  for (let i = 0; i < HEAD; i += 1) rows.push([`Зефир ${i + 1}`, '2 кг', 200 + i]);
  rows.push(['Пастила яблочная', '3 кг', 300]);
  return book({ rows });
}

let deps: FullPricesDeps;
let sent: Uint8Array[];
let turnNumber: number;
let path: string;

beforeEach(async () => {
  resetTurnFileBufferForTests();
  deps = await buildFullPricesDeps();
  sent = [];
  turnNumber = 0;
  deps.chat.sendFile = async (_thread, file) => {
    if (!('content' in file) || file.content === undefined) throw new Error('нет содержимого');
    sent.push(file.content as Uint8Array);
  };
  deps.chat = turnFileChat(deps.chat) as FullPricesDeps['chat'];
  configureTurnFileBuffer({ enabled: true });
  setPragmatikaRuntime(
    { state: deps.state, clock: deps.clock } as unknown as PragmatikaRuntime);
  path = (await deps.intake.put(EMPLOYEE_THREAD, 'Прайс.xlsx', catalogue())).path;
});
afterEach(clearPragmatikaRuntime);

const context = (): ToolContext => createToolContext({
  threadId: EMPLOYEE_THREAD,
  agentId: PRICES_AGENT_ID,
  operationId: `op-${turnNumber}`,
  initiator: { kind: 'user', userId: 'u-g' },
  turnNumber,
});

type Out = Awaited<ReturnType<typeof updatePriceSheet.execute>>;

/** Инструмент с записью фактов прошлого хода, как в сборке. */
async function run(value: object): Promise<Out> {
  const declaration = { id: PRICES_AGENT_ID, tools: [updatePriceSheet] };
  const [tool] = withPriceRecap(
    declaration as unknown as AgentDeclaration, deps.state, deps.clock).tools;
  if (tool === undefined) throw new Error('нет инструмента');
  const input = updatePriceSheet.inputSchema.parse(value);
  return await tool.execute(input as never, deps, context()) as Out;
}

/** Один ход: реплика сотрудника (хук и хранилище хода), затем вызовы инструмента. */
async function turn<T>(said: string | undefined, work: () => Promise<T>): Promise<T> {
  turnNumber += 1;
  deps.clock.advance(HUMAN_MS);
  if (said !== undefined) {
    const event = {
      ...messageEvent(said, { threadId: EMPLOYEE_THREAD }), sourceKey: `m${turnNumber}`,
    } as Extract<ChatEvent, { kind: 'message' }>;
    await projectOnIncoming(event, { state: deps.state, agentId: PRICES_AGENT_ID, log: () => {} });
  }
  const store = createTurnFileStore();
  store.said = said;
  const out = await runInTurnFileStore(store, work);
  await flushTurnFiles(store, 'ok');
  return out;
}

const attached = (text: string) => `${text}\n\nСотрудник прислал файл «Прайс.xlsx», путь ${path}`;
const del = (...deleteRows: object[]) => () => run({ path, deleteRows });

function cells(col: number): unknown[] {
  const sheet = new PriceWorkbook(sent.at(-1) ?? new Uint8Array());
  return sheet.cells(sheet.sheets[0] ?? '')
    .filter((cell) => cell.col === col && cell.row > 1 && cell.value !== null)
    .map((cell) => cell.value);
}
const names = () => cells(1);
const prices = () => cells(3);

const asks = (out: Out, count: number): void => {
  expect(out.status).toBe('need_choice');
  expect(out.question).toContain(`Удалить ${count} позиций`);
  expect(sent).toHaveLength(0);
};

const RAISE = { source: 'Цена', target: 'Цена', steps: ['+10%'] };
const ZEFIR = { text: 'Зефир' };

const KILO = { weight: '1 кг' };

async function replace(rows: Value[][]): Promise<void> {
  path = (await deps.intake.put(EMPLOYEE_THREAD, 'Прайс.xlsx', book({ rows }))).path;
}
const asked = (out: Out): void => {
  expect(out.status).toBe('need_choice');
  expect(sent).toHaveLength(0);
};



const ROWS: Value[][] = [['Наименование', 'Вес', 'НДС', 'Артикул', 'Цена'],
  ['Мармелад', '1 кг', '10%', 'a1', 100], ['Зефир ванильный', '2 кг', '22%', 'a2', 200],
  ['Зефир в шоколаде', '1 кг', '10%', 'a3', 210], ['Пастила', '2 кг', '22%', 'a4', 300],
  ['Нуга', '3 кг', '10%', 'a5', 400]];
const column = () => cells(5);
const BASE = [100, 200, 210, 300, 400];
const up = (only: object) => ({ ...RAISE, only });
const calc = (extra: object) => ({ source: 'Цена', target: 'Цена', ...extra });

describe('Б1: прошлые правки не теряются', () => {
  beforeEach(async () => replace(ROWS));

  test('«убери пастилу», затем «зефир плюс 10%» по last', async () => {
    await turn(attached('убери пастилу'), del({ text: 'Пастила' }));
    const out = await turn('зефир плюс 10%',
      () => run({ path: 'last', fills: [up({ text: 'Зефир' })] }));
    expect(out.status).toBe('sent');
    expect(names()).not.toContain('Пастила');
    expect(column()).toEqual([100, 220, 231, 400]);
    expect(out.message).toContain('Зефир ванильный');
    expect(out.message).toContain('200 -> 220');
  });

  test('добавление и цена зефира - одним файлом', async () => {
    const out = await turn(attached('добавь позицию Джем, цена 50, а зефир подними на 10%'),
      () => run({
        path,
        addRows: [{ values: [{ column: 'Наименование', value: 'Джем' },
          { column: 'Цена', value: 50 }] }],
        fills: [up({ text: 'Зефир' })],
      }));
    expect(out.status).toBe('sent');
    expect(sent).toHaveLength(1);
    expect(column()).toEqual([100, 220, 231, 300, 400, 50]);
  });

  test('«нуга теперь 150»', async () => {
    const out = await turn(attached('нуга теперь 150'),
      () => run({ path, fills: [calc({ steps: ['=150'], only: { items: ['Нуга'] } })] }));
    expect(out.status).toBe('sent');
    expect(column()).toEqual([100, 200, 210, 300, 150]);
  });

  test.each([
    ['подними на 10% только 1 кг', { weight: '1 кг' }, [110, 200, 231, 300, 400]],
    ['подними на 10% позиции по 2 кг', { weight: '2 кг' }, [100, 220, 210, 330, 400]],
    ['строку 3 подними на 10%', { rows: [3] }, [100, 220, 210, 300, 400]],
    ['у нуги и пастилы цена плюс 10%', { items: ['Нуга', 'Пастила'] }, [100, 200, 210, 330, 440]],
  ])('«%s» с only', async (said, only, expected) => {
    const out = await turn(attached(said), () => run({ path, fills: [up(only)] }));
    expect(out.status).toBe('sent');
    expect(column()).toEqual(expected);
  });

  test('удаление и расчёт по only одним вызовом', async () => {
    const out = await turn(attached('убери нугу и зефиру плюс 10%'), () => run({
      path, deleteRows: [{ items: ['Нуга'] }], fills: [up({ text: 'Зефир' })],
    }));
    expect(out.status).toBe('sent');
    expect(column()).toEqual([100, 220, 231, 300]);
  });

  test('номера строк после удаления не отбираются', async () => {
    const out = await turn(attached('убери нугу и строку 3 подними на 10%'), () => run({
      path, deleteRows: [{ items: ['Нуга'] }], fills: [up({ rows: [3] })],
    }));
    expect(out.status).toBe('no_rows');
    expect(sent).toHaveLength(0);
  });

  test('новый столбец с only: остальные строки пустые', async () => {
    const out = await turn(attached('посчитай РРЦ для зефира: цена плюс 40%'), () => run({
      path, fills: [{ source: 'Цена', target: 'РРЦ', steps: ['+40%'], only: { text: 'Зефир' } }],
    }));
    expect(out.status).toBe('sent');
    expect(cells(6)).toEqual([280, 294]);
    expect(column()).toEqual(BASE);
  });
});

describe('Б2: часть строк без only - отказ', () => {
  beforeEach(async () => replace(ROWS));

  test.each([
    'подними на 10% только 1 кг', 'подними на 10% позиции по 2 кг',
    'на килограммовые наценка 10%', 'подними на 10% только первые три',
    'строку 3 подними на 10%', 'подними на 10% пятую строку', 'по рахату подними на 10%',
    'подними на 10% всё от ударницы', 'подними на 10% дорогие позиции',
    'сделай скидку 10% на то что дешевле 150', 'подними на 10% новинки',
    'подними на 10% всё кроме зефира', 'строку 10 подними на 10%', 'зефир плюс 10%',
  ])('«%s»', async (said) => {
    const out = await turn(attached(said), () => run({ path, fills: [RAISE] }));
    expect(out.status).toBe('refused');
    expect(out.message).toContain('only');
    expect(sent).toHaveLength(0);
  });

  test.each([
    ['подними на 10%', { text: 'Зефир' }],
    ['подними на 10% всё кроме зефира', { text: 'Зефир' }],
    ['подними на 10% пастилу', { text: 'Зефир' }],
  ])('«%s»: only не из реплики или лишние слова', async (said, only) => {
    const out = await turn(attached(said), () => run({ path, fills: [up(only)] }));
    expect(out.status).toBe('refused');
    expect(sent).toHaveLength(0);
  });

  test.each(['весь столбец', 'всем', 'да, весь', 'все цены'])(
    'ответ «%s» проходит', async (said) => {
    await turn(attached('подними на 10% новинки'), () => run({ path, fills: [RAISE] }));
    const out = await turn(said, () => run({ path, fills: [RAISE] }));
    expect(out.status).toBe('sent');
    });

  test.each([
    ['подними цены в столбце Цена на 10%', RAISE],
    ['округли цены до 50 вверх', calc({ round: { to: 50, mode: 'up' } })],
    ['подними все цены на 10% и округли до рублей', { ...RAISE, round: { to: 1 } }],
    ['умножь на 1,7', calc({ steps: ['*1,7'] })],
    ['посчитай РРЦ: цена плюс 40%', { source: 'Цена', target: 'РРЦ', steps: ['+40%'] }],
    ['в случае НДС 10% умножь на 1,92, при 22% на 1,71', calc({ byColumn: { column: 'НДС',
      rules: [{ equals: '10%', steps: ['*1,92'] }, { equals: '22%', steps: ['*1,71'] }] } })],
    ['к одной ставке НДС 22%', calc({ steps: ['к НДС 22% по столбцу НДС'] })],
    ['пересчитай столбец E, добавь 10%', { source: 'E', target: 'E', steps: ['+10%'] }],
  ])('без отказа: «%s»', async (said, fill) => {
    const out = await turn(attached(said), () => run({ path, fills: [fill] }));
    expect(out.status).toBe('sent');
  });

  test('«=N» без only - отказ', async () => {
    await expect(turn(attached('всё по 150'),
      () => run({ path, fills: [calc({ steps: ['=150'] })] }))).rejects.toThrow('only');
    expect(sent).toHaveLength(0);
  });

  test('неоднозначный отбор - вопрос об изменении цены', async () => {
    await replace([['Наименование', 'Вес', 'Цена'], ['Мармелад 1 кг', '3 кг', 1],
      ['Набор', '1 кг', 2], ['Пастила', '2 кг', 4]]);
    const out = await turn(attached('подними на 10% 1 кг'),
      () => run({ path, fills: [up({ weight: '1 кг' })] }));
    expect(out.status).toBe('need_choice');
    expect(out.question).toContain('изменить цену');
    expect(sent).toHaveLength(0);
  });

  test('такой позиции нет - файла нет', async () => {
    const out = await turn(attached('халва теперь 150'),
      () => run({ path, fills: [calc({ steps: ['=150'], only: { items: ['Халва'] } })] }));
    expect(out.status).toBe('no_rows');
    expect(out.question).toContain('изменить цену');
    expect(sent).toHaveLength(0);
  });
});

describe('7: вопрос и «спасибо» - не согласие', () => {
  test('«убрать зефир?» - вопрос', async () => {
    asked(await turn(attached('убрать зефир?'), del(ZEFIR)));
  });

  test.each(['спасибо', 'ок, спасибо', 'хорошо, спасибо'])('«%s»', async (said) => {
    await turn(attached('убери лишнее'), del(ZEFIR));
    const out = await turn(said, del({ match: 'да' }));
    expect(out.status).not.toBe('sent');
    expect(sent).toHaveLength(0);
  });
});

describe('5: узкий набор без editPriceInFile', () => {
  test('семь инструментов и строка про only', async () => {
    expect(SHEET_MODE_TOOLS).toHaveLength(8);
    expect(SHEET_MODE_TOOLS).not.toContain('editPriceInFile');
    expect(SHEET_MODE_PROMPT).toContain('only');
    expect(SHEET_MODE_PROMPT).toContain('=N');
    expect(SHEET_MODE_PROMPT.length).toBeLessThanOrEqual(6000);
  });
});
