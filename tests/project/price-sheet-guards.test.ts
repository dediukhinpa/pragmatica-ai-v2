import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { removeTempDirs, callTool, say, scriptedRuntime } from '@business-ai/testing';
import { createToolContext, toRunSpec } from '@business-ai/core';
import type { AgentDeclaration, ChatEvent, ToolContext } from '@business-ai/core';
import { PRICES_AGENT_ID } from '../../src/agents/prices/deps';
import { configureTurnRuntimeWrap } from '../../src/assembly/turn-runtime-wrap';
import { projectOnIncoming } from '../../src/chat-hooks';
import { PriceWorkbook } from '../../src/price-sheet/workbook';
import { updatePriceSheet } from '../../src/price-sheet-tool';
import { withPriceRecap } from '../../src/price-turn-recap';
import {
  clearPragmatikaRuntime, setPragmatikaRuntime, type PragmatikaRuntime,
} from '../../src/runtime';
import {
  configureTurnFileBuffer, createTurnFileStore, currentTurnFiles, flushTurnFiles,
  resetTurnFileBufferForTests, runInTurnFileStore, turnFileChat,
} from '../../src/turn-file-buffer';
import {
  EMPLOYEE_THREAD, buildFullPricesDeps, type FullPricesDeps,
} from '../agents/prices-support';
import { messageEvent } from './chat-support';
import { resetAssemblyGuards } from './guards-reset';
import { book, type Value } from './price-rows-fixture';

afterAll(removeTempDirs);
afterAll(resetAssemblyGuards);

/** Охраны updatePriceSheet: вызов сверяется с тем, что сотрудник написал в этой реплике. */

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

describe('G1: удаление того, чего сотрудник не называл', () => {
  const FOREIGN = { items: ['Зефир 1', 'Зефир 2'] };

  test('чужие названия после «все 13 позиций» - вопрос; «да» выполняет ровно их', async () => {
    asks(await turn('все 13 позиций', del(FOREIGN)), 2);
    const out = await turn('да', del({ items: ['Мармелад 1'] }));
    expect(out).toMatchObject({ status: 'sent' });
    expect(out.rows?.removedCount).toBe(2);
    expect(names()).not.toContain('Зефир 1');
    expect(names()).toContain('Мармелад 1');
  });

  test.each(['удаляй', 'все', 'все 2', 'да, удаляй'])('«%s» - согласие', async (reply) => {
    asks(await turn('убери лишнее', del(FOREIGN)), 2);
    expect((await turn(reply, del({ match: 'да' }))).status).toBe('sent');
  });

  test('«нет» снимает; другое число - новый вопрос', async () => {
    asks(await turn('убери лишнее', del(FOREIGN)), 2);
    expect((await turn('нет', del({ match: 'да' }))).status).toBe('refused');
    asks(await turn('убери лишнее ещё', del(FOREIGN)), 2);
    asks(await turn('все 7', del({ match: 'да' })), 2);
  });

  test('номера, которых нет в реплике, - вопрос; названный диапазон - сразу', async () => {
    asks(await turn('все 13 позиций', del({ rows: [6, 7, 8] })), 3);
    expect((await turn('удали строки с 6 по 8', del({ rows: [6, 7, 8] }))).status).toBe('sent');
  });

  test('keep: в вопросе и сколько останется', async () => {
    const out = await turn('убери лишнее', del({ text: 'Зефир', keep: true }));
    expect(out.question).toContain('Останется: 4');
  });

  test('выдуманный вес - отказ удалять без вопроса', async () => {
    asks(await turn('убери лишнее', del({ weight: '2 кг' })), 4);
  });

  test.each([
    ['удали позиции 2кг', { weight: '2 кг' }],
    ['удали позиции 2000 г', { weight: '2 кг' }],
    ['убери зефир', { text: 'Зефир' }],
    ['убери пастилу яблочную', { items: ['Пастила яблочная'] }],
    ['удали строку 6', { rows: [6] }],
  ])('названное «%s» удаляется сразу', async (said, request) => {
    expect((await turn(attached(said), del(request))).status).toBe('sent');
  });

  test('реплики нет - охраны молчат', async () => {
    expect((await turn(undefined, del({ items: ['Зефир 1'] }))).status).toBe('sent');
  });
});

const RAISE = { source: 'Цена', target: 'Цена', steps: ['+10%'] };
const ROUND = { to: 10, mode: 'down' };

describe('G2: уже сделанное действие не повторяется', () => {
  const raised = async () => {
    await turn(attached('подними цены на 10%'), () => run({ path, fills: [RAISE] }));
    sent.length = 0;
  };

  test('«округли» с прежним +10% - отказ; без steps - верно', async () => {
    await raised();
    const bad = await turn('округли цены до десятков вниз', () =>
      run({ path: 'last', fills: [{ ...RAISE, round: ROUND }] }));
    expect(bad.status).toBe('refused');
    expect(bad.message).toContain('уже сделано');
    expect(sent).toHaveLength(0);
    const good = await turn('округли цены до десятков вниз', () =>
      run({ path: 'last', fills: [{ ...RAISE, steps: [], round: ROUND }] }));
    expect(good.status).toBe('sent');
    expect(prices()[0]).toBe(110);
  });

  test.each([
    'ещё раз', 'и столбец так же', 'повтори', 'подними ещё на 10%', 'подними ещё на десять',
  ])('«%s» - повтор разрешён', async (said) => {
    await raised();
    expect((await turn(said, () => run({ path: 'last', fills: [RAISE] }))).status).toBe('sent');
  });

  test('прежнее округление без просьбы - отказ', async () => {
    await turn(attached('округли до десятков вниз'), () =>
      run({ path, fills: [{ ...RAISE, steps: [], round: ROUND }] }));
    sent.length = 0;
    const out = await turn('подними на 5%', () =>
      run({ path: 'last', fills: [{ ...RAISE, steps: ['+5%'], round: ROUND }] }));
    expect(out.status).toBe('refused');
  });
});

describe('G3: путь исходного вместо отправленного', () => {
  test('берётся последний файл, прошлые правки целы', async () => {
    await turn(attached('убери зефир'), del({ text: 'Зефир' }));
    const out = await turn('добавь позицию Нуга, цена 90', () => run({
      path,
      addRows: [{ values: [{ column: 'Наименование', value: 'Нуга' },
        { column: 'Цена', value: 90 }] }],
    }));
    expect(out.status).toBe('sent');
    expect(out.message).toContain('последний отправленный');
    expect(names()).toContain('Нуга');
    expect(names()).not.toContain('Зефир 1');
  });

  test.each(['убери пастилу из исходного', 'убери пастилу заново'])(
    '«%s» - исходный', async (said) => {
      await turn(attached('убери зефир'), del({ text: 'Зефир' }));
      await turn(said, del({ text: 'Пастила' }));
      expect(names()).toContain('Зефир 1');
    });

  test('второй вызов того же хода не удваивает правки', async () => {
    await turn(attached('убери зефир и пастилу'), async () => {
      await del({ text: 'Зефир' }, { text: 'Пастила' })();
      await del({ text: 'Пастила' })();
    });
    expect(names()).toEqual(['Мармелад 1', 'Мармелад 2', 'Мармелад 3', 'Мармелад 4']);
  });
});

describe('G4: значения новой позиции - только слова сотрудника', () => {
  const add = (...values: Array<[string, string | number]>) => () => run({
    path, addRows: [{ values: values.map(([column, value]) => ({ column, value })) }],
  });

  test('выдуманный вес - отказ со столбцом', async () => {
    const out = await turn('добавь позицию Нуга, цена 90',
      add(['Наименование', 'Нуга'], ['Цена', 90], ['Вес', '5 кг']));
    expect(out.status).toBe('refused');
    expect(out.message).toContain('Вес');
    expect(sent).toHaveLength(0);
  });

  test('значения из прошлой реплики треда приняты', async () => {
    await turn('добавь позицию Нуга, цена 90', add(['Наименование', 'Нуга'], ['Вес', '7 кг']));
    const out = await turn('в конец таблицы', add(['Наименование', 'Нуга'], ['Цена', 90]));
    expect(out.status).toBe('sent');
  });

  test('«такую же» - не действует', async () => {
    const out = await turn('добавь такую же нугу за 90',
      add(['Наименование', 'Нуга'], ['Цена', 90], ['Вес', '5 кг']));
    expect(out.status).toBe('sent');
  });
});

describe('G5: после отсутствующих названий названное проходит', () => {
  test('слова из реплики выполняются, чужие - вопрос', async () => {
    await turn('убери халву и зефир', async () => {
      expect((await del({ items: ['Халва'] })()).status).toBe('no_rows');
      expect((await del({ text: 'Зефир' })()).status).toBe('sent');
    });
    sent.length = 0;
    await turn('убери халву', async () => {
      await del({ items: ['Халва'] })();
      expect((await del({ text: 'Мармелад' })()).status).toBe('need_choice');
    });
  });
});

describe('G6 и проводка', () => {
  test('описание говорит о номерах строк', () => {
    expect(updatePriceSheet.description).toContain('номера из readPriceFile не годятся');
  });

  test.each(['run', 'stream'] as const)('%s: реплика лежит в хранилище хода', async (how) => {
    configureTurnRuntimeWrap({
      enabled: true, stepTextEnabled: false, pricesAgentId: PRICES_AGENT_ID,
    });
    const seen: Array<string | undefined> = [];
    const declaration = {
      id: PRICES_AGENT_ID, prompt: 'п', model: 'm', validators: [],
      tools: [{
        ...updatePriceSheet,
        execute: async () => {
          seen.push(currentTurnFiles()?.said);
          return { status: 'no_rows', delivered: false, fills: [], columns: [], headerRows: 0,
            choices: [], message: '' };
        },
      }],
    } as unknown as AgentDeclaration;
    const { runtime } = scriptedRuntime(declaration, {}, [
      callTool('c1', 'updatePriceSheet', { path: 'last' }), say('ок'),
    ]);
    const spec = toRunSpec(declaration);
    if (how === 'run') await runtime.run(spec, `t-${how}`, 'убери зефир');
    else for await (const _event of runtime.stream(spec, `t-${how}`, 'убери зефир')) { /* всё */ }
    expect(seen).toEqual(['убери зефир']);
  });
});
