import type { PriceWorkbook } from './workbook';

/** Шапка прайса: название, описание продукции и условия работы строками над таблицей. */
export interface PriceHeader {
  title?: string | undefined;
  description: readonly string[];
  terms: readonly string[];
}

const TERMS_TITLE = 'Условия работы';
const TITLE_LINE_HEIGHT = 20;
const TEXT_LINE_HEIGHT = 15.5;
const MAX_LINE_HEIGHT = 409;
/** Жирный шрифт 14 пт шире обычного во столько раз. */
const TITLE_WIDTH_FACTOR = 1.35;
/** Уже этой ширины (в знаках) текст шапки не сжимаем: объединяем больше столбцов. */
const MIN_TEXT_WIDTH = 60;
const MAX_MERGED_COLUMNS = 30;

/** Строки шапки по порядку. */
export function headerLines(header: PriceHeader): Array<{ text: string; bold: boolean }> {
  const clean = (lines: readonly string[]): string[] =>
    lines.flatMap((line) => line.split('\n')).map((line) => line.trim()).filter((line) => line !== '');
  const terms = clean(header.terms);
  return [
    ...clean([header.title ?? '']).map((text) => ({ text, bold: true })),
    ...clean(header.description).map((text) => ({ text, bold: false })),
    ...(terms.length === 0 ? [] : [{ text: TERMS_TITLE, bold: true }]),
    ...terms.map((text) => ({ text, bold: false })),
  ];
}

/** Вставить шапку над таблицей листа. */
export function insertHeader(
  book: PriceWorkbook,
  sheet: string,
  header: PriceHeader,
): { rows: number; freezeRemoved: boolean } {
  const lines = headerLines(header);
  const used = book.cells(sheet).filter(({ value }) => value !== null).map(({ col }) => col);
  const left = used.length === 0 ? 1 : used.reduce((min, col) => Math.min(min, col));
  let right = used.length === 0 ? left : used.reduce((max, col) => Math.max(max, col));
  while (book.widthOf(sheet, left, right) < MIN_TEXT_WIDTH && right - left < MAX_MERGED_COLUMNS) {
    right += 1;
  }
  const width = book.widthOf(sheet, left, right);
  const sized = lines.map(({ text, bold }) => {
    const rows = Math.ceil((text.length * (bold ? TITLE_WIDTH_FACTOR : 1)) / width);
    const height = Math.max(1, rows) * (bold ? TITLE_LINE_HEIGHT : TEXT_LINE_HEIGHT);
    return { text, bold, height: Math.min(MAX_LINE_HEIGHT, height) };
  });
  // Пустая строка отделяет шапку от таблицы
  const all = [...sized, { text: '', bold: false, height: TEXT_LINE_HEIGHT }];
  return { rows: all.length, ...book.insertTop(sheet, all, left, right) };
}
