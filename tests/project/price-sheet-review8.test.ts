import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { removeTempDirs } from '@business-ai/testing';
import { createToolContext } from '@business-ai/core';
import type { AgentDeclaration, ChatEvent, ToolContext } from '@business-ai/core';
import { PRICES_AGENT_ID } from '../../src/agents/prices/deps';
import { projectOnIncoming } from '../../src/chat-hooks';
import { PriceWorkbook } from '../../src/price-sheet/workbook';
import { updatePriceSheet } from '../../src/price-sheet-tool';
import {
  forgetEmployeeSaidForTests, noteBotReply, noteEmployeeSaid,
} from '../../src/price-sheet-guards';
import { createSheetModeChooser, requiresToolCall } from '../../src/price-sheet-mode';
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

/** Ревью 231-8: число для расчёта называет сотрудник, а не модель. */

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
async function turn<T>(
  said: string | undefined, work: () => Promise<T>, whole = false,
): Promise<T> {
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
  store.whole = whole;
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

async function replace(rows: Value[][], merges: string[] = []): Promise<void> {
  path = (await deps.intake.put(EMPLOYEE_THREAD, 'Прайс.xlsx', book({ rows, merges }))).path;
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



const GOODS: Value[][] = [['Наименование', 'НДС', 'Цена'], ['Мармелад', '10%', 101],
  ['Зефир', '22%', 102], ['Напитки'], ['Сироп вишнёвый', '10%', 103], ['Сироп малина', '22%', 104]];
const price = () => cells(3);
const step = (...steps: string[]) => calc({ steps });
const round = (to: number, mode = 'nearest') => calc({ round: { to, mode } });

beforeEach(async () => {
  forgetEmployeeSaidForTests();
  await replace(GOODS);
});

describe('число не названо - вопрос', () => {
  test.each([
    ['подними цены', step('+10%')], ['пересчитай цены', step('+20%')],
    ['поставь наценку', step('+5%')], ['сделай наценку', step('+10%')],
    ['увеличь стоимость', step('+10%')], ['снизь цены', step('-10%')],
    ['сделай скидку', step('-10%')], ['посчитай с ндс', step('+22% НДС')],
    ['добавь ндс', step('+22% НДС')], ['подними цены немного', step('+5%')],
    ['подними на 10%', step('+20%')], ['снизь цены на 10%', step('+10%')],
    ['подними цены на 10%', step('-10%')], ['сделай скидку 5%', step('+5%')],
    ['поставь наценку 5%', step('-5%')],
  ])('«%s»', async (said, fill) => {
    const out = await turn(attached(said), () => run({ path, fills: [fill] }));
    expect(out.status).toBe('refused');
    expect(out.question).toBe('На сколько изменить цены?');
    expect(sent).toHaveLength(0);
  });

  test.each(['округли', 'округли цены', 'округли цены вверх'])('«%s»', async (said) => {
    const out = await turn(attached(said), () => run({ path, fills: [round(100)] }));
    expect(out.status).toBe('refused');
    expect(out.question).toBe('До какого числа округлить?');
  });
});

describe('число названо - проходит', () => {
  test.each([
    ['подними на десять процентов', step('+10%')], ['подними цены вдвое', step('*2')],
    ['подними на треть', step('+33%')], ['раздели цены пополам', step('/2')],
    ['подними на коэффициент 1,7', step('+70%')], ['умножь на 1,7', step('*1,7')],
    ['наценка 70%', step('*1,7')], ['снизь на пять процентов', step('-5%')],
    ['округли до рублей', round(1)], ['округли до целых', round(1)],
    ['округли до десятков', round(10)], ['округли до сотен', round(100)],
    ['округли до ста рублей', round(100)], ['округли до сотни', round(100)],
    ['округли до тысяч', round(1000, 'up')], ['округли до десяти рублей', round(10)],
    ['округли до пяти рублей', round(5)], ['округли до тысячи', round(1000, 'up')],
    ['округли цены до 50 вверх', round(50, 'up')],
  ])('«%s»', async (said, fill) => {
    const out = await turn(attached(said), () => run({ path, fills: [fill] }));
    expect(out.status).toBe('sent');
  });

});

test('«подними цены» - вопрос - «на 10% и только в разделе» - раздел, один раз', async () => {
  // Раздел объединением на всю ширину, как в настоящем прайсе
  await replace(GOODS, ['A4:C4']);
  const asked = await turn(attached('подними цены'),
    () => run({ path, fills: [step('+10%')] }));
  expect(asked.status).toBe('refused');
  expect(sent).toHaveLength(0);
  const only = { ...step('+10%'), only: { text: 'Напитки' } };
  const out = await turn('на 10% и только в разделе «Напитки»', () => run({ path, fills: [only] }));
  expect(out.status).toBe('sent');
  expect(sent).toHaveLength(1);
  expect(price()).toEqual([101, 102, 113.3, 114.4]);
});

test('«на всё по сто рублей и дороже» - отказ', async () => {
  const out = await turn(attached('на всё по сто рублей и дороже подними на 10%'),
    () => run({ path, fills: [step('+10%')] }));
  expect(out.status).toBe('refused');
  expect(sent).toHaveLength(0);
});

test.each([
  ['подними на 10%', step('+10%'), ['+10%']],
  ['округли цены до 50 вверх', round(50, 'up'), ['округлено до 50 вверх']],
])('сообщение называет действие: «%s»', async (said, fill, words) => {
  const out = await turn(attached(said), () => run({ path, fills: [fill] }));
  for (const word of words) expect(out.message).toContain(word);
});

describe('обязательный вызов только при названном числе', () => {
  const forced = async (said: string): Promise<boolean> => {
    const choose = createSheetModeChooser({ state: deps.state, clock: deps.clock, log: () => {} });
    const spec = { id: PRICES_AGENT_ID, prompt: 'п', model: 'm', tools: [] };
    return requiresToolCall((await choose(spec, `m-${said}`, attached(said))).spec);
  };

  test.each(['подними цены', 'поставь наценку', 'округли цены', 'сделай скидку',
    'добавь ндс'])('«%s» - без обязательного', async (said) => {
    expect(await forced(said)).toBe(false);
  });

  test.each(['подними на 10%', 'подними на десять процентов', 'округли до сотен',
    'подними вдвое', 'убери зефир', 'убери зефир и подними цены'])('«%s» - обязательный',
    async (said) => {
      expect(await forced(said)).toBe(true);
    });
});

describe('числа из прошлых реплик', () => {
  const earlier = (...said: string[]): void => {
    for (const text of said) noteEmployeeSaid(EMPLOYEE_THREAD, text);
    noteBotReply(EMPLOYEE_THREAD, 'На сколько изменить цены?');
  };
  const after = async (said: string, fill: object) =>
    (await turn(attached(said), () => run({ path, fills: [fill] }))).status;

  test.each([
    ['подними цены на 10%', 'подними цены', '+10%'],
    ['удали 10 строк', 'да', '+10%'],
    ['нам нужна наценка 15%', 'подними цены', '+15%'],
    ['ничего', 'да', '+10%'],
  ])('после «%s» реплика «%s» - вопрос', async (before, said, percent) => {
    earlier(before);
    expect(await after(said, step(percent))).toBe('refused');
  });

  test.each([
    ['нужна наценка 15%', 'да', step('+15%')],
    ['нужно десять процентов сверху', 'да, весь', step('+10%')],
    ['округли до 50', 'да', round(50)],
  ])('после «%s» и вопроса бота «%s» - проходит', async (before, said, fill) => {
    earlier(before);
    expect(await after(said, fill)).toBe('sent');
  });

  test('повтор вызова в том же ходе не открывает прошлые числа', async () => {
    noteEmployeeSaid(EMPLOYEE_THREAD, 'нужна наценка 15%');
    const out = await turn(attached('да'), async () => {
      await run({ path, fills: [step('+20%')] });
      return run({ path, fills: [step('+15%')] });
    });
    expect(out.status).toBe('refused');
  });

  test('без вопроса бота «да» числа не берёт', async () => {
    noteEmployeeSaid(EMPLOYEE_THREAD, 'нужна наценка 15%');
    noteBotReply(EMPLOYEE_THREAD, 'Готово.');
    expect(await after('да', step('+15%'))).toBe('refused');
  });

  test.each([['округли до 10'], ['округли цены до 10 вверх']])(
    '«%s» с +10%% - отказ и в первом ходе', async (said) => {
      expect(await after(said, { ...step('+10%'), round: { to: 10 } })).toBe('refused');
    });

  test('ответ «на 10» на вопрос о «подними цены» - проходит', async () => {
    earlier('подними цены');
    expect(await after('на 10', step('+10%'))).toBe('sent');
  });

  test.each([['+10%', 'sent'], ['+20%', 'refused']] as const)(
    '«ещё раз» после +10%% с %s - %s', async (percent, status) => {
      await turn(attached('подними цены на 10%'), () => run({ path, fills: [step('+10%')] }));
      sent.length = 0;
      const out = await turn('ещё раз так же',
        () => run({ path: 'last', fills: [step(percent)] }));
      expect(out.status).toBe(status);
    });
});

/** Пакет 233: оговорку «зефир не трогай» исполняет пара «весь столбец» и «зефир с *1». */
describe('оговорка к расчёту всего столбца', () => {
  const KEEP = calc({ steps: ['*1'], only: ZEFIR });
  const START = 'подними цены на 10%';
  beforeEach(async () => {
    path = (await deps.intake.put(EMPLOYEE_THREAD, 'Прайс.xlsx', catalogue())).path;
  });
  const both = () => run({ path, fills: [RAISE, KEEP] });

  test.each([
    'зефир не трогай', 'без зефира', 'только зефир не трогай', 'зефир оставь как есть',
    'зефир пусть как был', 'зефир исключи', 'зефир мимо', 'за исключением зефира',
    'на зефир не распространяется', 'зефир не поднимай пожалуйста', 'кроме зефира',
  ])('«%s»: зефир прежний, остальное дороже, вопроса нет', async (extra) => {
    const out = await turn(attached(`${START}\n${extra}`), both);
    expect(out.status).not.toBe('refused');
    expect(sent).toHaveLength(1);
    const after = new PriceWorkbook(sent.at(-1) ?? new Uint8Array());
    const at = (book: PriceWorkbook, col: number, row: number): unknown =>
      book.cells(book.sheets[0] ?? '').find((cell) => cell.col === col && cell.row === row)?.value;
    const before = new PriceWorkbook(catalogue());
    for (let row = 2; row <= 2 * HEAD + 2; row += 1) {
      const was = Number(at(before, 3, row));
      const kept = /зефир/iu.test(String(at(before, 1, row)));
      expect(Number(at(after, 3, row))).toBeCloseTo(kept ? was : was * 1.1, 2);
    }
  });

  test.each(['подними цены на 10% зефир', 'подними цены на 10% только зефир'])(
    '«%s»: исключения не было, обратный расчёт не проходит', async (said) => {
      await turn(attached(said), both);
      expect(sent).toHaveLength(0);
    });

  test('подтвердили весь столбец, а отбор ничего не нашёл: повторить без only, не спрашивать',
    async () => {
      const only = { text: 'новинк' };
      const said = attached('подними цены на 10% новинки');
      const call = () => run({ path, fills: [{ ...RAISE, only }] });
      expect((await turn(said, call)).status).toBe('no_rows');
      const out = await turn(said, call, true);
      expect(out.status).toBe('refused');
      expect(out.message).toContain('без only');
    });

  test.each([
    ['кроме зефира', calc({ steps: ['+10%'], only: ZEFIR })],
    ['зефир не трогай', KEEP],
    ['зефир не трогай', RAISE],
  ])('«%s», неверный вызов: подсказка, верный вызов проходит', async (extra, bad) => {
    await turn(attached(`${START}\n${extra}`), async () => {
      const hint = await run({ path, fills: [bad] });
      expect(hint.status).toBe('refused');
      expect(hint.question).toBeUndefined();
      expect(hint.message).toContain('два расчёта');
      // Вторая ошибка подряд - уже вопрос сотруднику: подсказка одна за ход
      expect((await run({ path, fills: [bad] })).question).toBeDefined();
      expect((await both()).status).toBe('sent');
    });
    expect(sent).toHaveLength(1);
  });

  test('«без копеек» исключением строк не считается', async () => {
    const out = await turn(attached(`${START} новинки без копеек`), () =>
      run({ path, fills: [{ ...RAISE, round: { to: 1, mode: 'nearest' } }] }));
    expect(out.question).toBeDefined();
  });

  test.each([
    'подними на 10% только зефир, остальное не трогай',
    'зефир на 10% дороже, остальное без изменений',
    'подними зефир на 10%, остальные цены оставь как есть',
    'подними зефир на 10%, не трогай остальное',
  ])('«%s»: наоборот не считается, верный вызов проходит', async (said) => {
    await turn(attached(said), async () => {
      expect((await both()).status).toBe('refused');
      expect((await run({ path, fills: [calc({ steps: ['+10%'], only: ZEFIR })] })).status)
        .toBe('sent');
    });
    expect(sent).toHaveLength(1);
    const file = new PriceWorkbook(sent[0] ?? new Uint8Array());
    const price = (row: number) => Number(file.cells(file.sheets[0] ?? '')
      .find((cell) => cell.col === 3 && cell.row === row)?.value);
    expect(price(2)).toBe(100);
    expect(price(HEAD + 2)).toBeCloseTo(220, 2);
  });

  test.each([
    'зефир не трогай, остальные подними на 10%', 'зефир не меняй, все остальное на 10% дороже',
    'зефир не поднимай остальное на 10% дороже',
    'подними цены на 10%\nзефир не трогай, остальное подними',
  ])('«%s»: поднимается остальное, а не зефир', async (said) => {
    await turn(attached(said), async () => {
      expect((await run({ path, fills: [calc({ steps: ['+10%'], only: ZEFIR })] })).status)
        .toBe('refused');
      expect((await both()).status).toBe('sent');
    });
    expect(sent).toHaveLength(1);
    const file = new PriceWorkbook(sent[0] ?? new Uint8Array());
    const price = (row: number) => Number(file.cells(file.sheets[0] ?? '')
      .find((cell) => cell.col === 3 && cell.row === row)?.value);
    expect(price(2)).toBeCloseTo(110, 2);
    expect(price(HEAD + 2)).toBe(200);
  });

  test.each([
    'подними зефир на 10% и не забудь остальные', 'подними зефир на 10%, и не только остальные',
    'подними зефир на 10%, остальное не меньше',
  ])('«%s»: молча меняется не только зефир', async (said) => {
    const out = await turn(attached(said), () =>
      run({ path, fills: [calc({ steps: ['+10%'], only: ZEFIR })] }));
    expect(out.status).toBe('refused');
  });
});
