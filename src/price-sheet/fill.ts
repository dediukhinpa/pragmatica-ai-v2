import { parsePriceCell } from '../agents/prices/table-rows';
import { applySteps, roundTo, type PriceRound, type PriceStep } from './steps';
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

/** Правило: у строк с таким значением в столбце условия к цене применяются `steps`. */
export interface FillRule {
  equals: string;
  steps: readonly PriceStep[];
}

/** Что посчитать: цена из `source`, ставка НДС или правило строки, затем `steps` -> `target`. */
export interface FillSpec {
  source: string;
  target: string;
  steps: readonly PriceStep[];
  conditionColumn?: string | undefined;
  rules: readonly FillRule[];
  vatTo?: number | undefined;
  round: PriceRound;
  /** Считать только эти строки; не задано - все. */
  rows?: ReadonlySet<number> | undefined;
  /** Эти строки не считать: у них свой расчёт того же столбца. */
  skip?: ReadonlySet<number> | undefined;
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
  /** Столбец найден по букве Excel: на другом листе под ней другие данные. */
  byLetter: boolean;
  /** Строк с ценой и сколько из них посчитано. */
  priceRows: number;
  written: number;
  /** Строки с ценой, которые не посчитаны: нет правила или ставки, результат не больше нуля. */
  noRuleRows: number[];
  noRuleCount: number;
  /** Строки позиций без числовой цены: «договорная», «от 100», ноль, пусто. */
  textPriceRows: number[];
  textPriceCount: number;
  /** Строки «Итого»: сумма, а не цена, не считаются. */
  totalRows: number[];
  /** Непустых ячеек целевого столбца, заменённых результатом. */
  replaced: number;
  /** Из них формул: вместо формулы записано число. */
  replacedFormulas: number;
  samples: Array<{ row: number; price: number; how: string; result: number }>;
  problem: string;
  columns: ColumnInfo[];
  /** Записанные строки, когда считались не все. */
  changedRows?: number[] | undefined;
}

/** Лист в удобном для расчёта виде. */
export interface Grid {
  byRow: Map<number, Map<number, SheetCell>>;
  /** Номера строк по порядку. */
  rows: number[];
  /** Строки нумерации столбцов («1 | 2 | 3»): не позиции. */
  numbering: ReadonlySet<number>;
  headerEnd: number;
  lastColumn: number;
  merged: MergedRange[];
}

/** Дальше этой строки начало таблицы не ищем. */
const HEADER_SCAN_ROWS = 60;
/** В строке данных чисел не меньше: номер, вес, цена. */
const MIN_NUMBERS_IN_DATA_ROW = 2;
/** У позиции без цены текстов не меньше: название и ещё что-то. */
const MIN_TEXTS_IN_ITEM = 2;
const PERCENT = 100;
/** Слова вместо цены: позиция есть, числа нет. */
const NO_PRICE_TEXT = /догов|запрос|звон|уточн|налич|(?:от|до)\s*\d/iu;
const MAX_ROWS_LISTED = 30;
const MAX_SAMPLES = 4;
const MAX_TITLE_CHARS = 80;
/** Ставки и коэффициенты сравниваются с этим допуском. */
const TOLERANCE = 1e-9;
const PRICE_TITLE =
  /(?<!\p{L})(?:цен[аыу]?|опт\p{L}*|розн\p{L}*|ррц|мрц|стоимость)(?!\p{L})|₽|руб/iu;
/** Столбец тиража: «от 300 шт.», «1000+»; цены под ним те же, что под «Цена». */
const TIER_TITLE = /(?:^|\/)\s*(?:от|до|свыше)\s*\d[\d\s]*(?:шт|ед|кг|к-т|$)/iu;
/** Подпись столбца, который сотрудник сам назвал ценой буквой: «С НДС 22%», «Тариф 2026». */
const LETTER_TITLE = /ндс|тариф|прайс/iu;
const NOT_PRICE_TITLE = /заказ|сумм|итог|штрих|скидк/iu;
/** Подпись строки итога целиком; «Итоговый набор» и «Всего 12 шт в коробке» - это товары. */
export const TOTAL_ROW =
  /^\s*(?:итого|всего)(?:\s+(?:по|к\s+оплате|сумма|за|с\s+ндс|без\s+ндс)(?!\p{L}).*)?[\s:.]*$/iu;
/** Больше стольких цен над подписью - это уже таблица, а подпись стоит внутри неё. */
const MAX_NUMBERS_ABOVE_TITLE = 2;
/** Последний столбец Excel. */
const MAX_COLUMN = 16_384;
/** Кириллические двойники букв столбцов: «Н» и «С» сотрудник набирает в русской раскладке. */
const LOOKALIKES: Readonly<Record<string, string>> = {
  А: 'A', В: 'B', С: 'C', Е: 'E', Н: 'H', К: 'K', М: 'M', О: 'O', Р: 'P', Т: 'T', Х: 'X',
};

export const normalize = (text: string): string =>
  text
    .toLowerCase()
    .replaceAll('ё', 'е')
    .replace(/[^\p{L}\p{N}%]+/gu, ' ')
    .trim();

export function gridOf(book: PriceWorkbook, sheet: string): Grid {
  const byRow = new Map<number, Map<number, SheetCell>>();
  let lastColumn = 1;
  for (const cell of book.cells(sheet)) {
    const row = byRow.get(cell.row) ?? new Map<number, SheetCell>();
    byRow.set(cell.row, row.set(cell.col, cell));
    if (cell.value !== null) lastColumn = Math.max(lastColumn, cell.col);
  }
  const rows = [...byRow.keys()].sort((a, b) => a - b);
  const numbering = new Set(rows.filter((row) => isNumbering(byRow.get(row))));
  const grid = { byRow, rows, numbering, headerEnd: 0, lastColumn, merged: book.merged(sheet) };
  return { ...grid, headerEnd: commonHeaderEnd(grid) };
}

/** Строка нумерации столбцов под шапкой: «1 | 2 | 3». */
function isNumbering(cells: ReadonlyMap<number, SheetCell> | undefined): boolean {
  const values = [...(cells?.entries() ?? [])]
    .filter(([, { value }]) => value !== null)
    .sort(([a], [b]) => a - b)
    .map(([, { value }]) => Number(value));
  return values.length >= MIN_NUMBERS_IN_DATA_ROW &&
    values.every((value, index) => value === index + 1);
}

/** Строки с ценой в столбце, кроме нумерации. */
function pricedRows(grid: Omit<Grid, 'headerEnd'>, col: number): number[] {
  return grid.rows.filter((row) =>
    !grid.numbering.has(row) && priceOf(grid.byRow.get(row)?.get(col)?.value) !== null);
}

/**
 * Последняя строка шапки по столбцу цены: подпись, под которой пошли цены. Одно-два числа выше
 * подписи - телефон или дата в реквизитах; больше - таблица уже идёт, и подпись внутри неё шапку
 * не переносит (жалоба 21.12: «цена за шт» на строке 27).
 */
function headerEndOf(
  grid: Omit<Grid, 'headerEnd'>,
  col: number,
  isTitle: (text: string) => boolean,
): number | null {
  let priced: number[] | undefined;
  for (const row of grid.rows) {
    if (row > HEADER_SCAN_ROWS) break;
    const value = grid.byRow.get(row)?.get(col)?.value;
    if (typeof value !== 'string' || !isTitle(value)) continue;
    priced ??= pricedRows(grid, col);
    if (priced.filter((item) => item < row).length > MAX_NUMBERS_ABOVE_TITLE) break;
    const first = priced.find((item) => item > row);
    if (first !== undefined) return first - 1;
  }
  return null;
}

/** Шапка листа, пока столбец цены не назван: по подписям цен, иначе по первой строке чисел. */
function commonHeaderEnd(grid: Omit<Grid, 'headerEnd'>): number {
  const ends: number[] = [];
  for (let col = 1; col <= grid.lastColumn; col += 1) {
    const end = headerEndOf(grid, col, (text) => PRICE_TITLE.test(text));
    if (end !== null) ends.push(end);
  }
  if (ends.length > 0) return Math.min(...ends);
  const first = grid.rows.find((row) => {
    const cells = grid.byRow.get(row);
    const numbers = [...(cells?.values() ?? [])].filter(({ value }) => priceOf(value) !== null);
    return numbers.length >= MIN_NUMBERS_IN_DATA_ROW && !grid.numbering.has(row);
  });
  return first === undefined || first > HEADER_SCAN_ROWS ? 0 : first - 1;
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
export function titlesOf(grid: Grid, col: number): Array<{ row: number; text: string }> {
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

/** Под шапкой столбца есть хоть что-то, кроме нулей. */
function isOccupied(grid: Grid, col: number): boolean {
  return grid.rows.some((row) => {
    const value = grid.byRow.get(row)?.get(col)?.value ?? null;
    return row > grid.headerEnd && value !== null && value !== 0;
  });
}

function columnsOf(grid: Grid): ColumnInfo[] {
  const out: ColumnInfo[] = [];
  for (let col = 1; col <= grid.lastColumn; col += 1) {
    const title = titlesOf(grid, col)
      .map(({ text }) => text.replace(/\s+/g, ' ').trim())
      .join(' / ');
    const prices = pricesIn(grid, col);
    if (title === '' && prices === 0) continue;
    out.push({ letter: columnLetters(col), title: title.slice(0, MAX_TITLE_CHARS), prices });
  }
  return out;
}

/** Столбцы, где цена есть и в подписи, и в строках: «все столбцы цен». */
export function priceColumnLetters(book: PriceWorkbook, sheet: string): string[] {
  return columnsOf(gridOf(book, sheet))
    .filter(({ title, prices }) =>
      prices > 0 && !NOT_PRICE_TITLE.test(title) &&
      (PRICE_TITLE.test(title) || TIER_TITLE.test(title)))
    .map(({ letter }) => letter);
}

/**
 * Буква столбца Excel, если это она: «H», «столбец Н». Латинское слово («RRC», «Opt») буквой не
 * считается: такой столбец лежал бы далеко за таблицей.
 */
function letterOf(grid: Grid, wanted: string): number | null {
  const raw = /^\s*(?:столбец\s+|колонка\s+)?(\p{L}{1,3})\s*$/iu.exec(wanted)?.[1];
  if (raw === undefined) return null;
  const letters = [...raw.toUpperCase()].map((char) => LOOKALIKES[char] ?? char).join('');
  if (!/^[A-Z]+$/.test(letters)) return null;
  const col = columnNumber(letters);
  // Одна буква - всегда буква столбца, хотя бы и правее таблицы
  return letters.length === 1 || col <= grid.lastColumn + 1 ? col : null;
}

/** Столбцы, чья подпись в шапке совпала с названием целиком или содержит его. */
function titleMatches(grid: Grid, wanted: string): { exact: number[]; partial: number[] } {
  const name = normalize(wanted);
  const exact: number[] = [];
  const partial: number[] = [];
  if (name === '') return { exact, partial };
  for (let col = 1; col <= grid.lastColumn; col += 1) {
    const titles = titlesOf(grid, col).map(({ text }) => normalize(text));
    if (titles.includes(name) || titles.join(' ') === name) exact.push(col);
    // Одиночная буква есть почти в любой подписи: частью подписи она не считается
    else if (name.length > 1 && titles.some((title) => title.includes(name))) partial.push(col);
  }
  return { exact, partial };
}

/** Найти столбец: точная подпись, буква, часть подписи. Несколько - выбирает сотрудник. */
export function findColumns(grid: Grid, wanted: string): { cols: number[]; byLetter: boolean } {
  const { exact, partial } = titleMatches(grid, wanted);
  if (exact.length > 0) return { cols: exact, byLetter: false };
  const letter = letterOf(grid, wanted);
  return letter === null
    ? { cols: partial, byLetter: false }
    : { cols: [letter], byLetter: true };
}

/**
 * Шапка столбца, названного буквой. Подпись над ценами главнее чисел выше неё: телефон и год в
 * реквизитах - не цены. Незнакомый текст - подпись только в пределах общей шапки: ниже это
 * прочерк или «нет» вместо цены. Подписи нет вовсе - берём с первой цены столбца.
 */
function headerEndByLetter(grid: Grid, col: number): number {
  const own = headerEndOf(
    grid, col, (text) => PRICE_TITLE.test(text) || LETTER_TITLE.test(text),
  );
  if (own !== null) return own;
  const caption = titlesOf(grid, col).at(-1)?.row ?? 0;
  const first = pricedRows(grid, col).find((row) => row > caption);
  return Math.min(grid.headerEnd, (first ?? grid.headerEnd + 1) - 1);
}

/**
 * Столбец исходной цены и шапка по нему. Подпись ищется во всех верхних строках, а не только в
 * общей шапке: столбец без подписи «цена» или таблица без номеров иначе теряли первые строки.
 */
function findSource(
  grid: Grid,
  wanted: string,
): { cols: number[]; byLetter: boolean; grid: Grid } {
  const name = normalize(wanted);
  const byTitle = (match: (title: string) => boolean): Map<number, number> => {
    const ends = new Map<number, number>();
    for (let col = 1; col <= grid.lastColumn; col += 1) {
      const end = headerEndOf(grid, col, (text) => match(normalize(text)));
      if (end !== null) ends.set(col, end);
    }
    return ends;
  };
  const letter = letterOf(grid, wanted);
  let found = name === '' ? new Map<number, number>() : byTitle((title) => title === name);
  if (found.size === 0 && letter !== null) {
    const headerEnd = headerEndByLetter(grid, letter);
    return { cols: [letter], byLetter: true, grid: { ...grid, headerEnd } };
  }
  if (found.size === 0 && name.length > 1) found = byTitle((title) => title.includes(name));
  const cols = [...found.keys()];
  if (cols.length === 0) return { ...findColumns(grid, wanted), grid };
  const headerEnd = found.get(cols[0] ?? 0) ?? grid.headerEnd;
  return { cols, byLetter: false, grid: { ...grid, headerEnd } };
}

/** Действия строки; null - правило не подошло или ставка не прочитана. */
function stepsOf(
  spec: FillSpec, condition: string | number | null | undefined,
): readonly PriceStep[] | null {
  if (spec.vatTo !== undefined) {
    const rate = rateOf(condition);
    if (rate === null || rate < 0 || rate >= PERCENT) return null;
    const factor = (PERCENT + spec.vatTo) / (PERCENT + rate);
    return [{ factor, add: 0, label: `НДС ${rate}% -> ${spec.vatTo}%` }, ...spec.steps];
  }
  if (spec.rules.length === 0) return spec.steps;
  const rule = spec.rules.find(({ equals }) => sameValue(condition, equals));
  return rule === undefined ? null : [...rule.steps, ...spec.steps];
}

const isCovered = (merged: readonly MergedRange[], row: number, col: number): boolean =>
  merged.some(
    (item) =>
      item.top <= row && row <= item.bottom && item.left <= col && col <= item.right &&
      (item.top !== row || item.left !== col),
  );

/**
 * Позиция без числовой цены: в ценовом столбце текст, ноль или пусто, а строка похожа на товар.
 * Повтор шапки и заголовок раздела сюда не попадают.
 */
function isUnpricedItem(cells: ReadonlyMap<number, SheetCell>, source: number): boolean {
  const others = [...cells.entries()].filter(
    ([col, { value }]) => col !== source && value !== null,
  );
  const numbers = others.filter(([, { value }]) => typeof value === 'number').length;
  const texts = others.filter(([, { value }]) => typeof value === 'string').length;
  const named = texts > 0;
  const value = cells.get(source)?.value ?? null;
  // Пустая цена: у заголовка раздела один текст, у позиции есть ещё вес, артикул или срок
  if (value === null) return texts >= MIN_TEXTS_IN_ITEM && numbers > 0;
  if (typeof value === 'number') return named;
  const isTitle = PRICE_TITLE.test(value) && !/\d/.test(value);
  return named && !isTitle && (numbers > 0 || NO_PRICE_TEXT.test(value));
}

/** Посчитать столбец на листе и записать его в книгу. */
export function fillSheet(book: PriceWorkbook, sheet: string, spec: FillSpec): FillOutcome {
  const located = findSource(gridOf(book, sheet), spec.source);
  const { grid } = located;
  const outcome: FillOutcome = {
    sheet, status: 'no_column', source: '', target: '', targetIsNew: false,
    byLetter: located.byLetter, priceRows: 0, written: 0,
    noRuleRows: [], noRuleCount: 0, textPriceRows: [], textPriceCount: 0,
    totalRows: [], replaced: 0,
    replacedFormulas: 0, samples: [], problem: '',
    columns: columnsOf(grid),
  };
  const fail = (status: FillOutcome['status'], problem: string): FillOutcome => ({
    ...outcome, status, problem,
  });
  const pick = (wanted: string, role: string, found: number[]): number | FillOutcome => {
    const [only] = found;
    if (only === undefined) return fail('no_column', `${role}: столбца «${wanted}» нет в шапке`);
    if (found.length === 1) return only;
    const list = found.map(columnLetters).join(', ');
    return fail('ambiguous_column', `${role}: «${wanted}» подходит к столбцам ${list}`);
  };
  const source = pick(spec.source, 'исходная цена', located.cols);
  if (typeof source !== 'number') return source;
  let condition: number | undefined;
  if (spec.conditionColumn !== undefined) {
    const { cols, byLetter } = findColumns(grid, spec.conditionColumn);
    const picked = pick(spec.conditionColumn, 'условие', cols);
    if (typeof picked !== 'number') return picked;
    outcome.byLetter ||= byLetter;
    condition = picked;
  }
  // Тот же столбец назван так же, как исходный: пересчёт на месте
  const same = normalize(spec.target) === normalize(spec.source);
  const { exact, partial } = titleMatches(grid, spec.target);
  const letter = letterOf(grid, spec.target);
  let targets = same ? [source] : exact;
  if (targets.length === 0 && letter !== null) {
    targets = [letter];
    outcome.byLetter = true;
  }
  if (targets.length === 0) {
    // Часть подписи: пустой столбец сотрудника заполняем, занятый (числа, названия, артикулы)
    // молча не затираем
    const filled = partial.filter((col) => isOccupied(grid, col));
    if (filled.length > 0) {
      const list = filled.map((col) => `${columnLetters(col)}`).join(', ');
      return fail(
        'ambiguous_column',
        `результат: «${spec.target}» похоже на столбец ${list}, в нём уже есть данные. Нужна его ` +
          'буква (перезаписать) или другое название (новый столбец)',
      );
    }
    targets = partial;
  }
  if (targets.length > 1) {
    const picked = pick(spec.target, 'результат', targets);
    if (typeof picked !== 'number') return picked;
  }
  // Подписи нет в шапке - новый столбец справа от занятых: ничего не сдвигается
  let target = targets[0] ?? grid.lastColumn + 1;
  const titleRow = titlesOf(grid, source).at(-1)?.row ?? Math.max(1, grid.headerEnd);
  if (targets.length === 0) {
    const used = [titleRow, ...grid.rows.filter((row) => row > grid.headerEnd)];
    while (target <= MAX_COLUMN && used.some((row) => isCovered(grid.merged, row, target))) {
      target += 1;
    }
  }
  if (target > MAX_COLUMN) return fail('no_column', 'справа от таблицы нет места для столбца');
  if (target === condition) return fail('no_column', 'результат и условие - один столбец');
  outcome.targetIsNew = targets.length === 0;
  outcome.source = columnLetters(source);
  outcome.target = columnLetters(target);

  const writes: CellWrite[] = [];
  const noRule: number[] = [];
  let belowZero = 0;
  const textRows: number[] = [];
  const totals: number[] = [];
  for (const row of grid.rows) {
    if (row <= grid.headerEnd || spec.rows?.has(row) === false) continue;
    if (spec.skip?.has(row) === true) continue;
    const cells = grid.byRow.get(row) ?? new Map<number, SheetCell>();
    const priceCell = cells.get(source);
    // Цену «=N» отобранной строке ставим и там, где прежней цены числом нет
    const set = spec.rows !== undefined && spec.steps.some(({ factor }) => factor === 0);
    const price = priceOf(priceCell?.value) ?? (set ? 0 : null);
    if (price === null) {
      if (isUnpricedItem(cells, source)) textRows.push(row);
      continue;
    }
    if (grid.numbering.has(row)) continue;
    const label = [...cells.values()].find(({ value }) => typeof value === 'string')?.value;
    if (typeof label === 'string' && TOTAL_ROW.test(label)) {
      totals.push(row);
      continue;
    }
    outcome.priceRows += 1;
    const deciding = condition === undefined ? undefined : cells.get(condition)?.value;
    const steps = stepsOf(spec, deciding);
    const result = steps === null ? 0 : roundTo(applySteps(price, steps), spec.round);
    // Цена не бывает нулевой и отрицательной: «-500 руб» от 300 не пишется, строка названа
    if (steps === null || result <= 0 || isCovered(grid.merged, row, target)) {
      if (steps !== null && result <= 0) belowZero += 1;
      noRule.push(row);
      continue;
    }
    const old = cells.get(target);
    if (old !== undefined && old.value !== null) outcome.replaced += 1;
    if (old?.formula === true) outcome.replacedFormulas += 1;
    writes.push({
      row,
      col: target,
      value: result,
      style: outcome.targetIsNew ? priceCell?.style : (old?.style ?? priceCell?.style),
    });
    const how = steps.map(({ label }) => label).join(', ');
    if (outcome.samples.length < MAX_SAMPLES &&
      !outcome.samples.some((item) => item.how === how)) {
      outcome.samples.push({ row, price, how, result });
    }
  }
  outcome.noRuleRows = noRule.slice(0, MAX_ROWS_LISTED);
  outcome.noRuleCount = noRule.length;
  outcome.textPriceRows = textRows.slice(0, MAX_ROWS_LISTED);
  outcome.textPriceCount = textRows.length;
  outcome.totalRows = totals.slice(0, MAX_ROWS_LISTED);
  outcome.written = writes.length;
  if (spec.rows !== undefined) outcome.changedRows = writes.map(({ row }) => row);
  if (writes.length === 0) {
    return {
      ...outcome,
      status: 'no_prices',
      problem:
        outcome.priceRows === 0
          ? `в столбце ${outcome.source} нет цен`
          : belowZero === outcome.priceRows
            ? 'после расчёта цена не больше нуля: проверь действие у сотрудника'
            : 'ни одна строка не подошла под правила',
    };
  }
  if (outcome.targetIsNew) {
    const row = titleRow;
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
