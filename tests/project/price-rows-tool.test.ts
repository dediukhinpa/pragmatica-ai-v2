import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { removeTempDirs } from '@business-ai/testing';
import { PriceWorkbook } from '../../src/price-sheet/workbook';
import {
  MAX_NAMES, likenessOf, planRows, weightsOf, type Likeness,
} from '../../src/price-sheet/select-rows';
import { PRICE_SHEET_PROMPT, updatePriceSheet } from '../../src/price-sheet-tool';
import {
  configureTurnFileBuffer,
  createTurnFileStore,
  flushTurnFiles,
  resetTurnFileBufferForTests,
  runInTurnFileStore,
  turnFileChat,
} from '../../src/turn-file-buffer';
import {
  EMPLOYEE_THREAD,
  buildFullPricesDeps,
  employeeContext,
  type FullPricesDeps,
} from '../agents/prices-support';
import { FIRST, NAMES, TOTAL, book, numbered, sweets, type Value } from './price-rows-fixture';

afterAll(removeTempDirs);

/** Случайных таблиц в переборе; длинный прогон - PRICE_FUZZ_CASES. */
const FUZZ_CASES = 400;
const FUZZ_TIMEOUT_MS = 600_000;

/** Жалоба 23.12: удаление и добавление строк прямо в прайсе сотрудника. */

const ctx = employeeContext('u-rows', EMPLOYEE_THREAD);
let deps: FullPricesDeps;
let sent: Array<{ name: string; bytes: Uint8Array }>;

beforeEach(async () => {
  resetTurnFileBufferForTests();
  deps = await buildFullPricesDeps();
  sent = [];
  deps.chat.sendFile = async (_thread, file) => {
    if (!('content' in file) || file.content === undefined) throw new Error('нет содержимого');
    sent.push({ name: file.name, bytes: file.content as Uint8Array });
  };
});

const run = (value: object) =>
  updatePriceSheet.execute(updatePriceSheet.inputSchema.parse(value), deps, ctx);

const put = async (bytes: Uint8Array<ArrayBuffer> = sweets(), name = 'Сладости.xlsx') =>
  (await deps.intake.put(EMPLOYEE_THREAD, name, bytes)).path;

async function update(value: object, bytes?: Uint8Array<ArrayBuffer>) {
  return run({ path: await put(bytes), ...value });
}

/** Значения столбца отправленного файла по номерам строк. */
function column(col: number): Map<number, unknown> {
  const sheet = new PriceWorkbook(sent.at(-1)?.bytes ?? new Uint8Array());
  return new Map(
    sheet.cells('Лист1').filter((c) => c.col === col && c.value !== null)
      .map((c) => [c.row, c.value]),
  );
}
const names = (): unknown[] => [...column(2).values()];
const del = (...deleteRows: object[]) => ({ deleteRows });

describe('вес', () => {
  test('разбор веса', () => {
    for (const same of ['1кг', '1 кг.', '1,0 кг', '1000гр', '1000 г', '1 000 г']) {
      expect(weightsOf(same)).toEqual(weightsOf('1 кг'));
    }
    expect(weightsOf('0,5кг')).not.toEqual(weightsOf('5кг'));
    expect(weightsOf('11кг')).not.toEqual(weightsOf('1кг'));
    expect(weightsOf('20шт*50гр')).not.toEqual(weightsOf('1кг'));
  });

  test('название и столбец веса расходятся: один вопрос, файл не уходит', async () => {
    const out = await update(del({ weight: '1 кг' }));
    expect(out).toMatchObject({ status: 'need_choice', delivered: false });
    expect(out.choices.map(({ match, count }) => [match, count])).toEqual([
      ['название', 4], ['Вес', 1], ['all', 5],
    ]);
    expect(out.choices[1]?.names).toEqual([NAMES[4] ?? '']);
    expect(sent).toHaveLength(0);
  });

  test('match=all с expected: удалены все пять, остальное на месте', async () => {
    const out = await update(del({ weight: '1кг', match: 'all', expected: 5 }));
    expect(out).toMatchObject({ status: 'sent', fileName: 'Сладости.xlsx' });
    expect(out.rows).toMatchObject({ removedCount: 5, addedCount: 0, left: 5 });
    expect(out.rows?.removed.map(({ row }) => row)).toEqual([4, 5, 6, 7, 8]);
    expect(names()).toEqual(NAMES.slice(5));
    expect(out.message).toContain('удалено позиций 5');
  });

  test('только по названию и только по столбцу', async () => {
    const named = await update(del({ weight: '1 кг', match: 'название' }));
    expect(named.rows?.removedCount).toBe(4);
    const boxed = await update(del({ weight: '1 кг', match: 'Вес' }));
    expect(boxed.rows?.removed.map(({ name }) => name)).toEqual([NAMES[4] ?? '']);
  });

  test('число не совпало с названным: вопрос, файл не уходит', async () => {
    const out = await update(del({ weight: '1 кг', match: 'all', expected: 13 }));
    expect(out).toMatchObject({ status: 'need_choice' });
    expect(out.message).toContain('13');
    expect(sent).toHaveLength(0);
  });
});

describe('названия, слова и номера строк', () => {
  test('items: точное название и артикул числом или строкой', async () => {
    const out = await update(del({ items: ['зайка 150гр', '4600000000073'] }));
    expect(out.rows?.removed.map(({ name }) => name)).toEqual([NAMES[5], NAMES[6]] as string[]);
  });

  test('items: две строки или ни одной - вопрос, ничего не удалено', async () => {
    const out = await update(del({ items: ['вишневый', 'Халва'] }));
    expect(out.status).toBe('need_choice');
    // Названия, которых нет в файле, вариантом не становятся (бой 28.12)
    expect(out.choices.map(({ label, count }) => [label, count])).toEqual([['вишневый', 2]]);
    expect(out.message).toContain('таких названий в файле нет: «Халва»');
    expect(sent).toHaveLength(0);
    const all = await update(del({ items: ['вишневый'], match: 'all' }));
    expect(all.rows?.removedCount).toBe(2);
  });

  test('text: вложенные наборы без вопроса, разные - с вопросом', async () => {
    const jam = await update(del({ text: 'джемы' }));
    expect(jam.rows?.removedCount).toBe(2);
    const mixed = book({
      rows: [
        ['Раздел', 'Наименование', 'Цена'],
        ['ПОДАРКИ', 'Ирис', 1],
        [null, 'Подарочный куб', 2],
        ['ПРОЧЕЕ', 'Коробка подарки', 3],
        [null, 'Нуга', 4],
      ],
      merges: ['A2:A3', 'A4:A5'],
    });
    const out = await update(del({ text: 'подарки' }), mixed);
    expect(out.status).toBe('need_choice');
    expect(out.choices.map(({ match, count }) => [match, count])).toEqual([
      ['раздел', 2], ['название', 1], ['all', 3],
    ]);
  });

  test('шапка, итог и все позиции не удаляются', async () => {
    for (const rows of [[2], [TOTAL], Array.from({ length: 10 }, (_, i) => FIRST + i)]) {
      const out = await update(del({ rows }));
      expect(out).toMatchObject({ status: 'refused', delivered: false });
    }
    expect(sent).toHaveLength(0);
  });

  test('номера Excel и номера «№» расходятся: выбирает сотрудник', async () => {
    const asked = await update(del({ rows: [3] }), numbered());
    expect(asked.choices.map(({ match, names: n }) => [match, n])).toEqual([
      ['excel', ['Товар б']], ['list', ['Товар в']],
    ]);
    const out = await update(del({ rows: [3], match: 'list' }), numbered());
    expect(out.rows?.removed).toEqual([{ row: 4, name: 'Товар в' }]);
    expect(out.rows?.notes.join()).toContain('№');
  });

  test('keep: остаётся только названное', async () => {
    const out = await update(del({ text: 'джем', keep: true }));
    expect(out.rows).toMatchObject({ removedCount: 8, left: 2 });
    expect(names()).toEqual([NAMES[6], NAMES[7]] as string[]);
  });

  test('две таблицы рядом: отказ', async () => {
    const twin = book({
      rows: [
        ['Наименование', 'Цена', null, 'Наименование', 'Цена'],
        ['Ирис', 1, null, 'Нуга', 2],
        ['Халва', 3, null, 'Грильяж', 4],
      ],
    });
    expect((await update(del({ items: ['Ирис'] }), twin)).status).toBe('refused');
  });

  test('два условия сразу и пустое условие отклоняются', async () => {
    await expect(update(del({ text: 'джем', weight: '1 кг' }))).rejects.toThrow('ровно одно');
    await expect(update(del({}))).rejects.toThrow('ровно одно');
  });
});

const NEW_ROW = [
  { column: 'Название', value: 'Джем сливовый 200гр' },
  { column: 'Вес', value: '200гр' },
  { column: 'Цена за кг', value: '175' },
];

describe('добавление строк', () => {
  test('в конец раздела: число числом, формула соседа, пустой столбец назван', async () => {
    const out = await update({ addRows: [{ section: 'Джемы', values: NEW_ROW }] });
    expect(out.rows).toMatchObject({
      addedCount: 1, left: 11, added: [{ row: 12, name: 'Джем сливовый 200гр' }],
    });
    expect(out.rows?.emptyColumns.join()).toContain('Штрих код');
    expect(out.rows?.notes.join()).toContain('фото');
    expect(column(2).get(12)).toBe('Джем сливовый 200гр');
    expect(column(4).get(12)).toBe(175);
    const sheet = new PriceWorkbook(sent[0]?.bytes ?? new Uint8Array());
    expect(sheet.formulaOf('Лист1', 12, 5)).toContain('D12*1.71');
  });

  test('место не названо: при разделах - вопрос, без разделов - перед итогом', async () => {
    const asked = await update({ addRows: [{ values: NEW_ROW }] });
    expect(asked.status).toBe('need_choice');
    expect(asked.choices.map(({ label }) => label)).toEqual(
      ['Коробка', 'НАБОРЫ', 'ДЖЕМЫ', 'СИРОПЫ', 'в конец таблицы'],
    );
    const out = await update(
      { addRows: [{ values: [{ column: 'Наименование', value: 'Товар ж' }] }] }, numbered(),
    );
    expect(out.rows?.added).toEqual([{ row: 8, name: 'Товар ж' }]);
    expect(column(2).get(8)).toBe('Товар ж');
  });

  test('раздел из одной строки и «перед» первой: новая строка в разделе', async () => {
    const honey = book({
      rows: [
        ['Раздел', 'Наименование', 'Цена'], ['ДЖЕМ', 'Джем вишня', 1], [null, 'Джем слива', 2],
        ['МЕД', 'Липовый', 3],
      ],
      merges: ['A2:A3'],
    });
    const ROW = [{ column: 'Наименование', value: 'Новинка' }];
    await update({ addRows: [{ section: 'МЕД', values: ROW }] }, honey);
    let out = new PriceWorkbook(sent.at(-1)?.bytes ?? new Uint8Array());
    expect(out.merged('Лист1')).toContainEqual({ top: 4, left: 1, bottom: 5, right: 1 });
    await update({ addRows: [{ before: 'Джем вишня', values: ROW }] }, honey);
    out = new PriceWorkbook(sent.at(-1)?.bytes ?? new Uint8Array());
    expect(out.merged('Лист1')).toContainEqual({ top: 2, left: 1, bottom: 4, right: 1 });
    expect(out.cells('Лист1').find((c) => c.row === 2 && c.col === 1)?.value).toBe('ДЖЕМ');
  });

  test('after по названию; незнакомый столбец - need_column', async () => {
    const out = await update({ addRows: [{ after: 'Зайка', values: NEW_ROW }] });
    expect(out.rows?.added[0]?.row).toBe(10);
    const unknown = await update({
      addRows: [{ after: 'Зайка', values: [{ column: 'Остаток', value: 1 }] }],
    });
    expect(unknown).toMatchObject({ status: 'need_column', delivered: false });
  });
});

describe('порядок правок и повторы', () => {
  test('столбец, посчитанный тем же вызовом, пустым в новой строке не называется', async () => {
    const out = await update({
      addRows: [{ section: 'ДЖЕМЫ', values: NEW_ROW }],
      fills: [{ source: 'Цена за кг', target: 'F', steps: ['*2'] }],
    });
    expect(out.rows?.emptyColumns).toEqual([]);
    expect(out.message).not.toContain('пустые столбцы');
  });

  test('удаление, добавление, расчёт и шапка одним вызовом; новая строка считается', async () => {
    const out = await update({
      deleteRows: [{ text: 'сироп' }],
      addRows: [{ section: 'ДЖЕМЫ', values: NEW_ROW }],
      fills: [{ source: 'Цена за кг', target: 'Новая цена', steps: ['*2'] }],
      header: { title: 'ПРАЙС' },
    });
    expect(out.status).toBe('sent');
    const added = out.rows?.added[0]?.row ?? 0;
    const shift = out.headerRows;
    expect(column(2).get(added + shift)).toBe('Джем сливовый 200гр');
    expect([...column(7).values()]).toContain(350);
  });

  /** Ход с буфером: файл уходит один раз в конце. */
  async function turn(work: () => Promise<void>): Promise<void> {
    const chat = turnFileChat(deps.chat);
    deps.chat = chat as FullPricesDeps['chat'];
    configureTurnFileBuffer({ enabled: true });
    const store = createTurnFileStore();
    await runInTurnFileStore(store, work);
    await flushTurnFiles(store, 'ok');
  }

  test('повтор того же вызова в ходе не удаляет второй раз, и с path="last" тоже', async () => {
    const path = await put();
    await turn(async () => {
      await run({ path, ...del({ rows: [4] }) });
      await run({ path, ...del({ rows: [4] }), header: { title: 'ПРАЙС' } });
      await run({ path: 'last', ...del({ rows: [4] }) });
    });
    expect(sent).toHaveLength(1);
    expect(names()).toEqual(NAMES.slice(1));
  });

  test('следующим ходом path="last" правит отправленный; повтор удаления - нет', async () => {
    const path = await put();
    await turn(async () => {
      await run({ path, ...del({ weight: '1 кг', match: 'all' }) });
    });
    await turn(async () => {
      const again = await run({ path: 'last', ...del({ weight: '1 кг', match: 'all' }) });
      expect(again).toMatchObject({ status: 'no_rows', delivered: false });
      const gone = await run({ path: 'last', ...del({ items: [NAMES[0]] }) });
      expect(gone).toMatchObject({ status: 'no_rows', delivered: false, choices: [] });
      const head = await run({ path: 'last', header: { title: 'ПРАЙС' } });
      expect(head.status).toBe('sent');
    });
    expect(sent).toHaveLength(2);
    expect(names()).toEqual(NAMES.slice(5));
  });
});

describe('слова по основе', () => {
  const list = (...names: string[]) => book({
    rows: [['Наименование', 'Цена'], ...names.map((name, i) => [name, i + 1])],
  });
  const asked = async (request: object, bytes: Uint8Array<ArrayBuffer>) =>
    (await update(del(request), bytes)).choices.map(({ match, count }) => [match, count]);

  test('окончания - то же слово, начало слова - производное', () => {
    for (const word of ['чай', 'чая', 'чаем', 'чаи']) {
      expect(likenessOf(word, 'чай')).toBe('exact');
    }
    expect(likenessOf('Чайник', 'чай')).toBe('derived');
    expect(likenessOf('с апельсином', 'апельсин')).toBe('exact');
    expect(likenessOf('апельсины', 'апельсином')).toBe('exact');
    expect(likenessOf('апельсиновый', 'апельсином')).toBe('derived');
    expect(likenessOf('сольвент', 'соль')).toBe('derived');
    expect(likenessOf('Клей ABC-12', 'ABC-1')).toBe('none');
    expect(likenessOf('Клей ABC-1, синий', 'abc-1')).toBe('exact');
    expect(likenessOf('Wolfram', 'wolf')).toBe('none');
  });

  test('чай и чайники: вопрос точно / all', async () => {
    const goods = list('Чай черный', 'Набор для чая', 'Чайник', 'Кофе');
    expect(await asked({ text: 'чай' }, goods)).toEqual([['точно', 2], ['all', 3]]);
    expect(sent).toHaveLength(0);
    const exact = await update(del({ text: 'чай', match: 'точно' }), goods);
    expect(exact.rows?.removedCount).toBe(2);
    expect(exact.rows?.notes.join()).toContain('производных 1');
  });

  test('только производные: вопрос, а не удаление', async () => {
    expect(await asked({ text: 'чай' }, list('Чайник', 'Кофе'))).toEqual([['all', 1]]);
    expect(await asked({ items: ['чай'] }, list('Чайник', 'Кофе'))).toEqual([['all', 1]]);
    expect(sent).toHaveLength(0);
  });

  test('апельсин: «с апельсином» и «апельсиновый» - вопрос', async () => {
    const goods = list('Зефир с апельсином', 'Апельсиновый джем', 'Ирис');
    expect(await asked({ text: 'апельсин' }, goods)).toEqual([['точно', 1], ['all', 2]]);
  });

  test('items: точное название главнее производного', async () => {
    const out = await update(del({ items: ['чай'] }), list('Чай черный', 'Чайник', 'Кофе'));
    expect(out.rows?.removed.map(({ name }) => name)).toEqual(['Чай черный']);
  });

  test('зефир в названиях и разделе ЗЕФИР: без вопроса', async () => {
    const goods = book({
      rows: [
        ['Раздел', 'Наименование', 'Цена'],
        ['ЗЕФИР', 'Зефир ванильный', 1],
        [null, 'Зефир манго', 2],
        ['ПРОЧЕЕ', 'Ирис', 3],
      ],
      merges: ['A2:A3'],
    });
    const out = await update(del({ text: 'зефир' }), goods);
    expect(out.rows).toMatchObject({ removedCount: 2, notes: [] });
  });

  test('раздел добавления: производное слово - вопрос', async () => {
    const out = await update({ addRows: [{ section: 'сиропный', values: NEW_ROW }] });
    expect(out.status).toBe('need_choice');
    const near = await update({ addRows: [{ section: 'набор', values: NEW_ROW }] });
    expect(near.status).toBe('sent');
  });
});

describe('ревью 1: чего нельзя удалить молча', () => {
  const head = ['Наименование', 'Вес', 'Цена'];
  const lonely = book({
    rows: [
      head, ['Пастила', '1кг', 1], ['Шоколад новинка'], ['Зефир', '2кг', 2], ['Халва', '2кг', 3],
      ['Нуга', '2кг', 4], ['Цены действуют до конца месяца'],
    ],
  });

  test('Б1: строка с одним названием - позиция, а не заголовок раздела', async () => {
    const byWord = await update(del({ text: 'новинка', match: 'строка' }), lonely);
    expect(byWord.rows?.removed.map(({ name }) => name)).toEqual(['Шоколад новинка']);
    const byName = await update(del({ items: ['Шоколад новинка'], match: 'строка' }), lonely);
    expect(byName.rows?.removedCount).toBe(1);
  });

  test('Б1: новая строка без места встаёт после позиции с данными, а не после сноски', async () => {
    const out = await update(
      { addRows: [{ section: 'в конец таблицы', values: [
        { column: 'Наименование', value: 'Ирис' }] }] }, lonely,
    );
    expect(out.rows?.added[0]?.row).toBe(7);
  });

  test('Б1: объединённая на столбцы или в другом столбце - заголовок раздела', async () => {
    const titled = book({
      rows: [head, ['Ирис', '2кг', 1], ['СЛАДКОЕ'], ['Зефир', '2кг', 2], ['Нуга', '2кг', 4]],
      merges: ['A3:C3'],
    });
    const out = await update(del({ text: 'сладкое', match: 'all' }), titled);
    expect(out.rows?.removedCount).toBe(2);
  });

  test('Б2: «чай» и «Мед» без вопроса чужое не удаляют', async () => {
    const goods = book({
      rows: [head, ['Чай черный'], ['Чайник заварочный'], ['Чайная пара'], ['Медовик торт']],
    });
    expect((await update(del({ text: 'чай' }), goods)).status).toBe('need_choice');
    expect((await update(del({ items: ['Мед'] }), goods)).status).toBe('need_choice');
    expect(sent).toHaveLength(0);
  });

  const coded = (title: string) => book({
    rows: [
      ['Наименование', title, 'Цена'], ['Набор большой', 7001, 1500], ['Набор малый', 1500, 9],
      ['Ирис', 7003, 8],
    ],
  });

  test('Б3: артикул ищется только в столбце артикулов', async () => {
    const out = await update(del({ items: ['1500'] }), coded('Артикул'));
    expect(out.rows?.removed.map(({ name }) => name)).toEqual(['Набор малый']);
  });

  test('Б3: совпало лишь в другом столбце - вопрос с его названием, цена не в счёт', async () => {
    const other = await update(del({ items: ['1500'] }), coded('Полка'));
    expect(other).toMatchObject({ status: 'need_choice', delivered: false });
    expect(other.choices[0]?.label).toContain('Полка');
    const price = await update(del({ items: ['1500'] }), coded('Срок хранения'));
    expect(price).toMatchObject({ status: 'no_rows', choices: [] });
  });

  const weighted = (title: string) => book({
    rows: [
      ['Наименование', title, 'Цена'], ['Сахар 1 кг', 1, 10], ['Соль', 1, 20], ['Мука', 2, 30],
    ],
  });

  test('В1: единица словом в подписи понимается', async () => {
    for (const title of ['Вес, килограмм', 'Вес (килограммы)']) {
      expect((await update(del({ weight: '1 кг' }), weighted(title))).rows?.removedCount).toBe(2);
    }
    const grams = await update(del({ weight: '1 г' }), weighted('Вес (грамм)'));
    expect(grams.rows?.removedCount).toBe(2);
  });

  test('В1: единицы нет нигде - вопрос, а не «нет строк» и не часть', async () => {
    const out = await update(del({ weight: '1 кг' }), weighted('Вес'));
    expect(out.choices.map(({ match, count }) => [match, count])).toEqual([
      ['название', 1], ['без единицы', 2], ['all', 2],
    ]);
    expect(out.choices[1]?.label).toContain('стоит 1 без единицы');
    const all = await update(del({ weight: '1 кг', match: 'без единицы' }), weighted('Вес'));
    expect(all.rows?.removedCount).toBe(2);
  });

  test('замороженная формула и убранное правило названы каждое своими словами', async () => {
    const ruled = book({
      rows: [head, ['Ирис', '1кг', 1], ['Нуга', '1кг', { f: 'C2' }], ['Халва', '1кг', 3]],
      rules: '<conditionalFormatting sqref="A3:B4"><cfRule type="expression" priority="1">' +
        '<formula>Ставка</formula></cfRule></conditionalFormatting>',
      names: '<definedName name="Ставка">Лист1!$C$2</definedName>',
    });
    const notes = (await update(del({ items: ['Ирис'] }), ruled)).rows?.notes.join(' | ') ?? '';
    expect(notes).toContain('заменены прежним значением или убраны: «Лист1»!C2');
    expect(notes).toContain('убраны правила оформления или проверки в диапазонах «Лист1»!A2:B3');
  });

  const goods3: Value[][] = [head, ['Ирис', '1кг', 1], ['Нуга', '1кг', 2], ['Халва', '1кг', 3]];
  const rule = (sqref: string, formula: string): string =>
    `<conditionalFormatting sqref="${sqref}"><cfRule type="expression" priority="1">` +
    `<formula>${formula}</formula></cfRule></conditionalFormatting>`;
  const notesAfter = async (rules: string): Promise<string> => {
    const out = await update(del({ items: ['Ирис'] }), book({ rows: goods3, rules }));
    return out.rows?.notes.join(' | ') ?? '';
  };

  test('правило, убранное из-за ссылки на удалённую строку, названо', async () => {
    const notes = await notesAfter(rule('A3:B4', '$C$2&gt;$C$2'));
    expect(notes).toContain('убраны правила оформления или проверки в диапазонах «Лист1»!A2:B3');
    expect(notes.split('A2:B3')).toHaveLength(2);
  });

  test('правило, ушедшее вместе со своими строками или уцелевшее, не упоминается', async () => {
    expect(await notesAfter(rule('A2:C2', '$C$2&gt;0'))).not.toContain('правила');
    expect(await notesAfter(rule('A2:B4', 'A2&gt;0'))).not.toContain('правила');
  });

  test('предлоги и союз в словах запроса необязательны, «без» и «для» значимы', async () => {
    const goods = book({
      rows: [head, ['Зефир МАНГО', '1кг', 1], ['Сбитень без сахара', '1кг', 2], ['Ирис', '1кг', 3]],
    });
    expect((await update(del({ text: 'зефир со вкусом' }), goods)).status).toBe('no_rows');
    expect((await update(del({ items: ['зефир с манго'] }), goods)).status).toBe('need_choice');
    for (const words of ['сбитень для сахара', 'ирис без', 'с и в', 'из']) {
      expect((await update(del({ items: [words] }), goods)).status).not.toBe('sent');
    }
    const two = book({
      rows: [head, ['Зефир МАНГО', '1кг', 1], ['Зефир МАНГО крем', '1кг', 2], ['Ирис', '1кг', 3]],
    });
    for (const request of [{ text: 'зефир с манго' }, { items: ['манго с зефиром'] }]) {
      expect((await update(del(request), two)).status).toBe('need_choice');
    }
    const all = await update(del({ text: 'зефир с манго', match: 'all' }), two);
    expect(all.rows?.removedCount).toBe(2);
    const exact = await update(del({ items: ['зефир манго'] }), two);
    expect(exact.rows?.removedCount).toBe(1);
  });

  test('М1: «Итоговый набор» - товар', async () => {
    const goods = book({ rows: [head, ['Итоговый набор', '1кг', 5], ['Ирис', '1кг', 1]] });
    const out = await update(del({ items: ['Итоговый набор'] }), goods);
    expect(out.rows?.removedCount).toBe(1);
  });

  test('М2: номеров из «№» нет - вопрос, а не часть', async () => {
    const out = await update(del({ rows: [2, 200], match: 'list' }), numbered());
    expect(out).toMatchObject({ status: 'need_choice', delivered: false });
    expect(out.message).toContain('200');
  });

  /** Ход с буфером: последний файл треда запоминается отправкой. */
  async function chatTurn(work: () => Promise<void>): Promise<void> {
    if (!wrapped.has(deps)) {
      deps.chat = turnFileChat(deps.chat) as FullPricesDeps['chat'];
      wrapped.add(deps);
    }
    configureTurnFileBuffer({ enabled: true });
    const store = createTurnFileStore();
    await runInTurnFileStore(store, work);
    await flushTurnFiles(store, 'ok');
  }
  const wrapped = new WeakSet<FullPricesDeps>();

  test('В2: те же номера по отправленному файлу - вопрос, «again» подтверждает', async () => {
    const path = await put(numbered());
    await chatTurn(async () => {
      await run({ path, ...del({ rows: [3], match: 'excel' }) });
    });
    await chatTurn(async () => {
      const again = await run({ path: 'last', ...del({ rows: [3], match: 'excel' }) });
      expect(again).toMatchObject({ status: 'need_choice', delivered: false });
      expect(again.message).toContain('уже удалены');
      expect(again.choices[0]).toMatchObject({ match: 'again', names: ['Товар в'] });
    });
    await chatTurn(async () => {
      const out = await run({ path: 'last', ...del({ rows: [3], match: 'again' }) });
      expect(out.rows?.removed).toEqual([{ row: 3, name: 'Товар в' }]);
    });
    expect(sent).toHaveLength(2);
  });

  test('В3: после собранного файла вопрос не говорит «строки не менялись»', async () => {
    const path = await put();
    await chatTurn(async () => {
      await run({ path, ...del({ text: 'сироп' }) });
      for (const request of [del({ items: ['вишневый'] }), del({ text: 'халва' })]) {
        const out = await run({ path, ...request });
        expect(out.delivered).toBe(false);
        expect(out.message).not.toContain('не менялись');
        expect(out.message).not.toContain('Файл не отправлен');
        expect(out.message).toContain('удалено позиций 2');
        expect(out.message).toContain('Новая просьба не выполнена');
      }
    });
    expect(sent).toHaveLength(1);
  });
});

describe('ревью 2: неясные строки, «без», разделы', () => {
  const head = ['Наименование', 'Вес', 'Цена'];
  const syrups = book({
    rows: [
      head, ['Ирис', '1кг', 1], ['СИРОПЫ'], ['Клюква', '1кг', 2], ['Вишня', '1кг', 3],
      ['ДЖЕМЫ'], ['Слива', '1кг', 4],
    ],
  });

  test('Н2: строка с одним текстом - вопрос «строка» или «раздел», позицией не считается',
    async () => {
      for (const request of [{ text: 'сиропы' }, { items: ['Сиропы'] }]) {
        const out = await update(del(request), syrups);
        expect(out).toMatchObject({ status: 'need_choice', delivered: false });
        expect(out.choices.map(({ match, count }) => [match, count])).toEqual([
          ['строка', 1], ['раздел', 2],
        ]);
        expect(out.choices[1]?.names).toEqual(['СИРОПЫ', 'Клюква', 'Вишня']);
      }
      const one = await update(del({ text: 'сиропы', match: 'строка' }), syrups);
      expect(one.rows).toMatchObject({ removedCount: 1, left: 4 });
      const all = await update(del({ text: 'сиропы', match: 'раздел' }), syrups);
      expect(all.rows?.removed.map(({ name }) => name)).toEqual(['Клюква', 'Вишня']);
      expect(all.rows).toMatchObject({ removedCount: 2, left: 2 });
      const bytes = sent.at(-1)?.bytes ?? new Uint8Array();
      const names = new PriceWorkbook(bytes).cells('Лист1').map(({ value }) => value);
      expect(names).not.toContain('СИРОПЫ');
    });

  test('Н2: выделенный товар без цены соседей не уносит, вес в такой строке - вопрос', async () => {
    const goods = book({
      rows: [head, ['Ирис', '1кг', 1], ['Шоколад новинка 1кг'], ['Зефир', '2кг', 2]],
    });
    const word = await update(del({ text: 'новинка' }), goods);
    expect(word.choices.map(({ match }) => match)).toEqual(['строка', 'раздел']);
    const weight = await update(del({ weight: '1 кг' }), goods);
    expect(weight.rows).toMatchObject({ removedCount: 1, left: 1 });
    expect(weight.message).toContain('Шоколад новинка');
  });

  test('Н2: объединённая строка - раздел без вопроса, уходит вместе с подписью', async () => {
    const titled = book({
      rows: [head, ['Ирис', '2кг', 1], ['СЛАДКОЕ'], ['Зефир', '2кг', 2], ['ПРОЧЕЕ'], ['Нуга']],
      merges: ['A3:C3', 'A5:C5'],
    });
    for (const request of [{ text: 'сладкое' }, { items: ['Сладкое'] }]) {
      const out = await update(del(request), titled);
      expect(out.rows).toMatchObject({ removedCount: 1, left: 1 });
      const bytes = sent.at(-1)?.bytes ?? new Uint8Array();
      const values = new PriceWorkbook(bytes).cells('Лист1').map(({ value }) => value);
      expect(values).not.toContain('СЛАДКОЕ');
      expect(values).toContain('ПРОЧЕЕ');
    }
  });

  test('Н2: в неясную строку как в раздел добавляется без вопроса, даже в пустой', async () => {
    const goods = book({ rows: [head, ['Ирис', '1кг', 1], ['НОВИНКИ']] });
    const out = await update(
      { addRows: [{ section: 'Новинки', values: [{ column: 'Наименование', value: 'Нуга' }] }] },
      goods,
    );
    expect(out.rows?.added).toEqual([{ row: 4, name: 'Нуга' }]);
  });

  test('Н3: «с X» не подходит к «без X» и наоборот', async () => {
    const goods = book({
      rows: [
        head, ['Шоколад без орехов', '1кг', 1], ['Ирис с орехами', '1кг', 2],
        ['Нуга без сахара и глютена', '1кг', 3],
      ],
    });
    for (const request of [{ items: ['шоколад с орехами'] }, { text: 'шоколад с орехами' },
      { items: ['ирис без орехов'] }]) {
      expect((await update(del(request), goods)).status).not.toBe('sent');
    }
    const gluten = await update(del({ text: 'без глютена' }), goods);
    expect(gluten.rows?.removedCount).toBe(1);
    expect((await update(del({ text: 'орехи' }), goods)).status).toBe('need_choice');
  });

  test('Н4: раздела нет - вопрос, «в конец таблицы» добавляет, пустая правка не уходит',
    async () => {
      const values = [{ column: 'Наименование', value: 'Нуга' }];
      const flat = book({ rows: [head, ['Ирис', '1кг', 1], ['Зефир', '1кг', 2]] });
      const out = await update({ addRows: [{ section: 'Мёд', values }] }, flat);
      expect(out).toMatchObject({ status: 'need_choice', delivered: false });
      expect(out.choices.map(({ match }) => match)).toEqual(['в конец таблицы']);
      const end = await update({ addRows: [{ section: 'в конец таблицы', values }] }, flat);
      expect(end.rows?.added).toEqual([{ row: 4, name: 'Нуга' }]);
      const none = await update(del({ text: 'ирис', keep: true }),
        book({ rows: [head, ['Ирис', '1кг', 1]] }));
      expect(none).toMatchObject({ status: 'no_rows', delivered: false });
    });

  test.each<[string, string, Likeness]>([
    ['кола', 'Колье из карамели', 'derived'], ['кола', 'Кола вишневая', 'exact'],
    ['кола', 'вкус колы', 'exact'], ['сыр', 'Орех сырой', 'derived'],
    ['сыр', 'Масса сырая', 'derived'], ['сыр', 'Набор сыров', 'exact'],
    ['сырой', 'Сыр твердый', 'derived'], ['сырой', 'Орех сырой', 'exact'],
    ['чай', 'Чайник', 'derived'], ['чай', 'Набор с чаем', 'exact'],
    ['чай', 'Банка чая', 'exact'], ['мед', 'Медовик торт', 'derived'],
    ['мед', 'Орехи с мёдом', 'exact'], ['мед', 'Банка меда', 'exact'],
    ['орех', 'Паста ореховая', 'derived'], ['орех', 'Ирис с орехами', 'exact'],
    ['орехи', 'Фундук орех', 'exact'], ['ореховый', 'Паста ореховая', 'exact'],
    ['ореховый', 'Орех грецкий', 'none'], ['зефир', 'Зефирка детская', 'derived'],
    ['зефир', 'Коробка зефира', 'exact'], ['лук', 'Рахат лукум', 'derived'],
    ['лук', 'Соус с луком', 'exact'], ['рис', 'Пряник с рисунком', 'derived'],
    ['рис', 'Хлебцы из риса', 'exact'], ['сок', 'Мармелад соковый', 'derived'],
    ['сок', 'Набор соков', 'exact'], ['соль', 'Карамель с солью', 'exact'],
    ['соль', 'Карамель соленая', 'derived'], ['соль', 'Набор солей', 'exact'],
    ['малина', 'Зефир с малиной', 'exact'], ['малина', 'Зефир малиновый', 'derived'],
    ['малина', 'Пюре малины', 'exact'], ['малиновый', 'Зефир малиновый', 'exact'],
    ['малиновый', 'Джем из малины', 'none'], ['яблоко', 'Пастила из яблок', 'exact'],
    ['яблоки', 'Яблоко сушеное', 'exact'], ['яблоко', 'Пастила яблочная', 'none'],
    ['вишня', 'Джем с вишней', 'exact'], ['вишневый', 'Джем вишневого вкуса', 'exact'],
    ['клюква', 'Морс из клюквы', 'exact'], ['клюква', 'Морс клюквенный', 'derived'],
    ['гриб', 'Соус грибной', 'derived'], ['гриб', 'Суп с грибами', 'exact'],
  ])('Н6: «%s» в «%s» - %s', (wanted, name, likeness) => {
    expect(likenessOf(name, wanted)).toBe(likeness);
  });

  /** Ход с буфером: последний файл треда запоминается отправкой. */
  function chat() {
    deps.chat = turnFileChat(deps.chat) as FullPricesDeps['chat'];
    configureTurnFileBuffer({ enabled: true });
    type Result = Awaited<ReturnType<typeof run>>;
    return async (...inputs: object[]): Promise<Result> => {
      const store = createTurnFileStore();
      let out: Result | undefined;
      await runInTurnFileStore(store, async () => {
        for (const input of inputs) out = await run(input);
      });
      await flushTurnFiles(store, 'ok');
      return out as Result;
    };
  }
  const added = { addRows: [{ values: [{ column: 'Наименование', value: 'Товар ж' }] }] };
  const header = { header: { title: 'Прайс' } };

  test.each<[string, object]>([
    ['шапкой', header], ['добавлением', added], ['названием', del({ items: ['Товар д'] })],
    ['словом', del({ text: 'Товар д' })],
  ])('Г1: номера после правки с %s не забываются', async (_name, extra) => {
    for (const match of ['excel', 'list']) {
      for (const together of [true, false]) {
        const turn = chat();
        const path = await put(numbered(), `${match}-${together}.xlsx`);
        const rows = del({ rows: [3], match });
        const both = { ...rows, ...extra,
          deleteRows: [...rows.deleteRows, ...(extra as typeof rows).deleteRows ?? []] };
        if (together) await turn({ path, ...both });
        else {
          await turn({ path, ...rows });
          await turn({ path: 'last', ...extra });
        }
        const before = sent.length;
        const out = await turn({ path: 'last', ...(together ? both : rows) });
        expect(out).toMatchObject({ status: 'need_choice', delivered: false });
        expect(out.message).toContain('уже удалены');
        expect(sent).toHaveLength(before);
        if (!together) {
          // Шапка или добавление отдельным вызовом того же хода и те же номера следом
          const same = await turn({ path: 'last', ...header }, { path: 'last', ...rows });
          expect(same.message).toContain('уже удалены');
        }
      }
    }
  });

  test('Г1: повторы вызовов внутри хода своих же номеров не переспрашивают', async () => {
    const turn = chat();
    const path = await put(numbered());
    await turn({ path, ...header });
    const out = await turn(
      { path: 'last', ...del({ rows: [8], match: 'excel' }) },
      { path: 'last', ...del({ rows: [8], match: 'excel' }), ...added },
    );
    expect(out.status).toBe('sent');
  });

  test('В2: отброшенный предлог - вопрос и при одной строке', async () => {
    const goods = book({
      rows: [head, ['Мармелад в сахаре', '1кг', 1], ['Зефир с ванилью', '1кг', 2]],
    });
    for (const request of [{ text: 'с сахаром' }, { items: ['мармелад с сахаром'] }]) {
      const out = await update(del(request), goods);
      expect(out).toMatchObject({ status: 'need_choice', delivered: false });
      const all = await update(del({ ...request, match: 'all' }), goods);
      expect(all.rows?.removedCount).toBe(1);
    }
    for (const request of [{ text: 'с ванилью' }, { items: ['зефир с ванилью'] }]) {
      expect((await update(del(request), goods)).status).toBe('sent');
    }
  });

  test('В3: в пустой раздел-строку - сразу под ней, не в следующий раздел', async () => {
    const merged = book({
      rows: [
        ['Раздел', 'Наименование', 'Цена'], ['ДЖЕМЫ', 'Джем слива', 1], [null, 'Джем айва', 2],
        [null, 'НОВЫЙ РАЗДЕЛ'], ['СИРОПЫ', 'Клюква', 3], [null, 'Вишня', 4],
      ],
      merges: ['A2:A3', 'A5:A6'],
    });
    const out = await update(
      { addRows: [{ section: 'Новый раздел',
        values: [{ column: 'Наименование', value: 'Мёд' }] }] },
      merged,
    );
    expect(out.rows?.added).toEqual([{ row: 5, name: 'Мёд' }]);
    const after = new PriceWorkbook(sent.at(-1)?.bytes ?? new Uint8Array());
    expect(after.merged('Лист1')).toContainEqual({ top: 6, left: 1, bottom: 7, right: 1 });
  });

  test('В4: есть обычные позиции - строки с одним текстом остаются и названы', async () => {
    const goods = book({
      rows: [
        head, ['Мёд липовый', '1кг', 1], ['Мёд горный'], ['Ирис', '1кг', 2], ['Мёд луговой'],
        ['Мёд степной'], ['Мёд лесной'], ['Нуга', '1кг', 3],
      ],
    });
    for (const request of [{ text: 'мёд' }, { items: ['Мёд липовый'] }]) {
      const out = await update(del(request), goods);
      expect(out.rows?.removed.map(({ name }) => name)).toEqual(['Мёд липовый']);
    }
    const word = await update(del({ text: 'мёд' }), goods);
    expect(word.message).toContain('строк с одним названием оставлено: 4');
    expect(word.message).toContain('«Мёд горный», «Мёд луговой», «Мёд степной»');
    expect(word.message).not.toContain('Мёд лесной');
    const kept = await update(del({ text: 'мёд', keep: true }), goods);
    expect(kept.rows?.removedCount).toBe(2);
  });

  test('В4: «после W» при W на одном листе лист не спрашивает', async () => {
    const two = book(
      { rows: [head, ['Ирис', '1кг', 1]] }, { rows: [head, ['Нуга', '1кг', 2]] },
    );
    for (const place of [{ after: 'Нуга' }, { before: 'Нуга' }]) {
      const values = [{ column: 'Наименование', value: 'Халва' }];
      const out = await update({ addRows: [{ ...place, values }] }, two);
      expect(out.status).toBe('sent');
    }
  });

  const catalogue = () => book({
    rows: [
      head, ['Вафли', '1кг', 1], ['НАБОРЫ'], ['Ассорти праздничное', '1кг', 2],
      ['Коробка конфет', '1кг', 3], ['ПРОЧЕЕ'], ['Открытка к набору', '1кг', 4],
      ['Пакет', '1кг', 5],
    ],
  });
  const SET = ['Ассорти праздничное', 'Коробка конфет'];
  const CARD = 'Открытка к набору';
  const ALL = ['Вафли', ...SET, CARD, 'Пакет'];
  const CONDITIONS: Array<[string, object]> = [
    ['items', { items: ['НАБОРЫ'] }], ['text', { text: 'наборы' }],
    ['text «раздел»', { text: 'раздел наборы' }], ['keep', { text: 'наборы', keep: true }],
  ];

  test.each(CONDITIONS)('Г2 (%s): название раздела - вопрос, варианты делают названное',
    async (_name, condition) => {
      const asked = await update(del(condition), catalogue());
      expect(asked).toMatchObject({ status: 'need_choice', delivered: false });
      expect(asked.choices.map(({ match }) => match)).toEqual(
        ['строка', 'раздел', 'название', 'all'],
      );
      const named: Record<string, string[]> = {
        строка: ['НАБОРЫ'], раздел: SET, название: [CARD], all: [...SET, CARD],
      };
      const keep = 'keep' in condition;
      for (const [match, rows] of Object.entries(named)) {
        // «Оставить только строку заголовка» - позиций не останется
        if (keep && match === 'строка') continue;
        const out = await update(del({ ...condition, match }), catalogue());
        const gone = keep ? ALL.filter((name) => !rows.includes(name)) : rows;
        expect(out.status).toBe('sent');
        expect(out.rows?.removed.map(({ name }) => name)).toEqual(gone);
      }
    });

  test('Г2: явный раздел и совпадение вне его - вопрос, без совпадения - сразу', async () => {
    const merged = book({
      rows: [
        ['Раздел', 'Наименование', 'Цена'], ['НАБОРЫ', 'Ассорти', 1], [null, 'Коробка', 2],
        ['ПРОЧЕЕ', CARD, 3], [null, 'Пакет', 4],
      ],
      merges: ['A2:A3', 'A4:A5'],
    });
    for (const request of [{ items: ['набор'] }, { text: 'наборы' }]) {
      const out = await update(del(request), merged);
      expect(out.choices.map(({ match }) => match)).toEqual(['раздел', 'название', 'all']);
      const section = await update(del({ ...request, match: 'раздел' }), merged);
      expect(section.rows?.removed.map(({ name }) => name)).toEqual(['Ассорти', 'Коробка']);
    }
    const plain = await update(del({ items: ['прочее'] }), merged);
    expect(plain.rows?.removed.map(({ name }) => name)).toEqual([CARD, 'Пакет']);
  });

  test('Г2: длинная строка со словом - приписка и при keep', async () => {
    const goods = book({
      rows: [
        head, ['Ирис мятный', '1кг', 1], ['Новинка сезона мятный шоколад'], ['Нуга', '1кг', 2],
      ],
    });
    for (const keep of [false, true]) {
      const out = await update(del({ text: 'мятный', ...(keep ? { keep } : {}) }), goods);
      expect(out.status).toBe('sent');
      expect(out.message).toContain('строк с одним названием оставлено: 1');
    }
  });

  test('Г2: строка раздела сразу под шапкой - тоже раздел, а не часть шапки', async () => {
    const first = book({
      rows: [
        head, ['НАБОРЫ'], ['Ассорти', '1кг', 1], ['ПРОЧЕЕ'], ['Открытка к набору', '1кг', 2],
      ],
    });
    const out = await update(del({ text: 'наборы' }), first);
    expect(out.choices.map(({ match }) => match)).toEqual(
      ['строка', 'раздел', 'название', 'all'],
    );
    const section = await update(del({ text: 'наборы', match: 'раздел' }), first);
    expect(section.rows?.removed.map(({ name }) => name)).toEqual(['Ассорти']);
  });

  test('Г2: у пустого раздела предлагается только то, что есть', async () => {
    const goods = book({
      rows: [head, ['Открытка к набору', '1кг', 2], ['Пакет', '1кг', 5], ['НАБОРЫ']],
    });
    const out = await update(del({ text: 'наборы' }), goods);
    expect(out.choices.map(({ match }) => match)).toEqual(['строка', 'название', 'all']);
  });

  const sweetsTree = (merges: string[] = []) => book({
    rows: [
      head, ['КОНФЕТЫ'], ['МИШКИ'], ['Мишка белый', '1кг', 1], ['Мишка бурый', '1кг', 2],
      ['БЕЛКИ'], ['Белка', '1кг', 3],
    ],
    merges,
  });

  test.each<[string, string[]]>([['неясный', []], ['объединённый', ['A2:C2']]])(
    'Г3 (%s): заголовок без своих позиций сразу не выполняется', async (_name, merges) => {
      for (const keep of [false, true]) {
        const condition = { text: 'конфеты', ...(keep ? { keep } : {}) };
        const out = await update(del(condition), sweetsTree(merges));
        expect(out).toMatchObject({ status: 'need_choice', delivered: false });
        expect(out.choices.map(({ match }) => match)).toEqual(
          keep ? ['подразделы'] : ['строка', 'подразделы'],
        );
        expect(out.choices.at(-1)?.label).toContain('«МИШКИ», «БЕЛКИ»');
      }
      const all = await update(del({ text: 'конфеты', match: 'подразделы' }), sweetsTree(merges));
      expect(all).toMatchObject({ status: 'refused', delivered: false });
      const row = await update(del({ text: 'конфеты', match: 'строка' }), sweetsTree(merges));
      expect(row.status).toBe('sent');
      expect(sent).toHaveLength(1);
    });

  test('Г3: оставить одну строку заголовка нельзя: позиций не останется', async () => {
    const out = await update(del({ text: 'наборы', keep: true, match: 'строка' }), catalogue());
    expect(out).toMatchObject({ status: 'refused', delivered: false });
    expect(sent).toHaveLength(0);
  });

  test('Г4: «разделочная» - не «раздел», «групповой» - не «группа»', async () => {
    const boards = book({
      rows: [
        ['Раздел', 'Наименование', 'Цена'], ['Доска', 'Доска разделочная', 1],
        [null, 'Доска сырная', 2], ['Прочее', 'Нож', 3],
      ],
      merges: ['A2:A3'],
    });
    for (const request of [{ text: 'разделочная доска' }, { items: ['разделочная доска'] }]) {
      const out = await update(del(request), boards);
      expect(out.rows?.removed.map(({ name }) => name)).toEqual(['Доска разделочная']);
    }
    for (const request of [{ text: 'раздел доска' }, { text: 'доска из раздела' }]) {
      const out = await update(del(request), boards);
      expect(out.rows?.removedCount).toBe(2);
    }
    const two = book({
      rows: [
        ['Раздел', 'Наименование', 'Цена'], ['ПОДАРКИ ДЕТЯМ', 'Ирис', 1], [null, 'Куб', 2],
        ['ПРОЧЕЕ', 'Коробка детям', 3], [null, 'Нуга', 4],
      ],
      merges: ['A2:A3', 'A4:A5'],
    });
    const answers = [['групповой набор', 'need_choice'], ['по группе', 'sent']] as const;
    for (const [match, status] of answers) {
      expect((await update(del({ text: 'детям', match }), two)).status).toBe(status);
    }
  });

  test('раздел, названный лишь частью подписи, без вопроса не удаляется', async () => {
    const goods = book({
      rows: [
        ['Раздел', 'Наименование', 'Цена'], ['НАБОРЫ ДОСОК', 'Ирис', 1], [null, 'Куб', 2],
        ['ПРОЧЕЕ', 'Нож', 3],
      ],
      merges: ['A2:A3'],
    });
    const out = await update(del({ text: 'наборы' }), goods);
    expect(out).toMatchObject({ status: 'need_choice', delivered: false });
    const section = await update(del({ text: 'наборы', match: 'раздел' }), goods);
    expect(section.rows?.removedCount).toBe(2);
  });

  test('раздел под шапкой с названием на «товар…» остаётся разделом', async () => {
    const goods = book({
      rows: [
        head, ['Товары для дома'], ['Ведро', '1кг', 1], ['ПРОЧЕЕ'], ['Нож для дома', '1кг', 2],
      ],
    });
    const out = await update(del({ text: 'товары для дома' }), goods);
    expect(out.status).toBe('need_choice');
  });

  test('повтор названия в разделе добавляется, но называется', async () => {
    const values = [{ column: 'Наименование', value: 'Коробка конфет' }];
    const twice = await update({ addRows: [{ section: 'наборы', values }] }, catalogue());
    expect(twice.status).toBe('sent');
    expect(twice.message).toContain('позиция «Коробка конфет» в разделе уже была, теперь их две');
    const other = await update({ addRows: [{ section: 'прочее', values }] }, catalogue());
    expect(other.message).not.toContain('уже была');
  });

  test('вопрос по предлогу называет найденные строки', async () => {
    const goods = book({ rows: [head, ['Мармелад в сахаре', '1кг', 1], ['Ирис', '1кг', 2]] });
    const out = await update(del({ text: 'с сахаром' }), goods);
    expect(out.choices.map(({ label }) => label).join()).toContain('«Мармелад в сахаре»');
    expect(out.choices.map(({ label }) => label).join()).not.toContain('со словом');
  });

  test('перебор: без вопроса уходит только названное или названный раздел', () => {
    let seed = 20261225;
    const random = (limit: number): number => {
      seed = (seed * 48271) % 2147483647;
      return seed % limit;
    };
    // «Разделочная» и «разделанный» начинаются как «раздел», но это другие слова
    const WORDS = ['наборы', 'чай', 'доска', 'разделочная', 'разделанный'];
    const word = (): string => WORDS[random(WORDS.length)] ?? '';
    const phrase = (): string => (random(4) === 0
      ? [...new Set([word(), word()])].join(' ') : word());
    const wordsOf = (value: string): string[] =>
      value.split(' ').filter((item) => item !== '' && item !== 'раздел').sort();
    const cases = Number(process.env['PRICE_FUZZ_CASES'] ?? FUZZ_CASES);
    let asked = 0;
    let done = 0;
    for (let at = 0; at < cases; at += 1) {
      const rows: Value[][] = [['Раздел', 'Наименование', 'Цена']];
      const merges: string[] = [];
      /** Разделы: подпись и названия позиций под ней. */
      const sections: Array<[string, string[]]> = [];
      const names: string[] = [];
      let id = 0;
      const item = (): string => {
        id += 1;
        const name = random(3) === 0 ? `Товар${id} ${phrase()}` : `Товар${id}`;
        names.push(name);
        return name;
      };
      const merged = random(3) === 0;
      /** Строка с одним названием: неясная или объединённая на столбцы. */
      const title = (label: string): void => {
        if (random(2) === 0) merges.push(`A${rows.length + 1}:C${rows.length + 1}`);
        rows.push([label]);
      };
      for (let block = 0; block < 2 + random(3); block += 1) {
        // Заголовок над подразделом: своих позиций у него нет
        if (random(4) === 0) title(phrase());
        const label = phrase();
        const inside = Array.from({ length: 2 + random(3) }, item);
        sections.push([label, inside]);
        if (merged) {
          merges.push(`A${rows.length + 1}:A${rows.length + inside.length}`);
          inside.forEach((name, i) => rows.push([i === 0 ? label : null, name, id]));
        } else {
          title(label);
          inside.forEach((name) => rows.push(['-', name, id]));
        }
      }
      const wanted = phrase();
      const said = random(4) === 0 ? `раздел ${wanted}` : wanted;
      const keep = random(3) === 0;
      const condition = {
        ...(random(2) === 0 ? { text: said } : { items: [said] }),
        ...(keep ? { keep } : {}),
      };
      const table = new PriceWorkbook(book({ rows, merges }));
      const mine = String(wordsOf(wanted));
      const own = sections.filter(([label]) => String(wordsOf(label)) === mine)
        .flatMap(([, list]) => list);
      const named = names.filter((name) =>
        wordsOf(wanted).every((one) => name.split(' ').includes(one)));
      const allowed = new Set([...own, ...named]);
      const where = JSON.stringify({ at, rows, merges, condition });
      const removedBy = (made: ReturnType<typeof planRows>): string[] =>
        made.status === 'ok' ? made.removed.map(({ name }) => name) : [];
      /** Инвариант 3: файл без единой позиции не уходит. */
      const someLeft = (made: ReturnType<typeof planRows>): void => {
        if (made.status !== 'ok') return;
        const gone = removedBy(made).filter((name) => names.includes(name)).length;
        expect([where, gone < names.length && made.left > 0]).toEqual([where, true]);
      };
      const plan = planRows(table, [condition], []);
      someLeft(plan);
      if (plan.status === 'ok') {
        done += 1;
        const gone = removedBy(plan);
        if (keep) {
          const kept = names.filter((name) => !gone.includes(name));
          const lost = [...allowed].filter((name) => !kept.includes(name));
          expect([where, lost, kept.length > 0]).toEqual([where, [], true]);
        } else {
          expect([where, gone.filter((name) => !allowed.has(name))]).toEqual([where, []]);
        }
      }
      if (plan.status !== 'need_choice') continue;
      asked += 1;
      for (const choice of plan.choices.filter(({ match }) => match !== '')) {
        const picked = planRows(table, [{ ...condition, match: choice.match }], []);
        someLeft(picked);
        if (picked.status !== 'ok') continue;
        const listed = choice.names.filter((name) => names.includes(name));
        const gone = removedBy(picked).filter((name) => names.includes(name)).sort();
        const expected = keep ? names.filter((name) => !listed.includes(name)) : listed;
        if (choice.names.length < MAX_NAMES) {
          expect([where, choice.match, gone]).toEqual([where, choice.match, expected.sort()]);
        }
      }
    }
    expect([asked > 0, done > 0]).toEqual([true, true]);
  }, FUZZ_TIMEOUT_MS);

  test('память номеров: правка исходного файла начинает цепочку заново', async () => {
    const turn = chat();
    const path = await put(numbered());
    await turn({ path, ...del({ rows: [3], match: 'excel' }) });
    await turn({ path, ...header });
    const out = await turn({ path: 'last', ...del({ rows: [9], match: 'excel' }) });
    expect(out.message).not.toContain('уже удалены');
  });

});

describe('вопрос задаётся сотруднику, а не модели самой себе', () => {
  const WEIGHT = { weight: '1 кг' };

  /** Один ход сотрудника. */
  async function inTurn(work: () => Promise<void>): Promise<void> {
    const store = createTurnFileStore();
    await runInTurnFileStore(store, work);
  }

  test('после need_choice строки в этом ходе не меняются, в следующем - меняются', async () => {
    const path = await put();
    await inTurn(async () => {
      const asked = await run({ path, ...del(WEIGHT) });
      const retries = [
        del({ ...WEIGHT, match: 'all' }),
        del({ items: [NAMES[0]] }),
        { addRows: [{ section: 'ДЖЕМЫ', values: NEW_ROW }] },
      ];
      for (const retry of retries) {
        const out = await run({ path, ...retry });
        expect(out).toMatchObject({ status: 'need_choice', delivered: false });
        expect(out.choices).toEqual(asked.choices);
        expect(out.message).toContain('ответа ещё не было');
      }
      expect(sent).toHaveLength(0);
      const filled = await run({
        path, fills: [{ source: 'Цена за кг', target: 'Новая', steps: ['*2'] }],
      });
      expect(filled.status).toBe('sent');
    });
    await inTurn(async () => {
      const out = await run({ path, ...del({ ...WEIGHT, match: 'all' }) });
      expect(out.rows?.removedCount).toBe(5);
    });
  });

  test('no_rows другое условие в этом ходе не запрещает', async () => {
    const path = await put();
    await inTurn(async () => {
      expect((await run({ path, ...del({ text: 'халва' }) })).status).toBe('no_rows');
      expect((await run({ path, ...del({ text: 'джем' }) })).status).toBe('sent');
    });
  });

  test('match сразу первым вызовом при разных группах: в notes видно, что удалено', async () => {
    const all = await update(del({ ...WEIGHT, match: 'all' }));
    expect(all.rows?.notes.join()).toContain('по названию - 4, по столбцу «Вес» - 1');
    const named = await update(del({ ...WEIGHT, match: 'название' }));
    expect(named.rows?.notes.join()).toContain('по названию - 4');
    expect(named.rows?.notes.join()).not.toContain('по столбцу «Вес» - 1,');
    const plain = await update(del({ text: 'джем', match: 'all' }));
    expect(plain.rows?.notes).toEqual([]);
  });

  test('rows без листа при двух листах с позициями: вопрос о листе', async () => {
    const rows = [['Наименование', 'Цена'], ['Ирис', 1], ['Нуга', 2], ['Халва', 3]];
    const out = await update(del({ rows: [2] }), book({ rows }, { rows }));
    expect(out).toMatchObject({ status: 'need_choice', delivered: false });
    expect(out.choices.map(({ sheet }) => sheet)).toEqual(['Лист1', 'Лист2']);
  });
});

test('промпт: строки правит updatePriceSheet, файл прислать не просить', () => {
  for (const part of ['deleteRows', 'addRows', 'need_choice', 'listIntakeFiles', 'keep=true']) {
    expect(PRICE_SHEET_PROMPT).toContain(part);
  }
});
