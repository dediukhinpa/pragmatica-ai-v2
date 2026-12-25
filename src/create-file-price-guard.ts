import { chatThreadOf, DomainError, extensionOf } from '@business-ai/core';
import type { ToolContext } from '@business-ai/core';
import type { PricesDeps } from './agents/prices/deps';
import { parseSource } from './agents/prices/parse-cache';
import { openPriceSource } from './agents/prices/price-sources';
import { gridOf, normalize, TOTAL_ROW } from './price-sheet/fill';
import { PriceWorkbook } from './price-sheet/workbook';
import { turnSheetFile } from './price-sheet-tool';
import { lastTurnFileOf } from './turn-file-buffer';

/**
 * `createFile` не должен пересобирать прайс сотрудника (жалоба 23.12): в такой копии пропали
 * фото, объединения и формулы, а одно название и один заголовок изменились. Новый xlsx
 * сравнивается с последним отправленным файлом и присланными прайсами; сводки, выборки столбцов
 * и таблицы из pdf/docx проходят.
 */

/** Доля совпавших столбцов и строк, с которой таблица считается повтором прайса. */
const SAME_SHARE = 0.7;
/** Доля заполненных и взятых из прайса значений, отличающая новый столбец. */
const NEW_FILLED_SHARE = 0.5;
const CENTS = 100;
/** Объединение шире этой доли столбцов - баннер. */
const BANNER_SHARE = 0.5;
/** Подписи столбца порядковых номеров после normalize («№» становится пустой строкой). */
const ORDINAL_TITLE = /^(?:(?:n|номер)(?: п п)?|п п)$/u;
/** В прайсе меньше позиций сравнивать не с чем: совпадение было бы случайным. */
const MIN_POSITIONS = 3;
/** Столько последних присланных файлов смотрим. */
const MAX_INTAKE_FILES = 5;
const SHEET_EXTENSIONS = ['.xlsx', '.xls'];
/** Дальше этой строки шапку не ищем. */
const HEADER_SCAN_ROWS = 60;

/** Таблица листа: строки значений и число строк шапки. */
interface Table {
  rows: string[][];
  headerRows: number;
}

/** Вход `createFile` в той части, что сравнивается. */
export interface NewTable {
  kind: string;
  columns?: readonly string[] | undefined;
  rows?: ReadonlyArray<ReadonlyArray<string | number | null>> | undefined;
}

const isNumber = (value: string): boolean => /^-?[\d\s]+([.,]\d+)?$/.test(value.trim());

/** Листы xlsx: значения объединённой области стоят во всех её столбцах. */
function xlsxTables(bytes: Uint8Array): Table[] {
  const book = new PriceWorkbook(bytes);
  return book.sheets.map((sheet) => {
    const grid = gridOf(book, sheet);
    const rows = grid.rows.map((row) => {
      const out = Array.from({ length: grid.lastColumn }, () => '');
      for (const [col, { value }] of grid.byRow.get(row) ?? []) {
        if (value !== null && col <= grid.lastColumn) out[col - 1] = String(value);
      }
      if (row <= grid.headerEnd) {
        for (const area of grid.merged.filter((item) => item.top <= row && row <= item.bottom)) {
          const main = grid.byRow.get(area.top)?.get(area.left)?.value;
          if (main === null || main === undefined) continue;
          // Баннер над большей частью столбцов - название прайса, а не подпись столбца
          if (area.right - area.left + 1 > grid.lastColumn * BANNER_SHARE) {
            out[area.left - 1] = '';
            continue;
          }
          for (let col = area.left; col <= Math.min(area.right, grid.lastColumn); col += 1) {
            out[col - 1] = String(main);
          }
        }
      }
      return out;
    });
    return { rows, headerRows: grid.rows.filter((row) => row <= grid.headerEnd).length };
  });
}

/** Шапка разобранной таблицы: всё до первой строки с числом после строки с подписями. */
function headerRowsOf(rows: readonly string[][]): number {
  let titled = false;
  for (const [index, row] of rows.slice(0, HEADER_SCAN_ROWS).entries()) {
    const filled = row.filter((value) => value.trim() !== '');
    if (titled && filled.length > 1 && filled.some(isNumber)) return index;
    titled ||= filled.length > 1;
  }
  return Math.min(1, rows.length);
}

/** Значение для сравнения: число - до копеек, текст - без регистра и знаков. */
function keyOf(value: string): string {
  if (!isNumber(value)) return normalize(value);
  return String(Math.round(Number(value.replace(/\s/g, '').replace(',', '.')) * CENTS) / CENTS);
}

/** Новая таблица: подписи столбцов и значения каждой строки. */
interface Asked {
  columns: string[];
  rows: string[][];
}

/** Значения строк прайса под названиями и все его значения. */
function valuesOf(body: readonly string[][], nameCol: number, all: readonly string[][]): {
  own: Map<string, Set<string>>;
  any: Set<string>;
} {
  const own = new Map<string, Set<string>>();
  for (const row of body) {
    const name = keyOf(row[nameCol] ?? '');
    if (name === '' || isNumber(name)) continue;
    own.set(name, new Set([...(own.get(name) ?? []), ...row.map(keyOf)]));
  }
  return { own, any: new Set(all.flat().map(keyOf)) };
}

/** Столбец принёс новое: заполнен не меньше чем в половине строк, и значения не из прайса. */
function isNewColumn(
  col: number,
  rows: readonly string[][],
  { own, any }: ReturnType<typeof valuesOf>,
): boolean {
  const filled = rows.filter((row) => (row[col] ?? '') !== '');
  const taken = filled.filter((row) => {
    const value = row[col] ?? '';
    const source = row.map((cell) => own.get(cell)).find((found) => found !== undefined);
    // Число берётся только из своей строки: совпадение с чужой ценой случайно
    return source?.has(value) === true || (!isNumber(value) && any.has(value));
  }).length;
  const enough = filled.length >= rows.length * NEW_FILLED_SHARE;
  return enough && taken < filled.length * NEW_FILLED_SHARE;
}

/** Нумерация: без букв и цифр в подписи, подпись номера или целые подряд. */
function isOrdinal(column: string, col: number, rows: readonly string[][]): boolean {
  if (column === '' || ORDINAL_TITLE.test(column)) return true;
  const values = rows.map((row) => row[col] ?? '').filter((value) => value !== '').map(Number);
  return values.length > 1 && values.every((value, at) =>
    Number.isInteger(value) && (at === 0 || value === (values[at - 1] ?? 0) + 1));
}

/** «Цена» и «Цена, руб.»: все слова одной подписи есть в другой. */
function renamed(title: string, column: string): boolean {
  const inside = (part: string, whole: string): boolean => {
    const words = new Set(whole.split(' '));
    return part !== '' && part.split(' ').every((word) => words.has(word));
  };
  return inside(title, column) || inside(column, title);
}

/**
 * Повтор листа: строки - позиции прайса, столбцы прайса на месте, и нет нового столбца - с
 * незнакомым заголовком и своими значениями. Пересчитанные цены под прежним или дополненным
 * заголовком - тот же прайс без фото. Выборку и «оставь только» делает updatePriceSheet.
 */
function repeats(table: Table, asked: Asked): boolean {
  const header = table.rows.slice(0, table.headerRows);
  const body = table.rows.slice(table.headerRows);
  const width = Math.max(0, ...table.rows.map((row) => row.length));
  const titles = Array.from({ length: width }, (_, col) =>
    header.map((row) => normalize(row[col] ?? '')).filter((value) => value !== ''),
  ).filter((parts) => parts.length > 0);
  // Столбец названий: самые длинные разные тексты под шапкой
  const texts = (col: number): string[] =>
    body.map((row) => (row[col] ?? '').trim())
      .filter((value) => value !== '' && !isNumber(value) && !TOTAL_ROW.test(value));
  const length = (col: number): number =>
    [...new Set(texts(col))].reduce((total, value) => total + value.length, 0);
  const nameCol = Array.from({ length: width }, (_, col) => col)
    .sort((a, b) => length(b) - length(a))[0] ?? 0;
  const prices = valuesOf(body, nameCol, table.rows);
  const { columns, rows } = asked;
  if (prices.own.size < MIN_POSITIONS || rows.length === 0) return false;
  const matches = (parts: readonly string[], column: string): boolean =>
    parts.includes(column) || parts.join(' ') === column;
  const missing = titles.filter((parts) => !columns.some((column) => matches(parts, column)));
  const unknown = columns.map((column, col) => ({ column, col }))
    .filter(({ column }) => !titles.some((parts) => matches(parts, column)));
  // Подпись прайса, которой в копии нет, могли дополнить или сократить
  const retitled = new Map(unknown.map(({ column, col }) => [
    col, missing.find((parts) => renamed(parts.join(' '), column) ||
      renamed(parts.at(-1) ?? '', column)),
  ]));
  const absent = missing.filter((parts) => ![...retitled.values()].includes(parts));
  const covered = titles.length - absent.length;
  const sameRows = rows.filter((row) => row.some((value) => prices.own.has(value))).length;
  return covered >= titles.length * SAME_SHARE && sameRows >= rows.length * SAME_SHARE &&
    !unknown.some(({ column, col }) => retitled.get(col) === undefined &&
      !isOrdinal(column, col, rows) && isNewColumn(col, rows, prices));
}

/** Прайс, с которым сравнивать: имя для ответа, путь для updatePriceSheet и его листы. */
interface Candidate {
  name: string;
  path: string;
  tables: () => Promise<Table[]>;
}

async function candidates(deps: PricesDeps, context: ToolContext): Promise<Candidate[]> {
  const out: Candidate[] = [];
  const thread = deps.state === undefined ? null : await chatThreadOf(deps.state, context);
  const last = turnSheetFile() ?? lastTurnFileOf(thread ?? context.threadId);
  if (last !== undefined && extensionOf(last.name) === '.xlsx') {
    out.push({ name: last.name, path: 'last', tables: async () => xlsxTables(last.content) });
  }
  const entries = (await deps.intake?.list(context.threadId)) ?? [];
  const sheets = entries
    .filter(({ fileName }) => SHEET_EXTENSIONS.includes(extensionOf(fileName)))
    .sort((a, b) => b.receivedAt.localeCompare(a.receivedAt))
    .slice(0, MAX_INTAKE_FILES);
  for (const { path, fileName } of sheets) {
    out.push({
      name: fileName,
      path,
      async tables() {
        const source = await openPriceSource(deps, path, context);
        if (extensionOf(fileName) === '.xlsx') return xlsxTables(await source.read());
        // Старый xls читается тем же разбором, что и в readIntakeFile
        const parsed = await parseSource(deps.parser, source, deps.turnScope);
        return parsed.tables.map((table) => {
          const rows = table.map((row) => row.map((value) => String(value ?? '')));
          return { rows, headerRows: headerRowsOf(rows) };
        });
      },
    });
  }
  return out;
}

/**
 * Отказать, если новый xlsx повторяет прайс сотрудника. Сбой самого сравнения (битый файл,
 * недоступный разбор) `createFile` не останавливает.
 *
 * @throws DomainError `invalid_input` с указанием вызвать updatePriceSheet.
 */
export async function refusePriceRepeat(
  input: NewTable,
  deps: PricesDeps,
  context: ToolContext,
): Promise<void> {
  if (input.kind !== 'xlsx' || input.columns === undefined || input.rows === undefined) return;
  const asked: Asked = {
    columns: input.columns.map(normalize),
    rows: input.rows
      .map((row) => row.map((value) => keyOf(String(value ?? ''))))
      .filter((row) => row.some((value) => value !== '')),
  };
  let found: Candidate | undefined;
  try {
    for (const candidate of await candidates(deps, context)) {
      const tables = await candidate.tables().catch(() => []);
      if (tables.some((table) => repeats(table, asked))) {
        found = candidate;
        break;
      }
    }
  } catch {
    return;
  }
  if (found === undefined) return;
  throw new DomainError(
    'invalid_input',
    `Это повтор прайса «${found.name}»: createFile соберёт его без фото, объединений и формул и ` +
      `может исказить названия. Вызови updatePriceSheet с path="${found.path}": deleteRows - ` +
      'удалить строки (keep=true - оставить только названные), addRows - добавить, fills и ' +
      'header - расчёт и шапка.',
  );
}
