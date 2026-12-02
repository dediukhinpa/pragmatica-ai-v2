import type { PriceVat } from '../../kit/domain/models';
import {
  generalVat,
  mentionsUsn,
  mergeVat,
  readVat,
  readVatCell,
  type VatText,
} from '../../kit/domain/price-vat';

/**
 * Признак НДС цены по таблице файла. Модель его не называет: она выбирает столбец цены, а код
 * сам читает заголовок этого столбца. Источники по порядку:
 *   1. заголовок столбца, из которого взята цена (у двух столбцов, с НДС и без, он разный);
 *   2. соседняя с ценой ячейка, в которой нет ничего, кроме признака;
 *   3. общая фраза о ценах, если она одна и ничему в таблице не противоречит.
 * Источники не согласны или написаны неясно - признака нет. Общими функциями пользуются и
 * разбор таблицы, и сверка скрипта.
 */

type Table = readonly (readonly string[])[];

/** Признак строки; `unclear` - в файле об НДС сказано, но неоднозначно; нет - не сказано. */
export type VatMark = PriceVat | 'unclear' | undefined;

const ABSENT: VatText = { kind: 'absent' };
const CONFLICT: VatText = { kind: 'conflict' };

/** Ячейки шапки таблицы: по ним видно, где шапка и что ниже начинается вторая таблица. */
const HEADER_NAME = new RegExp(
  '^(?:наименован|назван|товар|номенклатур|продукц|позици|издели|модел|артикул|описан|' +
    'name|product|item|model|sku)',
  'iu',
);
const HEADER_PRICE = /^(?:цен[аы]|стоимост|прайс|price|опт|розн)/iu;
/** Заголовок столбца с ценой (в любом месте текста). */
export const PRICE_HEADER =
  /(?:^|[^\p{L}])(?:цен|стоимост|прайс|price|cost|опт|розн|руб|ррц|мрц|₽)/iu;
/** Столбец ставки или суммы налога: «Без НДС» в нём (так пишет 1С) - ставка, а не вид цены. */
const TAX_HEADER = /ставк|сумм|%/iu;
const TAX_CELL = /^(?:ндс\s*)?\d{1,2}(?:[.,]\d+)?\s*%?$/iu;

/** Непустые ячейки строки. */
const filled = (row: readonly string[]): string[] =>
  row.map((cell) => cell.trim()).filter((cell) => cell !== '');

/** Единственный текст строки (объединённая ячейка бывает повторена во всех столбцах). */
function loneText(cells: readonly string[]): string | undefined {
  const [first] = cells;
  return first !== undefined && cells.every((cell) => cell === first) ? first : undefined;
}

/**
 * Строка над таблицей (название, общая фраза, реквизиты «ООО ..., без НДС»): к заголовку столбца
 * она не относится. Строка, где есть только «с НДС», - вторая строка шапки, а не название.
 */
export function isTitleRow(row: readonly string[]): boolean {
  const text = loneText(filled(row));
  if (text === undefined) return false;
  if (generalVat(text) !== undefined) return true;
  return readVat(text).kind !== 'absent' && readVatCell(text).kind === 'absent';
}

/** Строка шапки: в ней есть и столбец названия, и столбец цены. */
function isHeaderRow(row: readonly string[]): boolean {
  const cells = filled(row);
  return cells.some((c) => HEADER_NAME.test(c)) && cells.some((c) => HEADER_PRICE.test(c));
}

/**
 * Заголовки столбцов из идущих подряд строк шапки. Строки до шапки (реквизиты) не входят, а
 * продолжает её только строка без своего названия: «Зонт | по запросу» - уже товар.
 * Шапки в строках нет - `undefined`; есть столбец цены, но не названия - пусто (шапка новая,
 * прежняя к строкам под ней не относится, а эту разобрать нельзя).
 */
export function columnHeaders(rows: Table): readonly string[] | undefined {
  const own = rows.filter((row) => !isTitleRow(row));
  const start = own.findIndex(isHeaderRow);
  const top = own[start];
  if (top === undefined) {
    const unknown = own.some((row) => filled(row).some((cell) => HEADER_PRICE.test(cell)));
    return unknown ? [] : undefined;
  }
  const nameColumn = top.findIndex((cell) => HEADER_NAME.test(cell.trim()));
  const name = (top[nameColumn] ?? '').trim();
  const headers: string[] = [];
  for (const row of own.slice(start)) {
    const rowName = (row[nameColumn] ?? '').trim();
    if (rowName !== '' && rowName !== name) break;
    row.forEach((cell, column) => {
      if (cell.trim() !== '') headers[column] = `${headers[column] ?? ''} ${cell.trim()}`.trim();
    });
  }
  return headers;
}

/**
 * Заголовки столбцов шапки, границу которой назвала модель. Обычных заголовков в ней нет («Вид |
 * от 10 с НДС») - берётся только последняя строка: выше бывают реквизиты.
 */
export function headHeaders(head: Table): readonly string[] {
  const known = columnHeaders(head) ?? [];
  if (known.length > 0) return known;
  const rows = head.filter((row) => new Set(filled(row)).size > 1 && !isTitleRow(row));
  return rows.at(-1) ?? [];
}

/** Всё об НДС в таблице, что не зависит от выбранных столбцов. */
interface TableScan {
  /** Общие фразы о ценах и номера их строк. */
  phrases: Array<{ row: number; vat: PriceVat }>;
  /** Остальные упоминания: заголовки столбцов, ячейки, пояснения. */
  others: VatText[];
  /** Отдельные строки с признаком («Кружки, цены с НДС»): общие фразы они не заменяют. */
  notes: Set<PriceVat>;
  usnNote: boolean;
  headerBlocks: number;
}

/** Таблица из кэша разбора не меняется: её не просматривают заново на каждом куске прайса. */
const scans = new WeakMap<Table, TableScan>();
const taxColumns = new WeakMap<Table, Map<number, boolean>>();

function scanTable(table: Table): TableScan {
  const cached = scans.get(table);
  if (cached !== undefined) return cached;
  const scan: TableScan = {
    phrases: [],
    others: [],
    notes: new Set(),
    usnNote: false,
    headerBlocks: 0,
  };
  const others = new Map<string, VatText>();
  let afterHeader = false;
  table.forEach((row, index) => {
    const cells = filled(row);
    // Объединённая по вертикали шапка повторяется в соседних строках: это одна шапка.
    const isHeader = isHeaderRow(row);
    if (isHeader && !afterHeader) scan.headerBlocks += 1;
    afterHeader = isHeader;
    const lone = loneText(cells);
    if (lone !== undefined) {
      if (mentionsUsn(lone)) scan.usnNote = true;
      const vat = generalVat(lone);
      if (vat !== undefined) {
        scan.phrases.push({ row: index, vat });
        return;
      }
    }
    for (const cell of cells) {
      const read = others.get(cell) ?? readVat(cell);
      if (read.kind === 'absent') continue;
      others.set(cell, read);
      if (lone !== undefined && read.kind === 'ok') scan.notes.add(read.vat);
    }
  });
  scan.others = [...others.values()];
  scans.set(table, scan);
  return scan;
}

/** Упоминается ли НДС в таблице хоть где-то. */
export function mentionsVat(table: Table): boolean {
  const { phrases, others } = scanTable(table);
  return phrases.length > 0 || others.length > 0;
}

/** Где в таблице строки с ценами и одна ли она в файле. */
export interface TablePlace {
  /** Номера первой и последней строк с ценами. */
  first: number;
  last: number;
  /** Таблица в файле одна: фраза под ней не может относиться к следующей таблице. */
  sole: boolean;
}

/** Что о ценах таблицы говорят отдельные строки. */
export interface TableVat {
  /** Утверждения, которым признак строки не должен противоречить (уточнять - может). */
  statements: readonly PriceVat[];
  /** Признак для строк без своего; нет - общей фразы нет или применить её нельзя. */
  general: PriceVat | undefined;
  usnNote: boolean;
}

/**
 * Общая фраза применяется, только если она одна, стоит над ценами (или под ними, когда других
 * таблиц в файле нет), второй шапки в таблице нет, а остальные упоминания НДС с ней согласны.
 */
export function tableVatOf(table: Table, place: TablePlace): TableVat {
  const { phrases, others, notes, usnNote, headerBlocks } = scanTable(table);
  // К каким строкам относится отдельная строка, неизвестно, поэтому спорит она со всеми.
  const statements: PriceVat[] = [...new Set([...phrases.map(({ vat }) => vat), ...notes])];
  const [only] = phrases;
  if (only === undefined || phrases.length > 1 || headerBlocks > 1) {
    return { statements, general: undefined, usnNote };
  }
  const covers = only.row < place.first || (place.sole && only.row > place.last);
  const agreed = others.every(
    (read) =>
      read.kind !== 'conflict' &&
      (read.kind !== 'ok' || mergeVat(read.vat, only.vat) === only.vat),
  );
  return { statements, general: covers && agreed ? only.vat : undefined, usnNote };
}

/**
 * Общий признак заголовков всех столбцов, из которых взяты цены позиции (тиражи). В базе он
 * один на строку, поэтому разные признаки или признак только у части столбцов - неясно.
 */
export function sameHeaderVat(reads: readonly VatText[]): VatText {
  const [first, ...rest] = reads;
  if (first === undefined) return ABSENT;
  const same = rest.every(
    (read) =>
      read.kind === first.kind &&
      (read.kind !== 'ok' || (first.kind === 'ok' && read.vat === first.vat)),
  );
  return same ? first : CONFLICT;
}

/** Столбец похож на ставку или сумму налога. */
function isTaxColumn(table: Table, column: number, header: string): boolean {
  // Под заголовком «НДС» ячейка «Без НДС» может быть и ставкой, и видом цены.
  if (TAX_HEADER.test(header) || readVat(header).kind === 'bare') return true;
  let known = taxColumns.get(table);
  if (known === undefined) {
    known = new Map();
    taxColumns.set(table, known);
  }
  const cached = known.get(column);
  if (cached !== undefined) return cached;
  const result = table.some((row) => TAX_CELL.test((row[column] ?? '').trim()));
  known.set(column, result);
  return result;
}

/**
 * Столбцы рядом с ценой, в ячейках которых может стоять её признак. Столбец, который граничит и
 * с другой, не выбранной ценой, не берётся: признак мог быть написан для неё.
 */
export function vatNeighbours(
  table: Table,
  priceColumns: readonly number[],
  headerOf: (column: number) => string,
): number[] {
  const near = new Set(priceColumns.flatMap((column) => [column - 1, column + 1]));
  const isOtherPrice = (column: number): boolean =>
    column >= 0 && !priceColumns.includes(column) && PRICE_HEADER.test(headerOf(column));
  return [...near].filter(
    (column) =>
      column >= 0 &&
      !priceColumns.includes(column) &&
      !isOtherPrice(column - 1) &&
      !isOtherPrice(column + 1) &&
      !isTaxColumn(table, column, headerOf(column)),
  );
}

/** Признаки из соседних с ценой ячеек строки. */
export function neighbourVat(row: readonly string[], columns: readonly number[]): VatText[] {
  return columns.map((column) => readVatCell(row[column] ?? ''));
}

/** Признак строки по заголовку столбца цены, соседним ячейкам и строкам-фразам таблицы. */
export function resolveVat(
  header: VatText,
  cells: readonly VatText[],
  table: TableVat,
): VatMark {
  let mark: PriceVat | undefined;
  for (const read of [header, ...cells]) {
    if (read.kind === 'conflict') return 'unclear';
    if (read.kind !== 'ok') continue;
    const merged: PriceVat | undefined = mark === undefined ? read.vat : mergeVat(mark, read.vat);
    if (merged === undefined) return 'unclear';
    mark = merged;
  }
  // «Цена, НДС 20%»: о цене что-то сказано, но что именно, неясно. Догадок по фразе нет.
  if (header.kind === 'bare') return 'unclear';
  if (mark === undefined) {
    if (table.general === undefined) return table.statements.length > 0 ? 'unclear' : undefined;
    mark = table.general;
  }
  // Строки-утверждения таблицы с признаком сводятся так же, как заголовок и ячейка: «без НДС» и
  // «НДС не облагается» вместе - none (mergeVat), с обратным порядком итог тот же. Неясно -
  // только при споре: «с НДС» против «без НДС» или «не облагается».
  let own: PriceVat = mark;
  for (const statement of table.statements) {
    const merged = mergeVat(own, statement);
    if (merged === undefined) return 'unclear';
    own = merged;
  }
  // Цена «без НДС» у поставщика на УСН может быть и окончательной: excluded её бы завысил.
  return own === 'excluded' && table.usnNote ? 'unclear' : own;
}

/** Предупреждение о позициях, у которых признак по файлу определить нельзя. */
export function unclearVatWarnings(count: number): string[] {
  if (count === 0) return [];
  return [
    'НДС не размечен: по файлу он не определяется однозначно (заголовок столбца цены, ' +
      `ячейка рядом, общая фраза или строка позиции). Позиций: ${count}.`,
  ];
}
