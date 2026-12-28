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

/** Ревью 231-7: подпись столбца из названий позиций, условие по цене словами, граммы. */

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


const GOODS: Value[][] = [['МАРМЕЛАД', 'Вес', 'Цена'], ['Мармелад яблочный', '300 гр', 100],
  ['Мармелад в коробке', '500 гр', 200], ['Зефир', '300 гр', 300], ['Варенье', '1 кг', 400]];
const price = () => cells(3);

beforeEach(async () => replace(GOODS));

describe('Б1: подпись столбца, совпавшая с названиями', () => {
  test.each([
    'на мармелад подними на 10%', 'подними цены на мармелад на 10%',
    'на мармелад весь подними на 10%',
  ])('«%s» - отказ', async (said) => {
    const out = await turn(attached(said), () => run({ path, fills: [RAISE] }));
    expect(out.status).toBe('refused');
    expect(sent).toHaveLength(0);
  });

  test.each(['подними цены в столбце Цена на 10%', 'подними в колонке Цена все на 10%'])(
    '«%s» - весь столбец', async (said) => {
      const out = await turn(attached(said), () => run({ path, fills: [RAISE] }));
      expect(out.status).toBe('sent');
    });
});

describe('Б2: условие по цене словами', () => {
  test.each([
    'на товары дешевле ста рублей подними на 10%', 'на позиции дороже тысячи подними на 10%',
    'на всё что дешевле ста поставь наценку 10%', 'подними на 10% от 100 рублей',
    'подними на 10% до ста рублей', 'подними на 10% выше 200',
    'подними на 10% другие позиции', 'подними на 10% целые позиции',
  ])('«%s» - отказ', async (said) => {
    const out = await turn(attached(said), () => run({ path, fills: [RAISE] }));
    expect(out.status).toBe('refused');
    expect(sent).toHaveLength(0);
  });

  test.each([
    ['сделай цены на 10% выше', RAISE],
    ['сделай цены выше на 10%', RAISE],
    ['подними на 10% и округли до 100', { ...RAISE, round: { to: 100 } }],
    ['подними на 10% и округли до целых рублей', { ...RAISE, round: { to: 1 } }],
  ])('«%s» - проходит', async (said, fill) => {
    const out = await turn(attached(said), () => run({ path, fills: [fill] }));
    expect(out.status).toBe('sent');
  });
});

describe('граммы словами', () => {
  test.each([['300 грамм'], ['300 гр']])('only weight «%s»', async (weight) => {
    const out = await turn(attached('на 300 грамм подними на 10%'),
      () => run({ path, fills: [{ ...RAISE, only: { weight } }] }));
    expect(out.status).toBe('sent');
    expect(price()).toEqual([110, 200, 330, 400]);
  });
});
