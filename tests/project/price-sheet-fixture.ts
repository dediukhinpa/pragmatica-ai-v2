import { zipParts } from '../../src/adapters/zip-parts';
import { readPackageParts } from '../../src/template-blank-tags';

/**
 * Синтетический прайс той же формы, что файл жалобы 21.12: пустой столбец A, шапка в трёх строках,
 * две ставки НДС, пустой столбец результата, подпись «цена за шт» внутри таблицы, общие формулы,
 * объединения, фильтр, гиперссылки, картинки с привязкой к строкам. Названия и цены выдуманы.
 */

export const FIRST_ROW = 4;
export const ROWS = 400;
/** На этой строке стоит подпись, которую прежний код принял за новую шапку. */
export const TRAP_ROW = 27;
export const PHOTO = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);
const PHOTO_ROWS = [3, 30, 200];
const NS = 'xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"';
const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const PACKAGE = 'http://schemas.openxmlformats.org/package/2006';
const MAIN = 'application/vnd.openxmlformats-officedocument.spreadsheetml';

export const lastRow = FIRST_ROW + ROWS - 1;
/** Цена и ставка строки: первая половина 10%, вторая 22%. */
export const priceAt = (row: number): number => 100 + row * 3;
export const vatAt = (row: number): number => (row < FIRST_ROW + ROWS / 2 ? 0.1 : 0.22);

const text = (ref: string, value: string, style = 1): string =>
  `<c r="${ref}" s="${style}" t="inlineStr"><is><t>${value}</t></is></c>`;
const number = (ref: string, value: number, style = 1): string =>
  `<c r="${ref}" s="${style}"><v>${value}</v></c>`;

function dataRow(row: number): string {
  const formula =
    row === FIRST_ROW
      ? `<f t="shared" ref="H${FIRST_ROW}:H${lastRow}" si="0">O${row}*10</f>`
      : '<f t="shared" si="0"/>';
  const extra = row === TRAP_ROW
    ? text(`O${row}`, 'цена за шт')
    : number(`O${row}`, priceAt(row) / 10);
  const price =
    row === TRAP_ROW ? number(`H${row}`, priceAt(row), 2)
      : `<c r="H${row}" s="2">${formula}<v>${priceAt(row)}</v></c>`;
  return (
    `<row r="${row}" spans="2:15" ht="53" customHeight="1">${text(`B${row}`, 'Группа')}` +
    `${number(`C${row}`, row)}${text(`E${row}`, `Позиция ${row}`)}${number(`F${row}`, 0.23)}` +
    `${price}${number(`I${row}`, vatAt(row), 3)}<c r="J${row}" s="2"/>${extra}</row>`
  );
}

const drawing = (): string =>
  '<xdr:wsDr xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing">' +
  PHOTO_ROWS.map(
    (row) =>
      `<xdr:twoCellAnchor><xdr:from><xdr:col>1</xdr:col><xdr:row>${row}</xdr:row></xdr:from>` +
      `<xdr:to><xdr:col>1</xdr:col><xdr:row>${row}</xdr:row></xdr:to></xdr:twoCellAnchor>`,
  ).join('') +
  '</xdr:wsDr>';

const relations = (items: ReadonlyArray<[id: string, type: string, target: string]>): string =>
  `<Relationships xmlns="${PACKAGE}/relationships">` +
  items
    .map(([id, type, target]) =>
      `<Relationship Id="${id}" Type="${REL}/${type}" Target="${target}"/>`)
    .join('') +
  '</Relationships>';

/** Примечание к ячейке: текст отдельно, рамка в старом рисунке. */
const noteParts = (ref: string): Array<[string, string]> => [
  ['xl/comments1.xml',
    `<comments ${NS}><commentList><comment ref="${ref}" authorId="0"><text/></comment>` +
    '</commentList></comments>'],
  ['xl/drawings/vmlDrawing1.vml',
    '<xml><x:ClientData ObjectType="Note"><x:Anchor>8, 5, 17, 2, 11, 3, 22, 7</x:Anchor>' +
    `<x:Row>${Number(ref.slice(1)) - 1}</x:Row><x:Column>11</x:Column>` +
    '</x:ClientData></xml>'],
];

const NOTE_RELATIONS: Array<[id: string, type: string, target: string]> = [
  ['rId2', 'vmlDrawing', '../drawings/vmlDrawing1.vml'],
  ['rId3', 'comments', '../comments1.xml'],
];

interface PricelistOptions {
  /** Дополнительный XML листа (умная таблица и т.п.). */
  extraTail?: string;
  frozen?: boolean;
  /** Адрес ячейки с примечанием (столбец одной буквой). */
  note?: string;
}

/** Собрать прайс. */
export function pricelist(options: PricelistOptions = {}): Uint8Array {
  const tail = options.note === undefined ? '' : '<legacyDrawing r:id="rId2"/>';
  const rows = Array.from({ length: ROWS }, (_, index) => dataRow(FIRST_ROW + index)).join('');
  const pane = options.frozen === true
    ? '<pane ySplit="3" topLeftCell="A4" activePane="bottomLeft" state="frozen"/>' +
      '<selection pane="bottomLeft" activeCell="A4" sqref="A4"/>'
    : '';
  const sheet =
    `<worksheet ${NS} xmlns:r="${REL}"><dimension ref="B1:O${lastRow}"/>` +
    `<sheetViews><sheetView workbookViewId="0">${pane}</sheetView></sheetViews>` +
    '<cols><col min="2" max="2" width="38" customWidth="1"/>' +
    '<col min="5" max="5" width="55"/></cols>' +
    `<sheetData><row r="1">${text('C1', '№')}${text('E1', 'ПРАЙС ЛИСТ')}</row>` +
    `<row r="2">${text('H2', 'Цена с НДС, \nруб.')}${text('I2', 'НДС')}</row>` +
    `<row r="3">${text('J3', 'РРЦ С НДС ')}</row>${rows}</sheetData>` +
    `<autoFilter ref="A3:O${lastRow}"/>` +
    '<mergeCells count="2"><mergeCell ref="B4:B11"/><mergeCell ref="C1:C3"/></mergeCells>' +
    '<conditionalFormatting sqref="H4:H9"><cfRule type="expression" priority="1">' +
    '<formula>$I4&gt;0.1</formula></cfRule></conditionalFormatting>' +
    '<hyperlinks><hyperlink ref="E20" location="наборы!D3"/></hyperlinks>' +
    `<drawing r:id="rId1"/>${tail}${options.extraTail ?? ''}</worksheet>`;
  const second =
    `<worksheet ${NS}><sheetData><row r="3">${text('D3', 'Набор')}` +
    '<c r="E3"><f>Лист1!H4+SUM(Лист1!$H$4:$H$9)+LOG10(E9)</f><v>1</v></c></row></sheetData>' +
    '<hyperlinks><hyperlink ref="D3" location="Лист1!R20C5"/></hyperlinks></worksheet>';
  const font = '<font><sz val="11"/><name val="Calibri"/></font>';
  const xf = '<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>';
  const parts: Array<[string, string]> = [
    ['[Content_Types].xml',
      `<Types xmlns="${PACKAGE}/content-types">` +
      '<Default Extension="xml" ContentType="application/xml"/>' +
      `<Default Extension="png" ContentType="image/png"/>` +
      `<Override PartName="/xl/workbook.xml" ContentType="${MAIN}.sheet.main+xml"/>` +
      `<Override PartName="/xl/calcChain.xml" ContentType="${MAIN}.calcChain+xml"/></Types>`],
    ['_rels/.rels', relations([['rId1', 'officeDocument', 'xl/workbook.xml']])],
    ['xl/workbook.xml',
      `<workbook ${NS} xmlns:r="${REL}"><sheets><sheet name="Лист1" sheetId="1" r:id="rId1"/>` +
      '<sheet name="наборы" sheetId="2" r:id="rId2"/></sheets><definedNames>' +
      '<definedName name="_xlnm._FilterDatabase" localSheetId="0" hidden="1">' +
      `Лист1!$A$3:$O$${lastRow}` +
      '</definedName></definedNames><calcPr calcId="1"/></workbook>'],
    ['xl/_rels/workbook.xml.rels', relations([
      ['rId1', 'worksheet', 'worksheets/sheet1.xml'],
      ['rId2', 'worksheet', 'worksheets/sheet2.xml'],
      ['rId3', 'calcChain', 'calcChain.xml'],
      ['rId4', 'styles', 'styles.xml'],
    ])],
    ['xl/styles.xml',
      `<styleSheet ${NS}><fonts count="1">${font}</fonts>` +
      `<cellXfs count="4">${xf.repeat(4)}</cellXfs>` +
      '</styleSheet>'],
    ['xl/calcChain.xml', `<calcChain ${NS}><c r="H4" i="1"/></calcChain>`],
    ['xl/worksheets/sheet1.xml', sheet],
    ['xl/worksheets/sheet2.xml', second],
    ['xl/worksheets/_rels/sheet1.xml.rels', relations([
      ['rId1', 'drawing', '../drawings/drawing1.xml'],
      ...(options.note === undefined ? [] : NOTE_RELATIONS),
    ])],
    ...(options.note === undefined ? [] : noteParts(options.note)),
    ['xl/drawings/drawing1.xml', drawing()],
  ];
  const encoder = new TextEncoder();
  return zipParts([
    ...parts.map(([name, xml]): [string, Uint8Array] => [name, encoder.encode(xml)]),
    ['xl/media/image1.png', PHOTO],
  ]);
}

/** Текст части файла. */
export function partText(bytes: Uint8Array, name: string): string {
  const part = readPackageParts(bytes).find((item) => item.name === name);
  return part === undefined ? '' : new TextDecoder().decode(part.data);
}

/** Книга из одного листа по строкам значений; `merge` - объединённая область. */
export function tableBook(
  rows: ReadonlyArray<ReadonlyArray<string | number | null>>,
  merge?: string,
): Uint8Array {
  const body = rows.map((cells, rowIndex) => {
    const row = rowIndex + 1;
    const xml = cells.map((value, index) => {
      const ref = `${String.fromCharCode('A'.charCodeAt(0) + index)}${row}`;
      if (value === null) return `<c r="${ref}"/>`;
      return typeof value === 'number' ? number(ref, value) : text(ref, value);
    });
    return `<row r="${row}">${xml.join('')}</row>`;
  });
  const merges = merge === undefined ? '' : `<mergeCells><mergeCell ref="${merge}"/></mergeCells>`;
  const parts: Array<[string, string]> = [
    ['xl/workbook.xml',
      `<workbook ${NS} xmlns:r="${REL}"><sheets><sheet name="Лист1" sheetId="1" r:id="rId1"/>` +
      '</sheets></workbook>'],
    ['xl/_rels/workbook.xml.rels', relations([['rId1', 'worksheet', 'worksheets/sheet1.xml']])],
    ['xl/worksheets/sheet1.xml',
      `<worksheet ${NS}><sheetData>${body.join('')}</sheetData>${merges}</worksheet>`],
  ];
  const encoder = new TextEncoder();
  return zipParts(parts.map(([name, xml]): [string, Uint8Array] => [name, encoder.encode(xml)]));
}
