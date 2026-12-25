/** Отображение номеров строк «до правки -> после»: чистая арифметика, без XML. */

export const MAX_ROW = 1_048_576;

/** Вставляемая строка (номера - по листу до правки). */
export interface RowInsert {
  /** Новая строка встаёт после этой строки. */
  after: number;
  /** Строка-образец: стиль, высота, однострочные объединения, раздел. */
  pattern: number;
  values: ReadonlyMap<number, string | number>;
  /** Столбцы, где копируется формула образца со сдвигом. */
  formulas: ReadonlySet<number>;
  /** Столбцы, где новая строка объединяется с образцом (раздел из одной строки). */
  joinColumns?: ReadonlySet<number> | undefined;
}

/** Правка строк листа. */
export interface RowEdits {
  remove: ReadonlySet<number>;
  insert: ReadonlyArray<RowInsert>;
}

/** Что получилось после правки. */
export interface RowEditResult {
  /** Прежний номер -> новый (удалённых нет). */
  moved: ReadonlyMap<number, number>;
  /** Новые номера вставленных строк в порядке insert. */
  inserted: number[];
  picturesRemoved: number;
  picturesShrunk: number;
  /** Ячейки, где формула заменена значением: лист и новый адрес. */
  frozen: Array<{ sheet: string; address: string }>;
}

/**
 * Как диапазон принимает строки, вставленные на его границе:
 * `none` - никак (одиночная ссылка), `range` - формулы и атрибуты, `section` - объединения
 * (только если образец из того же раздела).
 */
export type Growth = 'none' | 'range' | 'section';

/** Сколько чисел отсортированного списка меньше `value`. */
function below(sorted: readonly number[], value: number): number {
  let low = 0;
  let high = sorted.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if ((sorted[middle] ?? 0) < value) low = middle + 1;
    else high = middle;
  }
  return low;
}

export class RowMap {
  private readonly removed: number[];
  private readonly afters: number[];
  /** Новые номера вставленных строк в порядке insert. */
  readonly inserted: number[];

  /**
   * @param rank место образца: общее для строк одного раздела, растёт сверху вниз.
   */
  constructor(readonly edits: RowEdits, rank: (pattern: number) => number = (row) => row) {
    this.removed = [...edits.remove].sort((a, b) => a - b);
    this.afters = edits.insert.map(({ after }) => after).sort((a, b) => a - b);
    // Промежуток - число оставшихся строк над ним. В одном промежутке строки идут по разделам
    // образцов сверху вниз; внутри раздела сначала образец выше места вставки, затем ниже
    const order = edits.insert
      .map(({ after, pattern }, index) => ({
        index,
        gap: after - below(this.removed, after + 1),
        rank: rank(pattern),
        under: pattern > after ? 1 : 0,
      }))
      .sort((a, b) =>
        a.gap - b.gap || a.rank - b.rank || a.under - b.under || a.index - b.index);
    this.inserted = edits.insert.map(() => 0);
    order.forEach(({ index, gap }, position) => {
      this.inserted[index] = gap + position + 1;
    });
  }

  isRemoved(row: number): boolean {
    return this.edits.remove.has(row);
  }

  /** Новое место оставшейся строки; для удалённой - место предыдущей оставшейся. */
  slot(row: number): number {
    return row - below(this.removed, row + 1) + below(this.afters, row);
  }

  /** Новый номер строки; `undefined` - строка удалена. */
  moved(row: number): number | undefined {
    return this.isRemoved(row) ? undefined : Math.min(MAX_ROW, this.slot(row));
  }

  /** Новый номер первой оставшейся строки, начиная с `row`. */
  from(row: number): number {
    return Math.min(MAX_ROW, row - below(this.removed, row) + below(this.afters, row));
  }

  /** Диапазон после правки; `null` - от него ничего не осталось. */
  range(top: number, bottom: number, growth: Growth): [number, number] | null {
    if (growth === 'section') return this.section(top, bottom);
    let low = top - below(this.removed, top) + below(this.afters, top);
    let high = this.slot(bottom);
    if (growth !== 'none') {
      for (const { after, pattern } of this.edits.insert) {
        if (after === bottom && pattern <= bottom) high += 1;
        else if (after === top - 1 && pattern >= top && pattern <= bottom) low -= 1;
      }
    }
    if (bottom >= MAX_ROW) high = MAX_ROW;
    return high < low ? null : [Math.min(MAX_ROW, low), Math.min(MAX_ROW, high)];
  }

  /**
   * Объединение после правки - по настоящим местам его строк: оставшихся и новых со своим
   * образцом. Чужая строка на границе в него не входит.
   */
  private section(top: number, bottom: number): [number, number] | null {
    const rows = this.edits.insert.flatMap(({ after, pattern }, index) =>
      pattern >= top && pattern <= bottom && after >= top - 1 && after <= bottom
        ? [this.inserted[index] ?? 0] : []);
    let low = Number.POSITIVE_INFINITY;
    let high = 0;
    for (let row = top; row <= bottom; row += 1) {
      const moved = this.moved(row);
      if (moved === undefined) continue;
      low = Math.min(low, moved);
      high = Math.max(high, moved);
    }
    for (const row of rows) {
      low = Math.min(low, row);
      high = Math.max(high, row);
    }
    return high < low || high === 0 ? null : [Math.min(MAX_ROW, low), Math.min(MAX_ROW, high)];
  }

  /** Задел ли диапазон удалённые или новые строки (значения формул по нему изменились). */
  touches(top: number, bottom: number): boolean {
    if (below(this.removed, bottom + 1) > below(this.removed, top)) return true;
    // Лишний пересчёт значения безвреден, пропущенный - нет
    const now = this.range(top, bottom, 'range');
    return now !== null && now[1] - now[0] !== bottom - top;
  }
}
