import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { removeTempDirs } from '@business-ai/testing';
import { createToolContext } from '@business-ai/core';
import type { AgentDeclaration, ChatEvent, ToolContext } from '@business-ai/core';
import { PRICES_AGENT_ID } from '../../src/agents/prices/deps';
import { projectOnIncoming } from '../../src/chat-hooks';
import { PriceWorkbook } from '../../src/price-sheet/workbook';
import { updatePriceSheet } from '../../src/price-sheet-tool';
import {
  createSheetModeChooser, routeOf, SHEET_MODE_PROMPT,
} from '../../src/price-sheet-mode';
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

/** Ревью 231-3: каждая реплика и вызов из ревью, затем сценарий владельца цепочкой. */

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

describe('1: направление удаления', () => {
  test.each([
    ['убери зефир', { text: 'Зефир', keep: true }],
    ['убери всё кроме зефира', ZEFIR],
    ['зефир не удаляй, убери пастилу', ZEFIR],
    ['убери только зефир', { text: 'Зефир', keep: true }],
    // SPEC-231d п. 1: исключение не разбирается, код спрашивает
    ['убери всё кроме зефира', { text: 'Зефир', keep: true }],
  ])('«%s» - вопрос, а не удаление', async (said, request) => {
    const out = await turn(attached(said), del(request));
    expect(out.status).toBe('need_choice');
    expect(sent).toHaveLength(0);
  });

  test.each([
    ['удали позиции с весом 2 кг', { weight: '2 кг' }],
    ['убери зефир', ZEFIR],
    ['оставь только зефир', { text: 'Зефир', keep: true }],
    ['удали строки 5-7', { rows: [5, 6, 7] }],
    ['удали строку 6', { rows: [6] }],
    ['убери Зефир 1 и Зефир 2', { items: ['Зефир 1', 'Зефир 2'] }],
  ])('«%s» - без вопроса', async (said, request) => {
    expect((await turn(attached(said), del(request))).status).toBe('sent');
  });
});

describe('2: номер строки только при слове «строка»', () => {
  test.each([
    ['все 6 позиций', 6], ['удали 2 кг', 2], ['убери лишнее и подними на 5%', 5],
    ['удали строки с весом 2 кг', 2],
  ])('«%s» - вопрос', async (said, row) => {
    expect((await turn(attached(said), del({ rows: [row] }))).status).toBe('need_choice');
    expect(sent).toHaveLength(0);
  });
});

const nothing = async () => undefined;

describe('3: «да» принимается только сразу после вопроса', () => {
  test('после другой реплики вопрос повторяется, потом «да» выполняет', async () => {
    await turn(attached('убери лишнее'), del(ZEFIR));
    await turn('а зефир есть в базе', nothing);
    const late = await turn('да', del({ match: 'да' }));
    expect(late.status).toBe('need_choice');
    expect(sent).toHaveLength(0);
    expect((await turn('да', del({ match: 'да' }))).status).toBe('sent');
  });

  test.each(['да', 'все'])('вопрос о вариантах: «%s» после другой реплики', async (reply) => {
    const both = book({ rows: [['Наименование', 'Вес', 'Цена'],
      ['Мармелад 1 кг', '3 кг', 1], ['Набор', '1 кг', 2], ['Зефир', '2 кг', 3]] });
    path = (await deps.intake.put(EMPLOYEE_THREAD, 'Прайс.xlsx', both)).path;
    await turn(attached('удали позиции с весом 1 кг'), del({ weight: '1 кг' }));
    await turn('а зефир есть в базе', nothing);
    const out = await turn(reply, del({ match: 'all' }));
    expect(out.status).toBe('need_choice');
    expect(sent).toHaveLength(0);
  });

  test('маршрут позднего «да» - прежний', async () => {
    await turn(attached('убери лишнее'), del(ZEFIR));
    await turn('а зефир есть в базе', nothing);
    await turn('да', nothing);
    const choose = createSheetModeChooser({ state: deps.state, clock: deps.clock, log: () => {} });
    const spec = { id: PRICES_AGENT_ID, prompt: 'широкий', model: 'm', tools: [] };
    expect((await choose(spec, EMPLOYEE_THREAD, 'да')).spec).toBe(spec);
  });
});

const wide = (text: string, extra: { file?: boolean } = {}) => routeOf({
  input: extra.file === true ? attached(text) : text,
  question: false,
  prior: extra.file === true ? undefined : { narrow: true, waiting: false },
  lastFile: true,
}).mode;

describe('4 и 5: загрузка и цена одной позиции - прежний режим', () => {
  // SPEC-231e п. 3: editPriceInFile есть и в узком наборе, формы позиции маршрут не разбирает
  test.each(['подними нугу на 5 рублей', 'уменьши цену мармелада до 90'])(
    'цена позиции идёт узким: «%s»', (text) => {
      expect(wide(text, { file: true })).toBe('narrow');
    });

  test.each([
    'нуга теперь 150', 'у нуги цена 150', 'сделай цену мармелада 90',
    'замени цену мармелада на девяносто',
  ])('после узкого цена позиции идёт узким: «%s»', (text) => {
    expect(wide(text)).toBe('narrow');
  });

  test.each([
    'добавь этот прайс', 'добавь этот прайс в систему', 'добавь прайс в каталог',
    'добавь в прайсы', 'занеси позиции с ндс в систему', 'добавь это в црм',
  ])('с файлом: «%s»', (text) => {
    expect(wide(text, { file: true })).toBe('wide');
  });

  test.each([
    'занеси это в прайсы', 'занеси в систему', 'сохрани в каталог', 'выгрузи в 1с',
    'сделай из этого кп', 'напиши ответ клиенту',
  ])('после узкого: «%s»', (text) => {
    expect(wide(text)).toBe('wide');
  });

  test.each([
    'подними на 10%', 'округли до 100', 'подними цены в столбце Цена на 10%',
    'округли цены до 50 вверх', 'снизь все цены на 3 процента', 'умножь цены на 1,2',
    'пересчитай цену с НДС 22%', 'заполни столбец РРЦ', 'добавь позицию Нуга, цена 500',
    'добавь в шапку условия доставки',
  ])('узкий: «%s»', (text) => {
    expect(wide(text, { file: true })).toBe('narrow');
  });

  test.each(['подними Зефир 1 на 5 рублей', 'уменьши цену зефира до 90'])(
    'расчёт всего столбца на «%s» - отказ без файла', async (said) => {
      const out = await turn(attached(said), () =>
        run({ path, fills: [{ ...RAISE, steps: ['+5 руб'] }] }));
      expect(out.status).toBe('refused');
      expect(out.message).toContain('editPriceInFile');
      expect(sent).toHaveLength(0);
    });
});

describe('6: подтверждение и вопрос не теряют расчёт', () => {
  test('после «да» исполняются удаление и расчёт того же вызова', async () => {
    await turn(attached('убери лишнее и подними на 10%'),
      () => run({ path, deleteRows: [ZEFIR], fills: [RAISE] }));
    const out = await turn('да', del({ match: 'да' }));
    expect(out.status).toBe('sent');
    expect(names()).not.toContain('Зефир 1');
    expect(prices()[0]).toBe(110);
  });

  test('отказ снимает удаление и предлагает остальное', async () => {
    await turn(attached('убери лишнее и подними на 10%'),
      () => run({ path, deleteRows: [ZEFIR], fills: [RAISE] }));
    const out = await turn('нет', del({ match: 'да' }));
    expect(out.status).toBe('refused');
    expect(out.message).toContain('расчёт');
  });

  test('вопрос о вариантах: расчёт исполняется вместе с ответом', async () => {
    const both = book({ rows: [['Наименование', 'Вес', 'Цена'],
      ['Мармелад 1 кг', '3 кг', 100], ['Набор', '1 кг', 2], ['Зефир', '2 кг', 300]] });
    path = (await deps.intake.put(EMPLOYEE_THREAD, 'Прайс.xlsx', both)).path;
    await turn(attached('удали позиции 1 кг и подними цены на 10%'),
      () => run({ path, deleteRows: [{ weight: '1 кг' }], fills: [RAISE] }));
    const out = await turn('по названию', del({ match: 'название' }));
    expect(out.status).toBe('sent');
    expect(names()).toEqual(['Набор', 'Зефир']);
    expect(prices()).toEqual([2.2, 330]);
  });
});

describe('7: повтор действия', () => {
  const raised = async () => {
    await turn(attached('подними цены на 10%'), () => run({ path, fills: [RAISE] }));
    sent.length = 0;
  };
  const again = (said: string) => turn(said, () => run({ path: 'last', fills: [RAISE] }));

  test.each(['округли цены до 10 рублей вниз', 'округли кратно 10'])(
    '«%s» с прежним +10% - отказ с подсказкой', async (said) => {
      await raised();
      const out = await again(said);
      expect(out.status).toBe('refused');
      expect(out.message).toContain('ещё раз');
    });

  test.each([
    'такую же наценку', 'ту же наценку для другого столбца', 'с той наценкой',
    'пересчитай с исходного прайса с наценкой', 'сделай то же в другом столбце',
  ])('«%s» не отклоняется', async (said) => {
    await raised();
    expect((await again(said)).status).toBe('sent');
  });
});

describe('8: значения новой позиции', () => {
  const add = (price: string | number) => () => run({
    path, addRows: [{ values: [{ column: 'Наименование', value: 'Нуга' },
      { column: 'Цена', value: price }] }],
  });

  test.each([
    ['добавь Нугу за 90', '90 руб'],
    ['добавь Нугу за 1200', '1200,00'],
    ['добавь Нугу за 1 200 рублей', 1200],
    ['добавь Нугу, цена сто пятьдесят', 150],
  ])('«%s» - значение %s принято', async (said, price) => {
    expect((await turn(said, add(price))).status).toBe('sent');
  });
});

describe('9: согласие', () => {
  test.each(['да, правильно', 'угу', 'удаляй все четыре', 'верно', 'yes'])(
    '«%s»', async (reply) => {
      await turn(attached('убери лишнее'), del(ZEFIR));
      expect((await turn(reply, del({ match: 'да' }))).status).toBe('sent');
    });
});

describe('10: короткий промпт', () => {
  test.each([
    'emptyColumns', 'notes', 'noRuleRows', 'textPriceRows', 'нетронутые листы',
    'заменённые формулы', 'дословно', 'к одной ставке НДС',
  ])('называет «%s»', (part) => {
    expect(SHEET_MODE_PROMPT.replace(/\s+/gu, ' ')).toContain(part);
  });

  test('не длиннее 6000 знаков', () => {
    expect(SHEET_MODE_PROMPT.length).toBeLessThanOrEqual(6000);
  });
});

describe('сценарий владельца идёт узким целиком', () => {
  test('вес, «все 13 позиций», +10%, округление, добавление в раздел', async () => {
    const rows: Value[][] = [['Наименование', 'Вес', 'Цена'], ['НАБОРЫ', null, null]];
    for (let i = 0; i < 12; i += 1) rows.push([`Мармелад ${i + 100} 1 кг`, '3 кг', 100]);
    rows.push(['Набор большой', '1 кг', 200], ['СИРОПЫ', null, null], ['Сироп', '2 кг', 300]);
    path = (await deps.intake.put(EMPLOYEE_THREAD, 'Прайс.xlsx', book({ rows }))).path;
    const choose = createSheetModeChooser({ state: deps.state, clock: deps.clock, log: () => {} });
    const spec = { id: PRICES_AGENT_ID, prompt: 'широкий', model: 'm', tools: [] };
    const step = async (said: string, args: object) => turn(said, async () => {
      const choice = await choose(spec, EMPLOYEE_THREAD, said);
      expect([said, choice.spec.prompt === SHEET_MODE_PROMPT]).toEqual([said, true]);
      const out = await run(args);
      await choice.done(out.question ?? 'Готово.');
      return out;
    });
    const fill = (extra: object) => ({ source: 'Цена', target: 'Цена', ...extra });
    const asked = await step(attached('удали позиции с весом в 1 кг из прайса'),
      { path, deleteRows: [{ weight: '1 кг' }] });
    expect(asked.status).toBe('need_choice');
    const removed = await step('все 13 позиций', { path, deleteRows: [{ match: 'all' }] });
    expect(removed.rows?.removedCount).toBe(13);
    await step('подними цены в столбце Цена на 10%',
      { path: 'last', fills: [fill({ steps: ['+10%'] })] });
    await step('округли цены до 50 вверх',
      { path: 'last', fills: [fill({ round: { to: 50, mode: 'up' } })] });
    const added = await step('добавь в раздел «СИРОПЫ» позицию Нуга, цена 500', {
      path: 'last',
      addRows: [{ section: 'СИРОПЫ', values: [{ column: 'Наименование', value: 'Нуга' },
        { column: 'Цена', value: 500 }] }],
    });
    expect(added.status).toBe('sent');
    expect(names()).toEqual(['НАБОРЫ', 'СИРОПЫ', 'Сироп', 'Нуга']);
    expect(prices()).toEqual([350, 500]);
  });
});
