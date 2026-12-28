import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { removeTempDirs } from '@business-ai/testing';
import { createToolContext, writeState } from '@business-ai/core';
import type { ChatEvent, ToolContext } from '@business-ai/core';
import { PRICES_AGENT_ID } from '../../src/agents/prices/deps';
import { projectOnIncoming, projectStateBlock } from '../../src/chat-hooks';
import { PriceWorkbook } from '../../src/price-sheet/workbook';
import { updatePriceSheet } from '../../src/price-sheet-tool';
import { PRICE_RECAP_MAX_CHARS, withPriceRecap } from '../../src/price-turn-recap';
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

/** Бой 28.12: ответ «все 13 позиций» не применился, пока модель не повторила то же условие. */

const NAMESPACE = 'prices:row-question';
const HUMAN_MS = 2000;
const ALL = 13;

/** 12 позиций с «1 кг» в названии, одна - только в столбце веса, три посторонние. */
function catalogue(named = 12): Uint8Array<ArrayBuffer> {
  const rows: Value[][] = [['Наименование', 'Вес, кг', 'Цена']];
  for (let i = 0; i < named; i += 1) rows.push([`Мармелад ${i + 100} 1 кг`, '3 кг', 10 + i]);
  rows.push(['Набор большой', '1 кг', 50]);
  for (let i = 0; i < 3; i += 1) rows.push([`Зефир ${i + 200} 150гр`, '2 кг', 60 + i]);
  return book({ rows });
}

const WEIGHT = { weight: '1 кг' };
const INVENTED = Array.from({ length: ALL }, (_, i) => `Выдуманная позиция ${i + 1}`);

let deps: FullPricesDeps;
let sent: Uint8Array[];
let turnNumber: number;
let messages: number;

beforeEach(async () => {
  resetTurnFileBufferForTests();
  deps = await buildFullPricesDeps();
  sent = [];
  turnNumber = 0;
  messages = 0;
  deps.chat.sendFile = async (_thread, file) => {
    if (!('content' in file) || file.content === undefined) throw new Error('нет содержимого');
    sent.push(file.content as Uint8Array);
  };
  deps.chat = turnFileChat(deps.chat) as FullPricesDeps['chat'];
  configureTurnFileBuffer({ enabled: true });
  setPragmatikaRuntime(
    { state: deps.state, clock: deps.clock } as unknown as PragmatikaRuntime);
});
afterEach(clearPragmatikaRuntime);

const context = (): ToolContext => createToolContext({
  threadId: EMPLOYEE_THREAD,
  agentId: PRICES_AGENT_ID,
  operationId: `op-${turnNumber}`,
  initiator: { kind: 'user', userId: 'u-q' },
  turnNumber,
});

const run = (value: object) =>
  updatePriceSheet.execute(updatePriceSheet.inputSchema.parse(value), deps, context());

const put = async (bytes = catalogue(), name = 'Прайс.xlsx') =>
  (await deps.intake.put(EMPLOYEE_THREAD, name, bytes)).path;

async function hear(text: string, sourceKey?: string) {
  messages += 1;
  const event = {
    ...messageEvent(text, { threadId: EMPLOYEE_THREAD }), sourceKey: sourceKey ?? `m${messages}`,
  } as Extract<ChatEvent, { kind: 'message' }>;
  await projectOnIncoming(event, { state: deps.state, agentId: PRICES_AGENT_ID, log: () => {} });
}

async function inTurn<T>(work: () => Promise<T>): Promise<T> {
  const store = createTurnFileStore();
  const out = await runInTurnFileStore(store, work);
  await flushTurnFiles(store, 'ok');
  return out;
}

/** Один ход агента: реплика сотрудника, затем вызовы инструмента. */
async function turn<T>(text: string, work: () => Promise<T>): Promise<T> {
  turnNumber += 1;
  deps.clock.advance(HUMAN_MS);
  await hear(text);
  return inTurn(work);
}

interface Saved {
  asks?: unknown[];
  options: Array<{ kind: string; count: number }>;
  reply?: { kind: string };
}

const record = async (): Promise<Saved | null> =>
  (await deps.state.get(NAMESPACE, EMPLOYEE_THREAD)) as Saved | null;

const del = (path: string, ...deleteRows: object[]) => run({ path, deleteRows });

async function asked(file?: string): Promise<string> {
  const path = file ?? (await put());
  const out = await turn('удали позиции 1 кг', () => del(path, WEIGHT));
  expect(out.status).toBe('need_choice');
  return path;
}

type Out = Awaited<ReturnType<typeof run>>;

/** Названия, оставшиеся в отправленном файле. */
function left(): string[] {
  const sheet = new PriceWorkbook(sent.at(-1) ?? new Uint8Array());
  return sheet.cells(sheet.sheets[0] ?? '')
    .filter((cell) => cell.col === 1 && cell.row > 1 && cell.value !== null)
    .map((cell) => String(cell.value));
}

function exactly13(out: Out): void {
  expect(out).toMatchObject({ status: 'sent' });
  expect(out.rows?.removedCount).toBe(ALL);
  expect(left()).toEqual(['Зефир 200 150гр', 'Зефир 201 150гр', 'Зефир 202 150гр']);
}

/** Что модель передала вместо спрошенного условия. */
const BROKEN: Array<[string, object]> = [
  ['(а) поля не те', { deleteRows: [{ match: 'all', weight: '1 кг', items: INVENTED }] }],
  ['(б) выдуманные названия', { deleteRows: [{ items: INVENTED }] }],
  ['(б) выдуманные названия с match', { deleteRows: [{ items: INVENTED, match: 'all' }] }],
  ['(в) только match', { deleteRows: [{ match: 'all' }] }],
  ['(в) неверный match', { deleteRows: [{ match: 'название', expected: 1 }] }],
  ['(г) без deleteRows', {}],
  ['(г) пустой deleteRows', { deleteRows: [] }],
  ['(д) weight и items', { deleteRows: [{ weight: '1 кг', items: ['Зефир 200 150гр'] }] }],
  ['другое условие', { deleteRows: [{ text: 'зефир' }, {}] }],
];

describe('A1: вопрос хранит спросившее условие', () => {
  test('вес без match; у добавления - values', async () => {
    const file = await put();
    await turn('удали 13 позиций по 1 кг', () => del(file, { ...WEIGHT, expected: 12 }));
    expect((await record())?.asks).toEqual([WEIGHT]);
  });

  test('запись без asks - прежнее поведение', async () => {
    const file = await asked();
    const { asks: _asks, ...old } = (await record()) as Saved;
    await deps.state.delete(NAMESPACE, EMPLOYEE_THREAD);
    await writeState(deps.state, NAMESPACE, EMPLOYEE_THREAD, old, { done: true });
    await turn('все 13', async () => {
      await expect(del(file, { match: 'all' })).rejects.toThrow('ровно одно из');
      expect((await del(file, WEIGHT)).rows?.removedCount).toBe(ALL);
    });
  });

  test('два условия в одном вызове: условие не хранится, второе не теряется', async () => {
    const file = await put();
    await turn('удали 1 кг и зефир', () => del(file, WEIGHT, { text: 'зефир 200' }));
    expect((await record())?.asks).toBeUndefined();
    const out = await turn('все 13', () => del(file, WEIGHT, { text: 'зефир 200' }));
    expect(out.rows?.removedCount).toBe(ALL + 1);
  });
});

describe('A2, A3: ответ выполняет код по условию из вопроса', () => {
  test.each(BROKEN)('%s: удалено ровно 13', async (_name, value) => {
    const file = await asked();
    exactly13(await turn('все 13 позиций', () => run({ path: file, ...value })));
    expect(await record()).toBeNull();
  });

  test('шапка без deleteRows тоже получает удаление', async () => {
    const file = await asked();
    exactly13ButHeader(await turn('все 13', () => run({ path: file, header: { title: 'П' } })));
  });

  test('повтор ключа события ответ не теряет', async () => {
    const file = await asked();
    turnNumber += 1;
    deps.clock.advance(HUMAN_MS);
    await hear('все 13 позиций', 'same');
    await hear('все 13 позиций', 'same');
    exactly13(await inTurn(() => run({ path: file })));
  });

  test('другой файл: условие из вопроса к нему не применяется', async () => {
    await asked();
    const other = await put(catalogue(11), 'Другой.xlsx');
    await turn('все 13 позиций', async () => {
      expect((await del(other, { match: 'all' })).status).toBe('refused');
      expect((await run({ path: other })).status).toBe('nothing_to_do');
    });
    expect(sent).toHaveLength(0);
  });

  test('без открытого вопроса проверка прежняя', async () => {
    const file = await put();
    await turn('удали', async () => {
      await expect(del(file, { match: 'all' })).rejects.toThrow('ровно одно из');
    });
  });
});

/** Удаление вместе с шапкой: строки названий сдвинуты, поэтому считается только ответ. */
function exactly13ButHeader(out: Out): void {
  expect(out).toMatchObject({ status: 'sent' });
  expect(out.rows?.removedCount).toBe(ALL);
}

describe('ревью 231-1: вызов по чужому файлу ответ не стирает', () => {
  /** «Другой.xlsx» бот уже отправлял (он же path="last"), затем задан вопрос о «Прайс.xlsx». */
  async function twoFiles(): Promise<{ file: string; other: string }> {
    const other = await put(catalogue(11), 'Другой.xlsx');
    await turn('добавь шапку', () => run({ path: other, header: { title: 'П' } }));
    return { file: await asked(), other };
  }

  test.each(['last', 'путь'])('один match по чужому файлу (%s): отказ, затем 13', async (kind) => {
    const { file, other } = await twoFiles();
    const before = sent.length;
    const last = await turn('все 13 позиций', async () => {
      const out = await del(kind === 'last' ? 'last' : other, { match: 'all' });
      expect(out).toMatchObject({ status: 'refused', delivered: false });
      expect(out.message).toContain('о другом файле («прайс»)');
      expect(out.message).toContain('с его path');
      return del(file, { match: 'all' });
    });
    expect(sent).toHaveLength(before + 1);
    exactly13(last);
  });

  test('отказ по чужому файлу вопрос не снимает и на следующем ходу', async () => {
    const { file, other } = await twoFiles();
    await turn('все 13', () => del(other, { match: 'all' }));
    expect((await record())?.reply?.kind).toBe('answer');
    exactly13(await turn('повтори', () => del(file, { match: 'all' })));
  });

  test.each([
    ['шапка', { header: { title: 'П' } }, 'sent'],
    ['своё условие с вопросом', { deleteRows: [WEIGHT] }, 'need_choice'],
  ])('%s другому файлу в ходе ответа, затем удаление', async (_name, value, status) => {
    const { file, other } = await twoFiles();
    const last = await turn('все 13', async () => {
      expect((await run({ path: other, ...value })).status).toBe(status as 'sent');
      return run({ path: file });
    });
    exactly13(last);
  });

  test('после отказа чужой файл запрет не снимает', async () => {
    const { file, other } = await twoFiles();
    await turn('нет', async () => {
      await run({ path: other, header: { title: 'П' } });
      expect((await del(file, { match: 'all' })).status).toBe('refused');
    });
  });
});

describe('ревью 231-1: «да» на изменённом файле', () => {
  test('числа вариантов другие: новый вопрос, не удаление', async () => {
    await asked();
    const changed = await put(catalogue(11));
    const out = await turn('да', () => del(changed, { match: 'all' }));
    expect(out).toMatchObject({ status: 'need_choice', delivered: false });
    expect(out.choices.map(({ count }) => count)).toEqual([11, 1, 12]);
    expect(sent).toHaveLength(0);
  });
});

describe('A4: неясный ответ, в вызове один match', () => {
  test.each([['название', 12], ['all', ALL], ['Вес, кг', 1]] as const)(
    '«да», match=%s: удалено %d', async (match, count) => {
      const file = await asked();
      const out = await turn('да', () => del(file, { match }));
      expect(out.rows?.removedCount).toBe(count);
    });

  test.each(['нет', 'добавь позицию Нуга'])('«%s»: ничего не удаляется', async (text) => {
    const file = await asked();
    await turn(text, async () => {
      expect((await del(file, { match: 'all' })).status).toBe('refused');
      expect((await run({ path: file })).status).toBe('nothing_to_do');
    });
    expect(sent).toHaveLength(0);
  });
});

describe('A5: файл изменился и повторные вызовы', () => {
  test('число вариантов другое: новый вопрос, затем ответ на него', async () => {
    await asked();
    const changed = await put(catalogue(11));
    await turn('все 13 позиций', async () => {
      for (const value of [{}, { deleteRows: [{ match: 'all' }] }]) {
        const out = await run({ path: changed, ...value });
        expect(out).toMatchObject({ status: 'need_choice', delivered: false });
        expect(out.choices.map(({ count }) => count)).toEqual([11, 1, 12]);
      }
    });
    expect(sent).toHaveLength(0);
    expect((await record())?.asks).toEqual([WEIGHT]);
    const out = await turn('все 12', () => run({ path: changed }));
    expect(out.rows?.removedCount).toBe(12);
  });

  test('совпавших чтений не стало разных: всё равно вопрос, не удаление', async () => {
    await asked();
    const same = book({ rows: [
      ['Наименование', 'Вес, кг', 'Цена'],
      ...Array.from({ length: ALL }, (_, i): Value[] => [`Ирис ${i} 1 кг`, '1 кг', i + 1]),
      ['Нуга', '2 кг', 5],
    ] });
    const changed = await put(same);
    const out = await turn('все 13', () => run({ path: changed }));
    expect(out.status).toBe('need_choice');
    expect(sent).toHaveLength(0);
  });

  test.each([
    ['названия', { deleteRows: [{ items: ['Зефир 200 150гр'] }] }],
    ['слово', { deleteRows: [{ text: 'зефир' }] }],
    ['match', { deleteRows: [{ match: 'название' }] }],
    ['ничего', {}],
  ])('второй вызов после отправки (%s) другого не удаляет', async (_name, value) => {
    const file = await asked();
    await turn('все 13', async () => {
      await run({ path: file });
      const again = await run({ path: file, header: { title: 'П' }, ...value });
      exactly13ButHeader(again);
    });
  });
});

describe('B: названий, которых нет в файле, вариантами не становятся', () => {
  const items = (...names: string[]) => ({ items: names });

  test('без открытого вопроса: no_rows, не больше 10 названий, вопроса нет', async () => {
    const file = await put();
    await turn('удали вот эти', async () => {
      const out = await del(file, items(...INVENTED));
      expect(out).toMatchObject({ status: 'no_rows', delivered: false, choices: [] });
      expect(out.message).toContain('таких названий в файле нет');
      expect(out.message).toContain('не показывай их сотруднику');
      expect(out.message).toContain('«Выдуманная позиция 10»');
      expect(out.message).toContain('и ещё 3');
      expect(out.message).not.toContain('позиция 11»');
    });
    expect(await record()).toBeNull();
  });

  test('часть есть, часть нет: файл не уходит', async () => {
    const file = await put();
    const out = await turn('удали', () => del(file, items('Набор большой', 'Халва')));
    expect(out).toMatchObject({ status: 'no_rows', choices: [] });
    expect(sent).toHaveLength(0);
  });

  test('есть неоднозначные: только настоящие варианты, отсутствующие в тексте', async () => {
    const file = await put();
    const out = await turn('удали', () => del(file, items('мармелад', 'Халва')));
    expect(out.status).toBe('need_choice');
    expect(out.choices.map(({ count }) => count)).toEqual([12]);
    expect(out.message).toContain('Халва');
    expect((await record())?.asks).toEqual([items('мармелад')]);
    const yes = await turn('все', () => run({ path: file }));
    expect(yes.rows?.removedCount).toBe(12);
  });

  test('«оставь только» с отсутствующим названием не спрашивает и не удаляет', async () => {
    const file = await put();
    const out = await turn('оставь только', () =>
      del(file, { ...items('мармелад', 'Халва'), keep: true }));
    expect(out.status).toBe('no_rows');
    expect(await record()).toBeNull();
  });

  test('B2: no_rows не трогает открытый вопрос и ответ', async () => {
    const file = await asked();
    await turn('да', async () => {
      const before = await record();
      expect((await del(file, items(...INVENTED))).status).toBe('no_rows');
      expect(await record()).toEqual(before as Saved);
    });
  });

  test('«да» после вопроса, выдуманные названия, затем match - по условию вопроса', async () => {
    const file = await asked();
    const last = await turn('да', async () => {
      await del(file, items(...INVENTED));
      expect((await del(file, items('Зефир 200 150гр'))).status).toBe('no_rows');
      expect((await del(file, { text: 'зефир' })).status).toBe('no_rows');
      expect(sent).toHaveLength(0);
      return del(file, { match: 'all' });
    });
    exactly13(last);
  });

  test('B3: в том же ходе другой подбор не удаляет, шапка работает', async () => {
    const file = await put();
    await turn('удали вот эти', async () => {
      await del(file, items(...INVENTED));
      for (const condition of [items('Набор большой'), { text: 'зефир' }, { rows: [2] }]) {
        const out = await del(file, condition);
        expect(out).toMatchObject({ status: 'no_rows', delivered: false });
      }
      expect((await run({ path: file, header: { title: 'П' } })).status).toBe('sent');
    });
    expect(left()).toContain('Набор большой');
    const next = await turn('убери зефир', () => del(file, { text: 'зефир' }));
    expect(next.rows?.removedCount).toBe(3);
  });

  test('B4: вопрос о добавлении в отвеченном ходе удалению не мешает', async () => {
    const file = await asked();
    const last = await turn('все 13', async () => {
      const add = { after: 'Халва', values: [{ column: 'Наименование', value: 'Нуга' }] };
      expect((await run({ path: file, addRows: [add] })).status).toBe('need_choice');
      expect((await run({ path: file, addRows: [add] })).status).toBe('need_choice');
      return run({ path: file });
    });
    exactly13(last);
  });
});

describe('вопрос о месте новой позиции', () => {
  const sectioned = () => book({
    rows: [
      ['Раздел', 'Наименование', 'Цена'],
      ['ДЖЕМЫ', 'Джем сливовый', 1], [null, 'Джем грушевый', 2],
      ['СИРОПЫ', 'Сироп кленовый', 3], [null, 'Сироп мятный', 4],
    ],
    merges: ['A2:A3', 'A4:A5'],
  });
  const nuga = { values: [{ column: 'Наименование', value: 'Нуга' }] };

  test.each([
    ['без addRows', {}],
    ['с другой позицией', { addRows: [{ values: [{ column: 'Наименование', value: 'Ирис' }] }] }],
  ])('%s: добавлена спрошенная в названный раздел', async (_name, value) => {
    const file = await put(sectioned(), 'Разделы.xlsx');
    await turn('добавь позицию Нуга', () => run({ path: file, addRows: [nuga] }));
    const out = await turn('в сиропы', () => run({ path: file, ...value }));
    expect(out.rows).toMatchObject({ addedCount: 1, added: [{ row: 6, name: 'Нуга' }] });
  });
});

describe('C: справка следующей реплики', () => {
  const block = async (): Promise<string> => {
    const blocks = await projectStateBlock(EMPLOYEE_THREAD, PRICES_AGENT_ID);
    const list = blocks === null ? [] : Array.isArray(blocks) ? blocks : [blocks];
    return list.map(({ text }) => text).join('\n');
  };
  const wrapped = () => {
    const [tool] = withPriceRecap(
      { id: PRICES_AGENT_ID, prompt: '', model: 'm', tools: [updatePriceSheet], validators: [] } as
        never, deps.state, deps.clock).tools;
    return tool as unknown as typeof updatePriceSheet;
  };

  async function replied(text: string, path?: string): Promise<string> {
    const file = path ?? (await put());
    await turn('удали 1 кг', () => wrapped().execute(
      updatePriceSheet.inputSchema.parse({ path: file, deleteRows: [WEIGHT] }), deps, context()));
    turnNumber += 1;
    deps.clock.advance(HUMAN_MS);
    await hear(text);
    return block();
  }

  test('answer: вариант, число и форма вызова без названий', async () => {
    const out = await replied('все 13 позиций');
    expect(out).toContain('выбран вариант «все» (строк: 13)');
    expect(out).toContain('deleteRows:[{"match":"all"}]');
    expect(out).toContain('названия не перечисляй');
    expect(out).not.toMatch(/Мармелад|Набор|\.xlsx|Прайс/u);
    expect(out.length).toBeLessThanOrEqual(PRICE_RECAP_MAX_CHARS);
    expect(PRICE_RECAP_MAX_CHARS).toBe(1000);
  });

  test('unclear: варианты с числом и match', async () => {
    const out = await replied('да');
    expect(out).toContain('по названию - 12 (match "название")');
    expect(out).toContain('по столбцу - 1 (match "вес")');
    expect(out).toContain('все - 13 (match "all")');
    expect(out).toContain('deleteRows:[{"match":"..."}]');
  });

  test.each(['да', 'все 13'])('«%s»: длинный заголовок столбца, блок не длиннее предела',
    async (text) => {
      const title = `Вес, кг (${'по данным технолога и склада '.repeat(20)})`;
      const rows: Value[][] = [['Наименование', title, 'Цена']];
      for (let i = 0; i < 12; i += 1) rows.push([`Мармелад ${i + 100} 1 кг`, '3 кг', 10 + i]);
      rows.push(['Набор большой', '1 кг', 50], ['Зефир', '2 кг', 60]);
      const out = await replied(text, await put(book({ rows })));
      expect(out).toContain('названия не перечисляй');
      expect(out.length).toBeLessThanOrEqual(PRICE_RECAP_MAX_CHARS);
    });

  test('«да», вариант по столбцу из справки выполняется', async () => {
    const file = await asked();
    const out = await turn('да', () => del(file, { match: 'вес' }));
    expect(out.rows?.removedCount).toBe(1);
  });

  test.each(['нет', 'добавь позицию Нуга', 'все 13?'])('«%s»: ничего нового', async (text) => {
    expect(await replied(text)).not.toContain('deleteRows');
  });

  test('ответ без вызова и «повтори» на следующем ходу: строка остаётся', async () => {
    await replied('все 13');
    turnNumber += 1;
    deps.clock.advance(HUMAN_MS);
    await hear('повтори');
    expect(await block()).toContain('выбран вариант «все»');
  });
});

describe('D1: готовый вопрос сотруднику', () => {
  test('варианты с числом и до трёх примеров, без служебных слов', async () => {
    const file = await put();
    await turn('удали 1 кг', async () => {
      for (const out of [await del(file, WEIGHT), await del(file, { match: 'all', ...WEIGHT })]) {
        const question = out.question ?? '';
        expect(question).toContain('по названию - строк: 12, например: Мармелад 100 1 кг');
        expect(question).toContain('все подходящие - строк: 13');
        expect(question).not.toContain('Мармелад 103');
        expect(question).not.toMatch(/choices|match|need_choice|deleteRows|status/u);
        expect(out.message).toContain('question');
        expect(out.message).toContain('закончи ход');
      }
    });
  });
});
