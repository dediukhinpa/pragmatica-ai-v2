import type { RowMap } from './row-map';
import { attribute } from './row-xml';

/**
 * Картинки, фигуры и диаграммы при правке строк. Снимок принадлежит строке, где он занимает больше
 * всего высоты (или объединению этой ячейки в самом занятом столбце); с ней он и остаётся.
 */

const EMU_PER_POINT = 12_700;
const EMU_PER_PIXEL = 9_525;
const DIGIT_PIXELS = 7;
const PADDING_PIXELS = 5;
const DEFAULT_WIDTH = 8.43;
const DEFAULT_HEIGHT = 15;

const ANCHOR = /<((?:\w+:)?)(twoCellAnchor|oneCellAnchor)\b[^>]*>[\s\S]*?<\/\1\2>/g;
/** Обёртка, из которой убраны все якоря. */
const EMPTY_ALTERNATE =
  /<mc:AlternateContent\b[^>]*>\s*<mc:Choice\b[^>]*>\s*<\/mc:Choice>(?:\s*<mc:Fallback\s*(?:\/>|>\s*<\/mc:Fallback>))?\s*<\/mc:AlternateContent>/g;

/** Размеры листа в EMU. Строки и столбцы с 1. */
export interface Grid {
  height: (row: number) => number;
  width: (col: number) => number;
}

/** Размеры по XML листа: `rows` - открывающие теги строк по номерам. */
export function gridOf(sheetXml: string, rows: ReadonlyMap<number, string>): Grid {
  const format = /<sheetFormatPr\b[^>]*>/.exec(sheetXml)?.[0] ?? '';
  const usual = Number(attribute(format, 'defaultRowHeight') ?? DEFAULT_HEIGHT);
  const usualWidth = Number(attribute(format, 'defaultColWidth') ?? DEFAULT_WIDTH);
  const columns = [...sheetXml.matchAll(/<col\b[^>]*>/g)].map(([tag]) => ({
    min: Number(attribute(tag, 'min')),
    max: Number(attribute(tag, 'max')),
    width: attribute(tag, 'hidden') === '1' ? 0 : Number(attribute(tag, 'width') ?? usualWidth),
  }));
  return {
    height: (row) => {
      const attrs = rows.get(row) ?? '';
      if (attribute(attrs, 'hidden') === '1') return 0;
      return Math.round(Number(attribute(attrs, 'ht') ?? usual) * EMU_PER_POINT);
    },
    width: (col) => {
      const width = columns.find(({ min, max }) => min <= col && col <= max)?.width ?? usualWidth;
      const pixels = width === 0 ? 0 : Math.round(width * DIGIT_PIXELS + PADDING_PIXELS);
      return pixels * EMU_PER_PIXEL;
    },
  };
}

/** Расстояние от начала листа до начала строки или столбца. */
function starts(size: (index: number) => number): (index: number) => number {
  const known = [0, 0];
  return (index) => {
    for (let next = known.length; next <= index; next += 1) {
      known.push((known[next - 1] ?? 0) + size(next - 1));
    }
    return known[index] ?? 0;
  };
}

/** Строка (столбец) и отступ для расстояния от начала; граница относится к предыдущей. */
function locate(
  position: number,
  size: (index: number) => number,
  start: (index: number) => number,
  from: number,
): { index: number; offset: number } {
  let index = from;
  while (start(index) + size(index) < position) index += 1;
  return { index, offset: Math.max(0, Math.round(position - start(index))) };
}

interface Marker {
  col: number;
  colOff: number;
  row: number;
  rowOff: number;
}

const MARK = (name: 'from' | 'to'): RegExp =>
  new RegExp(`<((?:\\w+:)?)${name}>([\\s\\S]*?)</\\1${name}>`);

function readMarker(anchor: string, name: 'from' | 'to'): Marker | undefined {
  const body = MARK(name).exec(anchor)?.[2];
  if (body === undefined) return undefined;
  const read = (tag: string): number =>
    Number(new RegExp(`<(?:\\w+:)?${tag}>(-?\\d+)<`).exec(body)?.[1] ?? 0);
  // В файле строки и столбцы с 0, здесь - с 1
  return {
    col: read('col') + 1, colOff: read('colOff'), row: read('row') + 1, rowOff: read('rowOff'),
  };
}

function writeMarker(anchor: string, name: 'from' | 'to', marker: Marker): string {
  const values: Record<string, number> = {
    col: marker.col - 1, colOff: marker.colOff, row: marker.row - 1, rowOff: marker.rowOff,
  };
  return anchor.replace(MARK(name), (block) =>
    block.replace(
      /(<(?:\w+:)?(col|colOff|row|rowOff)>)-?\d+</g,
      (_all, open: string, tag: string) => `${open}${values[tag] ?? 0}<`,
    ));
}

/** Изменить размер `cx`/`cy` в тегах `ext` на долю `scale`. */
const scaleSizes = (xml: string, scale: number): string =>
  xml.replace(/<(?:\w+:)?ext\b[^>]*\bc[xy]="[^>]*>/g, (tag) =>
    tag.replace(/\b(c[xy])="(\d+)"/g, (_all, name: string, size: string) =>
      `${name}="${Math.round(Number(size) * scale)}"`));

/** У группы сжимается только сама группа: вложенные размеры заданы в её координатах. */
const scaleAnchor = (xml: string, scale: number): string => {
  if (!/<(?:\w+:)?grpSp\b/.test(xml)) return scaleSizes(xml, scale);
  return xml.replace(/<((?:\w+:)?)grpSpPr\b[\s\S]*?<\/\1grpSpPr>/, (own) =>
    scaleSizes(own, scale));
};

/** Объединение по строкам: прежние границы и новые (`null` - не осталось). */
export interface Section {
  top: number;
  bottom: number;
  left: number;
  right: number;
  now: [number, number] | null;
  /** Объединение расширено или создано вставкой: раздел, даже если был из одной строки. */
  joined?: boolean;
}

export interface Layout {
  map: RowMap;
  before: Grid;
  after: Grid;
  merges: ReadonlyArray<Section>;
}

export interface DrawingResult {
  xml: string;
  /** Убранные якоря: по их связям потом убираются файлы. */
  removed: string[];
  shrunk: number;
}

/** Перенести все якоря одной части рисунка. */
export function moveDrawing(xml: string, { map, before, after, merges }: Layout): DrawingResult {
  const oldTop = starts(before.height);
  const newTop = starts(after.height);
  const left = starts(before.width);
  const removed: string[] = [];
  let shrunk = 0;

  const move = (anchor: string): string => {
    const from = readMarker(anchor, 'from');
    if (from === undefined) return anchor;
    const to = readMarker(anchor, 'to');
    const size = /<(?:\w+:)?ext\b[^>]*\bcx="(\d+)"[^>]*\bcy="(\d+)"/.exec(anchor);
    const top = oldTop(from.row) + from.rowOff;
    const bottom = to === undefined ? top + Number(size?.[2] ?? 0) : oldTop(to.row) + to.rowOff;
    const height = Math.max(0, bottom - top);

    let host = from.row;
    let last = from.row;
    let most = -1;
    for (let row = from.row; row === from.row || oldTop(row) < bottom; row += 1) {
      const covered = Math.min(bottom, oldTop(row + 1)) - Math.max(top, oldTop(row));
      if (covered > most) [host, most] = [row, covered];
      last = row;
    }
    // Столбец - тоже по наибольшей доле: снимок раздела часто начинается в узком поле слева
    const start = left(from.col) + from.colOff;
    const side = to === undefined ? start + Number(size?.[1] ?? 0) : left(to.col) + to.colOff;
    let column = from.col;
    let widest = -1;
    for (let col = from.col; col === from.col || left(col) < side; col += 1) {
      const covered = Math.min(side, left(col + 1)) - Math.max(start, left(col));
      if (covered > widest) [column, widest] = [col, covered];
    }
    const section = merges.find(
      (item) => (item.top < item.bottom || item.joined === true) &&
        item.top <= host && host <= item.bottom && item.left <= column && column <= item.right,
    );
    const single = map.moved(host);
    const hosts = section !== undefined
      ? section.now
      : single === undefined ? null : ([single, single] as [number, number]);
    if (hosts === null) {
      removed.push(anchor);
      return '';
    }

    let untouched = true;
    for (let row = from.row; row <= last; row += 1) {
      if (map.isRemoved(row)) untouched = false;
    }
    if (map.edits.insert.some((item) => item.after >= from.row && item.after < last)) {
      untouched = false;
    }
    if (untouched) {
      const shift = map.slot(from.row) - from.row;
      const moved = writeMarker(anchor, 'from', { ...from, row: from.row + shift });
      return to === undefined ? moved : writeMarker(moved, 'to', { ...to, row: to.row + shift });
    }

    const [first, end] = hosts;
    const oldStart = oldTop(section?.top ?? host);
    let tall = height;
    let offset = top - oldStart;
    let scale = 1;
    if (section !== undefined) {
      const room = newTop(end + 1) - newTop(first);
      if (tall > room && room > 0 && room < oldTop(section.bottom + 1) - oldStart) {
        scale = room / tall;
        tall = room;
        shrunk += 1;
      }
      offset = Math.min(Math.max(0, offset), Math.max(0, room - tall));
    }
    const position = Math.max(0, newTop(first) + offset);
    let row = first;
    while (row > 1 && newTop(row) > position) row -= 1;
    const head = locate(position, after.height, newTop, row);
    let result = writeMarker(anchor, 'from', { ...from, row: head.index, rowOff: head.offset });
    if (to !== undefined) {
      const tail = locate(position + tall, after.height, newTop, head.index);
      let next: Marker = { ...to, row: tail.index, rowOff: tail.offset };
      if (scale !== 1) {
        const edge = locate(start + (side - start) * scale, before.width, left, from.col);
        next = { ...next, col: edge.index, colOff: edge.offset };
      }
      result = writeMarker(result, 'to', next);
    }
    return scale === 1 ? result : scaleAnchor(result, scale);
  };

  const moved = xml.replace(ANCHOR, move).replace(EMPTY_ALTERNATE, '');
  return { xml: moved, removed, shrunk };
}
