/**
 * Книга анкеты обновления поставщиков (доработки 01.12.2026, п.13): что попадает в файл. Сборку
 * xlsx делает адаптер проекта. Общая выгрузка таблиц (`TableExporter`) не подходит: она не умеет
 * цвет ячеек и скрытые колонки, а пустые поля в анкете нужно выделить.
 */

/**
 * Оформление ячейки: `header` - заголовок, `text` - обычная, `empty` - пустое поле, которое
 * просят заполнить (цвет), `service` - служебная, менять её нельзя (серая). Для листа «Как
 * заполнить» (patch-141): `title` - крупный заголовок листа, `section` - заголовок шага или
 * раздела, `note` - строка пояснения без рамки и переноса (длинная продолжается в соседние пустые
 * ячейки), `example` - значение примера (свой цвет, курсив), его не заполняют.
 */
export type FormCellStyle =
  | 'header'
  | 'text'
  | 'empty'
  | 'service'
  | 'title'
  | 'section'
  | 'note'
  | 'example';

/** Ячейка: всегда текст, чтобы Excel не превращал коды и ИНН в числа. */
export interface FormCell {
  text: string;
  style: FormCellStyle;
}

/**
 * Колонка листа: ширина в знаках; `hidden` - служебная, сотруднику не показывается; `style` -
 * оформление пустых ячеек колонки (по умолчанию `text`: новые строки сотрудника тоже текстовые).
 */
export interface FormColumn {
  width: number;
  hidden?: boolean;
  style?: FormCellStyle;
}

/** Лист: первая строка - заголовки, она закреплена вместе с `frozenColumns` первыми колонками. */
export interface FormSheet {
  name: string;
  columns: FormColumn[];
  rows: FormCell[][];
  frozenColumns: number;
}

/** Сборка файла xlsx. Значения пишутся текстом, формул в файле нет. */
export interface FormWorkbookBuilder {
  build(sheets: readonly FormSheet[]): Uint8Array;
}
