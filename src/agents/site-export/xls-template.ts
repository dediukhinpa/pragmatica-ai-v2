import { DomainError } from '@business-ai/core';
import type { TableCell, TableSheet } from '@business-ai/core';
import type { SiteExportDeps } from './deps';

/**
 * Шаблон в старом формате .xls (patch-172). Рабочая книга сервиса документов читает только
 * xlsx, и .xls-файл сотрудника не открывался как шаблон: агент читал его как материал и
 * заполнять было нечего. Здесь .xls разбирается тем же разборщиком, что читает вложения, и
 * собирается в xlsx экспортом таблиц (как xlsx-копия прайса): строки и столбцы те же, каждая
 * таблица - свой лист. Оформление исходного файла (цвета, ширины, списки) не переносится.
 */

/** Расширение старого формата Excel. */
export const XLS_EXTENSION = '.xls';
/** Длина «.xlsx» (имя файла экспорта передаётся без расширения). */
const XLSX_SUFFIX = '.xlsx'.length;
/** Файл .xls не разобрался или не собрался в xlsx. */
const UNREADABLE_XLS = 'Файл .xls не удалось открыть как таблицу: пришлите его, пожалуйста, в xlsx.';
/** Имя листа, если у таблицы нет своего (номер - с 1). */
const SHEET_NAME_PREFIX = 'Лист';

/** Файл .xls (а не .xlsx и не .xlsm). */
export function isXlsName(name: string): boolean {
  return name.trim().toLowerCase().endsWith(XLS_EXTENSION);
}

/** Имя файла xlsx на месте .xls. */
export function xlsxNameOf(name: string): string {
  return `${name.trim().slice(0, -XLS_EXTENSION.length)}.xlsx`;
}

/** Таблица разбора как лист: первая строка - шапка листа, строки выровнены по ширине. */
function sheetOf(table: readonly (readonly string[])[], index: number): TableSheet | null {
  const width = Math.max(0, ...table.map((row) => row.length));
  if (width === 0) return null;
  const pad = (row: readonly string[]): TableCell[] =>
    Array.from({ length: width }, (_, column) => row[column] ?? '');
  const [head = [], ...rest] = table;
  return {
    name: `${SHEET_NAME_PREFIX} ${index + 1}`,
    columns: pad(head).map(String),
    rows: rest.map(pad),
  };
}

/** Итог перевода: байты xlsx и имя либо причина, почему не вышло. */
export type XlsConversion =
  | { ok: true; bytes: Uint8Array; fileName: string }
  | { ok: false; message: string };

/** Перевести .xls в xlsx: разбор таблиц и экспорт листов. */
export async function xlsAsXlsx(
  deps: Pick<SiteExportDeps, 'parser' | 'tableExporter'>,
  name: string,
  bytes: Uint8Array,
): Promise<XlsConversion> {
  if (deps.parser === undefined || deps.tableExporter === undefined) {
    return { ok: false, message: 'Файл .xls сейчас не открыть как шаблон: пришлите его в xlsx.' };
  }
  let parsed;
  try {
    parsed = await deps.parser.parse(name, bytes);
  } catch (error) {
    if (error instanceof DomainError) return { ok: false, message: UNREADABLE_XLS };
    throw error;
  }
  const sheets = parsed.tables
    .map((table, index) => sheetOf(table, index))
    .filter((sheet): sheet is TableSheet => sheet !== null);
  if (sheets.length === 0) {
    return { ok: false, message: 'В файле .xls не нашлось таблиц: проверьте файл.' };
  }
  const fileName = xlsxNameOf(name);
  try {
    const file = await deps.tableExporter.export(sheets, 'xlsx', fileName.slice(0, -XLSX_SUFFIX));
    return { ok: true, bytes: file.bytes, fileName };
  } catch (error) {
    // Слишком большая таблица и прочие отказы экспорта - понятная причина, а не сбой хода.
    if (error instanceof DomainError) return { ok: false, message: UNREADABLE_XLS };
    throw error;
  }
}
