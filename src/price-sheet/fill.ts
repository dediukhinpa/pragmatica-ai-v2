import { parsePriceCell } from '../agents/prices/table-rows';
import {
  columnLetters,
  columnNumber,
  type CellWrite,
  type MergedRange,
  type PriceWorkbook,
  type SheetCell,
} from './workbook';

/**
 * Расчёт столбца цены (жалоба 21.12): столбцы находятся один раз по шапке или букве Excel, а
 * дальше считаются ВСЕ строки. Подпись внутри таблицы («цена за шт» на строке 27) столбец не
 * переключает: из-за такого переключения сотрудник получил 23 верные строки из 401.
 */

/** Правило: у строк с таким значением в столбце условия цена умножается на `factor`. */
export interface FillRule {
  equals: string;
  factor: number;
}

/** Что посчитать: цена из `source` × множители -> `target`. */
export interface FillSpec {
  source: string;
  target: string;
  factors: readonly number[];
  conditionColumn?: string | undefined;
  rules: readonly FillRule[];
  vatTo?: number | undefined;
  decimals: number;
}

/** Столбец листа для ответа модели: настоящая буква Excel и подпись. */
export interface ColumnInfo {
  letter: string;
  title: string;
  prices: number;
}

/** Итог по листу. */
export interface FillOutcome {
  sheet: string;
  status: 'filled' | 'no_column' | 'ambiguous_column' | 'no_prices';
  source: string;
  target: string;
  targetIsNew: boolean;
  /** Строк с ценой и сколько из них посчитано. */
  priceRows: number;
  written: number;
  /** Строки с ценой, которым не подошло ни одно правило или ставка не прочитана. */
  noRuleRows: number[];
  /** Строки, где вместо цены текст («договорная»), а в других столбцах есть позиция. */
  textPriceRows: number[];
  /** Непустых ячеек целевого столбца, заменённых результатом. */
  replaced: number;
  samples: Array<{ row: number; price: number; factor: number; result: number }>;
  problem: string;
  columns: ColumnInfo[];
}

/** Лист в удобном для расчёта виде. */
interface Grid {
  byRow: Map<number, Map<number, SheetCell>>;
  headerEnd: number;
  lastColumn: number;
  merged: MergedRange[];
}

/** Дальше этой строки начало таблицы не ищем. */
const HEADER_SCAN_ROWS = 60;
/** В строке данных чисел не меньше: номер, вес, цена. */
const MIN_NUMBERS_IN_DATA_ROW = 2;
const PERCENT = 100;
const MAX_ROWS_LISTED = 30;
const MAX_SAMPLES = 4;
const MAX_TITLE_CHARS = 80;
/** Точность, до которой гасится хвост двоичной дроби перед округлением. */
const FLOAT_DIGITS = 12;
/** Ставки и коэффициенты сравниваются с этим допуском. */
const TOLERANCE = 1e-9;
const TOTAL_ROW = /^\s*(?:итог|всего)/iu;

const normalize = (text: string): string =>
  text
    .toLowerCase()
    .replaceAll('ё', 'е')
    .replace(/[^\p{L}\p{N}%]+/gu, ' ')
    .trim();

function gridOf(book: PriceWorkbook, sheet: string): Grid {
  const byRow = new Map<number, Map<number, SheetCell>>();
  const merged = book.merged(sheet);
  let lastColumn = 1;
  for (const cell of book.cells(sheet)) {
    const row = byRow.get(cell.row) ?? new Map<number, SheetCell>();
    byRow.set(cell.row, row.set(cell.col, cell));
    if (cell.value !== null) lastColumn = Math.max(lastColumn, cell.col);
  }
  for (const range of merged) lastColumn = Math.max(lastColumn, range.right);
  let headerEnd = 0;
  for (const row of [...byRow.keys()].sort((a, b) => a - b)) {
    if (row > HEADER_SCAN_ROWS) break;
    const numbers = [...(byRow.get(row)?.values() ?? [])].filter(
      ({ value }) => typeof value === 'number' || priceOf(value) !== null,
    );
    if (numbers.length >= MIN_NUMBERS_IN_DATA_ROW) {
      headerEnd = row - 1;
      break;
    }
  }
  return { byRow, headerEnd, lastColumn, merged };
}

/** Цена ячейки: число или «1 200,50 ₽»; «от 100», диапазон и ноль - не цена. */
function priceOf(value: string | number | null | undefined): number | null {
  if (typeof value === 'number') return value > 0 ? value : null;
  if (value === null || value === undefined) return null;
  const parsed = parsePriceCell(value);
  if (parsed.kind !== 'ok' || parsed.qualifier !== undefined) return null;
  return parsed.minQuantity === undefined && parsed.value > 0 ? parsed.value : null;
}

/** Ставка в процентах: 0,1 (ячейка в формате «10%»), 10, «10%», «НДС 10 %». */
export function rateOf(value: string | number | null | undefined): number | null {
  if (typeof value === 'number') return value > 0 && value < 1 ? value * PERCENT : value;
  if (value === null || value === undefined) return null;
  const text = value.replace(',', '.');
  const percent = /(\d+(?:\.\d+)?)\s*%/.exec(text)?.[1];
  if (percent !== undefined) return Number(percent);
  if (/^\s*(?:без\s+ндс|не\s+облагается)/iu.test(text)) return 0;
  return /^\s*\d+(?:\.\d+)?\s*$/.test(text) ? rateOf(Number(text)) : null;
}

function sameValue(cell: string | number | null | undefined, wanted: string): boolean {
  if (cell === null || cell === undefined) return false;
  const [left, right] = [rateOf(cell), rateOf(wanted)];
  if (left !== null && right !== null) return Math.abs(left - right) < TOLERANCE * PERCENT;
  return normalize(String(cell)) === normalize(wanted);
}

/** Подписи столбца в шапке таблицы, сверху вниз. */
function titlesOf(grid: Grid, col: number): Array<{ row: number; text: string }> {
  const out: Array<{ row: number; text: string }> = [];
  for (let row = 1; row <= grid.headerEnd; row += 1) {
    const value = grid.byRow.get(row)?.get(col)?.value;
    if (typeof value === 'string') out.push({ row, text: value });
  }
  return out;
}

function pricesIn(grid: Grid, col: number): number {
  let count = 0;
  for (const [row, cells] of grid.byRow) {
    if (row > grid.headerEnd && priceOf(cells.get(col)?.value) !== null) count += 1;
  }
  return count;
}

function columnsOf(grid: Grid): ColumnInfo[] {
  const out: ColumnInfo[] = [];
  for (let col = 1; col <= grid.lastColumn; col += 1) {
    const title = titlesOf(grid, col).map(({ text }) => text.replace(/\s+/g, ' ').trim()).join(' / ');
    const prices = pricesIn(grid, col);
    if (title === '' && prices === 0) continue;
    out.push({ letter: columnLetters(col), title: title.slice(0, MAX_TITLE_CHARS), prices });
  }
  return out;
}

/**
 * Найти столбец по букве Excel или подписи: сначала точное совпадение, затем вхождение. Несколько
 * подходящих - выбирает сотрудник, а не код.
 */
function findColumns(grid: Grid, wanted: string): number[] {
  const letters = /^\s*(?:столбец\s+|колонка\s+)?([A-Za-z]{1,3})\s*$/u.exec(wanted)?.[1];
  if (letters !== undefined) return [columnNumber(letters.toUpperCase())];
  const name = normalize(wanted);
  if (name === '') return [];
  const exact: number[] = [];
  const partial: number[] = [];
  for (let col = 1; col <= grid.lastColumn; col += 1) {
    const titles = titlesOf(grid, col).map(({ text }) => normalize(text));
    if (titles.includes(name) || titles.join(' ') === name) exact.push(col);
    else if (titles.some((title) => title.includes(name))) partial.push(col);
  }
  return exact.length > 0 ? exact : partial;
}

/** Результат до копейки (или целых) без хвоста двоичной дроби; половина - вверх. */
export function roundPrice(value: number, decimals: number): number {
  const scale = 10 ** decimals;
  return Math.round(Number((value * scale).toPrecision(FLOAT_DIGITS))) / scale;
}

/** Множитель строки; null - правило не подошло. */
function factorOf(spec: FillSpec, condition: string | number | null | undefined): number | null {
  let factor = spec.factors.reduce((product, item) => product * item, 1);
  if (spec.rules.length > 0) {
    const rule = spec.rules.find(({ equals }) => sameValue(condition, equals));
    if (rule === undefined) return null;
    factor *= rule.factor;
  }
  if (spec.vatTo !== undefined) {
    const rate = rateOf(condition);
    if (rate === null || rate < 0 || rate >= PERCENT) return null;
    factor *= (PERCENT + spec.vatTo) / (PERCENT + rate);
  }
  return factor;
}

const isCovered = (merged: readonly MergedRange[], row: number, col: number): boolean =>
  merged.some(
    (item) =>
      item.top <= row && row <= item.bottom && item.left <= col && col <= item.right &&
      (item.top !== row || item.left !== col),
  );

/** Посчитать столбец на листе и записать его в книгу. */
export function fillSheet(book: PriceWorkbook, sheet: string, spec: FillSpec): FillOutcome {
  const grid = gridOf(book, sheet);
  const outcome: FillOutcome = {
    sheet, status: 'no_column', source: '', target: '', targetIsNew: false, priceRows: 0,
    written: 0, noRuleRows: [], textPriceRows: [], replaced: 0, samples: [], problem: '',
    columns: columnsOf(grid),
  };
  const fail = (status: FillOutcome['status'], problem: string): FillOutcome => ({
    ...outcome, status, problem,
  });
  const pick = (wanted: string, role: string): number | FillOutcome => {
    const found = findColumns(grid, wanted);
    const [only] = found;
    if (only === undefined) return fail('no_column', `${role}: столбца «${wanted}» нет в шапке`);
    if (found.length === 1) return only;
    const list = found.map(columnLetters).join(', ');
    return fail('ambiguous_column', `${role}: «${wanted}» подходит к столбцам ${list}`);
  };
  const source = pick(spec.source, 'исходная цена');
  if (typeof source !== 'number') return source;
  let condition: number | undefined;
  if (spec.conditionColumn !== undefined) {
    const picked = pick(spec.conditionColumn, 'условие');
    if (typeof picked !== 'number') return picked;
    condition = picked;
  }
  const targets = findColumns(grid, spec.target);
  if (targets.length > 1) {
    const picked = pick(spec.target, 'результат');
    if (typeof picked !== 'number') return picked;
  }
  // Подписи нет в шапке - новый столбец справа от занятых: ничего не сдвигается
  const target = targets[0] ?? grid.lastColumn + 1;
  if (target === condition) return fail('no_column', 'результат и условие - один столбец');
  outcome.targetIsNew = targets.length === 0;
  outcome.source = columnLetters(source);
  outcome.target = columnLetters(target);

  const writes: CellWrite[] = [];
  const noRule: number[] = [];
  const textRows: number[] = [];
  for (const row of [...grid.byRow.keys()].sort((a, b) => a - b)) {
    if (row <= grid.headerEnd) continue;
    const cells = grid.byRow.get(row) ?? new Map<number, SheetCell>();
    const priceCell = cells.get(source);
    const price = priceOf(priceCell?.value);
    if (price === null) {
      const numbers = [...cells.values()].filter(({ value }) => typeof value === 'number').length;
      if (typeof priceCell?.value === 'string' && numbers >= MIN_NUMBERS_IN_DATA_ROW) {
        textRows.push(row);
      }
      continue;
    }
    if ([...cells.values()].some(({ value }) => typeof value === 'string' && TOTAL_ROW.test(value))) {
      continue;
    }
    outcome.priceRows += 1;
    const factor = factorOf(spec, condition === undefined ? undefined : cells.get(condition)?.value);
    if (factor === null || isCovered(grid.merged, row, target)) {
      noRule.push(row);
      continue;
    }
    const result = roundPrice(price * factor, spec.decimals);
    const old = cells.get(target);
    if (old !== undefined && old.value !== null) outcome.replaced += 1;
    writes.push({
      row,
      col: target,
      value: result,
      style: outcome.targetIsNew ? priceCell?.style : (old?.style ?? priceCell?.style),
    });
    if (outcome.samples.length < MAX_SAMPLES &&
      !outcome.samples.some((item) => Math.abs(item.factor - factor) < TOLERANCE)) {
      outcome.samples.push({ row, price, factor, result });
    }
  }
  outcome.noRuleRows = noRule.slice(0, MAX_ROWS_LISTED);
  outcome.textPriceRows = textRows.slice(0, MAX_ROWS_LISTED);
  outcome.written = writes.length;
  if (writes.length === 0) {
    return {
      ...outcome,
      status: 'no_prices',
      problem:
        outcome.priceRows === 0
          ? `в столбце ${outcome.source} нет цен`
          : 'ни одна строка не подошла под правила',
    };
  }
  if (outcome.targetIsNew) {
    const title = titlesOf(grid, source).at(-1);
    const row = title?.row ?? Math.max(1, grid.headerEnd);
    writes.push({
      row,
      col: target,
      value: spec.target,
      style: grid.byRow.get(row)?.get(source)?.style,
    });
  }
  book.write(sheet, writes);
  return { ...outcome, status: 'filled' };
}
