import { describe, expect, test } from 'bun:test';
import { DomainError } from '@business-ai/core';
import type { ExportedFile, TableExporter, TableFormat, TableSheet } from '@business-ai/core';
import {
  StyledTableExporter,
  projectTableExporter,
  xlsxFileName,
} from '../../src/adapters/styled-table-exporter';
import { buildXlsxWorkbook } from '../../src/adapters/xlsx-core';
import {
  TABLE_LAYOUT,
  excelDate,
  fitColumnWidth,
  resolveColumnKind,
  wrappedLines,
  wrappedRowHeight,
  fitRowHeights,
  TABLE_STYLES,
  type StyledTableSheet,
} from '../../src/adapters/xlsx-table-style';
import {
  checkXlsxStyle,
  parseSheetRows,
  readXlsxParts,
  xlsxSheets,
  type ParsedCell,
} from './xlsx-style-check';

/** Общий слой оформления xlsx (patch-142): вид колонок, ширины, высоты, имена, csv. */

/** Число Excel для 08.12.2026: дней от 30.12.1899. */
const SERIAL_2026_12_08 = 46_364;
const HALF_DAY = 0.5;
const LONG_TEXT = 'Описание продукции поставщика с материалами и технологиями. '.repeat(12);

/** Экспортёр csv платформы для проверки: запоминает, что ему передали. */
class CsvSpy implements TableExporter {
  calls: Array<{ sheets: readonly TableSheet[]; format: TableFormat; fileName: string }> = [];
  async export(
    sheets: readonly TableSheet[],
    format: TableFormat,
    fileName: string,
  ): Promise<ExportedFile> {
    this.calls.push({ sheets, format, fileName });
    return { fileName, mimeType: 'text/csv', bytes: new Uint8Array([1]) };
  }
}

async function build(sheets: readonly TableSheet[]): Promise<Map<string, string>> {
  const file = await new StyledTableExporter(new CsvSpy()).export(sheets, 'xlsx', 'Файл');
  expect(checkXlsxStyle(file.bytes)).toEqual([]);
  return readXlsxParts(file.bytes);
}

/** Ячейки листа по адресу. */
function cellsOf(parts: Map<string, string>, sheet = 0): Map<string, ParsedCell> {
  const xml = xlsxSheets(parts)[sheet]?.xml ?? '';
  return new Map(parseSheetRows(xml).flatMap(({ cells }) => cells.map((c) => [c.ref, c])));
}

/** Код числового формата стиля ячейки. */
function formatCode(parts: Map<string, string>, style: number): string {
  const styles = parts.get('xl/styles.xml') ?? '';
  const xfs = /<cellXfs[^>]*>(.*?)<\/cellXfs>/s.exec(styles)?.[1] ?? '';
  const xf = [...xfs.matchAll(/<xf [^>]*?(?:\/>|>.*?<\/xf>)/gs)][style]?.[0] ?? '';
  const id = /numFmtId="(\d+)"/.exec(xf)?.[1] ?? '';
  const custom = new RegExp(`numFmtId="${id}" formatCode="([^"]*)"`).exec(styles)?.[1];
  return custom ?? `builtin:${id}`;
}

const SUPPLIERS: StyledTableSheet = {
  name: 'Поставщики',
  columns: ['ИНН', 'Телефон', 'Артикул', 'Код ОКПД', 'Цена', 'Остаток', 'Дата прайса', 'Описание'],
  rows: [
    ['0012345678', 70000000001, 501, '0123', 1500, 12000, '08.12.2026', LONG_TEXT],
    [7701234567, '+7 000 000-00-02', 'A-17', 12, 99.9, 3, '2026-12-01', 'коротко'],
  ],
};

describe('общий вид xlsx проекта', () => {
  test('шапка выделена и закреплена, перенос, ширины в пределах, высота по переносу', async () => {
    const parts = await build([SUPPLIERS]);
    const xml = xlsxSheets(parts)[0]?.xml ?? '';
    expect(xml).toContain('<pane ySplit="1" topLeftCell="A2" activePane="bottomLeft"');
    const rows = parseSheetRows(xml);
    // Длинное описание на потолке ширины и строка выше обычной - по числу строк переноса.
    expect(xml).toContain(`<col min="8" max="8" width="${TABLE_LAYOUT.widthMax}"`);
    const lines = wrappedLines(LONG_TEXT, TABLE_LAYOUT.widthMax);
    expect(lines).toBeGreaterThan(10);
    expect(rows[1]?.height).toBe(lines * TABLE_LAYOUT.lineHeight + TABLE_LAYOUT.rowPadding);
    // Короткая строка - обычной высоты.
    expect(rows[2]?.height).toBeUndefined();
  });

  test('ИНН, телефоны, артикулы и коды - текстом, даже если пришли числом', async () => {
    const cells = cellsOf(await build([SUPPLIERS]));
    for (const ref of ['A2', 'B2', 'C2', 'D2', 'A3', 'B3', 'C3', 'D3']) {
      expect(cells.get(ref)?.number).toBeUndefined();
    }
    expect(cells.get('A2')?.text).toBe('0012345678');
    expect(cells.get('B2')?.text).toBe('70000000001');
    expect(cells.get('A3')?.text).toBe('7701234567');
    expect(cells.get('D3')?.text).toBe('12');
  });

  test('деньги, количества и даты - числами в своём формате', async () => {
    const parts = await build([SUPPLIERS]);
    const cells = cellsOf(parts);
    expect(cells.get('E2')?.number).toBe(1500);
    expect(formatCode(parts, cells.get('E2')?.style ?? 0)).toBe('builtin:4');
    expect(formatCode(parts, cells.get('E3')?.style ?? 0)).toBe('builtin:4');
    expect(formatCode(parts, cells.get('F2')?.style ?? 0)).toBe('builtin:3');
    expect(cells.get('G2')?.number).toBe(SERIAL_2026_12_08);
    expect(formatCode(parts, cells.get('G2')?.style ?? 0)).toBe('dd.mm.yyyy');
    expect(formatCode(parts, cells.get('G3')?.style ?? 0)).toBe('dd.mm.yyyy');
  });

  test('год - числом без разделителя разрядов («2001», не «2 001»)', async () => {
    const parts = await build([{ name: 'Лист', columns: ['Год основания'], rows: [[2001]] }]);
    const cell = cellsOf(parts).get('A2');
    expect(cell?.number).toBe(2001);
    expect(formatCode(parts, cell?.style ?? 0)).toBe('builtin:1');
  });

  test('лист «Параметр / Значение»: числа - числами, строки-числа и даты - текстом', async () => {
    const info: TableSheet = {
      name: 'Заявка',
      columns: ['Параметр', 'Значение'],
      rows: [
        ['Поставщиков', 5],
        ['Коэффициент', 1.25],
        ['Номер в тексте', '00123'],
        ['Дата', '08.12.2026'],
        ['Отмечено', true],
        ['Пусто', null],
      ],
    };
    const parts = await build([info]);
    const cells = cellsOf(parts);
    expect(cells.get('B2')?.number).toBe(5);
    expect(cells.get('B3')?.number).toBe(1.25);
    expect(formatCode(parts, cells.get('B3')?.style ?? 0)).toBe('#,##0.00##');
    expect(cells.get('B4')?.text).toBe('00123');
    expect(cells.get('B5')?.text).toBe('08.12.2026');
    expect(cells.get('B6')?.text).toBe('да');
    expect(cells.get('B7')?.text).toBeUndefined();
    expect(cells.get('B7')?.number).toBeUndefined();
  });

  test('подсказка вида сильнее вывода; чужое значение подсказки не мешает', async () => {
    const sheet = {
      name: 'Лист',
      columns: ['Количество', 'Примечание', 'Сумма', 'Когда', 'Прочее'],
      rows: [[5, 'кратко', 7, '01.12.2026', 3]],
      columnKinds: ['text', 'longText', 'money', 'date', 'неизвестно'],
    };
    const parts = await build([sheet]);
    const cells = cellsOf(parts);
    expect(cells.get('A2')?.text).toBe('5');
    expect(xlsxSheets(parts)[0]?.xml).toContain(
      `<col min="2" max="2" width="${TABLE_LAYOUT.widthMax}"`,
    );
    expect(formatCode(parts, cells.get('C2')?.style ?? 0)).toBe('builtin:4');
    expect(cells.get('D2')?.number).toBe(SERIAL_2026_12_08 - 7);
    expect(formatCode(parts, cells.get('E2')?.style ?? 0)).toBe('builtin:3');
  });

  test('вид колонки по названию и значениям', () => {
    expect(resolveColumnKind('ИНН поставщика', [7701234567])).toBe('text');
    expect(resolveColumnKind('Мобильный телефон', [79000000000])).toBe('text');
    expect(resolveColumnKind('Номер импорта', [17])).toBe('text');
    // Деньги раньше правила текста: «счёт» и «код» в названии денежной колонки.
    expect(resolveColumnKind('Сумма по счёту', [100])).toBe('money');
    expect(resolveColumnKind('Код Групп: цена', [100])).toBe('money');
    expect(resolveColumnKind('№', [1, 2, null, ''])).toBe('number');
    expect(resolveColumnKind('Год основания', [2001])).toBe('year');
    expect(resolveColumnKind('Было', [10])).toBe('money');
    expect(resolveColumnKind('Годовой оборот', [5])).toBe('number');
    expect(resolveColumnKind('Срок', ['08.12.2026', '2026-12-09 10:30'])).toBe('date');
    expect(resolveColumnKind('Срок', ['08.12.2026', 'нет данных'])).toBe('mixed');
    expect(resolveColumnKind('Пусто', [null, ''])).toBe('mixed');
  });

  test('даты: только существующие, без часового пояса', () => {
    expect(excelDate('08.12.2026')).toEqual({ serial: SERIAL_2026_12_08, withTime: false });
    expect(excelDate('2026-12-08 12:00')).toEqual({
      serial: SERIAL_2026_12_08 + HALF_DAY,
      withTime: true,
    });
    for (const text of ['31.02.2026', '2026-12-08T10:00:00Z', '8.12.2026', '08.12.2026 25:00']) {
      expect(excelDate(text)).toBeNull();
    }
  });

  test('ширина по содержимому в пределах; перенос и высота считаются одной мерой', () => {
    const { widthMin, widthMax } = TABLE_LAYOUT;
    expect(fitColumnWidth('№', [1])).toBe(widthMin);
    expect(fitColumnWidth('Описание', [500])).toBe(widthMax);
    const width = fitColumnWidth('Поставщик', [20]);
    expect(wrappedLines('я'.repeat(20), width)).toBe(1);
    expect(wrappedLines('а б\nв', width)).toBe(2);
    expect(wrappedLines('я'.repeat(200), widthMax)).toBeGreaterThan(3);
    expect(wrappedRowHeight([{ text: 'коротко', width }])).toBeUndefined();
    expect(wrappedRowHeight([{ text: 'x\n'.repeat(1000), width }])).toBe(
      TABLE_LAYOUT.rowMaxHeight,
    );
  });

  test('высоты листа ядра: только текст с рамкой в видимых колонках, жирный шире', () => {
    const long = 'слово '.repeat(40);
    const sheet = fitRowHeights(
      {
        name: 'Анкета',
        columns: [{ width: 20, style: 'text' }, { width: 20, hidden: true, style: 'text' }],
        rows: [
          { cells: [{ value: long, style: 'note' }] },
          { cells: [{ value: 'a', style: 'text' }, { value: long, style: 'text' }] },
          { cells: [{ value: long, style: 'text' }] },
          { cells: [{ value: 'я'.repeat(15), style: 'header' }] },
          { cells: [{ value: 'я'.repeat(15), style: 'text' }] },
        ],
        frozenRows: 1,
        frozenColumns: 0,
      },
      TABLE_STYLES,
    );
    const heights = sheet.rows.map((row) => row.height);
    expect(heights[0]).toBeUndefined();
    expect(heights[1]).toBeUndefined();
    expect(heights[2]).toBeGreaterThan(TABLE_LAYOUT.lineHeight * 2);
    expect(heights[3]).toBe(TABLE_LAYOUT.lineHeight * 2 + TABLE_LAYOUT.rowPadding);
    expect(heights[4]).toBeUndefined();
  });

  test('имена листов как у платформы: без запрещённых знаков, до 31, без повторов', async () => {
    const sheet = (name: string): TableSheet => ({ name, columns: ['a'], rows: [] });
    const parts = await build([
      sheet('Цены [опт]: 1/2'),
      sheet('Лист'),
      sheet('лист'),
      sheet('я'.repeat(40)),
    ]);
    expect(xlsxSheets(parts).map(({ name }) => name)).toEqual([
      'Цены _опт__ 1_2',
      'Лист',
      'лист (2)',
      'я'.repeat(31),
    ]);
  });

  test('имя файла как у сервиса платформы', () => {
    expect(xlsxFileName('Шорт-лист_кружки.xlsx')).toBe('Шорт-лист_кружки.xlsx');
    expect(xlsxFileName('папка/Карточки «А».XLSX')).toBe('Карточки _А_.xlsx');
    expect(xlsxFileName(' . ')).toBe('export.xlsx');
    expect(xlsxFileName('я'.repeat(200))).toBe(`${'я'.repeat(120)}.xlsx`);
  });

  test('csv собирает экспортёр платформы, подсказки ему не уходят', async () => {
    const csv = new CsvSpy();
    const sheet = { name: 'Лист', columns: ['a'], rows: [['1']], columnKinds: ['text'] };
    const file = await new StyledTableExporter(csv).export([sheet], 'csv', 'выгрузка');
    expect(file.mimeType).toBe('text/csv');
    expect(csv.calls).toHaveLength(1);
    expect(csv.calls[0]?.sheets[0]).toEqual({ name: 'Лист', columns: ['a'], rows: [['1']] });
  });

  test('пределы платформы: нет листов, строка другой длины - invalid_input до сборки', async () => {
    const exporter = new StyledTableExporter(new CsvSpy());
    await expect(exporter.export([], 'xlsx', 'a')).rejects.toBeInstanceOf(DomainError);
    const crooked = { name: 'Лист', columns: ['a', 'b'], rows: [['1']] };
    await expect(exporter.export([crooked], 'xlsx', 'a')).rejects.toMatchObject({
      code: 'invalid_input',
    });
  });

  test('одинаковые данные - одинаковый файл; один экспортёр проекта на платформенный', async () => {
    const exporter = new StyledTableExporter(new CsvSpy());
    const first = await exporter.export([SUPPLIERS], 'xlsx', 'a');
    const second = await exporter.export([SUPPLIERS], 'xlsx', 'a');
    expect(first.bytes).toEqual(second.bytes);
    const platform = new CsvSpy();
    expect(projectTableExporter(platform)).toBe(projectTableExporter(platform));
    const own = projectTableExporter(platform);
    expect(projectTableExporter(own)).toBe(own);
  });

  test('проверка оформления ловит книгу без оформления', () => {
    // Как у голого экспортёра: без закрепления, переноса, заливки шапки и формата чисел.
    const plain = { framed: false, numberFormat: 0 };
    const bare = buildXlsxWorkbook({ plain }, [
      {
        name: 'Голый',
        columns: [{ width: 100, style: 'plain' }],
        rows: [
          { cells: [{ value: 'Шапка', style: 'plain' }] },
          { cells: [{ value: 5, style: 'plain' }] },
          { cells: [{ value: 'две\nстроки', style: 'plain' }] },
        ],
        frozenRows: 0,
        frozenColumns: 0,
      },
    ]);
    const problems = checkXlsxStyle(bare).join('\n');
    for (const what of ['не закреплена', 'ширина', 'шапка', 'без переноса', 'число без формата']) {
      expect(problems).toContain(what);
    }
    expect(problems).toContain('текст не в текстовом формате');
  });
});
