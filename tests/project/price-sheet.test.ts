import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { MemoryIdempotencyStore, executeTool } from '@business-ai/adapters';
import {
  DomainError, ToolSuspension, type AnyToolDefinition, type JsonValue,
} from '@business-ai/core';
import { removeTempDirs } from '@business-ai/testing';
import { z } from 'zod';
import { projectTableExporter } from '../../src/adapters/styled-table-exporter';
import { RepeatCallGuard, isRepeatGuardQuestion } from '../../src/assembly/repeat-call-guard';
import { fillSheet, rateOf, type FillSpec } from '../../src/price-sheet/fill';
import { roundTo } from '../../src/price-sheet/steps';
import { PriceWorkbook, shiftFormula } from '../../src/price-sheet/workbook';
import {
  PRICE_SHEET_PROMPT,
  createPriceTable,
  createUpdatePriceSheet,
  updatePriceSheet,
} from '../../src/price-sheet-tool';
import {
  EMPLOYEE_THREAD,
  buildFullPricesDeps,
  employeeContext,
  type FullPricesDeps,
} from '../agents/prices-support';
import {
  FIRST_ROW, PHOTO, ROWS, TRAP_ROW, lastRow, partText, priceAt, pricelist, tableBook, vatAt,
} from './price-sheet-fixture';
import { HttpXlsConverter } from '../../src/xls-convert-client';
import {
  configureTurnFileBuffer,
  createTurnFileStore,
  flushTurnFiles,
  resetTurnFileBufferForTests,
  runInTurnFileStore,
  turnFileChat,
} from '../../src/turn-file-buffer';
import { buildPragmatika } from './support';

afterAll(removeTempDirs);

/** Жалоба 21.12: столбец РРЦ при двух ставках НДС, фото на месте, шапка с условиями в xlsx. */

const RULES = [{ equals: '10%', steps: ['*1,92'] }, { equals: '22%', steps: ['*1,71'] }];
/** До копейки, как без просьбы об округлении. */
const roundPrice = (value: number): number => roundTo(value, { step: 0.01, mode: 'nearest' });
const PRICE = 8;
const TARGET = 10;
const ctx = employeeContext('u-sheet', EMPLOYEE_THREAD);
let deps: FullPricesDeps;
let sent: Array<{ name: string; bytes: Uint8Array }>;

beforeEach(async () => {
  deps = await buildFullPricesDeps();
  const { tableExporter } = deps;
  if (tableExporter !== undefined) deps.tableExporter = projectTableExporter(tableExporter);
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
  for (const [title, names, rate] of [
    ['буквы Excel', { source: 'H', target: 'J' }, 'I'],
    ['заголовки', { source: 'Цена с НДС', target: 'РРЦ с НДС' }, 'НДС'],
  ] as const) {
    test(`две ставки НДС, ${title}: посчитаны все строки, подпись внутри не мешает`, async () => {
      const out = await update({ fills: [{ ...names, byColumn: { column: rate, rules: RULES } }] });
      expect(out).toMatchObject({ status: 'sent', delivered: true });
      expect(out.fills).toHaveLength(1);
      expect(out.fills[0]).toMatchObject({
        source: 'H', target: 'J', priceRows: ROWS, written: ROWS, noRuleRows: [], replaced: 0,
      });
      const values = column(TARGET);
      for (let row = FIRST_ROW; row <= lastRow; row += 1) {
        const factor = vatAt(row) === 0.1 ? 1.92 : 1.71;
        expect(values.get(row)).toBe(roundPrice(priceAt(row) * factor));
      }
      expect(values.get(TRAP_ROW)).toBe(347.52);
    });
  }

  test('меняется только столбец результата: фото, формулы и объединения прежние', async () => {
    const before = new PriceWorkbook(pricelist());
    await update({ fills: [{ source: 'H', target: 'J', steps: ['*1,7'] }] });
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
    await update({
      fills: [{ source: 'H', target: 'Цена с НДС 22%', steps: ['к НДС 22% по столбцу НДС'] }],
    });
    const added = 16;
    expect(column(added).get(FIRST_ROW)).toBe(roundPrice((priceAt(FIRST_ROW) * 122) / 110));
    expect(column(added).get(lastRow)).toBe(priceAt(lastRow));
  });

  test('строки без подходящего правила не пишутся и названы', async () => {
    const out = await update({
      fills: [{ source: 'H', target: 'J', byColumn: { column: 'I', rules: [RULES[0]] } }],
    });
    expect(out.fills[0]).toMatchObject({ written: ROWS / 2, priceRows: ROWS });
    expect(out.fills[0]?.noRuleRows[0]).toBe(FIRST_ROW + ROWS / 2);
    expect(column(TARGET).get(lastRow)).toBeNull();
  });

  test('столбца нет: файл не отправлен, в ответе настоящие буквы', async () => {
    const out = await update({ fills: [{ source: 'Оптовая', target: 'J', steps: ['*2'] }] });
    expect(out).toMatchObject({ status: 'need_column', delivered: false });
    expect(out.columns).toContainEqual(
      { sheet: 'Лист1', letter: 'H', title: 'Цена с НДС, руб.', prices: ROWS },
    );
    expect(sent).toHaveLength(0);
  });

  test('часть общей формулы затереть нельзя: отказ, а не испорченный файл', async () => {
    const run = update({
      fills: [{ source: 'H', target: 'H', byColumn: { column: 'I', rules: [RULES[0]] } }],
    });
    await expect(run).rejects.toThrow('общие формулы');
    expect(sent).toHaveLength(0);
  });

  test('весь столбец цены на месте: множители подряд', async () => {
    const out = await update({ fills: [
      { source: 'H', target: 'H', steps: ['*0,9', '*1,22', '*1,7'] }] });
    expect(out.fills[0]).toMatchObject({ written: ROWS, replaced: ROWS });
    expect(column(PRICE).get(FIRST_ROW)).toBe(roundPrice(priceAt(FIRST_ROW) * 1.8666));
  });

  test('условие без столбца и пустой расчёт отклоняются', async () => {
    const own = { source: 'H', target: 'J' };
    const vat = 'к НДС 22% по столбцу I';
    for (const fill of [{ ...own, steps: [vat], byColumn: { column: 'I', rules: RULES } },
      { ...own, steps: ['+50 руб', vat] }]) {
      await expect(update({ fills: [fill] })).rejects.toThrow('первым в steps');
    }
    await expect(update({ fills: [{ source: 'H', target: 'J' }] })).rejects.toThrow('steps');
    expect(await update({})).toMatchObject({ status: 'nothing_to_do' });
  });

  test('действия словами сотрудника: процент, рубли, округление до 50 вверх', async () => {
    const out = await update({ fills: [{
      source: 'H', target: 'H', steps: ['+10%', '+50 руб'], round: { to: 50, mode: 'up' } }] });
    expect(out.fills[0]).toMatchObject({ written: ROWS, samples: [{ how: '+10%, +50 руб' }] });
    expect(column(PRICE).get(FIRST_ROW))
      .toBe(roundTo(priceAt(FIRST_ROW) * 1.1 + 50, { step: 50, mode: 'up' }));
  });

  test('только округление - тоже расчёт', async () => {
    const out = await update({ fills: [{ source: 'H', target: 'H', round: { to: 1 } }] });
    expect(out.status).toBe('sent');
    expect(column(PRICE).get(FIRST_ROW)).toBe(Math.round(priceAt(FIRST_ROW)));
  });

  test('цена не становится нулевой или отрицательной: строка не пишется и названа', async () => {
    const least = Math.min(...Array.from({ length: ROWS }, (_, i) => priceAt(FIRST_ROW + i)));
    const out = await update({ fills: [{ source: 'H', target: 'H', steps: [`-${least} руб`] }] });
    expect(out.fills[0]?.noRuleCount).toBeGreaterThan(0);
    for (const value of column(PRICE).values()) {
      if (typeof value === 'number') expect(value).toBeGreaterThan(0);
    }
  });

  test('голое число и прежние поля: отказ называет нужную форму, файл не уходит', async () => {
    const own = { source: 'H', target: 'H' };
    for (const fill of [{ ...own, steps: ['10'] }, { ...own, steps: [1.1] }, own]) {
      await expect(update({ fills: [fill] })).rejects.toThrow('«+N%»');
      await expect(update({ fills: [fill] })).rejects.toThrow('по столбцу ИМЯ');
    }
    // Прежние поля не отбрасываются молча даже рядом с верными
    for (const fill of [{ ...own, vat: { column: 'НДС', to: 20 } },
      { ...own, factors: [1.1], round: { to: 1 } },
      { ...own, steps: ['+10%'], decimals: 0 }]) {
      expect(() => input({ path: 'x', fills: [fill] })).toThrow('«+N%»');
    }
    expect(sent).toHaveLength(0);
  });

  test('застрявшая модель: сотрудник видит вопрос своими словами, а не имена полей', async () => {
    const { path } = await deps.intake.put(EMPLOYEE_THREAD, 'п.xlsx', new Uint8Array(pricelist()));
    const tool = new RepeatCallGuard().wrapTool('prices', updatePriceSheet as AnyToolDefinition);
    const value = input({ path, fills: [{ source: 'H', target: 'H', steps: ['10'] }] });
    const said: string[] = [];
    for (let i = 0; i < 4; i += 1) {
      await Promise.resolve(tool.execute(value, deps, ctx)).catch((error: unknown) => {
        said.push(error instanceof ToolSuspension ? error.reason : String(error));
      });
    }
    expect(said[0]).toContain('«+N%»');
    expect(said[3]).toContain('Напишите столбец и действие');
    expect(said[3]).not.toMatch(/steps|fills|vat|source|updatePriceSheet/u);
    expect(isRepeatGuardQuestion(said[3])).toBe(true);
  });

  test('у каждого поля расчёта есть описание, а примеры чисел в них не подставить', () => {
    const fills = updatePriceSheet.inputSchema as unknown as z.AnyZodObject;
    const unwrap = (item: z.ZodTypeAny): z.ZodTypeAny =>
      item instanceof z.ZodDefault ? unwrap(item.removeDefault())
        : item instanceof z.ZodOptional ? unwrap(item.unwrap())
          : item instanceof z.ZodArray ? unwrap(item.element) : item;
    const missing: string[] = [];
    const walk = (item: z.ZodTypeAny, at: string): void => {
      const inner = unwrap(item);
      if (!(inner instanceof z.ZodObject)) return;
      for (const [key, field] of Object.entries(inner.shape as Record<string, z.ZodTypeAny>)) {
        if (field.description === undefined && !['sheet', 'rules'].includes(key)) {
          missing.push(`${at}${key}`);
        }
        walk(field, `${at}${key}.`);
      }
    };
    walk((fills.shape as Record<string, z.ZodTypeAny>)['fills']!, 'fills.');
    expect(missing).toEqual([]);
    expect(updatePriceSheet.description).not.toMatch(/\d+(?:[.,]\d+)?\s*%/u);
  });

  test('не xlsx - понятный отказ', async () => {
    const pdf = new TextEncoder().encode('%PDF-1.4\n');
    const out = await update({ fills: [
      { source: 'H', target: 'J', steps: ['*2'] }] }, pdf, 'п.pdf');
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
      fills: [{ source: 'H', target: 'J', byColumn: { column: 'I', rules: RULES } }],
      header: HEADER,
    });
    expect(out).toMatchObject({ status: 'sent', headerRows: HEADER_ROWS });
    expect(sent).toHaveLength(1);
    const bytes = sent[0]?.bytes ?? new Uint8Array();
    const book = new PriceWorkbook(bytes);
    const top = book.cells('Лист1')
      .filter(({ row }) => row < HEADER_ROWS)
      .map(({ value }) => value);
    expect(top).toEqual([
      'ДЕЛИКАТЕСЫ', 'Фасовка 40 г', 'Крафт-пакет', 'Условия работы', 'Оплата до отгрузки',
      'Доставка от 10 000 ₽ & самовывоз',
    ]);
    expect(column(TARGET, HEADER_ROWS).get(FIRST_ROW))
      .toBe(roundPrice(priceAt(FIRST_ROW) * 1.92));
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
    const xml = partText(sent[0]?.bytes ?? new Uint8Array(), 'xl/worksheets/sheet1.xml');
    expect(xml).not.toContain('<pane');
  });

  test('умная таблица: отказ с причиной, файл не отправлен', async () => {
    const bytes = pricelist({
      extraTail: '<tableParts count="1"><tablePart r:id="rId9"/></tableParts>',
    });
    await expect(update({ header: HEADER }, bytes)).rejects.toThrow('умную таблицу');
    expect(sent).toHaveLength(0);
  });
});

describe('createPriceTable: прайс из текста сотрудника', () => {
  const POSITIONS = Array.from(
    { length: 12 }, (_, index) => [`Мясо ${index + 1}`, `${128 + index}₽`],
  );

  test('шапка и все 12 позиций в одном xlsx, цены числами', async () => {
    const value = createPriceTable.inputSchema.parse({
      fileName: 'Прайс мясо.xlsx',
      header: HEADER,
      columns: ['Наименование', 'Цена'],
      rows: POSITIONS,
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
        { path, fills: [{ source: 'H', target: 'J', steps: ['*2'] }] },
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
    expect(shift("'Лист 1'!A1+Другой!A1+[1]Другой!A1", false))
      .toBe("'Лист 1'!A3+Другой!A1+[1]Другой!A1");
    expect(shift('LOG10(5)+Имя1+3:4')).toBe('LOG10(5)+Имя1+5:6');
  });
});

describe('updatePriceSheet: свой файл и старый xls (просьба владельца 22.12)', () => {
  const IN_PLACE = { source: 'Цена с НДС', target: 'Цена с НДС', steps: ['*1,1', '*1,22'] };
  const OLD_BYTES = new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);

  async function updateXls(value: object, convert: () => Promise<object>) {
    const asked: string[] = [];
    const tool = createUpdatePriceSheet({
      convert: async ({ fileName }) => {
        asked.push(fileName);
        const bytes = new Uint8Array(pricelist());
        return { bytes, pictures: 1, macrosDropped: false, ...(await convert()) };
      },
    });
    const { path } = await deps.intake.put(EMPLOYEE_THREAD, 'Прайс ноя.xls', OLD_BYTES);
    const out = await tool.execute(input({ path, ...value }), deps, ctx);
    return { out, asked };
  }

  test('«добавь 10%, умножь на 1,22»: тот же файл, то же имя, фото и остальное целы', async () => {
    const out = await update({ fills: [IN_PLACE] });
    expect(out).toMatchObject({ status: 'sent', fileName: 'Прайс дек.xlsx' });
    expect(sent.map(({ name }) => name)).toEqual(['Прайс дек.xlsx']);
    expect(out.fills[0]).toMatchObject({ source: 'H', target: 'H', written: ROWS });
    const before = new PriceWorkbook(pricelist());
    const after = new PriceWorkbook(sent[0]?.bytes ?? new Uint8Array());
    const others = (book: PriceWorkbook) =>
      book.cells('Лист1').filter(({ col }) => col !== PRICE);
    expect(others(after)).toEqual(others(before));
    expect(column(PRICE).get(FIRST_ROW)).toBe(roundPrice(priceAt(FIRST_ROW) * 1.342));
  });

  test('все столбцы цен: каждый считается от себя, оставшиеся названы', async () => {
    const out = await update({ fills: [{ source: '*', target: '*', steps: ['*2'] }] });
    expect(out.fills.map(({ target }) => target)).toContain('H');
    expect(column(PRICE).get(FIRST_ROW)).toBe(roundPrice(priceAt(FIRST_ROW) * 2));
    expect(out.message).toContain('Не менялись другие столбцы с числами');
    await expect(update({ fills: [
      { source: '*', target: 'J', steps: ['*2'] }] })).rejects.toThrow();
  });

  test('xls переводится и уходит как xlsx с тем же именем', async () => {
    const { out, asked } = await updateXls({ fills: [IN_PLACE] }, async () => ({}));
    expect(asked).toEqual(['Прайс ноя.xls']);
    expect(out).toMatchObject({ status: 'sent', fileName: 'Прайс ноя.xlsx' });
    expect(sent[0]?.name).toBe('Прайс ноя.xlsx');
    expect(column(PRICE).get(FIRST_ROW)).toBe(roundPrice(priceAt(FIRST_ROW) * 1.342));
    expect(out.message).toContain('старом формате xls');
  });

  test('xls без расчёта просто переводится; о потере макросов сказано', async () => {
    const { out } = await updateXls({}, async () => ({ macrosDropped: true }));
    expect(out).toMatchObject({ status: 'sent', fileName: 'Прайс ноя.xlsx' });
    expect(out.message).toContain('Макросы');
  });

  test('перевод не совпал с исходным: файла нет, причина названа', async () => {
    const { out } = await updateXls({ fills: [IN_PLACE] }, async () => {
      throw new DomainError('invalid_input', 'не совпал с исходным');
    });
    expect(out).toMatchObject({ status: 'not_converted', delivered: false });
    expect(out.message).toContain('не совпал с исходным');
    expect(sent).toEqual([]);
  });

  test('сбой сервиса - ошибка хода, а не отказ по файлу', async () => {
    const broken = updateXls({ fills: [IN_PLACE] }, async () => {
      throw new DomainError('external_failure', 'нет связи', { retryable: true });
    });
    await expect(broken).rejects.toThrow('нет связи');
  });

  test('клиент: маршрут, ответ и отказ сверки', async () => {
    const urls: string[] = [];
    const client = (status: number, body: object) =>
      new HttpXlsConverter({
        baseUrl: 'http://documents:8000/',
        timeoutMs: 1000,
        fetchFn: (async (url: string | URL | Request) => {
          urls.push(String(url));
          return Response.json(body, { status });
        }) as typeof fetch,
      });
    const file = { fileName: 'a.xls', bytes: OLD_BYTES };
    const good = await client(200, {
      cells: 1, pictures: 2, formulas: 0, warnings: ['macros_dropped'], content_base64: 'UEs=',
    }).convert(file);
    expect(good).toMatchObject({ pictures: 2, macrosDropped: true });
    expect([...good.bytes]).toEqual([0x50, 0x4b]);
    expect(urls).toEqual(['http://documents:8000/docx/xls-to-xlsx']);
    const refused = client(422, { detail: { error: 'conversion_mismatch' } }).convert(file);
    await expect(refused).rejects.toMatchObject({ code: 'invalid_input' });
  });

  test('шапка сдвигает примечание вместе с ячейкой', async () => {
    const out = await update({ header: HEADER }, pricelist({ note: 'L20' }));
    expect(out.status).toBe('sent');
    const bytes = sent[0]?.bytes ?? new Uint8Array();
    const by = out.headerRows;
    expect(partText(bytes, 'xl/comments1.xml')).toContain(`ref="L${20 + by}"`);
    const notes = partText(bytes, 'xl/drawings/vmlDrawing1.vml');
    expect(notes).toContain(`<x:Row>${19 + by}</x:Row>`);
    expect(notes).toContain(`<x:Anchor>8, 5, ${17 + by}, 2, 11, 3, ${22 + by}, 7</x:Anchor>`);
  });
});

describe('ревью 1: таблицы другой формы', () => {
  const base: FillSpec = {
    source: 'Цена',
    target: 'РРЦ',
    steps: [{ factor: 2, add: 0, label: '×2' }],
    rules: [],
    round: { step: 0.01, mode: 'nearest' },
  };
  function fill(rows: ReadonlyArray<ReadonlyArray<string | number | null>>, spec: object = {}) {
    const book = new PriceWorkbook(tableBook(rows));
    const out = fillSheet(book, 'Лист1', { ...base, ...spec });
    const cell = (row: number, col: number) =>
      book.cells('Лист1').find((item) => item.row === row && item.col === col)?.value ?? null;
    return { out, cell };
  }

  test('без столбца номеров первые строки не теряются', () => {
    const { out, cell } = fill([
      ['Наименование', 'Вес', 'Цена'], ['A', '1 кг', 100], ['B', '2 кг', 200], ['C', 5, 300],
    ]);
    expect(out).toMatchObject({ status: 'filled', written: 3, priceRows: 3 });
    expect([cell(1, 4), cell(2, 4), cell(4, 4)]).toEqual(['РРЦ', 200, 600]);
  });

  test('два столбца, реквизиты с числом сверху и нумерация под шапкой', () => {
    const { out, cell } = fill([
      ['Телефон', 88001234567], ['Наименование', 'Цена'], [1, 2], ['A', 100], ['B', 200],
    ]);
    expect(out).toMatchObject({ status: 'filled', written: 2 });
    expect([cell(3, 3), cell(4, 3), cell(5, 3)]).toEqual([null, 200, 400]);
    const wide = fill([['№', 'Товар', 'Цена'], [1, 2, 3], [1, 'A', 100]]);
    expect(wide.out).toMatchObject({ written: 1 });
  });

  test('часть подписи не затирает столбец с числами, а пустой заполняет', () => {
    const rows = [['№', 'Товар', 'Цена с НДС, руб', 'РРЦ с НДС'], [1, 'A', 100, null]];
    const over = fill(rows, { source: 'C', target: 'Цена' });
    expect(over.out.status).toBe('ambiguous_column');
    expect(over.cell(2, 3)).toBe(100);
    expect(fill(rows, { source: 'C', target: 'РРЦ' }).out).toMatchObject({
      status: 'filled', target: 'D', targetIsNew: false,
    });
  });

  test('латинское слово - название нового столбца, кириллическая «С» - буква', () => {
    const rows = [['№', 'Товар', 'Цена'], [1, 'A', 100]];
    expect(fill(rows, { target: 'RRC' }).out).toMatchObject({ target: 'D', targetIsNew: true });
    expect(fill(rows, { source: 'С' }).out).toMatchObject({ source: 'C', written: 1 });
  });

  test('название объединено на всю строку: новый столбец рядом с таблицей', () => {
    const book = new PriceWorkbook(
      tableBook([['ПРАЙС'], ['№', 'Товар', 'Цена'], [1, 'A', 100]], 'A1:XFD1'),
    );
    expect(fillSheet(book, 'Лист1', base)).toMatchObject({ status: 'filled', target: 'D' });
  });

  test('товар со словом «итоговый» считается, строка «Итого» нет, без цены - названы', () => {
    const { out } = fill([
      ['№', 'Товар', 'Цена', 'Примечание'], [1, 'Итоговый набор', 100, 'Всего 12 шт в коробке'],
      [2, 'B', 'от 100', null], [3, 'C', 'по запросу', null], [4, 'D', 0, null],
      [null, 'Итого:', 100, null],
    ]);
    expect(out).toMatchObject({
      written: 1, priceRows: 1, textPriceRows: [3, 4, 5], textPriceCount: 3, totalRows: [6],
    });
  });

  test('ревью 2: буква в русской раскладке не ложится на названия и артикулы', () => {
    const rows = [['Наименование', 'Артикул', 'Опт'], ['A', 'AB-1', 100]];
    const far = fill(rows, { source: 'С', target: 'Е' });
    expect(far.out).toMatchObject({ status: 'filled', source: 'C', target: 'E', replaced: 0 });
    expect([far.cell(2, 1), far.cell(2, 2), far.cell(2, 5)]).toEqual(['A', 'AB-1', 200]);
    const code = fill([['Наименование', 'Код товара', 'Цена'], ['A', 'AB-1', 100]], {
      target: 'Код',
    });
    expect(code.out.status).toBe('ambiguous_column');
    expect(code.cell(2, 2)).toBe('AB-1');
  });

  test('ревью 2: телефон и год над шапкой не цены и при букве столбца', () => {
    for (const above of [['тел.', null, 89130000000], ['Прайс', null, 2026]]) {
      for (const title of ['Цена', 'Прайсовая']) {
        const { out, cell } = fill(
          [above, ['№', 'Наименование', title], [1, 'A', 100], [2, 'B', 200]], { source: 'C' },
        );
        expect(out).toMatchObject({ status: 'filled', written: 2, target: 'D' });
        expect([1, 2, 3, 4].map((row) => cell(row, 4))).toEqual([null, 'РРЦ', 200, 400]);
      }
    }
    // Подпись с цифрой и прочерк в ценах: строки выше прочерка не шапка
    for (const [title, gap] of [['С НДС 22%', '-'], ['Тариф 2026', 'нет'], ['Столбец 3', '-']]) {
      const rows = [['№', 'Наименование', title ?? ''], [1, 'A', 100], [2, 'B', 200],
        [3, 'C', gap ?? ''], [4, 'D', 400]];
      const { out, cell } = fill(rows, { source: 'C' });
      expect(out).toMatchObject({ status: 'filled', written: 3 });
      expect([1, 2, 3, 4, 5].map((row) => cell(row, 4))).toEqual(['РРЦ', 200, 400, null, 800]);
      const phone = fill([['тел.', null, 89130000000], ...rows], { source: 'C' });
      expect(phone.out).toMatchObject({ written: 3 });
      expect([phone.cell(1, 4), phone.cell(2, 4)]).toEqual([null, 'РРЦ']);
    }
    // Подписи у столбца нет: первая строка таблицы не теряется
    const bare = fill([['A', 1, 100], ['B', 2, 'договорная'], ['C', 3, 300]], { source: 'C' });
    expect(bare.out).toMatchObject({ written: 2, textPriceCount: 1 });
  });

  test('ревью 2: «столбец H» и кириллица, как и буква, считаются на одном листе', () => {
    for (const source of ['H', 'столбец H', 'Н']) {
      const book = new PriceWorkbook(pricelist());
      const out = fillSheet(book, 'Лист1', { ...base, source, target: 'столбец J' });
      expect(out).toMatchObject({ source: 'H', target: 'J', byLetter: true });
    }
    const book = new PriceWorkbook(pricelist());
    expect(fillSheet(book, 'Лист1', { ...base, target: 'Новая' }).byLetter).toBe(false);
  });
});

describe('ревью 1: два вызова в одном ходе и листы без расчёта', () => {
  const FILL = { source: 'H', target: 'J', byColumn: { column: 'I', rules: RULES } };

  async function turn(calls: (path: string) => object[]) {
    const { path } = await deps.intake.put(EMPLOYEE_THREAD, 'Прайс.xlsx', pricelist());
    configureTurnFileBuffer({ enabled: true });
    const { sendFile } = deps.chat;
    const buffered = turnFileChat({
      onEvent: (handler) => deps.chat.onEvent(handler),
      reply: (thread, message, key) => deps.chat.reply(thread, message, key),
      sendFile,
    });
    deps.chat.sendFile = buffered.sendFile;
    const store = createTurnFileStore();
    try {
      await runInTurnFileStore(store, async () => {
        for (const value of calls(path)) {
          const out = await updatePriceSheet.execute(input(value), deps, ctx);
          expect(out.status).toBe('sent');
        }
      });
      await flushTurnFiles(store, 'ok');
    } finally {
      resetTurnFileBufferForTests();
    }
  }

  for (const second of ['path', 'last'] as const) {
    test(`расчёт, затем шапка (${second}): в одном файле и то, и другое`, async () => {
      await turn((path) => [
        { path, fills: [FILL] }, { path: second === 'path' ? path : 'last', header: HEADER },
      ]);
      expect(sent).toHaveLength(1);
      expect(column(TARGET, HEADER_ROWS).get(FIRST_ROW))
        .toBe(roundPrice(priceAt(FIRST_ROW) * 1.92));
    });
  }

  test('исправленный расчёт того же столбца заменяет прежний, а не идёт поверх', async () => {
    const own = { source: 'H', target: 'H' };
    await turn((path) => [
      { path, fills: [{ ...own, steps: ['*3'] }] }, { path, fills: [{ ...own, steps: ['*2'] }] },
    ]);
    expect(column(PRICE).get(FIRST_ROW)).toBe(roundPrice(priceAt(FIRST_ROW) * 2));
  });

  test('второй вызов только с округлением дополняет расчёт, а не стирает наценку', async () => {
    const own = { source: 'H', target: 'H' };
    const round = { to: 10, mode: 'up' } as const;
    const steps = ['+10%'];
    for (const [first, second] of [[{ steps }, { round }], [{ round }, { steps }]]) {
      sent = [];
      await turn((path) => [
        { path, fills: [{ ...own, ...first }] }, { path, fills: [{ ...own, ...second }] },
      ]);
      expect(column(PRICE).get(FIRST_ROW))
        .toBe(roundTo(priceAt(FIRST_ROW) * 1.1, { step: 10, mode: 'up' }));
    }
  });

  test('цена после расчёта не больше нуля у всех: причина названа, файл не уходит', async () => {
    const out = await update({ fills: [{ source: 'H', target: 'H', steps: ['-1000000 руб'] }] });
    expect(out).toMatchObject({ delivered: false });
    expect(out.message).toContain('не больше нуля');
  });

  test('лист без нужного столбца назван в ответе', async () => {
    const out = await update({ fills: [FILL] });
    expect(out.message).toContain('Листы без изменений: «наборы»');
  });

  test('в новом прайсе «120 ₽/кг» остаётся текстом, лишнее значение строки - ошибка', async () => {
    const table = {
      fileName: 'a', header: HEADER, columns: ['Товар', 'Цена'], rows: [['A', '120 ₽/кг']],
    };
    const run = (value: object) =>
      createPriceTable.execute(createPriceTable.inputSchema.parse(value), deps, ctx);
    await run(table);
    const book = new PriceWorkbook(sent[0]?.bytes ?? new Uint8Array());
    expect(book.cells(book.sheets[0] ?? '').some(({ value }) => value === '120 ₽/кг')).toBe(true);
    await expect(run({ ...table, rows: [['A', 1, 2]] })).rejects.toThrow('значений больше');
  });
});
