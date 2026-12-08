import { zipTextParts } from './zip-parts';

/**
 * Общее ядро xlsx проекта (patch-142): палитра стилей, листы, строки и ячейки - в XML книги и zip.
 * На нём стоят анкета (`xlsx-form-workbook.ts`) и выгрузка таблиц с оформлением
 * (`xlsx-table-style.ts`, `styled-table-exporter.ts`). Ядро ничего не решает о виде таблицы:
 * ширины, высоты строк и стили ячеек задаёт вызывающий. Текст пишется как текст (`inlineStr`):
 * формула из чужих данных не исполнится. Отдельная зависимость ради нескольких XML не нужна.
 */

/** Предел Excel на длину текста в ячейке: с более длинным файл не откроется. */
export const XLSX_CELL_MAX_CHARS = 32_767;
/** Предел Excel на высоту строки, пт. */
export const XLSX_ROW_MAX_HEIGHT = 409;
/** Встроенный формат «Текстовый» (`@`). */
export const XLSX_TEXT_FORMAT = 49;
/** MIME книги Excel. */
export const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

/** Знаки, которых не бывает в XML. */
// eslint-disable-next-line no-control-regex
const NOT_XML = /[\u0000-\u0008\u000b\u000c\u000e-\u001f￾￿]/g;
const LETTERS = 26;
const CHAR_CODE_A = 65;
/** Первый номер своего числового формата: до него - встроенные форматы Excel. */
const CUSTOM_FORMAT_FIRST_ID = 164;
const FONT_SIZE = 11;
const FONT_NAME = 'Calibri';
const BORDER_COLOR = 'FFBFBFBF';

const XML_HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
const NS_MAIN = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const NS_REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const NS_PACKAGE = 'http://schemas.openxmlformats.org/package/2006';
const TYPE_PREFIX = 'application/vnd.openxmlformats-officedocument.spreadsheetml';

/** Шрифт формата: без полей - обычный Calibri 11. */
export interface XlsxFont {
  readonly bold?: boolean;
  readonly italic?: boolean;
  readonly size?: number;
  /** Цвет ARGB, например `FF808080`. */
  readonly color?: string;
}

/** Формат ячейки (одна запись `cellXfs`). */
export interface XlsxCellFormat {
  readonly font?: XlsxFont;
  /** Заливка ARGB; без неё ячейка без заливки. */
  readonly fill?: string;
  /**
   * Тонкая рамка и перенос по ширине колонки (ячейки таблиц); без него - строка пояснения: без
   * рамки и переноса, длинный текст продолжается в соседние пустые ячейки.
   */
  readonly framed: boolean;
  /** Номер встроенного формата (49 - текст, 3 - `#,##0`) или свой код (`dd.mm.yyyy`). */
  readonly numberFormat: number | string;
}

/**
 * Палитра книги: имя стиля -> формат. Порядок ключей задаёт номера в `cellXfs` (с 1; нулевой -
 * обычный стиль книги, ячейкам не назначается).
 */
export type XlsxPalette<S extends string> = Readonly<Record<S, XlsxCellFormat>>;

/** Значение ячейки: текст (пустой - ячейка без значения) или конечное число. */
export type XlsxValue = string | number;

export interface XlsxCell<S extends string> {
  readonly value: XlsxValue;
  readonly style: S;
}

export interface XlsxRow<S extends string> {
  readonly cells: readonly XlsxCell<S>[];
  /** Высота, пт (по переносу текста); без неё - обычная высота Excel. */
  readonly height?: number | undefined;
}

export interface XlsxColumn<S extends string> {
  /** Ширина в знаках Excel. */
  readonly width: number;
  readonly hidden?: boolean | undefined;
  /** Стиль пустых ячеек колонки: новые значения сотрудника получают тот же вид. */
  readonly style: S;
}

export interface XlsxSheet<S extends string> {
  /** Имя листа как есть: допустимость (`excelSheetNames`) - забота вызывающего. */
  readonly name: string;
  readonly columns: readonly XlsxColumn<S>[];
  readonly rows: readonly XlsxRow<S>[];
  /** Закреплённые строки сверху (шапка) и колонки слева; 0 и 0 - без закрепления. */
  readonly frozenRows: number;
  readonly frozenColumns: number;
}

/** Текст для XML: без недопустимых знаков, с заменой разметки. */
export function escapeXml(raw: string): string {
  return raw
    .replace(NOT_XML, '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

/** Буквы колонки по номеру с нуля: 0 - A, 26 - AA. */
export function columnName(index: number): string {
  let name = '';
  for (let left = index + 1; left > 0; left = Math.floor((left - 1) / LETTERS)) {
    name = String.fromCharCode(CHAR_CODE_A + ((left - 1) % LETTERS)) + name;
  }
  return name;
}

/** Предел длины имени листа и знаки, запрещённые в нём Excel. */
const SHEET_NAME_MAX = 31;
const SHEET_NAME_FORBIDDEN = /[[\]:*?/\\]/g;
const DEFAULT_SHEET_NAME = 'Лист';

/**
 * Допустимые и уникальные (без учёта регистра) имена листов - как у сервиса выгрузки платформы:
 * запрещённые знаки -> «_», не длиннее 31 знака, повтор получает « (2)».
 */
export function excelSheetNames(names: readonly string[]): string[] {
  const used = new Set<string>();
  return names.map((raw) => {
    const cleaned = raw.replace(NOT_XML, '').replace(SHEET_NAME_FORBIDDEN, '_');
    const trimmed = cleaned.replace(/^'+|'+$/g, '').trim();
    const base = Array.from(trimmed).slice(0, SHEET_NAME_MAX).join('') || DEFAULT_SHEET_NAME;
    let title = base;
    for (let counter = 2; used.has(title.toLowerCase()); counter += 1) {
      const suffix = ` (${counter})`;
      title = Array.from(base).slice(0, SHEET_NAME_MAX - suffix.length).join('') + suffix;
    }
    used.add(title.toLowerCase());
    return title;
  });
}

function fontXml(font: XlsxFont): string {
  const marks = `${font.bold === true ? '<b/>' : ''}${font.italic === true ? '<i/>' : ''}`;
  const color = font.color === undefined ? '' : `<color rgb="${font.color}"/>`;
  const size = `<sz val="${font.size ?? FONT_SIZE}"/>`;
  return `<font>${marks}${color}${size}<name val="${FONT_NAME}"/></font>`;
}

function solidFill(color: string): string {
  return (
    `<fill><patternFill patternType="solid"><fgColor rgb="${color}"/>` +
    '<bgColor indexed="64"/></patternFill></fill>'
  );
}

/** Номер значения в списке без повторов; нового - добавить в конец. */
function indexIn(list: string[], value: string): number {
  const found = list.indexOf(value);
  if (found >= 0) return found;
  list.push(value);
  return list.length - 1;
}

/** Номера стилей палитры в `cellXfs`: по порядку ключей, с 1. */
export function paletteIndex<S extends string>(palette: XlsxPalette<S>): ReadonlyMap<S, number> {
  return new Map((Object.keys(palette) as S[]).map((name, index) => [name, index + 1]));
}

/** `styles.xml` палитры: шрифты, заливки и свои числовые форматы - без повторов. */
function stylesXml<S extends string>(palette: XlsxPalette<S>): string {
  // Нулевой шрифт - обычный: им Excel показывает ячейки вне таблицы.
  const fonts = [fontXml({})];
  const fills: string[] = [];
  const customFormats: string[] = [];
  const formats = (Object.values(palette) as XlsxCellFormat[]).map((format) => {
    const font = indexIn(fonts, fontXml(format.font ?? {}));
    // Первые две заливки Excel считает своими.
    const fill = format.fill === undefined ? 0 : indexIn(fills, solidFill(format.fill)) + 2;
    const numFmt =
      typeof format.numberFormat === 'number'
        ? format.numberFormat
        : indexIn(customFormats, format.numberFormat) + CUSTOM_FORMAT_FIRST_ID;
    return (
      `<xf numFmtId="${numFmt}" fontId="${font}" fillId="${fill}" ` +
      `borderId="${format.framed ? 1 : 0}" xfId="0" ` +
      'applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1">' +
      `<alignment vertical="top"${format.framed ? ' wrapText="1"' : ''}/></xf>`
    );
  });
  const numFmts =
    customFormats.length === 0
      ? ''
      : `<numFmts count="${customFormats.length}">` +
        customFormats
          .map(
            (code, index) =>
              `<numFmt numFmtId="${index + CUSTOM_FORMAT_FIRST_ID}" ` +
              `formatCode="${escapeXml(code)}"/>`,
          )
          .join('') +
        '</numFmts>';
  const side = (name: string): string =>
    `<${name} style="thin"><color rgb="${BORDER_COLOR}"/></${name}>`;
  return (
    `${XML_HEAD}<styleSheet xmlns="${NS_MAIN}">${numFmts}` +
    `<fonts count="${fonts.length}">${fonts.join('')}</fonts>` +
    `<fills count="${fills.length + 2}"><fill><patternFill patternType="none"/></fill>` +
    `<fill><patternFill patternType="gray125"/></fill>${fills.join('')}</fills>` +
    '<borders count="2"><border><left/><right/><top/><bottom/><diagonal/></border>' +
    `<border>${['left', 'right', 'top', 'bottom'].map(side).join('')}<diagonal/></border>` +
    '</borders>' +
    '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
    `<cellXfs count="${formats.length + 1}">` +
    '<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>' +
    `${formats.join('')}</cellXfs>` +
    '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>' +
    '</styleSheet>'
  );
}

/** Закрепление верхних строк и левых колонок. */
function paneXml(rows: number, columns: number): string {
  if (rows === 0 && columns === 0) return '';
  const corner = `${columnName(columns)}${rows + 1}`;
  const xSplit = columns === 0 ? '' : `xSplit="${columns}" `;
  const ySplit = rows === 0 ? '' : `ySplit="${rows}" `;
  const pane = rows === 0 ? 'topRight' : columns === 0 ? 'bottomLeft' : 'bottomRight';
  return `<pane ${xSplit}${ySplit}topLeftCell="${corner}" activePane="${pane}" state="frozen"/>`;
}

function cellXml(reference: string, style: number, value: XlsxValue): string {
  const open = `<c r="${reference}" s="${style}"`;
  if (typeof value === 'number') {
    // Нечисло и бесконечность Excel не прочитает: ячейка остаётся пустой.
    return Number.isFinite(value) ? `${open}><v>${value}</v></c>` : `${open}/>`;
  }
  if (value === '') return `${open}/>`;
  const text = escapeXml(value.slice(0, XLSX_CELL_MAX_CHARS));
  return `${open} t="inlineStr"><is><t xml:space="preserve">${text}</t></is></c>`;
}

function sheetXml<S extends string>(sheet: XlsxSheet<S>, styles: ReadonlyMap<S, number>): string {
  const styleOf = (name: S): number => styles.get(name) ?? 0;
  const columns = sheet.columns
    .map(
      ({ width, hidden, style }, index) =>
        `<col min="${index + 1}" max="${index + 1}" width="${width}" customWidth="1" ` +
        `style="${styleOf(style)}"${hidden === true ? ' hidden="1"' : ''}/>`,
    )
    .join('');
  const rows = sheet.rows
    .map(({ cells, height }, rowIndex) => {
      const row = rowIndex + 1;
      const xml = cells
        .map(({ value, style }, index) =>
          cellXml(`${columnName(index)}${row}`, styleOf(style), value),
        )
        .join('');
      const custom =
        height === undefined
          ? ''
          : ` ht="${Math.min(height, XLSX_ROW_MAX_HEIGHT)}" customHeight="1"`;
      return `<row r="${row}"${custom}>${xml}</row>`;
    })
    .join('');
  return (
    `${XML_HEAD}<worksheet xmlns="${NS_MAIN}"><sheetViews><sheetView workbookViewId="0">` +
    `${paneXml(sheet.frozenRows, sheet.frozenColumns)}</sheetView></sheetViews>` +
    `${columns === '' ? '' : `<cols>${columns}</cols>`}<sheetData>${rows}</sheetData></worksheet>`
  );
}

/** Части книги: путь в архиве и содержимое. */
function workbookParts<S extends string>(
  palette: XlsxPalette<S>,
  sheets: readonly XlsxSheet<S>[],
): Array<[path: string, xml: string]> {
  const styles = paletteIndex(palette);
  const numbered = sheets.map((sheet, index) => ({ sheet, id: index + 1 }));
  const stylesId = sheets.length + 1;
  const override = (path: string, type: string): string =>
    `<Override PartName="/xl/${path}" ContentType="${TYPE_PREFIX}.${type}+xml"/>`;
  const relation = (id: number, type: string, target: string): string =>
    `<Relationship Id="rId${id}" Type="${NS_REL}/${type}" Target="${target}"/>`;
  const relations = (inner: string): string =>
    `${XML_HEAD}<Relationships xmlns="${NS_PACKAGE}/relationships">${inner}</Relationships>`;
  return [
    [
      '[Content_Types].xml',
      `${XML_HEAD}<Types xmlns="${NS_PACKAGE}/content-types">` +
        '<Default Extension="rels" ' +
        'ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
        '<Default Extension="xml" ContentType="application/xml"/>' +
        override('workbook.xml', 'sheet.main') +
        override('styles.xml', 'styles') +
        numbered.map(({ id }) => override(`worksheets/sheet${id}.xml`, 'worksheet')).join('') +
        '</Types>',
    ],
    ['_rels/.rels', relations(relation(1, 'officeDocument', 'xl/workbook.xml'))],
    [
      'xl/workbook.xml',
      `${XML_HEAD}<workbook xmlns="${NS_MAIN}" xmlns:r="${NS_REL}"><sheets>` +
        numbered
          .map(
            ({ sheet, id }) =>
              `<sheet name="${escapeXml(sheet.name)}" sheetId="${id}" r:id="rId${id}"/>`,
          )
          .join('') +
        '</sheets></workbook>',
    ],
    [
      'xl/_rels/workbook.xml.rels',
      relations(
        numbered
          .map(({ id }) => relation(id, 'worksheet', `worksheets/sheet${id}.xml`))
          .join('') + relation(stylesId, 'styles', 'styles.xml'),
      ),
    ],
    ['xl/styles.xml', stylesXml(palette)],
    ...numbered.map(({ sheet, id }): [string, string] => [
      `xl/worksheets/sheet${id}.xml`,
      sheetXml(sheet, styles),
    ]),
  ];
}

/** Собрать книгу xlsx: палитра стилей и листы. Одинаковые данные дают одинаковый файл. */
export function buildXlsxWorkbook<S extends string>(
  palette: XlsxPalette<S>,
  sheets: readonly XlsxSheet<S>[],
): Uint8Array {
  return new Uint8Array(zipTextParts(workbookParts(palette, sheets)));
}
