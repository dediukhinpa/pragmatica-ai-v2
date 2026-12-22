import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { MemoryIdempotencyStore, executeTool } from '@business-ai/adapters';
import type { AnyToolDefinition, JsonValue } from '@business-ai/core';
import { removeTempDirs } from '@business-ai/testing';
import { projectTableExporter } from '../../src/adapters/styled-table-exporter';
import { rateOf, roundPrice } from '../../src/price-sheet/fill';
import { PriceWorkbook, shiftFormula } from '../../src/price-sheet/workbook';
import {
  PRICE_SHEET_PROMPT,
  createPriceTable,
  updatePriceSheet,
} from '../../src/price-sheet-tool';
import {
  EMPLOYEE_THREAD,
  buildFullPricesDeps,
  employeeContext,
  type FullPricesDeps,
} from '../agents/prices-support';
import {
  FIRST_ROW, PHOTO, ROWS, TRAP_ROW, lastRow, partText, priceAt, pricelist, vatAt,
} from './price-sheet-fixture';
import { buildPragmatika } from './support';

afterAll(removeTempDirs);

/** Жалоба 21.12: столбец РРЦ при двух ставках НДС, фото на месте, шапка с условиями в xlsx. */

const RULES = [{ equals: '10%', factor: 1.92 }, { equals: '22%', factor: 1.71 }];
const PRICE = 8;
const TARGET = 10;
const ctx = employeeContext('u-sheet', EMPLOYEE_THREAD);
let deps: FullPricesDeps;
let sent: Array<{ name: string; bytes: Uint8Array }>;

beforeEach(async () => {
  deps = await buildFullPricesDeps();
  if (deps.tableExporter !== undefined) deps.tableExporter = projectTableExporter(deps.tableExporter);
  sent = [];
  deps.chat.sendFile = async (_thread, file) => {
    if (!('content' in file) || file.content === undefined) throw new Error('нет содержимого');
    sent.push({ name: file.name, bytes: file.content as Uint8Array });
  };
});

const input = (value: object) => updatePriceSheet.inputSchema.parse(value);

async function update(value: object, bytes: Uint8Array = pricelist(), name = 'Прайс дек.xlsx') {
  const { path } = await deps.intake.put(EMPLOYEE_THREAD, name, new Uint8Array(bytes));
  return updatePriceSheet.execute(input({ path, ...value }), deps, ctx);
}

/** Числа столбца результата по строкам отправленного файла. */
function column(col: number, by = 0, sheet = 'Лист1'): Map<number, unknown> {
  const book = new PriceWorkbook(sent.at(-1)?.bytes ?? new Uint8Array());
  return new Map(
    book.cells(sheet).filter((cell) => cell.col === col && cell.row >= FIRST_ROW + by)
      .map((cell) => [cell.row - by, cell.value]),
  );
}

describe('updatePriceSheet: расчёт столбца', () => {
  for (const [title, names] of [
    ['буквы Excel', { source: 'H', target: 'J', conditionColumn: 'I' }],
    ['заголовки', { source: 'Цена с НДС', target: 'РРЦ с НДС', conditionColumn: 'НДС' }],
  ] as const) {
    test(`две ставки НДС, ${title}: посчитаны все строки, подпись внутри не мешает`, async () => {
      const out = await update({ fills: [{ ...names, rules: RULES }] });
      expect(out).toMatchObject({ status: 'sent', delivered: true });
      expect(out.fills).toHaveLength(1);
      expect(out.fills[0]).toMatchObject({
        source: 'H', target: 'J', priceRows: ROWS, written: ROWS, noRuleRows: [], replaced: 0,
      });
      const values = column(TARGET);
      for (let row = FIRST_ROW; row <= lastRow; row += 1) {
        const factor = vatAt(row) === 0.1 ? 1.92 : 1.71;
        expect(values.get(row)).toBe(roundPrice(priceAt(row) * factor, 2));
      }
      expect(values.get(TRAP_ROW)).toBe(347.52);
    });
  }

  test('меняется только столбец результата: фото, формулы и объединения прежние', async () => {
    const before = new PriceWorkbook(pricelist());
    await update({ fills: [{ source: 'H', target: 'J', factors: [1.7] }] });
    const bytes = sent[0]?.bytes ?? new Uint8Array();
    const after = new PriceWorkbook(bytes);
    const rest = (book: PriceWorkbook) =>
      book.cells('Лист1').filter(({ col, row }) => col !== TARGET || row < FIRST_ROW);
    expect(rest(after)).toEqual(rest(before));
    expect(after.merged('Лист1')).toEqual(before.merged('Лист1'));
    expect(partText(bytes, 'xl/drawings/drawing1.xml')).toBe(
      partText(pricelist(), 'xl/drawings/drawing1.xml'),
    );
    expect(partText(bytes, 'xl/media/image1.png')).toBe(new TextDecoder().decode(PHOTO));
    expect(partText(bytes, 'xl/calcChain.xml')).toBe('');
    expect(partText(bytes, '[Content_Types].xml')).not.toContain('calcChain');
    expect(partText(bytes, 'xl/workbook.xml')).toContain('fullCalcOnLoad="1"');
  });

  test('приведение к одной ставке: 10% -> 22%, строки с 22% не меняются', async () => {
    await update({ fills: [{ source: 'H', target: 'Цена с НДС 22%', conditionColumn: 'НДС', vatTo: 22 }] });
    const added = 16;
    expect(column(added).get(FIRST_ROW)).toBe(roundPrice((priceAt(FIRST_ROW) * 122) / 110, 2));
    expect(column(added).get(lastRow)).toBe(priceAt(lastRow));
  });

  test('строки без подходящего правила не пишутся и названы', async () => {
    const out = await update({
      fills: [{ source: 'H', target: 'J', conditionColumn: 'I', rules: [RULES[0]] }],
    });
    expect(out.fills[0]).toMatchObject({ written: ROWS / 2, priceRows: ROWS });
    expect(out.fills[0]?.noRuleRows[0]).toBe(FIRST_ROW + ROWS / 2);
    expect(column(TARGET).get(lastRow)).toBeNull();
  });

  test('столбца нет: файл не отправлен, в ответе настоящие буквы', async () => {
    const out = await update({ fills: [{ source: 'Оптовая', target: 'J', factors: [2] }] });
    expect(out).toMatchObject({ status: 'need_column', delivered: false });
    expect(out.columns).toContainEqual(
      { sheet: 'Лист1', letter: 'H', title: 'Цена с НДС, руб.', prices: ROWS },
    );
    expect(sent).toHaveLength(0);
  });

  test('часть общей формулы затереть нельзя: отказ, а не испорченный файл', async () => {
    const run = update({
      fills: [{ source: 'H', target: 'H', conditionColumn: 'I', rules: [RULES[0]] }],
    });
    await expect(run).rejects.toThrow('общие формулы');
    expect(sent).toHaveLength(0);
  });

  test('весь столбец цены на месте: множители подряд', async () => {
    const out = await update({ fills: [{ source: 'H', target: 'H', factors: [0.9, 1.22, 1.7] }] });
    expect(out.fills[0]).toMatchObject({ written: ROWS, replaced: ROWS });
    expect(column(PRICE).get(FIRST_ROW)).toBe(roundPrice(priceAt(FIRST_ROW) * 1.8666, 2));
  });

  test('условие без столбца и пустой расчёт отклоняются', async () => {
    await expect(update({ fills: [{ source: 'H', target: 'J', rules: RULES }] })).rejects.toThrow(
      'conditionColumn',
    );
    await expect(update({ fills: [{ source: 'H', target: 'J' }] })).rejects.toThrow('множитель');
    expect(await update({})).toMatchObject({ status: 'nothing_to_do' });
  });

  test('не xlsx - понятный отказ', async () => {
    const pdf = new TextEncoder().encode('%PDF-1.4\n');
    const out = await update({ fills: [{ source: 'H', target: 'J', factors: [2] }] }, pdf, 'п.pdf');
    expect(out).toMatchObject({ status: 'not_xlsx', delivered: false });
  });
});

const HEADER = {
  title: 'ДЕЛИКАТЕСЫ',
  description: ['Фасовка 40 г', 'Крафт-пакет'],
  terms: ['Оплата до отгрузки', 'Доставка от 10 000 ₽ & самовывоз'],
};
const HEADER_ROWS = 7;

describe('updatePriceSheet: шапка над таблицей', () => {
  test('шапка и расчёт одним файлом, всё содержимое сдвинуто вместе', async () => {
    const out = await update({
      fills: [{ source: 'H', target: 'J', conditionColumn: 'I', rules: RULES }],
      header: HEADER,
    });
    expect(out).toMatchObject({ status: 'sent', headerRows: HEADER_ROWS });
    expect(sent).toHaveLength(1);
    const bytes = sent[0]?.bytes ?? new Uint8Array();
    const book = new PriceWorkbook(bytes);
    const top = book.cells('Лист1').filter(({ row }) => row < HEADER_ROWS).map(({ value }) => value);
    expect(top).toEqual([
      'ДЕЛИКАТЕСЫ', 'Фасовка 40 г', 'Крафт-пакет', 'Условия работы', 'Оплата до отгрузки',
      'Доставка от 10 000 ₽ & самовывоз',
    ]);
    expect(column(TARGET, HEADER_ROWS).get(FIRST_ROW)).toBe(roundPrice(priceAt(FIRST_ROW) * 1.92, 2));
    const sheet = partText(bytes, 'xl/worksheets/sheet1.xml');
    expect(sheet).toContain(`<autoFilter ref="A10:O${lastRow + HEADER_ROWS}"`);
    expect(sheet).toContain('<mergeCells count="9">');
    expect(sheet).toContain('ref="B11:B18"');
    expect(sheet).toContain('<conditionalFormatting sqref="H11:H16">');
    expect(sheet).toContain('<formula>$I11&gt;0.1</formula>');
    expect(sheet).toContain('<hyperlink ref="E27" location="наборы!D3"/>');
    expect(sheet).toContain(`ref="H11:H${lastRow + HEADER_ROWS}" si="0">O11*10</f>`);
    expect(partText(bytes, 'xl/drawings/drawing1.xml')).toContain('<xdr:row>10</xdr:row>');
    expect(partText(bytes, 'xl/workbook.xml')).toContain(`Лист1!$A$10:$O$${lastRow + HEADER_ROWS}`);
    const second = partText(bytes, 'xl/worksheets/sheet2.xml');
    expect(second).toContain('<f>Лист1!H11+SUM(Лист1!$H$11:$H$16)+LOG10(E9)</f>');
    expect(second).toContain('location="Лист1!R27C5"');
  });

  test('закрепление строк снимается и названо', async () => {
    const out = await update({ header: HEADER }, pricelist({ frozen: true }));
    expect(out.message).toContain('закрепление верхних строк снято');
    expect(partText(sent[0]?.bytes ?? new Uint8Array(), 'xl/worksheets/sheet1.xml')).not.toContain('<pane');
  });

  test('умная таблица: отказ с причиной, файл не отправлен', async () => {
    const bytes = pricelist({ extraTail: '<tableParts count="1"><tablePart r:id="rId9"/></tableParts>' });
    await expect(update({ header: HEADER }, bytes)).rejects.toThrow('умную таблицу');
    expect(sent).toHaveLength(0);
  });
});

describe('createPriceTable: прайс из текста сотрудника', () => {
  const POSITIONS = Array.from({ length: 12 }, (_, index) => [`Мясо ${index + 1}`, `${128 + index}₽`]);

  test('шапка и все 12 позиций в одном xlsx, цены числами', async () => {
    const value = createPriceTable.inputSchema.parse({
      fileName: 'Прайс мясо.xlsx', header: HEADER, columns: ['Наименование', 'Цена'], rows: POSITIONS,
    });
    const out = await createPriceTable.execute(value, deps, ctx);
    expect(out).toMatchObject({ status: 'sent', rows: 12, headerRows: HEADER_ROWS });
    const book = new PriceWorkbook(sent[0]?.bytes ?? new Uint8Array());
    const cells = book.cells(book.sheets[0] ?? '');
    const at = (row: number, col: number) =>
      cells.find((cell) => cell.row === row && cell.col === col)?.value;
    expect(at(1, 1)).toBe('ДЕЛИКАТЕСЫ');
    expect(at(HEADER_ROWS + 1, 2)).toBe('Цена');
    expect(at(HEADER_ROWS + 2, 2)).toBe(128);
    expect(at(HEADER_ROWS + 13, 1)).toBe('Мясо 12');
  });

  test('пустая шапка - отказ: «шапка добавлена» сказать нельзя', async () => {
    const value = createPriceTable.inputSchema.parse({
      fileName: 'п', header: {}, columns: ['Цена'], rows: [[1]],
    });
    expect(await createPriceTable.execute(value, deps, ctx)).toMatchObject({
      status: 'empty_header', delivered: false,
    });
  });
});

describe('подключение и ключ «на ход»', () => {
  test('инструменты и правило промпта есть только у агента прайсов', () => {
    const { app } = buildPragmatika({});
    for (const id of ['prices', 'documents', 'order-calc', 'site-export']) {
      const agent = app.registry.get(id);
      const names = agent.tools.map((tool) => tool.name);
      expect(names.includes('updatePriceSheet')).toBe(id === 'prices');
      expect(names.includes('createPriceTable')).toBe(id === 'prices');
      expect(names).not.toContain('addPriceColumn');
      expect(agent.prompt.includes(PRICE_SHEET_PROMPT)).toBe(id === 'prices');
    }
  });

  test('повтор хода - один файл, новая реплика - новый', async () => {
    const { path } = await deps.intake.put(EMPLOYEE_THREAD, 'п.xlsx', new Uint8Array(pricelist()));
    const store = new MemoryIdempotencyStore();
    const run = (turnNumber: number): Promise<JsonValue> => {
      const { operationId: _unused, ...turn } = { ...ctx, turnNumber };
      return executeTool(
        {
          agentId: turn.agentId, deps, validators: [], idempotency: store,
          inFlight: new Map<string, Promise<unknown>>(),
        },
        updatePriceSheet as unknown as AnyToolDefinition,
        { path, fills: [{ source: 'H', target: 'J', factors: [2] }] },
        { turn },
      );
    };
    await run(1);
    await run(1);
    expect(sent).toHaveLength(1);
    await run(2);
    expect(sent).toHaveLength(2);
  });
});

describe('мелкие правила', () => {
  test('ставка НДС читается в любом виде', () => {
    expect([0.1, 10, '10%', 'НДС 10 %', '22', 'без НДС', 'текст'].map(rateOf)).toEqual(
      [10, 10, 10, 10, 22, 0, null],
    );
  });

  test('ссылки формул: сдвигаются свои, текст и чужие книги - нет', () => {
    const shift = (formula: string, own = true) => shiftFormula(formula, 'Лист 1', own, 2);
    expect(shift('A1+$B$2*SUM(C3:C4)&"A1"')).toBe('A3+$B$4*SUM(C5:C6)&"A1"');
    expect(shift("'Лист 1'!A1+Другой!A1+[1]Другой!A1", false)).toBe("'Лист 1'!A3+Другой!A1+[1]Другой!A1");
    expect(shift('LOG10(5)+Имя1+3:4')).toBe('LOG10(5)+Имя1+5:6');
  });
});
