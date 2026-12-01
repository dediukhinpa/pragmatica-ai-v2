import { crc32, deflateRawSync } from 'node:zlib';
import type {
  FormCellStyle,
  FormSheet,
  FormWorkbookBuilder,
} from '../agents/suppliers/update-form-workbook';

/**
 * Сборка xlsx для анкеты обновления поставщиков: цвет ячеек, скрытые колонки, закреплённая
 * шапка. Все значения пишутся текстом (`inlineStr`): формула из чужих данных не исполнится, а
 * Excel не превратит ИНН и коды в числа. Отдельная зависимость ради одного файла не нужна:
 * xlsx - это zip с несколькими XML.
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
};

/** Встроенный формат «Текстовый» (`@`). */
const TEXT_FORMAT_ID = 49;
const COLOR_HEADER = 'FFD9E1F2';
const COLOR_EMPTY = 'FFFFF2CC';
const COLOR_SERVICE = 'FFF2F2F2';
const COLOR_SERVICE_FONT = 'FF808080';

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

function cellFormat(font: number, fill: number): string {
  return (
    `<xf numFmtId="${TEXT_FORMAT_ID}" fontId="${font}" fillId="${fill}" borderId="1" xfId="0" ` +
    'applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1">' +
    '<alignment vertical="top" wrapText="1"/></xf>'
  );
}

function stylesXml(): string {
  const font = (inner: string): string =>
    `<font>${inner}<sz val="11"/><name val="Calibri"/></font>`;
  const side = (name: string): string =>
    `<${name} style="thin"><color rgb="FFBFBFBF"/></${name}>`;
  // Первые две заливки Excel считает своими, поэтому цвета начинаются с третьей.
  return (
    `${XML_HEAD}<styleSheet xmlns="${NS_MAIN}">` +
    `<fonts count="3">${font('')}${font('<b/>')}` +
    `<font><sz val="11"/><color rgb="${COLOR_SERVICE_FONT}"/><name val="Calibri"/></font></fonts>` +
    '<fills count="5"><fill><patternFill patternType="none"/></fill>' +
    '<fill><patternFill patternType="gray125"/></fill>' +
    `${solidFill(COLOR_HEADER)}${solidFill(COLOR_EMPTY)}${solidFill(COLOR_SERVICE)}</fills>` +
    '<borders count="2"><border><left/><right/><top/><bottom/><diagonal/></border>' +
    `<border>${['left', 'right', 'top', 'bottom'].map(side).join('')}<diagonal/></border>` +
    '</borders>' +
    '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
    '<cellXfs count="5"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>' +
    `${cellFormat(1, 2)}${cellFormat(0, 0)}${cellFormat(0, 3)}${cellFormat(2, 4)}</cellXfs>` +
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
      ({ width, hidden }, index) =>
        `<col min="${index + 1}" max="${index + 1}" width="${width}" customWidth="1" ` +
        `style="${STYLE_INDEX.text}"${hidden === true ? ' hidden="1"' : ''}/>`,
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

const ZIP_LOCAL_SIGNATURE = 0x04034b50;
const ZIP_CENTRAL_SIGNATURE = 0x02014b50;
const ZIP_END_SIGNATURE = 0x06054b50;
/** Версия формата 2.0: с неё поддерживается deflate. */
const ZIP_VERSION = 20;
const ZIP_DEFLATE = 8;
/** 01.01.1980: время сборки в файл не пишется, одинаковые данные дают одинаковый файл. */
const ZIP_DATE = 0x21;
const ZIP_LOCAL_SIZE = 30;
const ZIP_CENTRAL_SIZE = 46;
const ZIP_END_SIZE = 22;

/** Общая часть локального и центрального заголовков: от версии до длины имени. */
function zipEntryFields(
  name: Buffer,
  content: { crc: number; packed: Buffer; size: number },
): Buffer {
  const fields = Buffer.alloc(ZIP_LOCAL_SIZE - 4);
  fields.writeUInt16LE(ZIP_VERSION, 0);
  fields.writeUInt16LE(0, 2);
  fields.writeUInt16LE(ZIP_DEFLATE, 4);
  fields.writeUInt16LE(0, 6);
  fields.writeUInt16LE(ZIP_DATE, 8);
  fields.writeUInt32LE(content.crc, 10);
  fields.writeUInt32LE(content.packed.length, 14);
  fields.writeUInt32LE(content.size, 18);
  fields.writeUInt16LE(name.length, 22);
  return fields;
}

/** Собрать zip из частей (без zip64: анкета ограничена размером вложения чата). */
function zip(parts: ReadonlyArray<[path: string, xml: string]>): Buffer {
  const local: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const [path, xml] of parts) {
    const name = Buffer.from(path, 'utf8');
    const data = Buffer.from(xml, 'utf8');
    const packed = deflateRawSync(data);
    const fields = zipEntryFields(name, { crc: crc32(data), packed, size: data.length });
    const localHead = Buffer.alloc(4);
    localHead.writeUInt32LE(ZIP_LOCAL_SIGNATURE, 0);
    local.push(localHead, fields, name, packed);
    const centralHead = Buffer.alloc(6);
    centralHead.writeUInt32LE(ZIP_CENTRAL_SIGNATURE, 0);
    centralHead.writeUInt16LE(ZIP_VERSION, 4);
    // Комментарий, диск и атрибуты нулевые, в конце - смещение локального заголовка.
    const centralTail = Buffer.alloc(ZIP_CENTRAL_SIZE - centralHead.length - fields.length);
    centralTail.writeUInt32LE(offset, centralTail.length - 4);
    central.push(centralHead, fields, centralTail, name);
    offset += ZIP_LOCAL_SIZE + name.length + packed.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(ZIP_END_SIZE);
  end.writeUInt32LE(ZIP_END_SIGNATURE, 0);
  end.writeUInt16LE(parts.length, 8);
  end.writeUInt16LE(parts.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, directory, end]);
}

/** Сборщик книги анкеты. */
export class XlsxFormWorkbook implements FormWorkbookBuilder {
  build(sheets: readonly FormSheet[]): Uint8Array {
    return new Uint8Array(zip(workbookParts(sheets)));
  }
}
