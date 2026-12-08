import { zipTextParts } from './zip-parts';

/**
 * Простой отчёт Word (docx) без внешних библиотек: заголовок, абзацы и разделы с таблицами.
 * Нужен разовым командам владельца (список «прочих» поставщиков после разметки типов): файл
 * открывается в Word и LibreOffice. docx - это zip с несколькими XML, сборщик zip общий с
 * анкетой Excel (`zip-parts.ts`); стилей и картинок нет, оформление - прямо в тексте.
 */

/** Таблица раздела: заголовки столбцов и строки (ячейки - текст). */
export interface DocxTable {
  columns: readonly string[];
  rows: ReadonlyArray<readonly string[]>;
}

/** Раздел: заголовок, пояснение и таблица; пустая таблица заменяется строкой «нет». */
export interface DocxSection {
  heading: string;
  note?: string | undefined;
  table: DocxTable;
}

/** Весь отчёт. */
export interface DocxReport {
  title: string;
  paragraphs: readonly string[];
  sections: readonly DocxSection[];
}

/** Тип файла для выдачи. */
export const DOCX_MIME_TYPE =
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

const XML_HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
const NS_W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const NS_PACKAGE = 'http://schemas.openxmlformats.org/package/2006';
const OFFICE_DOCUMENT_REL =
  'http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument';
const RELS_TYPE = 'application/vnd.openxmlformats-package.relationships+xml';
const DOCUMENT_TYPE =
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml';
/** Размер шрифта в полупунктах: заголовок 14 pt, раздел 12 pt, таблица 9 pt. */
const TITLE_HALF_POINTS = 28;
const HEADING_HALF_POINTS = 24;
const TABLE_HALF_POINTS = 18;
/** Рамка таблицы: одинарная линия толщиной 4/8 pt. */
const BORDER_SIZE = 4;
const BORDER_SIDES = ['top', 'left', 'bottom', 'right', 'insideH', 'insideV'] as const;
/** Ширина таблицы - 100% страницы (в пятидесятых долях процента). */
const TABLE_WIDTH_PCT = 5000;
/** Ширина текста страницы A4 с полями по умолчанию, в двадцатых долях пункта: сетка таблицы. */
const PAGE_TEXT_TWIPS = 9638;
/** Строка вместо пустой таблицы. */
const EMPTY_TABLE_TEXT = 'нет';

/** Знаки, которых не бывает в XML: файл с ними не откроется. */
// eslint-disable-next-line no-control-regex
const NOT_XML = /[\u0000-\u0008\u000b\u000c\u000e-\u001f￾￿]/g;

function escapeXml(raw: string): string {
  return raw
    .replace(NOT_XML, '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

/** Текст абзаца: переводы строк внутри значения - разрывы строки Word. */
function runs(text: string, size: number | undefined, bold: boolean): string {
  const props = [bold ? '<w:b/>' : '', size === undefined ? '' : `<w:sz w:val="${size}"/>`].join(
    '',
  );
  const rPr = props === '' ? '' : `<w:rPr>${props}</w:rPr>`;
  return text
    .split('\n')
    .map((line, index) => {
      const brk = index > 0 ? '<w:br/>' : '';
      return `${brk}<w:t xml:space="preserve">${escapeXml(line)}</w:t>`;
    })
    .map((body) => `<w:r>${rPr}${body}</w:r>`)
    .join('');
}

function paragraph(text: string, options: { size?: number; bold?: boolean } = {}): string {
  return `<w:p>${runs(text, options.size, options.bold === true)}</w:p>`;
}

function cell(text: string, header: boolean): string {
  return `<w:tc>${paragraph(text, { size: TABLE_HALF_POINTS, bold: header })}</w:tc>`;
}

function tableXml(table: DocxTable): string {
  const borders = BORDER_SIDES.map(
    (side) => `<w:${side} w:val="single" w:sz="${BORDER_SIZE}" w:space="0" w:color="auto"/>`,
  ).join('');
  const head = `<w:tr>${table.columns.map((title) => cell(title, true)).join('')}</w:tr>`;
  const body = table.rows
    .map((row) => {
      const cells = table.columns.map((_, index) => cell(row[index] ?? '', false));
      return `<w:tr>${cells.join('')}</w:tr>`;
    })
    .join('');
  // Сетка столбцов обязательна по схеме OOXML: без неё Word может счесть файл повреждённым.
  const width = Math.floor(PAGE_TEXT_TWIPS / Math.max(table.columns.length, 1));
  const grid = table.columns.map(() => `<w:gridCol w:w="${width}"/>`).join('');
  return (
    `<w:tbl><w:tblPr><w:tblW w:w="${TABLE_WIDTH_PCT}" w:type="pct"/>` +
    `<w:tblBorders>${borders}</w:tblBorders></w:tblPr><w:tblGrid>${grid}</w:tblGrid>` +
    `${head}${body}</w:tbl>`
  );
}

function documentXml(report: DocxReport): string {
  const parts = [
    paragraph(report.title, { size: TITLE_HALF_POINTS, bold: true }),
    ...report.paragraphs.map((text) => paragraph(text)),
  ];
  for (const section of report.sections) {
    parts.push(paragraph(section.heading, { size: HEADING_HALF_POINTS, bold: true }));
    if (section.note !== undefined) parts.push(paragraph(section.note));
    const empty = section.table.rows.length === 0;
    parts.push(empty ? paragraph(EMPTY_TABLE_TEXT) : tableXml(section.table));
    // Word требует абзац после таблицы: без него соседние таблицы склеиваются.
    parts.push(paragraph(''));
  }
  return `${XML_HEAD}<w:document xmlns:w="${NS_W}"><w:body>${parts.join('')}</w:body></w:document>`;
}

/** Собрать docx отчёта. Одинаковые данные дают одинаковый файл (время в zip не пишется). */
export function buildDocxReport(report: DocxReport): Uint8Array {
  const contentTypes =
    `${XML_HEAD}<Types xmlns="${NS_PACKAGE}/content-types">` +
    `<Default Extension="rels" ContentType="${RELS_TYPE}"/>` +
    '<Default Extension="xml" ContentType="application/xml"/>' +
    `<Override PartName="/word/document.xml" ContentType="${DOCUMENT_TYPE}"/></Types>`;
  const rels =
    `${XML_HEAD}<Relationships xmlns="${NS_PACKAGE}/relationships">` +
    `<Relationship Id="rId1" Type="${OFFICE_DOCUMENT_REL}" Target="word/document.xml"/>` +
    '</Relationships>';
  return new Uint8Array(
    zipTextParts([
      ['[Content_Types].xml', contentTypes],
      ['_rels/.rels', rels],
      ['word/document.xml', documentXml(report)],
    ]),
  );
}
