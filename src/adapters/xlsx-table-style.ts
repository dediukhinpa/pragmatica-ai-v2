import type { TableCell, TableSheet } from '@business-ai/core';
import {
  buildXlsxWorkbook,
  excelSheetNames,
  XLSX_ROW_MAX_HEIGHT,
  XLSX_TEXT_FORMAT,
  type XlsxCell,
  type XlsxCellFormat,
  type XlsxColumn,
  type XlsxPalette,
  type XlsxRow,
  type XlsxSheet,
} from './xlsx-core';

/**
 * Общий вид таблиц Excel проекта (patch-142, требование владельца 08.12): шапка выделена и
 * закреплена, текст переносится, ширина колонок по содержимому с потолком, высота строк по
 * переносу, числа, деньги и даты в своём формате. ИНН, коды, артикулы, телефоны и номера -
 * текстом (по названию колонки или подсказке), строки вообще никогда не превращаются в числа.
 * Вид колонки берётся из необязательной подсказки, иначе из названия и значений.
 */

/** Цвета палитры (те же, что у анкеты patch-141). */
const COLOR_HEADER = 'FFD9E1F2';
const COLOR_EMPTY = 'FFFFF2CC';
const COLOR_SERVICE = 'FFF2F2F2';
const COLOR_SERVICE_FONT = 'FF808080';
const COLOR_EXAMPLE = 'FFE2EFDA';
const FONT_SIZE_TITLE = 16;
const FONT_SIZE_SECTION = 12;
/** Встроенные форматы Excel: `0` (год без разделителя разрядов), `#,##0` и `#,##0.00`. */
const FORMAT_PLAIN_INTEGER = 1;
const FORMAT_INTEGER = 3;
const FORMAT_MONEY = 4;
/** Свои форматы: дробное без лишних нулей, дата и дата со временем. */
const FORMAT_DECIMAL = '#,##0.00##';
const FORMAT_DATE = 'dd.mm.yyyy';
const FORMAT_DATE_TIME = 'dd.mm.yyyy hh:mm';

const framedText = (extra: Partial<XlsxCellFormat> = {}): XlsxCellFormat => ({
  framed: true,
  numberFormat: XLSX_TEXT_FORMAT,
  ...extra,
});
const framedNumber = (numberFormat: number | string): XlsxCellFormat => ({
  framed: true,
  numberFormat,
});

/**
 * Палитра проекта. Первые восемь стилей и их порядок - как у анкеты patch-141 (анкета берёт их
 * отсюда же); дальше - числа и даты таблиц. Новые стили добавлять только в конец.
 */
export const TABLE_STYLES = {
  header: framedText({ font: { bold: true }, fill: COLOR_HEADER }),
  text: framedText(),
  empty: framedText({ fill: COLOR_EMPTY }),
  service: framedText({ font: { color: COLOR_SERVICE_FONT }, fill: COLOR_SERVICE }),
  title: {
    framed: false,
    numberFormat: XLSX_TEXT_FORMAT,
    font: { bold: true, size: FONT_SIZE_TITLE },
  },
  section: {
    framed: false,
    numberFormat: XLSX_TEXT_FORMAT,
    font: { bold: true, size: FONT_SIZE_SECTION },
  },
  note: { framed: false, numberFormat: XLSX_TEXT_FORMAT },
  example: framedText({ font: { italic: true }, fill: COLOR_EXAMPLE }),
  integer: framedNumber(FORMAT_INTEGER),
  decimal: framedNumber(FORMAT_DECIMAL),
  money: framedNumber(FORMAT_MONEY),
  date: framedNumber(FORMAT_DATE),
  dateTime: framedNumber(FORMAT_DATE_TIME),
  year: framedNumber(FORMAT_PLAIN_INTEGER),
} as const satisfies XlsxPalette<string>;

/** Имя стиля палитры проекта. */
export type TableStyleName = keyof typeof TABLE_STYLES;

/**
 * Подсказка вида колонки: текст, длинный текст (колонка сразу на потолке ширины), число, деньги,
 * дата. Без подсказки вид выводится из названия колонки и значений.
 */
export type ColumnKind = 'text' | 'longText' | 'number' | 'money' | 'date';

const COLUMN_KINDS: ReadonlySet<string> = new Set<ColumnKind>([
  'text',
  'longText',
  'number',
  'money',
  'date',
]);

/**
 * Лист таблицы с необязательными подсказками (по колонке; `undefined` - вывести). Порт
 * `TableExporter` их не знает: поле лишнее для него и читается только этим слоем.
 */
export interface StyledTableSheet extends TableSheet {
  readonly columnKinds?: readonly (ColumnKind | undefined)[];
}

/** Пределы раскладки; экспортированы для проверок оформления. */
export const TABLE_LAYOUT = {
  /** Ширина колонки в знаках: не уже и не шире. */
  widthMin: 8,
  widthMax: 60,
  /** Запас ширины на поля ячейки. */
  widthPadding: 2,
  /** Название колонки расширяет её не больше чем до этого (дальше шапка переносится). */
  headerSoftMax: 20,
  /** Высота строки текста Calibri 11 и поля ячейки, пт. */
  lineHeight: 15,
  rowPadding: 3,
  rowMaxHeight: XLSX_ROW_MAX_HEIGHT,
  /** Знаков в строке на единицу ширины (с запасом: кириллица шире цифры «0»). */
  charsPerWidth: 0.9,
  /** Жирная шапка шире обычного текста. */
  boldWidthFactor: 1.1,
} as const;

/** Длина даты и даты со временем в ячейке, знаков. */
const DATE_CHARS = 10;
const DATE_TIME_CHARS = 16;
/** Запас ширины числа на разделители разрядов и копейки. */
const NUMBER_GROUP_SIZE = 3;
const MONEY_FRACTION_CHARS = 3;

/** Слова названий колонок, значения которых всегда текст: идентификаторы, коды, телефоны. */
const TEXT_HEADER_WORDS = [
  'инн',
  'кпп',
  'огрн\\p{L}*',
  'бик',
  'окпо',
  'оквэд',
  'код\\p{L}*',
  'артикул\\p{L}*',
  'sku',
  'телефон\\p{L}*',
  'тел',
  'phone',
  'индекс',
  'р/с',
  'к/с',
  'сч[её]т\\p{L}*',
  'номер\\p{L}*',
  'id',
];
const TEXT_HEADER = new RegExp(
  `(?:^|[^\\p{L}])(?:${TEXT_HEADER_WORDS.join('|')})(?=$|[^\\p{L}])`,
  'iu',
);
/** Колонки с деньгами; «Было» и «Стало» - цены журнала изменений прайса. */
const MONEY_HEADER = /цен[аыуе]|стоимост|сумм[аыу]|руб|₽|ндс|бюджет|оплат|^было$|^стало$/iu;
/** Колонки с годом: число без разделителя разрядов («2001», не «2 001»). */
const YEAR_HEADER = /(?:^|[^\p{L}])(?:год|year)(?=$|[^\p{L}])/iu;

/** Сутки в мс и начало счёта дат Excel (30.12.1899, с учётом ошибки 1900 года). */
const MS_PER_DAY = 86_400_000;
const EXCEL_EPOCH_MS = Date.UTC(1899, 11, 30);
const SECONDS_PER_DAY = 86_400;
const SECONDS_PER_HOUR = 3_600;
const SECONDS_PER_MINUTE = 60;
const DATE_MIN_YEAR = 1900;
const DATE_MAX_YEAR = 9999;
const MAX_HOUR = 23;
const MAX_MINUTE = 59;
/** Дата `дд.мм.гггг` или `гггг-мм-дд`, по желанию время `чч:мм[:сс]`; без часового пояса. */
const DATE_RU = /^(\d{2})\.(\d{2})\.(\d{4})(?: (\d{2}):(\d{2})(?::(\d{2}))?)?$/u;
const DATE_ISO = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2}))?)?$/u;

/** Дата из текста: число Excel и есть ли время; не дата или несуществующий день - null. */
export function excelDate(text: string): { serial: number; withTime: boolean } | null {
  const ru = DATE_RU.exec(text);
  const iso = ru === null ? DATE_ISO.exec(text) : null;
  const parts = ru === null ? iso : [ru[0], ru[3], ru[2], ru[1], ru[4], ru[5], ru[6]];
  if (parts === null || parts === undefined) return null;
  const [year, month, day, hour, minute, second] = parts.slice(1).map((part) => Number(part ?? 0));
  if (year === undefined || month === undefined || day === undefined) return null;
  if (year < DATE_MIN_YEAR || year > DATE_MAX_YEAR) return null;
  const ms = Date.UTC(year, month - 1, day);
  const back = new Date(ms);
  if (back.getUTCMonth() !== month - 1 || back.getUTCDate() !== day) return null;
  const [h, m, s] = [hour ?? 0, minute ?? 0, second ?? 0];
  if (h > MAX_HOUR || m > MAX_MINUTE || s > MAX_MINUTE) return null;
  const seconds = h * SECONDS_PER_HOUR + m * SECONDS_PER_MINUTE + s;
  return {
    serial: (ms - EXCEL_EPOCH_MS) / MS_PER_DAY + seconds / SECONDS_PER_DAY,
    withTime: parts[4] !== undefined,
  };
}

/**
 * Вид колонки после вывода: `mixed` - значения разного рода (лист «Параметр / Значение»): числа
 * остаются числами, строки - текстом.
 */
export type ResolvedColumnKind = ColumnKind | 'mixed' | 'year';

/**
 * Вид колонки: подсказка; иначе числа под названием с деньгами - деньги (раньше правила текста:
 * «Сумма по счёту», «Код Групп: цена»); иначе название идентификатора - текст; иначе по значениям.
 */
export function resolveColumnKind(
  header: string,
  values: readonly TableCell[],
  hint?: ColumnKind,
): ResolvedColumnKind {
  if (hint !== undefined) return hint;
  const filled = values.filter((value) => value !== null && value !== '');
  const numbers = filled.length > 0 && filled.every((value) => typeof value === 'number');
  if (numbers && MONEY_HEADER.test(header)) return 'money';
  if (numbers && YEAR_HEADER.test(header)) return 'year';
  if (TEXT_HEADER.test(header)) return 'text';
  if (numbers) return 'number';
  if (filled.length > 0 && filled.every((v) => typeof v === 'string' && excelDate(v) !== null)) {
    return 'date';
  }
  return 'mixed';
}

/** Подсказки листа, если они есть и понятны (чужое значение - как без подсказки). */
function hintsOf(sheet: TableSheet): readonly (ColumnKind | undefined)[] {
  const raw: unknown = (sheet as { columnKinds?: unknown }).columnKinds;
  if (!Array.isArray(raw)) return [];
  return raw.map((kind: unknown) =>
    typeof kind === 'string' && COLUMN_KINDS.has(kind) ? (kind as ColumnKind) : undefined,
  );
}

/** Ячейка в своём виде: значение и стиль. */
function styledCell(cell: TableCell, kind: ResolvedColumnKind): XlsxCell<TableStyleName> {
  if (cell === null || cell === '') return { value: '', style: bodyStyle(kind) };
  if (typeof cell === 'boolean') return { value: cell ? 'да' : 'нет', style: 'text' };
  if (typeof cell === 'number') {
    // Идентификаторы и коды числом не пишутся: Excel съел бы нули в начале и показал бы 1E+15.
    if (kind === 'text' || kind === 'longText' || !Number.isFinite(cell)) {
      return { value: String(cell), style: 'text' };
    }
    if (kind === 'money') return { value: cell, style: 'money' };
    if (kind === 'year') return { value: cell, style: 'year' };
    return { value: cell, style: Number.isInteger(cell) ? 'integer' : 'decimal' };
  }
  if (kind === 'date') {
    const date = excelDate(cell);
    if (date !== null) return { value: date.serial, style: date.withTime ? 'dateTime' : 'date' };
  }
  return { value: cell, style: 'text' };
}

/** Стиль пустых ячеек колонки: новые значения сотрудника получают вид колонки. */
function bodyStyle(kind: ResolvedColumnKind): TableStyleName {
  if (kind === 'money') return 'money';
  if (kind === 'year') return 'year';
  if (kind === 'number') return 'integer';
  if (kind === 'date') return 'date';
  return 'text';
}

/** Сколько знаков занимает значение ячейки в одну строку (самая длинная строка текста). */
function shownChars(cell: XlsxCell<TableStyleName>): number {
  if (typeof cell.value === 'string') return longestLine(cell.value);
  if (cell.style === 'date') return DATE_CHARS;
  if (cell.style === 'dateTime') return DATE_TIME_CHARS;
  const digits = String(Math.trunc(Math.abs(cell.value))).length;
  const groups = Math.floor((digits - 1) / NUMBER_GROUP_SIZE);
  if (cell.style === 'year') return digits;
  const fraction = cell.style === 'integer' ? 0 : MONEY_FRACTION_CHARS;
  return digits + groups + fraction + (cell.value < 0 ? 1 : 0);
}

function charCount(text: string): number {
  return Array.from(text).length;
}

function longestLine(text: string): number {
  return Math.max(0, ...text.split('\n').map(charCount));
}

function longestWord(text: string): number {
  return Math.max(0, ...text.split(/\s+/u).map(charCount));
}

/**
 * Ширина колонки по содержимому: самая длинная строка значений, название - до мягкого предела
 * (длиннее - переносится по словам), с запасом на поля; в пределах [widthMin, widthMax].
 */
export function fitColumnWidth(
  header: string,
  shown: readonly number[],
  kind: ResolvedColumnKind = 'mixed',
): number {
  const { widthMin, widthMax, widthPadding, headerSoftMax, charsPerWidth } = TABLE_LAYOUT;
  if (kind === 'longText') return widthMax;
  const headerNeed = Math.max(longestWord(header), Math.min(charCount(header), headerSoftMax));
  // Та же мера, что у переноса (`wrappedLines`): текст во всю ширину помещается в одну строку.
  const need = Math.ceil(Math.max(headerNeed, ...shown) / charsPerWidth) + widthPadding;
  return Math.min(widthMax, Math.max(widthMin, need));
}

/** Сколько строк займёт текст в колонке ширины `width` при переносе по словам. */
export function wrappedLines(text: string, width: number, widthFactor = 1): number {
  const { widthPadding, charsPerWidth } = TABLE_LAYOUT;
  // Запас ширины - поля ячейки, остальное занимает текст.
  const usable = (width - widthPadding) * charsPerWidth;
  const perLine = Math.max(1, Math.floor(usable / widthFactor));
  // Быстрый путь: короткая строка без переносов (большинство ячеек больших выгрузок).
  if (text.length <= perLine && !text.includes('\n')) return 1;
  let lines = 0;
  for (const paragraph of text.split('\n')) {
    let used = 0;
    let count = 1;
    for (const word of paragraph.split(/\s+/u).filter((part) => part !== '')) {
      const length = charCount(word);
      if (used > 0 && used + 1 + length <= perLine) {
        used += 1 + length;
        continue;
      }
      if (used > 0) count += 1;
      // Слово длиннее строки Excel рвёт посередине.
      count += Math.ceil(length / perLine) - 1;
      used = length % perLine === 0 ? perLine : length % perLine;
    }
    lines += count;
  }
  return Math.max(1, lines);
}

/** Высота строки по переносу (пт); строка в одну линию - без своей высоты. Жирный текст шире. */
export function wrappedRowHeight(
  cells: readonly { text: string; width: number; bold?: boolean }[],
): number | undefined {
  const lines = Math.max(
    1,
    ...cells.map(({ text, width, bold }) =>
      wrappedLines(text, width, bold === true ? TABLE_LAYOUT.boldWidthFactor : 1),
    ),
  );
  if (lines <= 1) return undefined;
  const { lineHeight, rowPadding, rowMaxHeight } = TABLE_LAYOUT;
  return Math.min(rowMaxHeight, lines * lineHeight + rowPadding);
}

/**
 * Высоты строк листа ядра по переносу: текст в ячейках с рамкой (у них перенос) по ширинам
 * колонок; скрытые колонки и пояснения без рамки высоту не задают. Общая для таблиц, анкеты и
 * файла карточек: лист с готовыми ширинами и стилями -> тот же лист с высотами.
 */
export function fitRowHeights<S extends string>(
  sheet: XlsxSheet<S>,
  palette: XlsxPalette<S>,
): XlsxSheet<S> {
  const rows = sheet.rows.map((row): XlsxRow<S> => {
    const cells = row.cells.flatMap((cell, index) => {
      const format = palette[cell.style];
      const column = sheet.columns[index];
      if (typeof cell.value !== 'string' || !format.framed) return [];
      if (column === undefined || column.hidden === true) return [];
      return [{ text: cell.value, width: column.width, bold: format.font?.bold === true }];
    });
    return { ...row, height: wrappedRowHeight(cells) };
  });
  return { ...sheet, rows };
}

/** Раскладка одного листа таблицы: шапка, виды колонок, ширины, высоты. */
export function layoutTableSheet(sheet: TableSheet, name: string): XlsxSheet<TableStyleName> {
  const hints = hintsOf(sheet);
  const kinds = sheet.columns.map((header, index) =>
    resolveColumnKind(
      header,
      sheet.rows.map((row) => row[index] ?? null),
      hints[index],
    ),
  );
  const body = sheet.rows.map((row) =>
    sheet.columns.map((_, index) => styledCell(row[index] ?? null, kinds[index] ?? 'mixed')),
  );
  const widths = sheet.columns.map((header, index) =>
    fitColumnWidth(
      header,
      body.map((cells) => (cells[index] === undefined ? 0 : shownChars(cells[index]))),
      kinds[index],
    ),
  );
  const header: XlsxRow<TableStyleName> = {
    cells: sheet.columns.map((title) => ({ value: title, style: 'header' })),
  };
  const columns: XlsxColumn<TableStyleName>[] = widths.map((width, index) => ({
    width,
    style: bodyStyle(kinds[index] ?? 'mixed'),
  }));
  const rows = [header, ...body.map((cells): XlsxRow<TableStyleName> => ({ cells }))];
  return fitRowHeights({ name, columns, rows, frozenRows: 1, frozenColumns: 0 }, TABLE_STYLES);
}

/** Книга xlsx из листов таблицы в общем виде проекта. */
export function buildStyledXlsx(sheets: readonly TableSheet[]): Uint8Array {
  const names = excelSheetNames(sheets.map((sheet) => sheet.name));
  return buildXlsxWorkbook(
    TABLE_STYLES,
    sheets.map((sheet, index) => layoutTableSheet(sheet, names[index] ?? sheet.name)),
  );
}
