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

/** Дополнение к 231-6: удаление только с глаголом, расчёты столбца и части не складываются. */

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


beforeEach(async () => replace(ROWS));

describe('удаление без глагола - вопрос', () => {
  test.each([
    ['зефир плюс 10%', { deleteRows: [ZEFIR], fills: [RAISE] }],
    ['зефир', { deleteRows: [ZEFIR] }],
    ['зефир, пожалуйста', { deleteRows: [ZEFIR] }],
    ['только зефир', { deleteRows: [{ ...ZEFIR, keep: true }] }],
  ])('«%s»', async (said, args) => {
    const out = await turn(attached(said), () => run({ path, ...args }));
    expect(out.status).toBe('need_choice');
    expect(sent).toHaveLength(0);
  });

  test.each([
    ['убери зефир', ZEFIR], ['оставь только зефир', { ...ZEFIR, keep: true }],
  ])('«%s» - без вопроса', async (said, request) => {
    const out = await turn(attached(said), del(request));
    expect(out.status).toBe('sent');
  });
});

const ZEFIR_20 = { ...RAISE, steps: ['+20%'], only: { text: 'Зефир' } };
const both = (said: string, fills: object[] = [RAISE, ZEFIR_20]) =>
  turn(attached(said), () => run({ path, fills }));

describe('расчёт всего столбца вместе с расчётом по only', () => {
  test.each([
    'все цены на 10%, а зефир на 20%', 'весь столбец на 10%, а зефир на 20%',
    'зефиру плюс 20%, остальные на 10%', 'всем плюс 10%, а зефиру 20%',
  ])('«%s»: без двойного счёта', async (said) => {
    const out = await both(said);
    expect(out.status).toBe('sent');
    expect(column()).toEqual([110, 240, 252, 330, 440]);
  });

  test('порядок расчётов не важен', async () => {
    await both('все цены на 10%, а зефир на 20%', [ZEFIR_20, RAISE]);
    expect(column()).toEqual([110, 240, 252, 330, 440]);
  });

  test('новый столбец: зефир по своей ставке', async () => {
    const rrc = { source: 'Цена', target: 'РРЦ' };
    await both('посчитай РРЦ: все цены плюс 10%, а зефир плюс 20%', [
      { ...rrc, steps: ['+10%'] }, { ...rrc, steps: ['+20%'], only: { text: 'Зефир' } }]);
    expect(cells(6)).toEqual([110, 240, 252, 330, 440]);
    expect(column()).toEqual(BASE);
  });

  test.each([
    'зефир на 20% и на 10%', 'зефир плюс 10% и 20%', 'зефиру 20% и 10%, остальное не меняй',
    'всем зефирам 10% и 20%', 'все цены на 10%, а зефир ещё на 20%',
  ])('«%s»: отказ', async (said) => {
    const out = await both(said);
    expect(out.status).toBe('refused');
    expect(sent).toHaveLength(0);
  });

  test('разное округление - отказ', async () => {
    const out = await both('все цены на 10% и округли до рублей, а зефир на 20%',
      [{ ...RAISE, round: { to: 1 } }, ZEFIR_20]);
    expect(out.status).toBe('refused');
  });

  test('пересекающиеся only - отказ', async () => {
    const out = await both('зефир на 10%, ванильный зефир на 20%', [
      { ...RAISE, only: { text: 'Зефир' } }, { ...ZEFIR_20, only: { text: 'ванильный' } }]);
    expect(out.status).toBe('refused');
    expect(sent).toHaveLength(0);
  });
});
