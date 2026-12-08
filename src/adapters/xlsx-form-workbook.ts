import type {
  FormCellStyle,
  FormSheet,
  FormWorkbookBuilder,
} from '../agents/suppliers/update-form-workbook';
import { zipTextParts as zip } from './zip-parts';

/**
 * Сборка xlsx для анкеты обновления поставщиков: цвет ячеек, скрытые колонки, закреплённая
 * шапка, крупный заголовок и пояснения листа «Как заполнить» (patch-141). Объединения ячеек и
 * выпадающих списков нет. Все значения пишутся текстом (`inlineStr`): формула из чужих данных не
 * исполнится, а Excel не превратит ИНН и коды в числа. Отдельная зависимость ради одного файла
 * не нужна: xlsx - это zip с несколькими XML.
 */

/** Предел Excel на длину текста в ячейке: с более длинным файл не откроется. */
const CELL_MAX_CHARS = 32_767;
/** Знаки, которых не бывает в XML. */
// eslint-disable-next-line no-control-regex
const NOT_XML = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g;
const LETTERS = 26;
const CHAR_CODE_A = 65;

const XML_HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
const NS_MAIN = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const NS_REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const NS_PACKAGE = 'http://schemas.openxmlformats.org/package/2006';
const TYPE_PREFIX = 'application/vnd.openxmlformats-officedocument.spreadsheetml';

/** Номера стилей в `cellXfs` (нулевой - обычный стиль книги, для ячеек не используется). */
const STYLE_INDEX: Readonly<Record<FormCellStyle, number>> = {
  header: 1,
  text: 2,
  empty: 3,
  service: 4,
  title: 5,
  section: 6,
  note: 7,
  example: 8,
};

/** Встроенный формат «Текстовый» (`@`). */
const TEXT_FORMAT_ID = 49;
const COLOR_HEADER = 'FFD9E1F2';
const COLOR_EMPTY = 'FFFFF2CC';
const COLOR_SERVICE = 'FFF2F2F2';
const COLOR_SERVICE_FONT = 'FF808080';
/** Заливка примеров на листе «Как заполнить»: отличается от ячеек, которые заполняют. */
const COLOR_EXAMPLE = 'FFE2EFDA';
/** Размеры шрифта: обычный, заголовок листа, заголовок шага. */
const FONT_SIZE = 11;
const FONT_SIZE_TITLE = 16;
const FONT_SIZE_SECTION = 12;

/** Номера шрифтов в `fonts` (порядок в `stylesXml`). */
const FONT = { plain: 0, bold: 1, service: 2, title: 3, section: 4, example: 5 } as const;
/** Номера заливок в `fills`: первые две Excel считает своими. */
const FILL = { none: 0, header: 2, empty: 3, service: 4, example: 5 } as const;

function escapeXml(raw: string): string {
  return raw
    .replace(NOT_XML, '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

/** Буквы колонки по номеру с нуля: 0 - A, 26 - AA. */
function columnName(index: number): string {
  let name = '';
  for (let left = index + 1; left > 0; left = Math.floor((left - 1) / LETTERS)) {
    name = String.fromCharCode(CHAR_CODE_A + ((left - 1) % LETTERS)) + name;
  }
  return name;
}

function solidFill(color: string): string {
  return (
    `<fill><patternFill patternType="solid"><fgColor rgb="${color}"/>` +
    '<bgColor indexed="64"/></patternFill></fill>'
  );
}

/**
 * Формат ячейки. `framed` - тонкая рамка и перенос по ширине колонки (ячейки таблиц); без него -
 * строка пояснения: без рамки и переноса, длинный текст продолжается в соседние пустые ячейки.
 */
function cellFormat(font: number, fill: number, framed = true): string {
  return (
    `<xf numFmtId="${TEXT_FORMAT_ID}" fontId="${font}" fillId="${fill}" ` +
    `borderId="${framed ? 1 : 0}" xfId="0" ` +
    'applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1">' +
    `<alignment vertical="top"${framed ? ' wrapText="1"' : ''}/></xf>`
  );
}

function stylesXml(): string {
  const font = (inner: string, size = FONT_SIZE): string =>
    `<font>${inner}<sz val="${size}"/><name val="Calibri"/></font>`;
  const side = (name: string): string =>
    `<${name} style="thin"><color rgb="FFBFBFBF"/></${name}>`;
  // Порядок шрифтов и заливок - как в FONT и FILL; стили ячеек - как в STYLE_INDEX.
  const fonts = [
    font(''),
    font('<b/>'),
    font(`<color rgb="${COLOR_SERVICE_FONT}"/>`),
    font('<b/>', FONT_SIZE_TITLE),
    font('<b/>', FONT_SIZE_SECTION),
    font('<i/>'),
  ];
  const formats = [
    cellFormat(FONT.bold, FILL.header),
    cellFormat(FONT.plain, FILL.none),
    cellFormat(FONT.plain, FILL.empty),
    cellFormat(FONT.service, FILL.service),
    cellFormat(FONT.title, FILL.none, false),
    cellFormat(FONT.section, FILL.none, false),
    cellFormat(FONT.plain, FILL.none, false),
    cellFormat(FONT.example, FILL.example),
  ];
  const fills = [COLOR_HEADER, COLOR_EMPTY, COLOR_SERVICE, COLOR_EXAMPLE].map(solidFill);
  return (
    `${XML_HEAD}<styleSheet xmlns="${NS_MAIN}">` +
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

/** Закрепление строки заголовков и первых колонок. */
function paneXml(frozenColumns: number): string {
  const corner = `${columnName(frozenColumns)}2`;
  const split = frozenColumns === 0 ? '' : `xSplit="${frozenColumns}" `;
  const pane = frozenColumns === 0 ? 'bottomLeft' : 'bottomRight';
  return `<pane ${split}ySplit="1" topLeftCell="${corner}" activePane="${pane}" state="frozen"/>`;
}

function sheetXml(sheet: FormSheet): string {
  // Стиль у колонки: новые строки сотрудника тоже текстовые, нули в начале ИНН не пропадут.
  const columns = sheet.columns
    .map(
      ({ width, hidden, style }, index) =>
        `<col min="${index + 1}" max="${index + 1}" width="${width}" customWidth="1" ` +
        `style="${STYLE_INDEX[style ?? 'text']}"${hidden === true ? ' hidden="1"' : ''}/>`,
    )
    .join('');
  const rows = sheet.rows
    .map((cells, rowIndex) => {
      const row = rowIndex + 1;
      const xml = cells
        .map(({ text, style }, index) => {
          const open = `<c r="${columnName(index)}${row}" s="${STYLE_INDEX[style]}"`;
          if (text === '') return `${open}/>`;
          const value = escapeXml(text.slice(0, CELL_MAX_CHARS));
          return `${open} t="inlineStr"><is><t xml:space="preserve">${value}</t></is></c>`;
        })
        .join('');
      return `<row r="${row}">${xml}</row>`;
    })
    .join('');
  return (
    `${XML_HEAD}<worksheet xmlns="${NS_MAIN}"><sheetViews><sheetView workbookViewId="0">` +
    `${paneXml(sheet.frozenColumns)}</sheetView></sheetViews>` +
    `<cols>${columns}</cols><sheetData>${rows}</sheetData></worksheet>`
  );
}

/** Части книги: путь в архиве и содержимое. */
function workbookParts(sheets: readonly FormSheet[]): Array<[path: string, xml: string]> {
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
    ['xl/styles.xml', stylesXml()],
    ...numbered.map(({ sheet, id }): [string, string] => [
      `xl/worksheets/sheet${id}.xml`,
      sheetXml(sheet),
    ]),
  ];
}

/** Сборщик книги анкеты. */
export class XlsxFormWorkbook implements FormWorkbookBuilder {
  build(sheets: readonly FormSheet[]): Uint8Array {
    return new Uint8Array(zip(workbookParts(sheets)));
  }
}
