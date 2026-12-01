import type { PriceItem } from '../../kit/domain/models';
import {
  isNotStockDateHeader,
  isStockHeader,
  parseStockCell,
  parseStockDate,
  stockDateInHeader,
} from '../../kit/domain/price-stock';
import {
  forEachSourceRow,
  itemPrices,
  itemWords,
  mostlyFound,
  numberKey,
  numbersOf,
  wordsOf,
  type NumberContext,
  type ScriptSource,
} from './script-reconcile';
import { columnHeaders } from './table-vat';

/**
 * Сверка остатка, его даты и описания позиций скрипта с исходником. Столбцы таблицы код видит
 * сам, а скрипт может вернуть что угодно: «>100» как 100, номер строки или минимальную партию
 * как остаток, готовый текст вместо описания. Поэтому берётся только подтверждённое файлом:
 *   * остаток - читаемая ячейка столбца остатка в строке с ценой позиции и её названием;
 *   * дата - ячейка той же строки либо заголовок столбца остатка;
 *   * описание - все его слова есть в этой строке, её блоке или названии таблицы.
 * Неподтверждённое поле снимается, запись цен не блокируется.
 */

/** Ячейка остатка: столбец, число и дата из заголовка столбца. */
interface StockSpot {
  column: number;
  value: number;
  headerDay: string | undefined;
}

/** Строка исходника, в которой ищем позицию. Ею пользуется и сверка НДС (`script-vat.ts`). */
export interface StockRow {
  /** Номер таблицы, ячейки строки и заголовки столбцов над ней (см. `columnHeaders`). */
  table: number;
  cells: readonly string[];
  names: readonly string[];
  context: NumberContext;
  /** Число строки -> столбцы, где оно стоит: ячейка цены сама себе остатком не служит. */
  numbers: ReadonlyMap<string, readonly number[]>;
  stock: readonly StockSpot[];
  /** Дни из ячеек строки, кроме столбцов цены, прихода и других событий. */
  days: ReadonlySet<string>;
  /** Группы цифр строки и шапки над ней: числа описания должны быть среди них. */
  digits: ReadonlySet<string>;
  headerDigits: ReadonlySet<string>;
}

/**
 * Предел перебора строк за одну сверку. Когда цена у тысяч позиций одна, каждая позиция
 * сравнивалась бы со всеми строками, и процесс стоял бы минутами. Что не успело подтвердиться,
 * не записывается: «нет данных» лучше непроверенного остатка.
 */
export const MAX_STOCK_ROW_CHECKS = 2_000_000;

const DIGIT_RUN = /\d+/gu;
const SPACE_RUN = /\s+/gu;

const digitRuns = (text: string): string[] => text.match(DIGIT_RUN) ?? [];

const LETTER = /\p{L}/u;

/** Текст ячейки для поиска строки по точному названию. */
const nameKey = (text: string): string => text.replace(SPACE_RUN, ' ').trim().toLowerCase();

/** Что известно о строке до разбора её ячеек. */
type RowPlace = Pick<
  StockRow,
  'table' | 'cells' | 'names' | 'context' | 'headerDigits'
>;

/** Собрать из строки таблицы всё, с чем сверяются позиции. */
function stockRowOf(place: RowPlace, headers: readonly string[]): StockRow {
  const { cells } = place;
  const numbers = new Map<string, number[]>();
  const stock: StockSpot[] = [];
  const days = new Set<string>();
  cells.forEach((cell, column) => {
    if (cell === '') return;
    for (const key of new Set(numbersOf(cell))) {
      numbers.set(key, [...(numbers.get(key) ?? []), column]);
    }
    const header = headers[column] ?? '';
    const quantity = parseStockCell(cell);
    if (quantity.kind === 'ok' && isStockHeader(header)) {
      stock.push({ column, value: quantity.value, headerDay: stockDateInHeader(header) });
    }
    const day = parseStockDate(cell);
    if (day.kind === 'ok' && !isNotStockDateHeader(header)) days.add(day.day);
  });
  const digits = new Set(digitRuns(cells.join(' ')));
  return { ...place, numbers, stock, days, digits };
}

/** Строка относится к позиции: её название стоит в строке, блоке или названии таблицы. */
function hasItemName(row: StockRow, words: readonly string[]): boolean {
  const { row: own, block, title } = row.context;
  return mostlyFound(words, (word) => own.has(word) || block.has(word) || title.has(word));
}

/** Поиск строки позиции: сначала по точному названию в ячейке, затем перебором с пределом. */
export class ItemRows {
  private readonly byPrice = new Map<string, StockRow[]>();
  private readonly byName = new Map<string, StockRow[]>();
  private checksLeft: number;

  constructor(source: ScriptSource, maxChecks: number) {
    this.checksLeft = maxChecks;
    let table = -1;
    let headers: string[] = [];
    let names: readonly string[] = [];
    let block: (readonly string[])[] = [];
    let headerDigits: ReadonlySet<string> = new Set();
    let afterHeader = false;
    forEachSourceRow(source, ({ table: current, cells, isHeader, context }) => {
      if (current !== table) {
        table = current;
        headers = [];
        names = [];
        headerDigits = new Set();
        afterHeader = false;
      }
      if (isHeader) {
        if (!afterHeader) block = [];
        block.push(cells);
        cells.forEach((cell, column) => {
          if (cell === '') return;
          // Шапка из нескольких строк склеивается, новая шапка ниже по листу заменяет прежнюю.
          const above = afterHeader ? (headers[column] ?? '') : '';
          headers[column] = `${above} ${cell}`.trim();
        });
        headerDigits = new Set(digitRuns(headers.join(' ')));
      } else {
        // Название группы или товар без цены шапку столбцов не меняют.
        if (afterHeader) names = columnHeaders(block) ?? names;
        const place = { table: current, cells, names, context, headerDigits };
        this.add(stockRowOf(place, headers), cells);
      }
      afterHeader = isHeader;
    });
  }

  private add(row: StockRow, cells: readonly string[]): void {
    const push = (index: Map<string, StockRow[]>, key: string): void => {
      const rows = index.get(key);
      if (rows === undefined) index.set(key, [row]);
      else rows.push(row);
    };
    for (const price of row.numbers.keys()) push(this.byPrice, price);
    for (const key of new Set(cells.filter((cell) => LETTER.test(cell)).map(nameKey))) {
      push(this.byName, key);
    }
  }

  /** Есть ли строка с ценой и названием позиции, для которой `test` истинно. */
  some(item: PriceItem, test: (row: StockRow, price: string) => boolean): boolean {
    const prices = new Set(itemPrices(item).map(numberKey));
    const named = this.byName.get(nameKey(item.productName)) ?? [];
    for (const price of prices) {
      const matches = (row: StockRow): boolean =>
        this.spend() && row.numbers.has(price) && test(row, price);
      if (named.some(matches)) return true;
    }
    const words = itemWords(item);
    for (const price of prices) {
      const rows = this.byPrice.get(price) ?? [];
      const matches = (row: StockRow): boolean =>
        this.spend() && hasItemName(row, words) && test(row, price);
      if (rows.some(matches)) return true;
    }
    return false;
  }

  /**
   * Все строки позиции, где стоит её цена `price`: с точным названием, а без них - с его словами.
   * Предел перебора исчерпан - `undefined`: по части строк вывод делать нельзя.
   */
  rowsOf(item: PriceItem, price: string): readonly StockRow[] | undefined {
    const collect = (
      rows: readonly StockRow[],
      test: (row: StockRow) => boolean,
    ): StockRow[] | undefined => {
      const found: StockRow[] = [];
      for (const row of rows) {
        if (!this.spend()) return undefined;
        if (test(row)) found.push(row);
      }
      return found;
    };
    const named = this.byName.get(nameKey(item.productName)) ?? [];
    const own = collect(named, (row) => row.numbers.has(price));
    if (own === undefined || own.length > 0) return own;
    const words = itemWords(item);
    return collect(this.byPrice.get(price) ?? [], (row) => hasItemName(row, words));
  }

  private spend(): boolean {
    this.checksLeft -= 1;
    return this.checksLeft >= 0;
  }
}

/** Остаток позиции в строке: ячейка остатка с тем же числом, но не ячейка самой цены. */
function stockSpot(row: StockRow, price: string, value: number): StockSpot | undefined {
  const priceColumns = row.numbers.get(price) ?? [];
  return row.stock.find(
    (spot) => spot.value === value && priceColumns.some((column) => column !== spot.column),
  );
}

/** Сколько значений снято: исходник их рядом с позицией не подтвердил. */
export interface UnconfirmedStock {
  stock: number;
  stockDate: number;
  description: number;
}

/** Позиции с подтверждёнными полями и число снятых. */
export interface ConfirmedStock {
  items: PriceItem[];
  unconfirmed: UnconfirmedStock;
}

/** Все слова и числа описания стоят рядом с позицией. */
function descriptionTest(description: string): (row: StockRow) => boolean {
  const words = wordsOf(description);
  const digits = digitRuns(description);
  return ({ context: { row, block, title }, digits: own, headerDigits }) =>
    words.every((word) => row.has(word) || block.has(word) || title.has(word)) &&
    digits.every((run) => own.has(run) || headerDigits.has(run));
}

/** Оставить у позиций только остаток, дату и описание, подтверждённые исходником. */
export function confirmScriptStock(
  items: readonly PriceItem[],
  source: ScriptSource,
  maxChecks: number = MAX_STOCK_ROW_CHECKS,
): ConfirmedStock {
  const unconfirmed: UnconfirmedStock = { stock: 0, stockDate: 0, description: 0 };
  const hasFields = (item: PriceItem): boolean =>
    item.stockQuantity !== undefined || item.description !== undefined;
  // Прежние скрипты этих полей не возвращают: второй проход по исходнику им не нужен.
  if (!items.some(hasFields)) return { items: [...items], unconfirmed };
  const rows = new ItemRows(source, maxChecks);
  const confirmed = items.map((item): PriceItem => {
    if (!hasFields(item)) return item;
    const { stockQuantity, stockDate, description, ...rest } = item;
    const result: PriceItem = rest;
    if (stockQuantity !== undefined) {
      const spotOf = (row: StockRow, price: string): StockSpot | undefined =>
        stockSpot(row, price, stockQuantity);
      const found = rows.some(item, (row, price) => spotOf(row, price) !== undefined);
      if (found) result.stockQuantity = stockQuantity;
      else unconfirmed.stock += 1;
      if (found && stockDate !== undefined) {
        // Дата - из той же строки, что и остаток, или из заголовка его столбца.
        const dated = rows.some(item, (row, price) => {
          const spot = spotOf(row, price);
          return spot !== undefined && (row.days.has(stockDate) || spot.headerDay === stockDate);
        });
        if (dated) result.stockDate = stockDate;
        else unconfirmed.stockDate += 1;
      }
    }
    if (description !== undefined) {
      if (rows.some(item, descriptionTest(description))) result.description = description;
      else unconfirmed.description += 1;
    }
    return result;
  });
  return { items: confirmed, unconfirmed };
}

/** Предупреждения о снятых значениях. */
export function unconfirmedStockWarnings(unconfirmed: UnconfirmedStock): string[] {
  const lines: Array<[number, string]> = [
    [unconfirmed.stock, 'Остаток не подтверждён столбцом остатка в исходнике и не записан'],
    [unconfirmed.stockDate, 'Дата остатка не подтверждена исходником, остаток записан без даты'],
    [unconfirmed.description, 'Описание не подтверждено строкой исходника и не записано'],
  ];
  return lines
    .filter(([count]) => count > 0)
    .map(([count, text]) => `${text}. Позиций: ${count}.`);
}
