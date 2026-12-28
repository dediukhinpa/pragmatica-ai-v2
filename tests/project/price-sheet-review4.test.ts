import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { removeTempDirs } from '@business-ai/testing';
import { createToolContext } from '@business-ai/core';
import type { AgentDeclaration, ChatEvent, ToolContext } from '@business-ai/core';
import { PRICES_AGENT_ID } from '../../src/agents/prices/deps';
import { projectOnIncoming } from '../../src/chat-hooks';
import { PriceWorkbook } from '../../src/price-sheet/workbook';
import { updatePriceSheet } from '../../src/price-sheet-tool';
import { routeOf } from '../../src/price-sheet-mode';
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

/** Ревью 231-4: сложная фраза не разбирается, код спрашивает. */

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

describe('Б1: исключение или отрицание - вопрос', () => {
  test.each([
    ['удали позиции 1 кг кроме зефира', KILO],
    ['убери зефир кроме клубничного', ZEFIR],
    ['убери всё по 1 кг, а зефир оставь', KILO],
    ['удали 1 кг но не зефир', KILO],
    ['убери всё за исключением зефира', ZEFIR],
    ['убери всё помимо зефира', ZEFIR],
    ['убери всё, но не зефир', ZEFIR],
    ['убери пастилу а не зефир', ZEFIR],
    ['все убрать, зефир пусть будет', ZEFIR],
    ['зефир удалять не надо, убери пастилу', ZEFIR],
    ['не стоит убирать зефир', ZEFIR],
    ['зефир убирать не нужно', ZEFIR],
    ['убери всё кроме зефира', { text: 'Зефир', keep: true }],
  ])('«%s»', async (said, request) => {
    asked(await turn(attached(said), del(request)));
  });

  test.each([
    ['оставь только зефир', { text: 'Зефир', keep: true }],
    ['убери зефир и не трогай цены', ZEFIR],
    ['убери зефир и остальное оставь как есть', ZEFIR],
    ['убери зефир, остальное не меняй', ZEFIR],
    ['удали 1 кг и сохрани оформление', KILO],
    ['убери зефир и не трогай фото', ZEFIR],
  ])('«%s» - без вопроса', async (said, request) => {
    expect((await turn(attached(said), del(request))).status).toBe('sent');
  });
});

describe('Б2: дробный вес целиком', () => {
  const rows: Value[][] = [['Наименование', 'Вес', 'Цена'], ['Мармелад', '1,5 кг', 1],
    ['Зефир большой', '5 кг', 2], ['Пастила', '2 кг', 3]];

  test('«1,5 кг» и верный вызов - без вопроса', async () => {
    await replace(rows);
    const out = await turn(attached('удали позиции с весом 1,5 кг'), del({ weight: '1,5 кг' }));
    expect(out.status).toBe('sent');
  });

  test('«1,5 кг» и чужой вес 5 кг - вопрос', async () => {
    await replace(rows);
    asked(await turn(attached('удали позиции с весом 1,5 кг'), del({ weight: '5 кг' })));
  });
});

describe('Б5: номер строки', () => {
  test.each([
    ['удали строки с 2 килограммами', [2]], ['удали строки с 2 грамм', [2]],
    ['удали строки с 2 литрами', [2]], ['удали строки с 2 коробками', [2]],
    ['удали все 6 строк', [6]], ['удали 2 строки', [2]],
  ])('«%s» - вопрос', async (said, numbers) => {
    asked(await turn(attached(said), del({ rows: numbers })));
  });

  test.each([
    ['удали 6 строку', [6]], ['удали 5 и 6 строки', [5, 6]],
    ['с 5 по 7 строки удали', [5, 6, 7]], ['удали строки 5-7', [5, 6, 7]],
  ])('«%s» - без вопроса', async (said, numbers) => {
    expect((await turn(attached(said), del({ rows: numbers }))).status).toBe('sent');
  });
});

const askWithRaise = () => turn(attached('убери лишнее и подними на 10%'),
  () => run({ path, deleteRows: [ZEFIR], fills: [RAISE] }));

describe('Б3: расчёт не теряется при повторном вопросе', () => {
  test.each(['да, удалить', 'да конечно же', 'удаляй, согласен', 'ладно', 'да, удаляй их'])(
    '«%s» - согласие', async (reply) => {
      await askWithRaise();
      const out = await turn(reply, del({ match: 'да' }));
      expect(out.status).toBe('sent');
      expect(prices()[0]).toBe(110);
    });

  test.each(['да, только быстрее', 'все 4?'])('«%s» - повтор вопроса с расчётом', async (reply) => {
    expect((await askWithRaise()).question).toContain('расчёт');
    const again = await turn(reply, del({ match: 'да' }));
    asked(again);
    expect(again.question).toContain('расчёт');
    const out = await turn('да', del({ match: 'да' }));
    expect(out.status).toBe('sent');
    expect(prices()[0]).toBe(110);
  });

  test('«зефир?» не исполняет удаление', async () => {
    await askWithRaise();
    asked(await turn('зефир?', del({ match: 'да' })));
  });
});

describe('Б4: вопрос о месте хранит расчёт', () => {
  const rows: Value[][] = [['Наименование', 'Цена'], ['НАБОРЫ', null], ['Набор', 100],
    ['СИРОПЫ', null], ['Сироп', 300]];
  const nuga = { values: [{ column: 'Наименование', value: 'Нуга' },
    { column: 'Цена', value: 500 }] };

  test.each([
    ['в сиропы', { ...nuga, section: 'СИРОПЫ' }],
    ['давай к сиропам', { ...nuga, section: 'СИРОПЫ' }],
  ])('«%s»: цены подняты', async (reply, placed) => {
    await replace(rows);
    const first = await turn(attached('добавь позицию Нуга, цена 500 и подними цены на 10%'),
      () => run({ path, addRows: [nuga], fills: [RAISE] }));
    expect(first.status).toBe('need_choice');
    expect(first.question).toContain('расчёт');
    const out = await turn(reply, () => run({ path, addRows: [placed] }));
    expect(out.status).toBe('sent');
    expect(cells(2)).toContain(110);
    expect(cells(2)).toContain(330);
  });
});

const route = (text: string) => routeOf({
  input: attached(text), question: false, lastFile: true,
}).mode;

describe('маршрут цен', () => {
  test.each([
    'подними цены на 10% по всему прайсу', 'подними цены на 10% во всем файле',
    'можешь поднять цены на 10%', 'нужно поднять цены на 10%', 'надо поднять цены на 10%',
    'сделай наценку 15 процентов на весь ассортимент', 'сделай цены на 10% выше',
    'сделай скидку 5% от текущих цен', 'заполни столбец РРЦ: цена плюс 40%',
    'сделай еще раз +10%', 'теперь подними цены еще на пять процентов',
    'удали 1 кг и сохрани оформление', 'подними наши цены на 10%',
  ])('узкий: «%s»', (text) => {
    expect(route(text)).toBe('narrow');
  });

  // SPEC-231e п. 3: позиция в расчёте ловится инструментом, а не маршрутом
  test.each([
    'подними нугу на 10%', 'подними цены на зефир на 10%',
    'подними цены в разделе Сиропы на 10%',
  ])('узкий с названной позицией: «%s»', (text) => {
    expect(route(text)).toBe('narrow');
  });

  test('прежний: без слова о листе', () => {
    expect(route('поставь нуге 150')).toBe('wide');
  });
});

describe('7: значения при числительном', () => {
  const add = (price: number) => () => run({
    path, addRows: [{ values: [{ column: 'Наименование', value: 'Нуга' },
      { column: 'Цена', value: price }] }],
  });

  test.each(['добавь одну позицию Нуга', 'добавь позицию Нуга, цена сто пятьдесят'])(
    '«%s»: выдуманная цена 999 не уходит', async (said) => {
      expect((await turn(said, add(999))).status).toBe('refused');
      expect(sent).toHaveLength(0);
    });

  test.each([
    ['добавь позицию Нуга за сто пятьдесят', 150],
    ['добавь позицию Нуга за тысячу двести', 1200],
  ])('«%s» - %i принято', async (said, price) => {
    expect((await turn(said, add(price))).status).toBe('sent');
  });
});

describe('8: повтор процента', () => {
  const again = async (said: string) => {
    await turn(attached('подними цены на 10%'), () => run({ path, fills: [RAISE] }));
    sent.length = 0;
    return turn(said, () => run({ path: 'last', fills: [RAISE] }));
  };

  test.each(['подними еще на 10', 'накинь еще 10', 'подними еще на десять'])(
    '«%s» выполняется', async (said) => {
      expect((await again(said)).status).toBe('sent');
    });

  test.each(['округли цены до десяти рублей', 'округли цены до 10'])(
    '«%s» с прежним +10% - отказ', async (said) => {
      expect((await again(said)).status).toBe('refused');
    });
});

describe('9: выбор из прошлой переписки не выполняется', () => {
  const WEIGHED: Value[][] = [['Наименование', 'Вес', 'Цена'],
    ...Array.from({ length: 12 }, (_, i): Value[] => [`Мармелад ${i + 100} 1 кг`, '3 кг', 10]),
    ['Набор большой', '1 кг', 50], ['Зефир', '2 кг', 60]];
  const OLD = { weight: '1 кг', match: 'all', expected: 13 };
  const SAID = 'удали позиции с весом в 1 кг из прайса';

  test('match и expected из переписки - вопрос, «все 13 позиций» выполняет', async () => {
    await replace(WEIGHED);
    asked(await turn(attached(SAID), del(OLD)));
    const out = await turn('все 13 позиций', del({ match: 'all' }));
    expect(out.rows?.removedCount).toBe(13);
  });

  test.each([
    'удали все 13 позиций с весом 1 кг', 'удали 1 кг, все подходящие',
  ])('«%s» - вариант назван, без вопроса', async (said) => {
    await replace(WEIGHED);
    const out = await turn(attached(said), del({ weight: '1 кг', match: 'all' }));
    expect(out.rows?.removedCount).toBe(13);
  });

  test('«только по названию» - без вопроса', async () => {
    await replace(WEIGHED);
    const out = await turn(attached('удали 1 кг только по названию'),
      del({ weight: '1 кг', match: 'название' }));
    expect(out.rows?.removedCount).toBe(12);
  });

  test('раздел, которого сотрудник не называл, - вопрос о месте', async () => {
    await replace([['Наименование', 'Цена'], ['НАБОРЫ', null], ['Набор', 100],
      ['СИРОПЫ', null], ['Сироп', 300]]);
    const add = () => run({ path, addRows: [{ section: 'СИРОПЫ', values: [
      { column: 'Наименование', value: 'Нуга' }, { column: 'Цена', value: 500 }] }] });
    asked(await turn(attached('добавь позицию Нуга, цена 500'), add));
    expect((await turn('в сиропы', add)).status).toBe('sent');
  });
});
