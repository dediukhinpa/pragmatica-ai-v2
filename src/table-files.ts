/**
 * Что считается таблицей (решение владельца 08.12, п.8): файлы `.xlsx`, `.xls` и `.csv`.
 * До 500 МиБ принимаются, хранятся и проверяются только таблицы; пределы прочих файлов
 * (PDF, DOCX и т. п.) прежние. До скачивания известны лишь имя и размер, поэтому вид файла
 * определяется по расширению, а содержимое сверяется отдельно (см. `outgoing-guard-stream.ts`).
 */

/** Байт в мебибайте. */
export const BYTES_PER_MIB = 1024 * 1024;

/**
 * Потолок платформенной настройки `BITRIX24_MAX_TABLE_FILE_BYTES` (предел таблицы в канале
 * Bitrix24): больше значение платформа не принимает, проект его тоже не превышает.
 */
export const TABLE_FILE_BYTES_LIMIT = 500 * BYTES_PER_MIB;

/** Вид таблицы по расширению. */
export type TableFileKind = 'xlsx' | 'xls' | 'csv';

/** Расширение таблицы в конце имени (без учёта регистра). */
const TABLE_EXTENSION = /\.(xlsx|xls|csv)$/i;

/**
 * Вид таблицы по имени файла.
 *
 * @param name Имя файла, как его прислали или как оно уйдёт сотруднику.
 * @returns `xlsx`, `xls`, `csv` или `null`, если это не таблица.
 */
export function tableKindOf(name: string): TableFileKind | null {
  const extension = TABLE_EXTENSION.exec(name)?.[1]?.toLowerCase();
  if (extension === 'xlsx' || extension === 'xls' || extension === 'csv') return extension;
  return null;
}

/**
 * Таблица ли файл (xlsx, xls, csv) по имени.
 *
 * @param name Имя файла.
 */
export function isTableFileName(name: string): boolean {
  return tableKindOf(name) !== null;
}
