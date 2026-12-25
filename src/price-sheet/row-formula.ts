import { columnName } from '../adapters/xlsx-core';
import { MAX_ROW, type RowMap } from './row-map';
import { columnNumber } from './row-xml';

/** Ссылки в формулах: разбор, перенос при правке строк и копировании. Чистые функции. */

/** Ссылка: книга, лист и адрес ячейки, области, строк или столбцов. */
const REFERENCE =
  /(?<![\p{L}\p{N}_.\]!$'])(\[[^\]]*\])?(?:'((?:[^']|'')+)'!|([\p{L}\p{N}_.]+)!)?(\$?[A-Z]{1,3}\$?\d+(?::\$?[A-Z]{1,3}\$?\d+)?|\$?\d+:\$?\d+|\$?[A-Z]{1,3}:\$?[A-Z]{1,3})(?![\p{L}\p{N}_(.![])/gu;
const QUOTED = /("(?:[^"]|"")*")/;
const DEAD = '\u0000';
const LIVE = '\u0001';
/** Сумма одних ссылок: «A1+B2+…» или «SUM(A1,B2:B5,…)» - по каркасу формулы. */
const PLAIN_SUM = /^[\u0000\u0001](?:\+[\u0000\u0001])*$/;
const SUM_CALL = /^SUM\([\u0000\u0001](?:,[\u0000\u0001])*\)$/i;

/** Угол ссылки. */
export interface Point {
  col: number | undefined;
  colFixed: boolean;
  row: number | undefined;
  rowFixed: boolean;
}

export interface Reference {
  /** Имя листа из ссылки; `undefined` - лист самой формулы. */
  sheet: string | undefined;
  from: Point;
  to: Point | undefined;
}

/** Новый текст адреса: `undefined` - оставить как есть, `null` - ссылка пропала. */
export type Visit = (reference: Reference) => string | null | undefined;

function point(text: string): Point {
  const [, first = '', letters = '', second = '', digits = ''] =
    /^(\$?)([A-Z]*)(\$?)(\d*)$/.exec(text) ?? [];
  return {
    col: letters === '' ? undefined : columnNumber(letters),
    colFixed: letters !== '' && first === '$',
    row: digits === '' ? undefined : Number(digits),
    rowFixed: letters === '' ? first === '$' || second === '$' : second === '$',
  };
}

/** Адрес угла. */
export function pointText({ col, colFixed, row, rowFixed }: Point): string {
  const letters = col === undefined ? '' : `${colFixed ? '$' : ''}${columnName(col - 1)}`;
  return `${letters}${row === undefined ? '' : `${rowFixed ? '$' : ''}${row}`}`;
}

const addressText = (from: Point, to: Point | undefined): string =>
  to === undefined ? pointText(from) : `${pointText(from)}:${pointText(to)}`;

export interface Mapped {
  /** Новый текст; пропавшие ссылки помечены знаком `\u0000`. */
  text: string;
  /** Число пропавших ссылок. */
  dead: number;
  /** Формула, где вместо каждой ссылки - один знак: что в ней есть кроме ссылок. */
  shape: string;
  /** Новые тексты оставшихся ссылок (с именами листов). */
  alive: string[];
}

/** Обойти ссылки формулы (кроме текста в кавычках и ссылок на другие книги). */
export function mapReferences(formula: string, visit: Visit): Mapped {
  let dead = 0;
  let shape = '';
  const alive: string[] = [];
  const text = formula
    .split(QUOTED)
    .map((piece, index) => {
      if (index % 2 === 1) {
        shape += piece;
        return piece;
      }
      let end = 0;
      const out = piece.replace(
        REFERENCE,
        (all: string, book?: string, quoted?: string, plain?: string, address = '', at = 0) => {
          if (book !== undefined) return all;
          const [first = '', second] = address.split(':');
          const next = visit({
            sheet: quoted?.replaceAll("''", "'") ?? plain,
            from: point(first),
            to: second === undefined ? undefined : point(second),
          });
          shape += `${piece.slice(end, at)}${next === null ? DEAD : LIVE}`;
          end = at + all.length;
          if (next === null) {
            dead += 1;
            return DEAD;
          }
          const written =
            next === undefined ? all : `${all.slice(0, all.length - address.length)}${next}`;
          alive.push(written);
          return written;
        },
      );
      shape += piece.slice(end);
      return out;
    })
    .join('');
  return { text, dead, shape, alive };
}

/**
 * Убрать пропавшие слагаемые («SUM(E5,E7)», «J16+J23»): только когда вся формула - сумма одних
 * ссылок. Число, коэффициент, вычитание или другая операция - `null`: формулу заменит значение.
 */
export function dropDead({ text, dead, shape, alive }: Mapped): string | null {
  if (dead === 0) return text;
  if (alive.length === 0) return null;
  if (PLAIN_SUM.test(shape)) return alive.join('+');
  return SUM_CALL.test(shape) ? `SUM(${alive.join(',')})` : null;
}

const inSheet = (reference: Reference, sheet: string, own: boolean): boolean =>
  reference.sheet === undefined ? own : reference.sheet.toLowerCase() === sheet.toLowerCase();

/** Ссылка на правленый лист после удаления и вставки строк. */
function movedAddress(map: RowMap, from: Point, to: Point | undefined): string | null | undefined {
  if (from.row === undefined) return undefined;
  if (to?.row === undefined) {
    const row = map.moved(from.row);
    return row === undefined ? null : pointText({ ...from, row });
  }
  const flipped = from.row > to.row;
  const top = flipped ? to.row : from.row;
  const bottom = flipped ? from.row : to.row;
  // «D2:D2» - тоже диапазон по строкам и растёт; «B5:D5» - строка, вниз не растёт
  const vertical = bottom > top || from.col === to.col;
  const range = map.range(top, bottom, vertical ? 'range' : 'none');
  if (range === null) return null;
  const [low, high] = range;
  return addressText(
    { ...from, row: flipped ? high : low },
    { ...to, row: flipped ? low : high },
  );
}

/** Где лежит формула относительно правленого листа. */
export interface Place {
  sheet: string;
  /** Формула самого правленого листа. */
  own: boolean;
}

/** Обход ссылок формулы, которая стоит на месте (или переезжает вместе со своей строкой). */
export const moving = (map: RowMap, { sheet, own }: Place): Visit => (reference) =>
  inSheet(reference, sheet, own) ? movedAddress(map, reference.from, reference.to) : undefined;

/**
 * Обход ссылок формулы, которую копируют на `rows` строк и `cols` столбцов: относительные части
 * сдвигаются, закреплённые `$` остаются (или переносятся по `map`, если это правленый лист).
 */
export const copying = (
  rows: number,
  cols: number,
  fixed?: { map: RowMap; place: Place },
): Visit => (reference) => {
  const own = fixed !== undefined && inSheet(reference, fixed.place.sheet, fixed.place.own);
  let lost = false;
  const shift = (corner: Point): Point => {
    let { row, col } = corner;
    if (col !== undefined && !corner.colFixed) col += cols;
    if (row !== undefined && !corner.rowFixed) row += rows;
    else if (row !== undefined && own) {
      const next = fixed.map.moved(row);
      if (next === undefined) lost = true;
      row = next ?? row;
    }
    if ((row ?? 1) < 1 || (row ?? 1) > MAX_ROW || (col ?? 1) < 1) lost = true;
    return { ...corner, row, col };
  };
  const from = shift(reference.from);
  const to = reference.to === undefined ? undefined : shift(reference.to);
  return lost ? null : addressText(from, to);
};
