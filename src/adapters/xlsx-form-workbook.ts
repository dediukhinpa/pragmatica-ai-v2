import type {
  FormCellStyle,
  FormSheet,
  FormWorkbookBuilder,
} from '../agents/suppliers/update-form-workbook';
import { buildXlsxWorkbook, type XlsxSheet } from './xlsx-core';
import { TABLE_STYLES, fitRowHeights } from './xlsx-table-style';

/**
 * Сборка xlsx для анкеты обновления поставщиков и файла «Изменения по анкете»: цвет ячеек,
 * скрытые колонки, закреплённая шапка, крупный заголовок и пояснения листа «Как заполнить»
 * (patch-141). Объединения ячеек и выпадающих списков нет. Все значения пишутся текстом
 * (`inlineStr`): формула из чужих данных не исполнится, а Excel не превратит ИНН и коды в
 * числа. С patch-142 анкета на общем слое оформления (`xlsx-table-style.ts`): палитра проекта
 * целиком (`TABLE_STYLES`; первые восемь стилей - прежние стили анкеты, номера `cellXfs` 1-8 те
 * же) и высота строк по переносу (`fitRowHeights`), чтобы длинные значения и подсказки
 * читались без ручной правки.
 */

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
    return buildXlsxWorkbook(
      TABLE_STYLES,
      sheets.map((sheet) => fitRowHeights(coreSheet(sheet), TABLE_STYLES)),
    );
  }
}
