import { crc32, inflateRawSync } from 'node:zlib';

/**
 * Проверка оформления xlsx проекта по разбору XML книги (patch-142), независимая от сборщика:
 * шапка выделена (жирный шрифт и заливка), закреплена (`pane`), у ячеек таблицы перенос
 * (`wrapText`), ширины колонок в пределах, числа и даты в числовом формате, текст - в текстовом,
 * многострочные строки выше обычной. Пустой список замечаний - файл прошёл. Общая для тестов
 * выгрузок, анкеты и файла карточек.
 */

const LOCAL_SIGNATURE = 0x04034b50;
const CENTRAL_SIGNATURE = 0x02014b50;
const END_SIGNATURE = 0x06054b50;
const END_SIZE = 22;
const CENTRAL_FIXED = 46;
const LOCAL_FIXED = 30;
/** Встроенные форматы Excel: текст; `0`, `#,##0`, `#,##0.00`. */
const TEXT_FORMAT = 49;
const NUMBER_BUILTINS: ReadonlySet<number> = new Set([1, 3, 4]);
/** Свои форматы чисел и дат, которые считаются «своим форматом». */
const NUMBER_CODE = /^#,##0(\.[0#]+)?$/;
const DATE_CODE = /^dd\.mm\.yyyy( hh:mm)?$/;
/** Высота строки текста Calibri 11 и предел Excel, пт. */
const LINE_HEIGHT = 15;
const ROW_MAX_HEIGHT = 409;
/** Во сколько раз текст длиннее ширины колонки, чтобы перенос был заведомо нужен. */
const SURE_WRAP_FACTOR = 1.5;
const FIRST_FILL = 2;

/** Пределы проверки: ширины колонок и нужна ли проверка высоты строк. */
export interface XlsxStyleLimits {
  widthMin: number;
  widthMax: number;
  /** Ячейки без рамки и переноса (пояснения листа «Как заполнить») допустимы. */
  allowNotes: boolean;
  checkRowHeights: boolean;
}

const DEFAULT_LIMITS: XlsxStyleLimits = {
  widthMin: 8,
  widthMax: 60,
  allowNotes: false,
  checkRowHeights: true,
};

/** Прочитать архив по центральному каталогу, сверяя размеры и контрольные суммы. */
export function readXlsxParts(bytes: Uint8Array): Map<string, string> {
  const data = Buffer.from(bytes);
  const end = data.length - END_SIZE;
  if (data.readUInt32LE(end) !== END_SIGNATURE) throw new Error('нет конца zip');
  const parts = new Map<string, string>();
  let at = data.readUInt32LE(end + 16);
  for (let left = data.readUInt16LE(end + 10); left > 0; left -= 1) {
    if (data.readUInt32LE(at) !== CENTRAL_SIGNATURE) throw new Error('битый каталог zip');
    const crc = data.readUInt32LE(at + 16);
    const packedSize = data.readUInt32LE(at + 20);
    const size = data.readUInt32LE(at + 24);
    const nameLength = data.readUInt16LE(at + 28);
    const local = data.readUInt32LE(at + 42);
    const name = data.toString('utf8', at + CENTRAL_FIXED, at + CENTRAL_FIXED + nameLength);
    if (data.readUInt32LE(local) !== LOCAL_SIGNATURE) throw new Error('битый заголовок zip');
    const from = local + LOCAL_FIXED + nameLength;
    const content = inflateRawSync(data.subarray(from, from + packedSize));
    if (content.length !== size || crc32(content) !== crc) throw new Error(`битая часть ${name}`);
    parts.set(name, content.toString('utf8'));
    at += CENTRAL_FIXED + nameLength;
  }
  return parts;
}

interface CellFormat {
  numFmt: number;
  bold: boolean;
  filled: boolean;
  framed: boolean;
  wrap: boolean;
}

function attr(xml: string, name: string): string | undefined {
  return new RegExp(`\\b${name}="([^"]*)"`).exec(xml)?.[1];
}

function formatsOf(styles: string): { formats: CellFormat[]; codes: Map<number, string> } {
  const codes = new Map<number, string>();
  for (const match of styles.matchAll(/<numFmt [^>]*\/>/g)) {
    codes.set(Number(attr(match[0], 'numFmtId')), attr(match[0], 'formatCode') ?? '');
  }
  const fontsXml = /<fonts[^>]*>(.*?)<\/fonts>/s.exec(styles)?.[1] ?? '';
  const bold = [...fontsXml.matchAll(/<font>(.*?)<\/font>/gs)].map((m) => m[1]?.includes('<b/>'));
  const xfsXml = /<cellXfs[^>]*>(.*?)<\/cellXfs>/s.exec(styles)?.[1] ?? '';
  const formats = [...xfsXml.matchAll(/<xf [^>]*?(?:\/>|>.*?<\/xf>)/gs)].map(([xf]) => ({
    numFmt: Number(attr(xf, 'numFmtId')),
    bold: bold[Number(attr(xf, 'fontId'))] === true,
    filled: Number(attr(xf, 'fillId')) >= FIRST_FILL,
    framed: attr(xf, 'borderId') === '1',
    wrap: xf.includes('wrapText="1"'),
  }));
  return { formats, codes };
}

function columnIndex(reference: string): number {
  const letters = /^[A-Z]+/.exec(reference)?.[0] ?? '';
  let index = 0;
  for (const letter of letters) index = index * 26 + (letter.charCodeAt(0) - 64);
  return index - 1;
}

function unescape(text: string): string {
  return text
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&amp;', '&');
}

/** Ячейка листа после разбора: адрес, стиль, текст или число. */
export interface ParsedCell {
  ref: string;
  style: number;
  text?: string;
  number?: number;
}

/** Строки листа: номер, высота и ячейки. */
export function parseSheetRows(
  sheet: string,
): Array<{ row: number; height?: number; cells: ParsedCell[] }> {
  return [...sheet.matchAll(/<row ([^>]*)>(.*?)<\/row>/gs)].map(([, head = '', body = '']) => {
    const height = attr(head, 'ht');
    const cells = [...body.matchAll(/<c ([^>]*?)(?:\/>|>(.*?)<\/c>)/gs)].map(
      ([, cellHead = '', inner = '']) => {
        const text = /<t[^>]*>(.*?)<\/t>/s.exec(inner)?.[1];
        const value = /<v>(.*?)<\/v>/s.exec(inner)?.[1];
        return {
          ref: attr(cellHead, 'r') ?? '',
          style: Number(attr(cellHead, 's') ?? 0),
          ...(text === undefined ? {} : { text: unescape(text) }),
          ...(value === undefined ? {} : { number: Number(value) }),
        };
      },
    );
    return {
      row: Number(attr(head, 'r')),
      ...(height === undefined ? {} : { height: Number(height) }),
      cells,
    };
  });
}

/** Листы книги по порядку: имя и XML. */
export function xlsxSheets(parts: Map<string, string>): Array<{ name: string; xml: string }> {
  const workbook = parts.get('xl/workbook.xml') ?? '';
  return [...workbook.matchAll(/<sheet [^>]*\/>/g)].map(([sheet], index) => ({
    name: unescape(attr(sheet, 'name') ?? ''),
    xml: parts.get(`xl/worksheets/sheet${index + 1}.xml`) ?? '',
  }));
}

/** Замечания к оформлению книги: «лист:адрес: что не так». */
export function checkXlsxStyle(
  bytes: Uint8Array,
  limits: Partial<XlsxStyleLimits> = {},
): string[] {
  const { widthMin, widthMax, allowNotes, checkRowHeights } = { ...DEFAULT_LIMITS, ...limits };
  const parts = readXlsxParts(bytes);
  const { formats, codes } = formatsOf(parts.get('xl/styles.xml') ?? '');
  const problems: string[] = [];
  const isNumberFormat = (id: number): boolean =>
    NUMBER_BUILTINS.has(id) ||
    NUMBER_CODE.test(codes.get(id) ?? '') ||
    DATE_CODE.test(codes.get(id) ?? '');
  for (const { name, xml } of xlsxSheets(parts)) {
    const pane = /<pane [^>]*\/>/.exec(xml)?.[0] ?? '';
    const topLeft = attr(pane, 'topLeftCell') ?? '';
    const frozen = attr(pane, 'ySplit') === '1' && attr(pane, 'state') === 'frozen';
    if (!frozen || !topLeft.endsWith('2')) {
      problems.push(`${name}: шапка не закреплена`);
    }
    const widths = [...xml.matchAll(/<col [^>]*\/>/g)].map(([col]) => Number(attr(col, 'width')));
    const rows = parseSheetRows(xml);
    const headerCells = rows.find(({ row }) => row === 1)?.cells ?? [];
    if (headerCells.length === 0) problems.push(`${name}: нет шапки`);
    if (widths.length < headerCells.length) problems.push(`${name}: ширины не у всех колонок`);
    widths.forEach((width, index) => {
      if (!(width >= widthMin && width <= widthMax)) {
        problems.push(`${name}: ширина колонки ${index + 1} = ${width}`);
      }
    });
    for (const cell of headerCells) {
      const format = formats[cell.style];
      if (format?.bold !== true || !format.filled) problems.push(`${name}:${cell.ref}: шапка`);
    }
    for (const { row, height, cells } of rows) {
      let lines = 1;
      for (const cell of cells) {
        const format = formats[cell.style];
        const where = `${name}:${cell.ref}`;
        if (format === undefined) {
          problems.push(`${where}: нет стиля`);
          continue;
        }
        const note = allowNotes && !format.framed;
        if (!format.wrap && !note) problems.push(`${where}: без переноса`);
        if (cell.number !== undefined && !isNumberFormat(format.numFmt)) {
          problems.push(`${where}: число без формата`);
        }
        if (cell.text !== undefined && format.numFmt !== TEXT_FORMAT) {
          problems.push(`${where}: текст не в текстовом формате`);
        }
        if (cell.text === undefined || !format.wrap) continue;
        const width = widths[columnIndex(cell.ref)] ?? widthMax;
        const explicit = cell.text.split('\n').length;
        const sure = Array.from(cell.text).length > width * SURE_WRAP_FACTOR ? 2 : 1;
        lines = Math.max(lines, explicit, sure);
      }
      const needed = Math.min(ROW_MAX_HEIGHT, lines * LINE_HEIGHT);
      if (checkRowHeights && lines > 1 && !((height ?? 0) >= needed)) {
        problems.push(`${name}:строка ${row}: высота ${height ?? 'обычная'} < ${needed}`);
      }
    }
  }
  return problems;
}
