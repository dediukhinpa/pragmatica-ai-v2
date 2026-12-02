import type { PriceItem } from '../../kit/domain/models';
import { omitVat, readVat } from '../../kit/domain/price-vat';
import { forEachSourceRow, itemPrices, numberKey, type ScriptSource } from './script-reconcile';
import { ItemRows, MAX_STOCK_ROW_CHECKS, type StockRow } from './script-stock';
import {
  PRICE_HEADER,
  mentionsVat,
  neighbourVat,
  resolveVat,
  sameHeaderVat,
  tableVatOf,
  vatNeighbours,
  type TableVat,
  type VatMark,
} from './table-vat';

/**
 * Признак НДС позиций скрипта. Скрипт его не возвращает: код находит в исходнике строку позиции
 * и столбец, где стоит её цена, и читает признак там же, где при разборе таблицы. Поэтому его
 * получают и сохранённые раньше скрипты, а выдумать его скрипт не может. Строк позиции несколько
 * или цен несколько (тиражи) - признак должен быть один у всех, иначе его нет.
 */

/** Позиции с признаком из исходника и число позиций, где он указан неоднозначно. */
export interface ScriptVat {
  items: PriceItem[];
  unclear: number;
}

/** Утверждения о ценах каждой таблицы исходника. */
function tableVats(source: ScriptSource): TableVat[] {
  const places = source.tables.map(() => ({ first: -1, last: -1 }));
  const seen = source.tables.map(() => 0);
  forEachSourceRow(source, ({ table, isHeader }) => {
    const place = places[table];
    const index = seen[table] ?? 0;
    seen[table] = index + 1;
    if (isHeader || place === undefined) return;
    if (place.first === -1) place.first = index;
    place.last = index;
  });
  const sole = source.tables.length === 1;
  return source.tables.map((table, index) =>
    tableVatOf(table, { ...(places[index] ?? { first: -1, last: -1 }), sole }),
  );
}

/** Признак цены `price` в одной строке исходника. */
function rowVat(
  row: StockRow,
  price: string,
  source: ScriptSource,
  vats: readonly TableVat[],
): VatMark {
  const table = source.tables[row.table];
  const tableVat = vats[row.table];
  if (table === undefined || tableVat === undefined) return undefined;
  const headerOf = (column: number): string => row.names[column] ?? '';
  // То же число бывает и в другом столбце («Мин. партия 100»): он о цене ничего не говорит.
  const columns = (row.numbers.get(price) ?? []).filter(
    (column) =>
      PRICE_HEADER.test(headerOf(column)) || readVat(headerOf(column)).kind !== 'absent',
  );
  const header = sameHeaderVat(columns.map((column) => readVat(headerOf(column))));
  const neighbours = vatNeighbours(table, columns, headerOf);
  return resolveVat(header, neighbourVat(row.cells, neighbours), tableVat);
}

/** Поставить позициям признак НДС, который подтверждает исходник; чужой признак снимается. */
export function markScriptVat(
  items: readonly PriceItem[],
  source: ScriptSource,
  maxChecks: number = MAX_STOCK_ROW_CHECKS,
): ScriptVat {
  const plain = items.map((item): PriceItem => omitVat(item));
  // Слова «НДС» в файле нет: второй проход по исходнику не нужен.
  if (!source.tables.some(mentionsVat)) return { items: plain, unclear: 0 };
  const rows = new ItemRows(source, maxChecks);
  const vats = tableVats(source);
  // Одну строку спрашивают многие позиции с той же ценой: второй раз она не разбирается.
  const known = new Map<StockRow, Map<string, VatMark>>();
  const markOf = (row: StockRow, price: string): VatMark => {
    const marks = known.get(row) ?? new Map<string, VatMark>();
    if (!marks.has(price)) marks.set(price, rowVat(row, price, source, vats));
    known.set(row, marks);
    return marks.get(price);
  };
  const vatOf = (item: PriceItem): VatMark => {
    const marks = new Set<VatMark>();
    for (const price of new Set(itemPrices(item).map(numberKey))) {
      const found = rows.rowsOf(item, price);
      if (found === undefined || found.length === 0) return 'unclear';
      for (const row of found) {
        marks.add(markOf(row, price));
        if (marks.size > 1) return 'unclear';
      }
    }
    const [mark] = marks;
    return mark;
  };
  let unclear = 0;
  const marked = plain.map((item): PriceItem => {
    const mark = vatOf(item);
    if (mark === 'unclear') unclear += 1;
    return mark === undefined || mark === 'unclear' ? item : { ...item, priceVat: mark };
  });
  return { items: marked, unclear };
}
