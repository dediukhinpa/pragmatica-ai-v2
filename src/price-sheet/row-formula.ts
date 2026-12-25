import { columnName } from '../adapters/xlsx-core';
import { MAX_ROW, type RowMap } from './row-map';
import { columnNumber } from './row-xml';

/** Ссылки в формулах: разбор, перенос при правке строк и копировании. Чистые функции. */

/** Ссылка: книга, лист и адрес ячейки, области, строк или столбцов. */
const REFERENCE =
  /(?<![\p{L}\p{N}_.\]!$'])(\[[^\]]*\])?(?:'((?:[^']|'')+)'!|([\p{L}\p{N}_.]+)!)?(\$?[A-Z]{1,3}\$?\d+(?::\$?[A-Z]{1,3}\$?\d+)?|\$?\d+:\$?\d+|\$?[A-Z]{1,3}:\$?[A-Z]{1,3})(?![\p{L}\p{N}_(.![])/gu;
const QUOTED = /("(?:[^"]|"")*")/;
const DEAD = '\u0000';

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

/**
 * Обойти ссылки формулы (кроме текста в кавычках и ссылок на другие книги). Пропавшие ссылки
 * помечаются, `dead` - их число.
 */
export function mapReferences(formula: string, visit: Visit): { text: string; dead: number } {
  let dead = 0;
  const text = formula
    .split(QUOTED)
    .map((piece, index) => {
      if (index % 2 === 1) return piece;
      return piece.replace(
        REFERENCE,
        (all: string, book?: string, quoted?: string, plain?: string, address = '') => {
          if (book !== undefined) return all;
          const [first = '', second] = address.split(':');
          const next = visit({
            sheet: quoted?.replaceAll("''", "'") ?? plain,
            from: point(first),
            to: second === undefined ? undefined : point(second),
          });
          if (next === undefined) return all;
          if (next === null) {
            dead += 1;
            return DEAD;
          }
          return `${all.slice(0, all.length - address.length)}${next}`;
        },
      );
    })
    .join('');
  return { text, dead };
}

/**
 * Убрать пропавшие слагаемые из суммы («SUM(E5,E7)», «J16+J23»), если что-то остаётся: так итог
 * не застывает на старом числе. `null` - формулу сохранить нельзя.
 */
export function dropDead({ text, dead }: { text: string; dead: number }): string | null {
  if (dead === 0) return text;
  const sum = /^(SUM\()([^()]*)(\))$/i.exec(text);
  const body = sum === null ? text : (sum[2] ?? '');
  const separator = sum === null ? '+' : ',';
  const terms = body.split(separator);
  if (sum === null && terms.some((term) => /[-*/^&=<>(),]/.test(term))) return null;
  const alive = terms.filter((term) => term !== DEAD);
  if (alive.length === 0 || alive.some((term) => term.includes(DEAD))) return null;
  return sum === null ? alive.join(separator) : `${sum[1]}${alive.join(separator)})`;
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
  const range = map.range(top, bottom, bottom > top ? 'range' : 'none');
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
