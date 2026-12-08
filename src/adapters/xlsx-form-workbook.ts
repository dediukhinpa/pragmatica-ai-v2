import type {
  FormCellStyle,
  FormSheet,
  FormWorkbookBuilder,
} from '../agents/suppliers/update-form-workbook';
import { buildXlsxWorkbook, type XlsxPalette, type XlsxSheet } from './xlsx-core';
import { TABLE_STYLES } from './xlsx-table-style';

/**
 * Сборка xlsx для анкеты обновления поставщиков: цвет ячеек, скрытые колонки, закреплённая
 * шапка, крупный заголовок и пояснения листа «Как заполнить» (patch-141). Объединения ячеек и
 * выпадающих списков нет. Все значения пишутся текстом (`inlineStr`): формула из чужих данных не
 * исполнится, а Excel не превратит ИНН и коды в числа. С patch-142 книгу собирает общее ядро
 * (`xlsx-core.ts`), стили - из палитры проекта (`TABLE_STYLES`); вид анкеты прежний.
 */

/**
 * Палитра анкеты: стили проекта с её именами, в прежнем порядке (номера `cellXfs` 1-8 те же,
 * числовых стилей в анкете нет - всё текстом).
 */
const FORM_STYLES: XlsxPalette<FormCellStyle> = {
  header: TABLE_STYLES.header,
  text: TABLE_STYLES.text,
  empty: TABLE_STYLES.empty,
  service: TABLE_STYLES.service,
  title: TABLE_STYLES.title,
  section: TABLE_STYLES.section,
  note: TABLE_STYLES.note,
  example: TABLE_STYLES.example,
};

/** Лист анкеты в виде ядра: шапка закреплена, у колонки без стиля - текстовый. */
function coreSheet(sheet: FormSheet): XlsxSheet<FormCellStyle> {
  return {
    name: sheet.name,
    // Стиль у колонки: новые строки сотрудника тоже текстовые, нули в начале ИНН не пропадут.
    columns: sheet.columns.map(({ width, hidden, style }) => ({
      width,
      hidden,
      style: style ?? 'text',
    })),
    rows: sheet.rows.map((cells) => ({
      cells: cells.map(({ text, style }) => ({ value: text, style })),
    })),
    frozenRows: 1,
    frozenColumns: sheet.frozenColumns,
  };
}

/** Сборщик книги анкеты. */
export class XlsxFormWorkbook implements FormWorkbookBuilder {
  build(sheets: readonly FormSheet[]): Uint8Array {
    return buildXlsxWorkbook(FORM_STYLES, sheets.map(coreSheet));
  }
}
