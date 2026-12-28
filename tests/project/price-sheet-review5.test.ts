import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { removeTempDirs } from '@business-ai/testing';
import { createToolContext } from '@business-ai/core';
import type { AgentDeclaration, ChatEvent, ToolContext } from '@business-ai/core';
import { PRICES_AGENT_ID } from '../../src/agents/prices/deps';
import { projectOnIncoming } from '../../src/chat-hooks';
import { PriceWorkbook } from '../../src/price-sheet/workbook';
import { updatePriceSheet } from '../../src/price-sheet-tool';
import { createSheetModeChooser, routeOf } from '../../src/price-sheet-mode';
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

/** Ревью 231-5: без вопроса выполняется только реплика, понятая целиком по закрытым спискам. */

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


describe('Б1: цена названной позиции не меняет весь столбец', () => {
  test.each([
    'нуге плюс 10%', 'зефир подорожал на 10%', 'на пастилу накинь 5%', 'зефир +10%',
    'пастила дороже на 5%', 'на зефир наценка 10%', 'мармелад сделай на 10% дешевле',
    'зефиру плюс 10 процентов', 'по зефиру подними на 10%', 'подними на 10% только зефир',
    'подними на зефир на 10%', 'зефир подними на 10%', 'подними зефир на 10%',
    'убери пастилу и подними на 10% мармелад',
  ])('«%s» - отказ с editPriceInFile', async (said) => {
    await replace([['Наименование', 'Цена'], ['Мармелад', 100], ['Зефир', 200],
      ['Пастила', 300], ['Нуга', 400]]);
    const out = await turn(attached(said), () => run({ path, fills: [RAISE] }));
    expect(out.status).toBe('refused');
    expect(out.message).toContain('editPriceInFile');
    expect(sent).toHaveLength(0);
  });

  test.each([
    'подними цены на 10%', 'подними цены на 10% по всему прайсу',
    'сделай наценку 10 процентов на весь ассортимент', 'заполни столбец Цена: плюс 10%',
    'подними все цены в файле на 10%, пожалуйста', 'сделай цены на 10% выше',
  ])('«%s» - весь столбец', async (said) => {
    const out = await turn(attached(said), () => run({ path, fills: [RAISE] }));
    expect(out.status).toBe('sent');
  });

  test.each([true, false])('точечная правка в узком ходе, есть в spec: %s', async (has) => {
    const choose = createSheetModeChooser({ state: deps.state, clock: deps.clock, log: () => {} });
    const names = ['updatePriceSheet', ...(has ? ['editPriceInFile'] : []), 'searchBase'];
    const spec = {
      id: PRICES_AGENT_ID, prompt: 'широкий', model: 'm',
      tools: names.map((name) => ({ name, description: name })),
    };
    const chosen = (await choose(spec, EMPLOYEE_THREAD, attached('подними цены на 10%'))).spec;
    expect(chosen.tools.map(({ name }) => name)).toEqual(names.slice(0, -1));
    expect(chosen.prompt.includes('editPriceInFile')).toBe(has);
    expect(chosen.prompt.length).toBeLessThanOrEqual(6000);
  });

  test.each(['680 замени на 700', 'поменяй 90 руб на 95'])('«%s» - прежний режим', (said) => {
    expect(routeOf({ input: attached(said), question: false, lastFile: true }).mode).toBe('wide');
  });
});

describe('Б2: согласие - только слова согласия', () => {
  const askZefir = () => turn(attached('убери лишнее и подними на 10%'),
    () => run({ path, deleteRows: [ZEFIR], fills: [RAISE] }));

  test.each(['давай пастилу убери', 'хорошо, убери пастилу'])(
    '«%s» - новая просьба о пастиле', async (said) => {
      await askZefir();
      const out = await turn(said, () => run({ path, deleteRows: [{ text: 'Пастила' }] }));
      expect(out.status).toBe('sent');
      expect(names()).toContain('Зефир 1');
      expect(names()).not.toContain('Пастила яблочная');
    });

  test('«давай лучше округли до рублей» не удаляет отклонённое', async () => {
    await askZefir();
    const out = await turn('давай лучше округли до рублей', () => run({
      path, fills: [{ ...RAISE, steps: [], round: { to: 1, mode: 'nearest' } }],
    }));
    expect(out.status).toBe('sent');
    expect(names()).toContain('Зефир 1');
    expect(prices()[0]).toBe(100);
  });

  test.each(['конечно нет', 'всё, спасибо', 'давай пастилу убери', 'да, лучше потом'])(
    '«%s» с match «да» не удаляет', async (said) => {
      await askZefir();
      const out = await turn(said, del({ match: 'да' }));
      expect(out.status).not.toBe('sent');
      expect(sent).toHaveLength(0);
    });
});

describe('Б3: «добавь» не повышение', () => {
  const raise = (percent: string) => ({ ...RAISE, steps: [percent] });
  const nuga = (price: number, ...more: Array<[string, string]>) => [{
    values: [['Наименование', 'Нуга'], ['Цена', price], ...more]
      .map(([column, value]) => ({ column, value })),
  }];

  test.each([
    ['+10%', 'добавь позицию Нуга, цена 10', nuga(10)],
    ['+5%', 'добавь позицию Нуга 5 кг цена 500', nuga(500, ['Вес', '5 кг'])],
    ['+10%', 'прибавь позицию Нуга, цена 10', nuga(10)],
  ])('после %s «%s» - повтор отклоняется', async (percent, said, addRows) => {
    await turn(attached(`подними цены на ${percent.slice(1)}`),
      () => run({ path, fills: [raise(percent)] }));
    sent.length = 0;
    const out = await turn(said, () => run({ path: 'last', addRows, fills: [raise(percent)] }));
    expect(out.status).toBe('refused');
    expect(sent).toHaveLength(0);
  });
});

/** Редкие обороты «не трогай это» не перечислить: любое незнакомое слово - вопрос. */
const HEDGES = [
  'зефир должен остаться', 'зефир остается', 'зефир нельзя убирать', 'зефир пускай будет',
  'зефир пригодится', 'зефир ещё продаём', 'зефир жалко', 'зефир берут', 'зефир в ходу',
  'зефир придержи', 'зефир сбереги', 'зефир отложи', 'зефир потом', 'зефир под вопросом',
  'зефир уточню', 'зефир согласую', 'зефир заказан', 'зефир обещали клиенту',
  'зефир дожидается поставки', 'зефир держим', 'зефир актуален', 'зефир ходовой',
  'зефир взамен пастилы', 'зефир окромя большого', 'зефир вместо пастилы', 'зефир позже',
  'зефир разве что маленький', 'зефир кажется лишний', 'зефир если получится',
  'зефир мы сохраняем', 'зефир надо беречь', 'зефир на усмотрение директора',
];

describe('Б4: незнакомое слово - вопрос', () => {
  test('в таблице не меньше 30 оговорок', () => {
    expect(HEDGES.length).toBeGreaterThanOrEqual(30);
  });

  test.each(HEDGES)('«убери пастилу, %s»', async (hedge) => {
    asked(await turn(attached(`убери пастилу, ${hedge}`), del(ZEFIR)));
  });

  test.each([
    ['убери всё, зефир должен остаться', ZEFIR],
    ['удали позиции по 2 кг, пастила должна остаться', { weight: '2 кг' }],
    ['зефир нельзя убирать, убери пастилу', ZEFIR],
    ['убери всё за вычетом зефира', ZEFIR],
    ['убери все, зефир пускай будет', ZEFIR],
  ])('«%s»', async (said, request) => {
    asked(await turn(attached(said), del(request)));
  });
});

describe('Б5: match из переписки при чужом открытом вопросе', () => {
  test('вопрос о другом весе не пропускает match', async () => {
    await replace([['Наименование', 'Вес', 'Цена'], ['Мармелад 1 кг', '3 кг', 1],
      ['Набор', '1 кг', 2], ['Зефир 2 кг', '5 кг', 3], ['Пастила', '2 кг', 4]]);
    asked(await turn(attached('удали 2 кг'), del({ weight: '2 кг' })));
    await turn('а что там с мармеладом', async () => undefined);
    asked(await turn('убери 1 кг', del({ weight: '1 кг', match: 'all' })));
  });
});

describe('6: рубли - мера', () => {
  test.each(['удали строки с 3 р', 'удали строки с 3 рублей', 'удали строки с 3 руб'])(
    '«%s» - вопрос', async (said) => {
      asked(await turn(attached(said), del({ rows: [3] })));
    });
});

describe('обычные просьбы - без вопроса', () => {
  const rows: Value[][] = [['Наименование', 'Вес', 'Цена'], ['Мармелад', '700 г', 100],
    ['Зефир', '1 кг', 200], ['Пастила', '2 кг', 300], ['Нуга', '3 кг', 400],
    ['Джем', '4 кг', 500], ['Мед', '5 кг', 600], ['Халва', '6 кг', 700]];
  const delZefir = { deleteRows: [ZEFIR] };

  test.each([
    ['удали позиции с весом в 700 г из прайса', { deleteRows: [{ weight: '700 г' }] }],
    ['убери зефир', delZefir],
    ['убери, пожалуйста, пастилу и нугу', { deleteRows: [{ items: ['Пастила', 'Нуга'] }] }],
    ['удали строки 5-7', { deleteRows: [{ rows: [5, 6, 7] }] }],
    ['удали 5 строку', { deleteRows: [{ rows: [5] }] }],
    ['оставь только зефир', { deleteRows: [{ text: 'Зефир', keep: true }] }],
    ['удали зефир и подними цены на 10%', { ...delZefir, fills: [RAISE] }],
    ['удали 1 кг, остальное не меняй', { deleteRows: [{ weight: '1 кг' }] }],
  ])('«%s»', async (said, args) => {
    await replace(rows);
    const out = await turn(attached(said), () => run({ path, ...args }));
    expect(out.status).toBe('sent');
  });
});
