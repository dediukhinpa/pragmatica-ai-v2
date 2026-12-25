import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { removeTempDirs } from '@business-ai/testing';
import { PriceWorkbook } from '../../src/price-sheet/workbook';
import { likenessOf, weightsOf } from '../../src/price-sheet/select-rows';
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
import { FIRST, NAMES, TOTAL, book, numbered, sweets } from './price-rows-fixture';

afterAll(removeTempDirs);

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
    const out = await update(del({ items: ['Джем', 'Халва'] }));
    expect(out.status).toBe('need_choice');
    expect(out.choices.map(({ label, count }) => [label, count])).toEqual([
      ['Джем', 2], ['Халва', 0],
    ]);
    expect(sent).toHaveLength(0);
    const all = await update(del({ items: ['Джем'], match: 'all' }));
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
      ['название', 1], ['раздел', 2], ['all', 3],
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
      ['Коробка', 'НАБОРЫ', 'ДЖЕМЫ', 'СИРОПЫ'],
    );
    const out = await update(
      { addRows: [{ values: [{ column: 'Наименование', value: 'Товар ж' }] }] }, numbered(),
    );
    expect(out.rows?.added).toEqual([{ row: 8, name: 'Товар ж' }]);
    expect(column(2).get(8)).toBe('Товар ж');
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
      fills: [{ source: 'Цена за кг', target: 'F', factors: [2] }],
    });
    expect(out.rows?.emptyColumns).toEqual([]);
    expect(out.message).not.toContain('пустые столбцы');
  });

  test('удаление, добавление, расчёт и шапка одним вызовом; новая строка считается', async () => {
    const out = await update({
      deleteRows: [{ text: 'сироп' }],
      addRows: [{ section: 'ДЖЕМЫ', values: NEW_ROW }],
      fills: [{ source: 'Цена за кг', target: 'Новая цена', factors: [2] }],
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
      expect(gone).toMatchObject({ status: 'need_choice', delivered: false });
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
        path, fills: [{ source: 'Цена за кг', target: 'Новая', factors: [2] }],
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
