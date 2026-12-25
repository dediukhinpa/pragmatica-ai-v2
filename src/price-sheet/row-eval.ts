import { DomainError } from '@business-ai/core';
import { mapReferences, type Reference } from './row-formula';

/**
 * Малый вычислитель для сохранённых значений: числа, ссылки того же листа, + - * /, скобки и SUM.
 * Остальное он не считает - значение остаётся прежним, Excel пересчитает при открытии.
 */

export interface EvalCell {
  row: number;
  col: number;
  formula: string | undefined;
  /** Сохранённое значение: число, текст, пусто (`null`) или неизвестно (`undefined`). */
  value: number | string | null | undefined;
}

interface Area {
  top: number;
  bottom: number;
  left: number;
  right: number;
}

type Token = { kind: 'number'; value: number } | { kind: 'area'; area: Area } |
  { kind: 'sign'; sign: string };

const UNKNOWN = Symbol('не считается');
const ALL_COLUMNS = 16_384;
const ALL_ROWS = 1_048_576;

export const cellKey = (row: number, col: number): string => `${row}:${col}`;

function areaOf({ from, to }: Reference): Area {
  const end = to ?? from;
  const rows = [from.row ?? 1, end.row ?? ALL_ROWS];
  const cols = [from.col ?? 1, end.col ?? ALL_COLUMNS];
  return {
    top: Math.min(...rows), bottom: Math.max(...rows),
    left: Math.min(...cols), right: Math.max(...cols),
  };
}

/** Разобрать формулу; `undefined` - в ней есть то, чего вычислитель не знает. */
function tokenize(formula: string, sheet: string): { tokens: Token[]; areas: Area[] } {
  const areas: Area[] = [];
  let foreign = false;
  const { text } = mapReferences(formula, (reference) => {
    if (reference.sheet !== undefined && reference.sheet.toLowerCase() !== sheet.toLowerCase()) {
      foreign = true;
      return undefined;
    }
    areas.push(areaOf(reference));
    return `#${areas.length - 1}#`;
  });
  const own = text.replace(/(?:'(?:[^']|'')+'|[\p{L}\p{N}_.]+)!#/gu, '#');
  const tokens: Token[] = [];
  const pattern = /\s+|#(\d+)#|(\d+(?:\.\d+)?(?:E[+-]?\d+)?)|(SUM\()|([-+*/(),])|(.)/giy;
  for (const [, area, number, sum, sign, other] of own.matchAll(pattern)) {
    if (other !== undefined) foreign = true;
    const found = area === undefined ? undefined : areas[Number(area)];
    if (found !== undefined) tokens.push({ kind: 'area', area: found });
    else if (number !== undefined) tokens.push({ kind: 'number', value: Number(number) });
    else if (sum !== undefined) tokens.push({ kind: 'sign', sign: 'SUM(' });
    else if (sign !== undefined) tokens.push({ kind: 'sign', sign });
  }
  return { tokens: foreign ? [] : tokens, areas };
}

/**
 * Пересчитать формулы, зависящие от изменённых строк (`seeds` - задетые правкой).
 *
 * @returns новые значения; `undefined` - посчитать не удалось, оставить как было.
 */
export function recalculate(
  cells: ReadonlyArray<EvalCell>,
  sheet: string,
  seeds: ReadonlySet<string>,
): Map<string, number | undefined> {
  const byRow = new Map<number, Map<number, EvalCell>>();
  for (const cell of cells) {
    const row = byRow.get(cell.row) ?? new Map<number, EvalCell>();
    byRow.set(cell.row, row.set(cell.col, cell));
  }
  const lastRow = cells.reduce((max, { row }) => Math.max(max, row), 0);
  const inside = (area: Area): EvalCell[] => {
    const out: EvalCell[] = [];
    for (let row = area.top; row <= Math.min(area.bottom, lastRow); row += 1) {
      for (const cell of byRow.get(row)?.values() ?? []) {
        if (cell.col >= area.left && cell.col <= area.right) out.push(cell);
      }
    }
    return out;
  };

  const formulas = cells.flatMap((cell) =>
    cell.formula === undefined ? [] : [{ cell, ...tokenize(cell.formula, sheet) }]);
  const parsed = new Map(formulas.map((item) => [cellKey(item.cell.row, item.cell.col), item]));
  const affected = new Set([...seeds].filter((key) => parsed.has(key)));
  const changed: Array<{ row: number; col: number }> = [...affected].flatMap((key) => {
    const found = parsed.get(key);
    return found === undefined ? [] : [found.cell];
  });
  // Зависящие от задетых - тоже задеты (обход в ширину)
  for (let next = 0; next < changed.length; next += 1) {
    const { row, col } = changed[next] ?? { row: 0, col: 0 };
    for (const [key, { cell, areas }] of parsed) {
      if (affected.has(key)) continue;
      if (areas.some((a) => a.top <= row && row <= a.bottom && a.left <= col && col <= a.right)) {
        affected.add(key);
        changed.push(cell);
      }
    }
  }

  const results = new Map<string, number | undefined>();
  const path = new Set<string>();

  const valueOf = (cell: EvalCell): number | string | null | typeof UNKNOWN => {
    const key = cellKey(cell.row, cell.col);
    if (affected.has(key)) {
      const computed = compute(key);
      if (computed !== undefined) return computed;
    }
    return cell.value === undefined ? UNKNOWN : cell.value;
  };

  function compute(key: string): number | undefined {
    if (results.has(key)) return results.get(key);
    if (path.has(key)) {
      throw new DomainError('invalid_input', 'В формулах прайса циклическая ссылка.');
    }
    path.add(key);
    const result = run(parsed.get(key)?.tokens ?? []);
    path.delete(key);
    results.set(key, result);
    return result;
  }

  function run(tokens: readonly Token[]): number | undefined {
    let at = 0;
    const sign = (): string | undefined => {
      const token = tokens[at];
      return token?.kind === 'sign' ? token.sign : undefined;
    };
    const fail = (): never => {
      throw UNKNOWN;
    };
    const number = (value: number | string | null | typeof UNKNOWN): number => {
      if (value === null) return 0;
      return typeof value === 'number' ? value : fail();
    };
    const single = (area: Area): number => {
      if (area.top !== area.bottom || area.left !== area.right) return fail();
      const cell = byRow.get(area.top)?.get(area.left);
      return cell === undefined ? 0 : number(valueOf(cell));
    };
    const factor = (): number => {
      const token = tokens[at];
      at += 1;
      if (token === undefined) return fail();
      if (token.kind === 'number') return token.value;
      if (token.kind === 'area') return single(token.area);
      if (token.sign === '-') return -factor();
      if (token.sign === '+') return factor();
      if (token.sign === 'SUM(') return sumArguments();
      if (token.sign !== '(') return fail();
      const inner = expression();
      if (sign() !== ')') return fail();
      at += 1;
      return inner;
    };
    const sumArguments = (): number => {
      let total = 0;
      for (;;) {
        const token = tokens[at];
        const after = tokens[at + 1];
        const alone = after?.kind === 'sign' && (after.sign === ',' || after.sign === ')');
        if (token?.kind === 'area' && alone) {
          at += 1;
          for (const cell of inside(token.area)) {
            const value = valueOf(cell);
            if (value === UNKNOWN) return fail();
            if (typeof value === 'number') total += value;
          }
        } else total += expression();
        const next = sign();
        at += 1;
        if (next === ')') return total;
        if (next !== ',') return fail();
      }
    };
    const term = (): number => {
      let total = factor();
      for (let op = sign(); op === '*' || op === '/'; op = sign()) {
        at += 1;
        const right = factor();
        if (op === '/' && right === 0) return fail();
        total = op === '*' ? total * right : total / right;
      }
      return total;
    };
    function expression(): number {
      let total = term();
      for (let op = sign(); op === '+' || op === '-'; op = sign()) {
        at += 1;
        total = op === '+' ? total + term() : total - term();
      }
      return total;
    }
    try {
      const result = expression();
      return at === tokens.length && Number.isFinite(result) ? result : undefined;
    } catch (error) {
      if (error === UNKNOWN) return undefined;
      throw error;
    }
  }

  return new Map([...affected].map((key) => [key, compute(key)]));
}
