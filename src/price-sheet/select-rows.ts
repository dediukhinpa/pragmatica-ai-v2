import { stableHash } from '@business-ai/core';
import { findColumns, gridOf, normalize, titlesOf, TOTAL_ROW, type Grid } from './fill';
import {
  columnLetters, type PriceWorkbook, type RowEdits, type SheetCell,
} from './workbook';

/**
 * Какие строки прайса удалить и куда добавить новые (жалоба 23.12: бот пересобрал файл через
 * createFile и потерял фото). Строки по словам сотрудника находит код, а не модель; всё
 * неоднозначное возвращается вариантами для одного вопроса, книга здесь не меняется.
 */

/** Одно условие удаления: ровно одно из items, text, weight, rows. */
export interface DeleteRequest {
  sheet?: string | undefined;
  items?: readonly string[] | undefined;
  text?: string | undefined;
  weight?: string | undefined;
  rows?: readonly number[] | undefined;
  match?: string | undefined;
  expected?: number | undefined;
  /** «Оставь только»: удалить всё, кроме подошедших. */
  keep?: boolean | undefined;
}

/** Новая позиция: значения по столбцам и место. */
export interface AddRequest {
  sheet?: string | undefined;
  after?: string | number | undefined;
  before?: string | number | undefined;
  section?: string | undefined;
  values: ReadonlyArray<{ column: string; value: string | number }>;
}

/** Вариант для вопроса сотруднику. */
export interface RowChoice {
  sheet: string;
  label: string;
  match: string;
  count: number;
  names: string[];
}

export interface NamedRow {
  sheet: string;
  row: number;
  name: string;
}

/** Правка одного листа по договору с движком. */
export interface SheetPlan {
  sheet: string;
  edits: RowEdits;
}

export type RowPlan =
  | {
    status: 'ok';
    sheets: SheetPlan[];
    removed: NamedRow[];
    /** Названия новых строк в порядке листов и вставок. */
    added: Array<{ sheet: string; name: string }>;
    left: number;
    /** Столбцы, оставшиеся пустыми в новых строках: расчёт того же вызова может их заполнить. */
    emptyColumns: ColumnRef[];
    notes: string[];
  }
  | {
    status: 'need_choice';
    choices: RowChoice[];
    problem: string;
    /** Названия из items, которых в файле нет: вариантами они не становятся. */
    absent: readonly string[];
  }
  | { status: 'need_column'; columns: ColumnRef[]; problem: string }
  /** `absent` - отказ из-за названий, которых в файле нет. */
  | { status: 'refused' | 'no_rows'; problem: string; absent?: boolean };

export interface ColumnRef {
  sheet: string;
  letter: string;
  title: string;
}

/** Позиция листа. */
export interface Position {
  row: number;
  name: string;
  /** Подписи разделов, к которым строка относится. */
  sections: string[];
  /** Строка-заголовок, под которой стоит позиция. */
  header?: number | undefined;
}

/** Лист глазами отбора строк. */
export interface SheetView {
  sheet: string;
  grid: Grid;
  nameCol: number;
  weightCol: number | undefined;
  numberCol: number | undefined;
  /** Столбцы артикула и штрихкода: только в них ищется артикул. */
  codeCols: number[];
  sectionCols: number[];
  positions: Position[];
  totals: ReadonlySet<number>;
  /** Строки с одним текстом: объединённые на столбцы - разделы, остальные неясные. */
  sectionRows: Array<{ row: number; text: string; vague: boolean }>;
}

/** Названий в одном списке ответа: число всегда полное. */
export const MAX_NAMES = 80;
const MAX_NAME_CHARS = 120;
/** Заполненность столбца, с которой пустая ячейка новой строки называется в ответе. */
const USUAL_SHARE = 0.5;
/** Доля строк с той же формулой, с которой она копируется в новую строку. */
const FORMULA_SHARE = 0.9;
/** Основа слова короче этого не режется. */
const MIN_STEM = 3;
/** Окончания существительных (после замены «ё» на «е»); «ье», «ья» и суффиксы - не окончания. */
const NOUN_ENDINGS: ReadonlySet<string> = new Set((
  'а я о е ы и у ю ь й ов ев ей ом ем ам ям ах ях ами ями ью ия ию ии ией ием иям иями иях ' +
  'ьев ьям ьями ьях'
).split(' '));
/** Окончания прилагательных: принимаются, только когда слово запроса само прилагательное. */
const ADJECTIVE_ENDINGS: ReadonlySet<string> = new Set((
  'ый ий ой ая яя ое ее ые ие ого его ому ему ым им ом ем ых их ую юю ыми ими ей ою ею'
).split(' '));
const ADJECTIVE = /(?:ый|ий|ой|ая|яя|ое|ее|ые|ие|ого|его|ому|ему|ыми|ими|ых|их|ую|юю)$/u;
const ENDINGS: ReadonlySet<string> = new Set([...NOUN_ENDINGS, ...ADJECTIVE_ENDINGS]);
/** Формы слова с основой на гласную: «чай», «чая», «чаем». */
const IOTATED_ENDINGS: ReadonlySet<string> = new Set('й я ю ем и ев ям ями ях'.split(' '));
const LONGEST_ENDING = 4;
/** «Чай», «чая», «чаем»: основа из двух букв и гласной дополняется «й». */
const SHORT_IOTATED = /^([а-я][аеиоуыэюя])(?:й|я|ю|ем|и|ев|ям|ями|ях)$/u;
/** Артикул и штрихкод: строка цифр не короче этого. */
const MIN_CODE_DIGITS = 4;
/** Длиннее 15 цифр Excel теряет точность: такое остаётся текстом. */
const MAX_EXACT_DIGITS = 15;
const GRAMS = 1000;
const WEIGHT_TOLERANCE = 1e-6;

const NAME_TITLE = /наименован|названи|товар|номенклатур|продукци/iu;
const WEIGHT_TITLE = /(?<!\p{L})вес(?!\p{L})|масса|фасовк|объ[её]м/iu;
const NOT_WEIGHT_TITLE = /заказ|короб|брутто|транспорт|паллет|цен/iu;
const NUMBER_TITLE = /^\s*(?:№(?:\s*п\s*[/\\.]?\s*п\.?)?|n\s*п\/п)\s*$/iu;
const PRICE_TITLE = /цен|стоим|ррц|руб|₽/iu;
/** Только сами формы слова «раздел»: «разделочная» - другое слово. */
const SECTION_WORDS: ReadonlySet<string> = new Set(
  'раздел раздела разделу разделом разделе разделы разделов разделам разделами разделах'
    .split(' '),
);
/** Ответ «по разделу» или «по группе» - целыми словами: «групповой набор» им не является. */
const BY_SECTION =
  /(?<!\p{L})(?:раздел(?:а|у|ом|е|ы|ов|ам|ами|ах)?|групп(?:а|ы|е|у|ой|ам|ами|ах)?)(?!\p{L})/u;
/** Ответ «по весу» из столбца. */
const BY_WEIGHT =
  /(?<!\p{L})(?:вес(?:а|у|ом|е)?|фасовк(?:а|и|е|у|ой)|масс(?:а|ы|е|у|ой)|объем(?:а|у|ом|е)?)(?!\p{L})/u;
const NO_UNIT = new RegExp(`без единиц|${BY_WEIGHT.source}`, 'u');
/** Ответ «по названию». */
const BY_NAME = /(?<!\p{L})(?:название|названию|названия|названии|наименовани[еюяи])(?!\p{L})/u;
/** Подпись столбца названий целиком: раздел «Товары для дома» ею не является. */
const HEADER_WORD =
  /^\s*(?:наименование|название|товар|номенклатура|продукция)(?:\s+(?:товара|продукции))?\s*$/iu;
/** «Сумма Вашего заказа» с формулой - тоже итог, хотя слова «итого» в ней нет. */
const ORDER_TOTAL = /сумма[^.]{0,40}заказ/iu;
const CODE_TITLE = /артикул|(?<!\p{L})(?:код|арт\.?|sku|ean)(?!\p{L})|штрих|barcode/iu;
/** Числа в этих столбцах артикулом не бывают: с ними артикул не сравнивается никогда. */
const NOT_CODE_TITLE =
  /цен|стоим|ррц|мрц|опт|розн|руб|₽|(?<!\p{L})вес|масса|фасовк|объ[её]м|кол|шт|срок|дней|годн|остат/iu;
const UNIT_WORD =
  /(?<!\p{L})((?:кило|милли)?(?:грамм|литр)(?:ы|ах|ов|а)?|кг|гр|г|мл|л)(?!\p{L})/iu;
/** Число без единицы в столбце веса: килограммы или граммы, неизвестно. */
const PLAIN_NUMBER = /^\d+(?:[.,]\d+)?$/;
const WEIGHT_TOKEN =
  /(?<![\d.,])(\d{1,3}(?:[ \u00a0]\d{3})+|\d+(?:[.,]\d+)?)\s*(кг|грамм(?:а|ов)?|гр|г|мл|л)(?!\p{L})/giu;

const text = (value: string | number | null | undefined): string =>
  value === null || value === undefined ? '' : String(value).trim();

const short = (name: string): string => name.replace(/\s+/g, ' ').trim().slice(0, MAX_NAME_CHARS);

/** Действующая ячейка: внутри объединения - главная. */
function cellAt(grid: Grid, row: number, col: number): SheetCell | undefined {
  const area = grid.merged.find(
    (item) => item.top <= row && row <= item.bottom && item.left <= col && col <= item.right,
  );
  return grid.byRow.get(area?.top ?? row)?.get(area?.left ?? col);
}

const valueAt = (grid: Grid, row: number, col: number): string =>
  text(cellAt(grid, row, col)?.value);

/** Значение столбца в строке: своё или из вертикального объединения того же столбца. */
function ownOrDown(grid: Grid, row: number, col: number): string {
  const covered = grid.merged.some(
    (item) => item.top <= row && row <= item.bottom && item.left < col && col <= item.right,
  );
  return covered ? '' : valueAt(grid, row, col);
}

/** Подпись столбца: тексты шапки с учётом объединений, без повторов. */
function titleOf(grid: Grid, col: number): string {
  const parts: string[] = [];
  for (let row = 1; row <= grid.headerEnd; row += 1) {
    const value = valueAt(grid, row, col).replace(/\s+/g, ' ');
    if (value !== '' && !parts.includes(value)) parts.push(value);
  }
  return parts.join(' / ');
}

const columnsOfGrid = (grid: Grid): number[] =>
  Array.from({ length: grid.lastColumn }, (_, index) => index + 1);

/** Столбец названий: по подписи, иначе с самыми длинными разными текстами. */
function nameColumnOf(grid: Grid, rows: readonly number[]): number {
  const score = (col: number): number => {
    const seen = new Set<string>();
    for (const row of rows) {
      const value = grid.byRow.get(row)?.get(col)?.value;
      if (typeof value === 'string') seen.add(value.trim());
    }
    return [...seen].reduce((total, item) => total + item.length, 0);
  };
  const best = (cols: number[]): number | undefined =>
    cols.map((col) => ({ col, score: score(col) }))
      .filter((item) => item.score > 0)
      .sort((a, b) => b.score - a.score)[0]?.col;
  const titled = columnsOfGrid(grid).filter(
    (col) => titlesOf(grid, col).some(({ text: title }) => NAME_TITLE.test(title)),
  );
  return best(titled) ?? best(columnsOfGrid(grid)) ?? 1;
}

/**
 * Строки с одним названием в самом низу шапки: это разделы, которые расчёт (`gridOf`) причисляет
 * к шапке, потому что чисел в них нет.
 */
function titlesUnderHeader(grid: Grid, nameCol: number): number[] {
  const filled = (row: number): SheetCell[] =>
    [...(grid.byRow.get(row)?.values() ?? [])].filter(({ value }) => value !== null);
  const out: number[] = [];
  for (let row = grid.headerEnd; row > 1; row -= 1) {
    const [only, ...rest] = filled(row);
    if (only === undefined || rest.length > 0 || typeof only.value !== 'string') break;
    const area = grid.merged.find((item) => item.top <= row && row <= item.bottom &&
      item.left <= only.col && only.col <= item.right);
    const vertical = area !== undefined && area.bottom > area.top;
    // Подзаголовки шапки стоят правее названий, строки разделов - под ними или левее
    if (vertical || only.col > nameCol || HEADER_WORD.test(only.value)) break;
    out.unshift(row);
  }
  // Без строки подписей выше это не раздел, а сама шапка
  const titled = grid.rows.some((row) => row < (out[0] ?? 0) && filled(row).length > 1);
  return titled ? out : [];
}

/** Лист: позиции, итоги, разделы и служебные столбцы. */
export function viewOf(book: PriceWorkbook, sheet: string): SheetView {
  const grid = gridOf(book, sheet);
  const below = grid.rows.filter((row) => row > grid.headerEnd && !grid.numbering.has(row));
  const nameCol = nameColumnOf(grid, below);
  const weightCol = columnsOfGrid(grid).find((col) => {
    const title = titleOf(grid, col);
    return col !== nameCol && WEIGHT_TITLE.test(title) && !NOT_WEIGHT_TITLE.test(title);
  });
  const numberCol = columnsOfGrid(grid).find(
    (col) => col !== nameCol && titlesOf(grid, col).some(({ text: t }) => NUMBER_TITLE.test(t)),
  );
  // Раздел объединением: текстовый столбец левее названий с вертикальными объединениями
  const sectionCols = columnsOfGrid(grid).filter(
    (col) => col < nameCol && col !== numberCol && grid.merged.some(
      (item) => item.left <= col && col <= item.right && item.right < nameCol &&
        item.bottom > item.top && item.top > grid.headerEnd &&
        typeof grid.byRow.get(item.top)?.get(item.left)?.value === 'string',
    ),
  );
  const totals = new Set<number>();
  const sectionRows: SheetView['sectionRows'] = [];
  const positions: Position[] = [];
  let header: { row: number; text: string } | undefined;
  below.unshift(...titlesUnderHeader(grid, nameCol));
  const filled = (row: number): SheetCell[] =>
    [...(grid.byRow.get(row)?.values() ?? [])].filter(({ value }) => value !== null);
  // В списке из одного столбца каждая строка - позиция: сравнить не с чем
  const tabular = below.some((row) => filled(row).length > 1);
  for (const row of below) {
    const cells = filled(row);
    if (cells.length === 0) continue;
    const name = ownOrDown(grid, row, nameCol);
    const computed = cells.some(({ formula }) => formula);
    // Правило итога то же, что в расчёте (fill.ts)
    const isTotal = cells.some(({ value }) =>
      typeof value === 'string' && (TOTAL_ROW.test(value) || (computed && ORDER_TOTAL.test(value))),
    ) || (name === '' && computed);
    if (isTotal) {
      totals.add(row);
      continue;
    }
    const [only] = cells;
    const covered = sectionCols.some((col) => grid.merged.some((item) =>
      item.left === col && item.top <= row && row <= item.bottom && item.bottom > item.top));
    const lone = tabular && cells.length === 1 && only !== undefined &&
      typeof only.value === 'string' && !sectionCols.includes(only.col) && !covered;
    if (lone) {
      // Стиль ничего не решает: без объединения это может быть и раздел, и товар
      const wide = grid.merged.some((item) => item.top <= row && row <= item.bottom &&
        item.left < item.right && item.left === only.col);
      header = { row, text: String(only.value).trim() };
      sectionRows.push({ ...header, vague: !wide });
      continue;
    }
    if (name === '') continue;
    const sections = sectionCols.map((col) => valueAt(grid, row, col)).concat(header?.text ?? '')
      .filter((item) => item !== '');
    positions.push({ row, name, sections, header: header?.row });
  }
  const codeCols = columnsOfGrid(grid)
    .filter((col) => col !== nameCol && CODE_TITLE.test(titleOf(grid, col)));
  return {
    sheet, grid, nameCol, weightCol, numberCol, codeCols, sectionCols, positions, totals,
    sectionRows,
  };
}

/** Веса из текста в граммах (объёмы - отдельной меркой). */
export function weightsOf(value: string): string[] {
  return [...value.matchAll(WEIGHT_TOKEN)].map(([, digits = '', unit = '']) => {
    const amount = Number(digits.replace(/[ \u00a0]/g, '').replace(',', '.'));
    const lower = unit.toLowerCase();
    const scale = lower === 'кг' || lower === 'л' ? GRAMS : 1;
    const kind = lower === 'л' || lower === 'мл' ? 'v' : 'w';
    return `${kind}${Math.round((amount * scale) / WEIGHT_TOLERANCE)}`;
  });
}

/** Веса ячейки столбца веса: число без единицы берёт её из подписи. */
function cellWeights(view: SheetView, row: number): string[] {
  if (view.weightCol === undefined) return [];
  const value = cellAt(view.grid, row, view.weightCol)?.value;
  if (typeof value !== 'number') return weightsOf(text(value));
  const unit = unitOf(view);
  return unit === undefined ? [] : weightsOf(`${value} ${unit}`);
}

/** Единица из подписи столбца веса, в том числе словом: «грамм», «килограммы». */
function unitOf(view: SheetView): string | undefined {
  if (view.weightCol === undefined) return undefined;
  const word = UNIT_WORD.exec(titleOf(view.grid, view.weightCol))?.[1]?.toLowerCase();
  if (word === undefined) return undefined;
  if (word.startsWith('кил') || word === 'кг') return 'кг';
  if (word.startsWith('г')) return 'г';
  if (word.startsWith('милли') || word === 'мл') return 'мл';
  return 'л';
}

/** Число в столбце веса без единицы нигде, равное названному в килограммах или граммах. */
function bareWeight(view: SheetView, row: number, wanted: string): string | undefined {
  if (view.weightCol === undefined || unitOf(view) !== undefined) return undefined;
  const value = text(cellAt(view.grid, row, view.weightCol)?.value);
  if (!PLAIN_NUMBER.test(value)) return undefined;
  const number = value.replace(',', '.');
  const units = wanted.startsWith('v') ? ['л', 'мл'] : ['кг', 'г'];
  return units.some((unit) => weightsOf(`${number} ${unit}`).includes(wanted)) ? value : undefined;
}

/** Основа слова: без самого длинного окончания, но не короче трёх букв. */
function stemOf(word: string): string {
  const iotated = SHORT_IOTATED.exec(word)?.[1];
  if (iotated !== undefined) return `${iotated}й`;
  for (let size = LONGEST_ENDING; size > 0; size -= 1) {
    if (word.length - size >= MIN_STEM && ENDINGS.has(word.slice(-size))) {
      return word.slice(0, -size);
    }
  }
  return word;
}

/** Как текст отвечает словам запроса: теми же словами, производными от них или никак. */
export type Likeness = 'exact' | 'derived' | 'none';

type Polarity = 'с' | 'без' | '';

/** Под «с» или «без» стоит слово: предлог рядом, в том числе через «и» и «добавления». */
function polarity(words: readonly string[], at: number): Polarity {
  const before = words[at - 1];
  if (before === 'без') return 'без';
  if (before === 'с' || before === 'со') return 'с';
  if (before === 'и') return polarity(words, at - 2);
  return before !== undefined && /^(?:добавлени[яей]|содержани[яей])$/u.test(before)
    ? polarity(words, at - 1) : '';
}

/** Форма того же слова, производное от той же основы или другое слово. */
function formOf(words: readonly string[], at: number, asked: string): Likeness {
  const word = words[at] ?? '';
  if (word === asked) return 'exact';
  if (asked === 'без') return 'none';
  const stem = stemOf(asked);
  if (SHORT_IOTATED.test(asked)) {
    const base = stem.slice(0, -1);
    if (word.startsWith(base) && IOTATED_ENDINGS.has(word.slice(base.length))) return 'exact';
  }
  if (!word.startsWith(stem)) return 'none';
  const ending = word.slice(stem.length);
  if (ADJECTIVE.test(asked)) return ADJECTIVE_ENDINGS.has(ending) ? 'exact' : 'derived';
  if (ending === '' || NOUN_ENDINGS.has(ending)) return 'exact';
  // «С малиной» - форма существительного; «сырой» при «сыр» - уже другое слово
  const after = ['с', 'со', 'и'].includes(words[at - 1] ?? '');
  return (ending === 'ой' || ending === 'ою') && /[аяуюыи]$/u.test(asked) && after
    ? 'exact' : 'derived';
}

/** Одно слово запроса: «с X» не подходит к «без X», «без X» - только к «без X». */
function likeWord(words: readonly string[], asked: string, wanted: Polarity): Likeness {
  let best: Likeness = 'none';
  words.forEach((_word, at) => {
    const form = formOf(words, at, asked);
    if (form === 'none' || best === 'exact') return;
    const own = polarity(words, at);
    if ((wanted === 'без' && own !== 'без') || (wanted === 'с' && own === 'без')) return;
    best = wanted === '' && own === 'без' ? 'derived' : form;
  });
  return best;
}

/** Латиница и артикулы - только целиком: «ABC-1» не находит «ABC-12». */
function likeCode(haystack: string, asked: string): Likeness {
  const escaped = asked.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
  const whole = new RegExp(`(?<![\\p{L}\\p{N}])${escaped}(?![\\p{L}\\p{N}])`, 'iu');
  return whole.test(haystack) ? 'exact' : 'none';
}

/** Предлоги и союз из запроса в названии не обязательны; «без» и «для» меняют смысл. */
const OPTIONAL_WORDS = new Set(['с', 'со', 'и', 'в', 'во', 'на', 'из', 'от']);

/** Нашлось ли только потому, что предлог запроса пропущен. */
function skippedWords(haystack: string, wanted: string): boolean {
  const same = (word: string): string => (word === 'со' ? 'с' : word === 'во' ? 'в' : word);
  const words = new Set(normalize(haystack).split(' ').map(same));
  return normalize(wanted).split(' ')
    .some((word) => OPTIONAL_WORDS.has(word) && !words.has(same(word)));
}

/** Все слова запроса в тексте; хоть одно производное делает производным всё совпадение. */
export function likenessOf(haystack: string, wanted: string): Likeness {
  const words = normalize(haystack).split(' ');
  const chunks = wanted.split(/\s+/u);
  const cyrillic = (chunk: string): boolean => /[а-яё]/iu.test(chunk);
  const asked = normalize(chunks.filter(cyrillic).join(' ')).split(' ').filter((w) => w !== '');
  const found = [
    ...asked.flatMap((word, at) => (OPTIONAL_WORDS.has(word)
      ? [] : [likeWord(words, word, polarity(asked, at))])),
    ...chunks.filter((chunk) => !cyrillic(chunk) && normalize(chunk) !== '')
      .map((chunk) => likeCode(haystack, chunk)),
  ];
  if (found.length === 0 || found.includes('none')) return 'none';
  return found.includes('derived') ? 'derived' : 'exact';
}

/** Найденное: `derived` - похожее, без вопроса это не ответ. */
export interface Found {
  positions: Position[];
  derived: boolean;
  /** Совпало лишь в столбце, который артикулом не подписан. */
  column?: string | undefined;
}

/** Из подходящих берутся точные; производные - лишь когда точных нет. */
function preferExact<T>(items: readonly T[], like: (item: T) => Likeness): {
  items: T[];
  derived: boolean;
} {
  const exact = items.filter((item) => like(item) === 'exact');
  if (exact.length > 0) return { items: exact, derived: false };
  const derived = items.filter((item) => like(item) === 'derived');
  return { items: derived, derived: derived.length > 0 };
}

/** Позиции, у которых в названных столбцах стоит ровно эта строка. */
function holding(view: SheetView, cols: readonly number[], code: string): Position[] {
  return view.positions.filter(({ row }) => cols.some(
    (col) => text(view.grid.byRow.get(row)?.get(col)?.value).replace(/\s/g, '') === code));
}

/** Позиции по названию или артикулу: точное название главнее вхождения слов. */
export function findItem(view: SheetView, wanted: string): Found {
  const name = normalize(wanted);
  const whole = view.positions.filter((item) => normalize(item.name) === name);
  if (name === '' || whole.length > 0) return { positions: whole, derived: false };
  const code = wanted.trim();
  const codeLike = !/\s/.test(code) && /\d/.test(code) && code.length >= MIN_CODE_DIGITS;
  if (codeLike) {
    const positions = holding(view, view.codeCols, code);
    if (positions.length > 0) return { positions, derived: false };
  }
  const found = preferExact(view.positions, (item) => likenessOf(item.name, wanted));
  if (found.items.length > 0 || !codeLike || !/^\d+$/.test(code)) {
    return { positions: found.items, derived: found.derived };
  }
  for (const col of columnsOfGrid(view.grid)) {
    const title = titleOf(view.grid, col);
    if (col === view.nameCol || view.codeCols.includes(col) || NOT_CODE_TITLE.test(title)) continue;
    const positions = holding(view, [col], code);
    if (positions.length > 0) {
      return { positions, derived: true, column: title || columnLetters(col) };
    }
  }
  return { positions: [], derived: false };
}

/** Позиция, найденная на конкретном листе. */
interface Hit {
  view: SheetView;
  position: Position;
}

const keyOfHit = ({ view, position }: Hit): string => `${view.sheet}\u0000${position.row}`;

function unite(...groups: ReadonlyArray<readonly Hit[]>): Hit[] {
  return [...new Map(groups.flat().map((hit) => [keyOfHit(hit), hit])).values()];
}

const minus = (left: readonly Hit[], right: readonly Hit[]): Hit[] => {
  const taken = new Set(right.map(keyOfHit));
  return left.filter((hit) => !taken.has(keyOfHit(hit)));
};

const choice = (label: string, match: string, hits: readonly Hit[]): RowChoice => ({
  sheet: [...new Set(hits.map(({ view }) => view.sheet))].join(', '),
  label,
  match,
  count: hits.length,
  names: hits.slice(0, MAX_NAMES).map(({ position }) => short(position.name)),
});

/** Итог одного условия: строки или вопрос. */
type Selected =
  | { hits: Hit[]; options: RowChoice[]; note?: string | undefined; headers?: Hit[] }
  | { ask: RowChoice[]; problem: string; absent?: readonly string[] }
  | { refuse: string };

const hitsOf = (views: readonly SheetView[], pick: (view: SheetView) => Position[]): Hit[] =>
  views.flatMap((view) => pick(view).map((position) => ({ view, position })));

/** Две группы совпадений (по названию и по другому месту) и ответ сотрудника `match`. */
function twoWays(
  request: DeleteRequest,
  named: Hit[],
  other: { hits: Hit[]; label: string; match: string; aliases: RegExp; letters: string[] },
  ambiguous: boolean,
): Selected {
  const all = unite(named, other.hits);
  const options = [
    ...(named.length === 0 ? [] : [choice('по названию', 'название', named)]),
    ...(other.hits.length === 0 ? [] : [choice(other.label, other.match, other.hits)]),
    ...(all.length === 0 ? [] : [choice('все подходящие', 'all', all)]),
  ];
  const match = normalize(request.match ?? '');
  // Ответ на расхождение: сотрудник (и модель) должны видеть, что именно ушло
  const took = (hits: Hit[], groups: ReadonlyArray<[string, Hit[]]>): Selected => ({
    hits,
    options,
    note: ambiguous
      ? `под условие подходили разные наборы, ${request.keep === true ? 'оставлены' : 'удалены'}: ` +
        groups.map(([label, group]) => `${label} - ${group.length}`).join(', ')
      : undefined,
  });
  const byName: [string, Hit[]] = ['по названию', named];
  const byOther: [string, Hit[]] = [other.label, other.hits];
  if (match === 'all') return took(all, [byName, byOther]);
  if (BY_NAME.test(match)) return took(named, [byName]);
  if (match !== '') {
    const asked = match === normalize(other.match) || other.aliases.test(match) ||
      other.letters.includes(match);
    if (asked) return took(other.hits, [byOther]);
    return { ask: options, problem: `непонятно, что значит match «${request.match}»` };
  }
  return ambiguous
    ? { ask: options, problem: 'под условие подходят разные наборы строк' }
    : { hits: all, options };
}

function byWeight(request: DeleteRequest, views: readonly SheetView[]): Selected {
  const [wanted] = weightsOf(request.weight ?? '');
  if (wanted === undefined) {
    return { refuse: `не понял вес «${request.weight}»: нужно число и единица, например «1 кг»` };
  }
  const has = (weights: readonly string[]): boolean => weights.includes(wanted);
  const named = hitsOf(views, (view) =>
    view.positions.filter(({ name }) => has(weightsOf(name))));
  const column = hitsOf(views, (view) =>
    view.positions.filter(({ row }) => has(cellWeights(view, row))));
  // Вес в другом месте строки указан и он другой: два прочтения просьбы дают разный ответ
  const nameConflict = minus(named, column)
    .some(({ view, position }) => cellWeights(view, position.row).length > 0);
  const columnConflict = minus(column, named)
    .some(({ position }) => weightsOf(position.name).length > 0);
  const titled = views.find((view) => view.weightCol !== undefined);
  const col = titled?.weightCol;
  const title = titled === undefined || col === undefined
    ? 'вес' : titleOf(titled.grid, col).trim() || columnLetters(col);
  const bare = hitsOf(views, (view) =>
    view.positions.filter(({ row }) => bareWeight(view, row, wanted) !== undefined));
  const [first] = bare;
  if (first !== undefined) {
    // Единицы нет: килограммы это или граммы, решает сотрудник
    const both = unite(column, bare);
    return twoWays(
      request,
      named,
      {
        hits: both,
        label: `в столбце «${title}» стоит ` +
          `${bareWeight(first.view, first.position.row, wanted)} без единицы`,
        match: 'без единицы',
        aliases: NO_UNIT,
        letters: col === undefined ? [] : [columnLetters(col).toLowerCase()],
      },
      minus(both, named).length > 0,
    );
  }
  return twoWays(
    request,
    named,
    {
      hits: column,
      label: `по столбцу «${title}»`,
      match: title,
      aliases: BY_WEIGHT,
      letters: col === undefined ? [] : [columnLetters(col).toLowerCase()],
    },
    (nameConflict && column.length > 0) || (columnConflict && named.length > 0),
  );
}

/** Подписи разделов позиции; неясная строка над ней разделом при прямом совпадении не считается. */
function sectionsOfRow(view: SheetView, item: Position, plain: boolean): string[] {
  const vague = plain && view.sectionRows.some((row) => row.vague && row.row === item.header);
  return vague ? item.sections.slice(0, -1) : item.sections;
}

function byText(
  request: DeleteRequest,
  views: readonly SheetView[],
  plain = false,
): Selected {
  const wanted = request.text ?? '';
  const inName = (_view: SheetView, { name }: Position): Likeness => likenessOf(name, wanted);
  const inSection = (view: SheetView, item: Position): Likeness => {
    const found = sectionsOfRow(view, item, plain).map((label) => likenessOf(label, wanted));
    if (found.includes('exact')) return 'exact';
    return found.includes('derived') ? 'derived' : 'none';
  };
  const hitting = (of: typeof inName, ...kinds: Likeness[]): Hit[] =>
    hitsOf(views, (view) => view.positions.filter((item) => kinds.includes(of(view, item))));
  const exact = unite(hitting(inName, 'exact'), hitting(inSection, 'exact'));
  const every = unite(exact, hitting(inName, 'derived'), hitting(inSection, 'derived'));
  const extra = every.length - exact.length;
  const match = normalize(request.match ?? '');
  // Без предлога под запрос подходят строки, где его нет: называются они, а не слова просьбы
  const found = every.slice(0, MAX_LEFT_NAMES)
    .map(({ position }) => `«${short(position.name)}»`).join(', ');
  const skipped = every.some(({ view, position }) => skippedWords(
    [position.name, ...sectionsOfRow(view, position, plain)].join(' '), wanted));
  const options = [
    ...(exact.length === 0
      ? []
      : [choice(skipped ? `найдены: ${found}` : `со словом «${wanted}»`, 'точно', exact)]),
    ...(every.length === 0
      ? []
      : [choice(
          skipped ? `все найденные: ${found}` : 'вместе с производными словами', 'all', every)]),
  ];
  const took = (hits: Hit[]): Selected => ({
    hits,
    options,
    note: extra > 0
      ? `под «${wanted}» подходят и производные слова: точных ${exact.length}, ` +
        `производных ${extra}, взято ${hits.length}`
      : undefined,
  });
  // Строка подошла лишь без предлога запроса: удалять ли, решает сотрудник
  const loose = skipped;
  if (match === 'точно') return took(exact);
  if ((extra > 0 || loose) && match === 'all') return took(every);
  if (loose && match === '') {
    return { ask: options, problem: `«${wanted}» подходит только без предлога` };
  }
  if (extra > 0 && match === '') {
    return { ask: options, problem: `«${wanted}» встречается и в других словах` };
  }
  const named = hitting(inName, 'exact');
  const section = hitting(inSection, 'exact');
  // Сюда доходят подписи длиннее условия: раздел, названный лишь частью, сразу не удаляется
  const partial = minus(section, named).length > 0;
  return twoWays(
    request,
    named,
    { hits: section, label: 'по разделу', match: 'раздел', aliases: BY_SECTION, letters: [] },
    partial,
  );
}

function byItems(request: DeleteRequest, views: readonly SheetView[]): Selected {
  const found: Hit[] = [];
  const ask: RowChoice[] = [];
  const absent: string[] = [];
  let similar = false;
  for (const item of request.items ?? []) {
    // Точное название на любом листе главнее производного слова на другом
    const all = views.map((view) => ({ view, ...findItem(view, item) }));
    const derived = all.every((one) => one.derived || one.positions.length === 0);
    const hits = all.filter((one) => derived || !one.derived)
      .flatMap(({ view, positions }) => positions.map((position) => ({ view, position })));
    const sure = hits.length === 1 && !derived && !hits.some(({ position }) =>
      normalize(position.name) !== normalize(item) && skippedWords(position.name, item));
    if (sure || (hits.length > 0 && request.match === 'all')) {
      found.push(...hits);
      continue;
    }
    if (hits.length === 0) {
      absent.push(item);
      continue;
    }
    similar ||= derived;
    const column = derived ? all.find((one) => one.column !== undefined)?.column : undefined;
    const label = column === undefined ? item : `«${item}» есть только в столбце «${column}»`;
    ask.push(choice(label, 'all', hits));
  }
  if (ask.length === 0 && absent.length === 0) return { hits: unite(found), options: [] };
  const problem = ask.length === 0 ? '' : similar
    ? 'есть только похожие слова или несколько строк' : 'названию отвечает больше одной строки';
  return { ask, problem, absent };
}

/** Отсутствующих названий в одном отказе: остальные - числом. */
const MAX_ABSENT_NAMES = 10;

/** Выдуманные моделью названия не должны дойти до сотрудника как позиции файла. */
function absentProblem(names: readonly string[]): string {
  const listed = names.slice(0, MAX_ABSENT_NAMES).map((name) => `«${short(name)}»`).join(', ');
  const more = names.length - MAX_ABSENT_NAMES;
  return `таких названий в файле нет: ${listed}${more > 0 ? ` и ещё ${more}` : ''}; ` +
    'не показывай их сотруднику как позиции файла';
}

/** Номера Excel и номера из столбца «№»: если указывают на разное, выбирает сотрудник. */
function byRows(
  request: DeleteRequest,
  views: readonly SheetView[],
  removedBefore: ReadonlySet<number>,
): Selected {
  const [view, ...others] = views;
  if (view === undefined) return { hits: [], options: [] };
  if (others.length > 0) {
    return {
      ask: views.map((item) => ({
        sheet: item.sheet, label: `лист «${item.sheet}»`, match: '', count: 0, names: [],
      })),
      problem: 'листов с позициями несколько: нужно название листа (sheet)',
    };
  }
  const rows = new Set(request.rows ?? []);
  // Строку с одним текстом по номеру удалить можно: сотрудник назвал именно её
  const lone = view.sectionRows.filter((item) => item.vague && rows.has(item.row))
    .map((item) => headerHit(view, item));
  const excel = unite(hitsOf(views, () => view.positions.filter(({ row }) => rows.has(row))), lone);
  const { numberCol } = view;
  const list = numberCol === undefined ? [] : hitsOf(views, () => view.positions.filter(
    ({ row }) => rows.has(Number(valueAt(view.grid, row, numberCol) || Number.NaN))));
  const answer = normalize(request.match ?? '');
  // После прошлого удаления под теми же номерами уже другие строки: повтор - только явный
  const again = /^again( list)?$/u.exec(answer);
  if (again === null && [...rows].some((row) => removedBefore.has(row))) {
    const under = (hits: readonly Hit[]): string =>
      hits.map(({ position }) => `«${short(position.name)}»`).join(', ') || 'нет позиций';
    const differs = list.length > 0 && under(list) !== under(excel);
    return {
      ask: [
        choice('эти номера уже удалены, сейчас под ними', 'again', excel),
        ...(differs ? [choice('по столбцу «№» сейчас', 'again list', list)] : []),
      ],
      problem: `эти номера уже удалены, сейчас под ними: ${under(excel)}` +
        (differs ? `; по столбцу «№»: ${under(list)}` : ''),
    };
  }
  const match = again === null ? answer : again[1] === undefined ? 'excel' : 'list';
  const options = [
    choice('строки Excel', 'excel', excel),
    ...(list.length === 0 ? [] : [choice('номера из столбца «№»', 'list', list)]),
  ];
  if (match === 'list') {
    const found = new Set(numberCol === undefined ? [] : list.map(
      ({ position }) => Number(valueAt(view.grid, position.row, numberCol))));
    const missing = [...rows].filter((row) => !found.has(row));
    return missing.length === 0
      ? { hits: list, options }
      : { ask: options, problem: `номеров ${missing.join(', ')} в столбце «№» нет` };
  }
  const differs = list.length > 0 &&
    (minus(list, excel).length > 0 || minus(excel, list).length > 0);
  if (differs && match !== 'excel') {
    return { ask: options, problem: 'номера строк Excel и номера «№» - это разные строки' };
  }
  const header = [...rows].filter((row) => row >= 1 && row <= view.grid.headerEnd);
  if (header.length > 0) return { refuse: `строки ${header.join(', ')} - это шапка таблицы` };
  const totals = [...rows].filter((row) => view.totals.has(row));
  if (totals.length > 0) return { refuse: `строки ${totals.join(', ')} - это итоги` };
  const unknown = [...rows].filter((row) => !excel.some((hit) => hit.position.row === row));
  if (unknown.length > 0) {
    return { ask: options, problem: `в строках ${unknown.join(', ')} позиций нет` };
  }
  return { hits: excel, options };
}

/** Листы с позициями, о которых идёт речь. */
function scopeOf(views: readonly SheetView[], sheet: string | undefined): SheetView[] | string {
  if (sheet === undefined) return [...views];
  const found = views.filter((view) => normalize(view.sheet) === normalize(sheet));
  return found.length > 0 ? found : `на листе «${sheet}» позиций нет`;
}

/** Строка-заголовок в виде позиции: чтобы назвать и удалить её. */
const headerHit = (view: SheetView, { row, text: name }: { row: number; text: string }): Hit =>
  ({ view, position: { row, name, sections: [] } });

/** Строки-заголовки, отвечающие условию: неясные (`vague`) или явные разделы. */
function headersHit(request: DeleteRequest, views: readonly SheetView[], vague: boolean): Hit[] {
  const [weight] = weightsOf(request.weight ?? '');
  const like = (label: string): boolean => {
    if (weight !== undefined) return weightsOf(label).includes(weight);
    const asked = request.text !== undefined ? [request.text] : (request.items ?? []);
    return asked.some((item) => {
      if (normalize(label) === normalize(item)) return true;
      // Есть позиция ровно с таким названием: похожий заголовок ей не соперник
      const whole = views.some((view) =>
        view.positions.some(({ name }) => normalize(name) === normalize(item)));
      const found = likenessOf(label, item);
      return !whole &&
        (vague ? found !== 'none' : found === 'exact' && !skippedWords(label, item));
    });
  };
  return views.flatMap((view) => view.sectionRows
    .filter((item) => item.vague === vague && like(item.text))
    .map((item) => headerHit(view, item)));
}

const under = (hits: readonly Hit[]): Hit[] => hits.flatMap(({ view, position }) =>
  view.positions.filter(({ header }) => header === position.row)
    .map((item) => ({ view, position: item })));

/** Позиции, с которыми условие совпадает прямо: по названию или весу, без догадок. */
function directly(request: DeleteRequest, views: readonly SheetView[], item?: string): Hit[] {
  const [weight] = weightsOf(request.weight ?? '');
  const wanted = item ?? request.text ?? '';
  return hitsOf(views, (view) => view.positions.filter(({ name, row }) => {
    if (weight !== undefined) {
      return weightsOf(name).includes(weight) || cellWeights(view, row).includes(weight);
    }
    if (normalize(name) === normalize(wanted)) return true;
    return likenessOf(name, wanted) === 'exact' && !skippedWords(name, wanted);
  }));
}

/** Совпали только строки с одним текстом: удалить лишь их или разделы под ними. */
function byVague(
  request: DeleteRequest,
  views: readonly SheetView[],
  vague: Hit[],
  lonely: readonly string[],
): Selected {
  const inside = under(vague);
  // Остальные названия из того же списка - обычным порядком
  const others = (request.items ?? []).filter((item) => !lonely.includes(item));
  const rest = others.length > 0 ? byItems({ ...request, items: others }, views) : undefined;
  if (rest !== undefined && !('hits' in rest)) return rest;
  const extra = rest?.hits ?? [];
  const row = unite(vague, extra);
  const section = unite(inside, extra);
  const label = vague.map(({ position }) => `«${short(position.name)}»`).join(', ');
  const options: RowChoice[] = [
    choice(`только строка ${label}`, 'строка', row),
    {
      ...choice(`строка ${label} и ${inside.length} позиций под ней`, 'раздел', section),
      names: [...vague, ...section].slice(0, MAX_NAMES).map((hit) => short(hit.position.name)),
    },
  ];
  const match = normalize(request.match ?? '');
  if (match === 'строка') return { hits: row, options };
  if (match === 'раздел') return { hits: section, options, headers: vague };
  return { ask: options, problem: `${label} - это товар или название раздела` };
}

/** Раздел любого вида: строка-заголовок или подпись объединения по вертикали. */
interface Section {
  label: string;
  vague: boolean;
  title: Hit[];
  hits: Hit[];
}

function allSections(views: readonly SheetView[]): Section[] {
  return views.flatMap((view) => {
    const rows = view.sectionRows.map((row) => {
      const title = headerHit(view, row);
      return { label: row.text, vague: row.vague, title: [title], hits: under([title]) };
    });
    const columns = view.sectionCols.flatMap((col) => {
      const labels = new Set(view.positions.map(({ row }) => valueAt(view.grid, row, col)));
      labels.delete('');
      return [...labels].map((label) => ({
        label,
        vague: false,
        title: [],
        hits: hitsOf([view], () =>
          view.positions.filter(({ row }) => valueAt(view.grid, row, col) === label)),
      }));
    });
    return [...rows, ...columns];
  });
}

/** Подразделы заголовка без своих позиций: строки под ним до следующего такого же. */
function subsectionsOf({ view, position }: Hit): Array<{ title: Hit; hits: Hit[] }> {
  const after = view.sectionRows.filter(({ row }) => row > position.row)
    .map((row) => headerHit(view, row))
    .map((title) => ({ title, hits: under([title]) }));
  const next = after.findIndex(({ hits }) => hits.length === 0);
  return next < 0 ? after : after.slice(0, next);
}

/** Заголовок без своих позиций названием раздела не удаляется и не оставляется сразу. */
function byEmptyTitle(
  request: DeleteRequest,
  titles: readonly Hit[],
  label: string,
): Selected {
  const subs = titles.flatMap(subsectionsOf);
  const hits = unite(...subs.map((sub) => sub.hits));
  const names = subs.map((sub) => `«${short(sub.title.position.name)}»`).join(', ');
  const heads = unite(titles, subs.map((sub) => sub.title));
  const below: RowChoice = {
    ...choice(`подразделы под «${label}»: ${names}`, 'подразделы', hits),
    names: unite(request.keep === true ? [] : heads, hits).slice(0, MAX_NAMES)
      .map(({ position }) => short(position.name)),
  };
  const options = [
    ...(request.keep === true ? [] : [choice(`только строка «${label}»`, 'строка', titles)]),
    ...(hits.length > 0 ? [below] : []),
  ];
  const match = normalize(request.match ?? '');
  if (match === 'подразделы' && hits.length > 0) return { hits, options, headers: heads };
  if (match === 'строка' && request.keep !== true) return { hits: [...titles], options };
  if (options.length === 0) return { refuse: `под заголовком «${label}» нет позиций` };
  return {
    ask: options,
    problem: `под заголовком «${label}» своих позиций нет` +
      (names === '' ? '' : `, под ним подразделы ${names}: что именно нужно`),
  };
}

/** Слово «раздел» в просьбе и в подписи подписью не считается. */
const bare = (value: string): string => normalize(value).split(' ')
  // «Из раздела X»: предлог уходит вместе со словом «раздел»
  .filter((word, at, words) => !SECTION_WORDS.has(word) &&
    !(OPTIONAL_WORDS.has(word) && SECTION_WORDS.has(words[at + 1] ?? '')))
  .join(' ');

/** Условие и подпись раздела - одни и те же слова. */
function isNamed({ label, vague }: Section, asked: string): boolean {
  const [name, wanted] = [bare(label), bare(asked)];
  return name !== '' && wanted !== '' && likenessOf(name, wanted) === 'exact' &&
    likenessOf(wanted, name) === 'exact' && (vague || !skippedWords(name, wanted));
}

/**
 * Условие названо ровно как раздел: сразу удаляется только явный раздел без совпадений вне его,
 * иначе вопрос. `undefined` - разделом условие не названо.
 */
function bySection(request: DeleteRequest, views: readonly SheetView[]): Selected | undefined {
  if (request.weight !== undefined) return undefined;
  const asked = request.text !== undefined ? [request.text] : (request.items ?? []);
  const sections = allSections(views);
  const covered = asked.filter((item) => sections.some((section) => isNamed(section, item)));
  if (covered.length === 0) return undefined;
  const found = sections.filter((section) => covered.some((item) => isNamed(section, item)));
  const others = (request.items ?? []).filter((item) => !covered.includes(item));
  const rest = others.length > 0 ? byItems({ ...request, items: others }, views) : undefined;
  if (rest !== undefined && !('hits' in rest)) return rest;
  const extra = rest?.hits ?? [];
  const own = unite(...found.map(({ hits }) => hits));
  const rows = unite(...found.filter(({ vague }) => vague).map(({ title }) => title));
  const titles = unite(...found.map(({ title }) => title));
  const direct = unite(...covered.map((item) => directly(request, views, bare(item))));
  const label = titles.length > 0 ? short(titles[0]?.position.name ?? '') : (covered[0] ?? '');
  const bareTitle = found.some(({ hits }) => hits.length === 0);
  // Свои позиции есть только у совпадений по названию - их предлагает общий вопрос ниже
  if (own.length === 0 && direct.length === 0 && extra.length === 0) {
    return byEmptyTitle(request, titles, label);
  }
  // Позиция ровно с названием раздела внутри него: удалить её одну или весь раздел
  const twin = request.items !== undefined && own.length > 1 && direct.some(({ position }) =>
    covered.some((item) => normalize(position.name) === normalize(item)));
  const named: Array<[string, string, Hit[], Hit[]]> = [
    ...(rows.length > 0
      ? [[`только строка «${label}»`, 'строка', unite(rows, extra), []] as
        [string, string, Hit[], Hit[]]]
      : []),
    // Пустой раздел: у неясной строки это только «строка», у явного убирается сама подпись
    ...(own.length === 0 && rows.length > 0
      ? []
      : [[`раздел «${label}», позиций в нём ${own.length}`, 'раздел',
          unite(own.length > 0 ? own : titles, extra), own.length > 0 ? titles : []] as
          [string, string, Hit[], Hit[]]]),
    ...(direct.length > 0
      ? [
          ['только позиции с этим названием', 'название', unite(direct, extra), []],
          ['и раздел, и позиции с этим названием', 'all', unite(own, direct, extra), titles],
        ] as Array<[string, string, Hit[], Hit[]]>
      : []),
  ];
  const options = named.map(([text, match, hits, headers]): RowChoice => {
    const item = choice(text, match, hits);
    const listed = unite(headers, hits).map(({ position }) => short(position.name));
    return { ...item, names: listed.slice(0, MAX_NAMES) };
  });
  const match = normalize(request.match ?? '');
  const sure = rows.length === 0 && !twin && !bareTitle && minus(direct, own).length === 0;
  const picked = named.find(([, value]) => value === match) ??
    (sure ? named.find(([, value]) => value === 'раздел') : undefined);
  if (picked === undefined) {
    return { ask: options, problem: `«${label}» - это раздел, что именно удалить` };
  }
  const [, , hits, headers] = picked;
  return { hits, options, headers };
}

/** Сколько названий оставленных строк называется в ответе. */
const MAX_LEFT_NAMES = 3;

/** Строки с одним текстом при прямом совпадении не трогаются, но названы. */
function keptNote(vague: readonly Hit[]): string {
  const labels = vague.slice(0, MAX_LEFT_NAMES)
    .map(({ position }) => `«${short(position.name)}»`).join(', ');
  return `строк с одним названием оставлено: ${vague.length} (${labels}): без цены и других ` +
    'данных, это могут быть и разделы';
}

function byCondition(request: DeleteRequest, views: readonly SheetView[]): Selected {
  const section = bySection(request, views);
  if (section !== undefined) return section;
  const vague = headersHit(request, views, true);
  if (vague.length === 0) return byTitles(request, views, false);
  // Вопрос «товар или раздел» - лишь о том, что совпало только с такими строками
  const lonely = (request.items ?? []).filter((item) =>
    directly(request, views, item).length === 0 &&
    vague.some(({ position }) => likenessOf(position.name, item) !== 'none'));
  const only = request.items !== undefined
    ? lonely.length > 0 : directly(request, views).length === 0;
  if (only) {
    const asked = request.items === undefined ? vague : vague.filter(({ position }) =>
      lonely.some((item) => likenessOf(position.name, item) !== 'none'));
    return byVague(request, views, asked, lonely);
  }
  const selected = byTitles(request, views, true);
  if (!('hits' in selected)) return selected;
  const note = [selected.note, keptNote(vague)].filter((item) => item !== undefined).join('; ');
  return { ...selected, note };
}

/** Обычный отбор и явные разделы: раздел, удалённый целиком, уходит вместе со своей строкой. */
function byTitles(
  request: DeleteRequest,
  views: readonly SheetView[],
  plain: boolean,
): Selected {
  const titles = headersHit(request, views, false);
  const named = (item: string): boolean =>
    titles.some(({ position }) => normalize(position.name) === normalize(item));
  const items = request.items?.filter((item) => !named(item));
  const selected: Selected = request.items !== undefined
    ? byItems({ ...request, items }, views)
    : request.weight !== undefined ? byWeight(request, views) : byText(request, views, plain);
  if (!('hits' in selected) || titles.length === 0 || request.keep === true) return selected;
  const asked = titles.filter(({ position }) =>
    request.items?.some((item) => normalize(item) === normalize(position.name)) === true);
  const hits = unite(selected.hits, under(asked));
  const taken = new Set(hits.map(keyOfHit));
  const headers = titles.filter((title) => {
    const own = under([title]);
    return own.length > 0 && own.every((hit) => taken.has(keyOfHit(hit)));
  });
  return { ...selected, hits, headers };
}

function selectRows(
  request: DeleteRequest,
  views: readonly SheetView[],
  removedBefore: ReadonlySet<number>,
): Selected {
  const scope = scopeOf(views, request.sheet);
  if (typeof scope === 'string') return { refuse: scope };
  const selected = request.rows !== undefined
    ? byRows(request, scope, removedBefore)
    : byCondition(request, scope);
  if (!('hits' in selected)) return selected;
  const { expected } = request;
  if (expected !== undefined && selected.hits.length > 0 && selected.hits.length !== expected) {
    return {
      ask: selected.options.length > 0
        ? selected.options
        : [choice('подходящие строки', 'all', selected.hits)],
      problem: `найдено ${selected.hits.length} строк, а названо ${expected}`,
    };
  }
  return selected;
}

/** Две таблицы рядом: одна подпись названия или цены дважды, и заняты обе. */
function sideBySide(view: SheetView, removed: readonly number[]): boolean {
  const seen = new Map<string, number>();
  for (const col of columnsOfGrid(view.grid)) {
    const title = normalize(titleOf(view.grid, col));
    if (title === '' || !(NAME_TITLE.test(title) || PRICE_TITLE.test(title))) continue;
    const other = seen.get(title);
    if (other === undefined) {
      seen.set(title, col);
      continue;
    }
    const busy = (row: number, at: number): boolean =>
      (view.grid.byRow.get(row)?.get(at)?.value ?? null) !== null;
    if (removed.some((row) => busy(row, col) && busy(row, other))) return true;
  }
  return false;
}

/** Лист с двумя таблицами рядом. */
const twinSheet = (views: readonly SheetView[]): string | undefined =>
  views.find((view) => sideBySide(view, view.positions.map(({ row }) => row)))?.sheet;

const twinProblem = (sheet: string): string =>
  `на листе «${sheet}» две таблицы рядом: удаление строки задело бы обе`;

/** Ссылки формулы на строки - относительно строки самой формулы. */
const relative = (formula: string, row: number): string =>
  formula.replace(
    /(\$?[A-Z]{1,3})(\$?)(\d+)(?![\d(])/g,
    (all: string, column: string, fixed: string, at: string) =>
      fixed === '$' ? all : `${column}[${Number(at) - row}]`,
  );

/** Столбец по словам сотрудника: буква, подпись или «название»/«вес». */
function columnOf(view: SheetView, wanted: string): number | undefined {
  const { cols } = findColumns(view.grid, wanted);
  const [only] = cols;
  if (only !== undefined && cols.length === 1) return only;
  const name = normalize(wanted);
  const titled = columnsOfGrid(view.grid)
    .filter((col) => normalize(titleOf(view.grid, col)) === name);
  if (titled.length === 1) return titled[0];
  if (cols.length > 0) return undefined;
  if (NAME_TITLE.test(wanted)) return view.nameCol;
  return WEIGHT_TITLE.test(wanted) ? view.weightCol : undefined;
}

/** Число, пришедшее строкой, пишется числом, если в столбце числа. */
function typed(view: SheetView, col: number, value: string | number): string | number {
  if (typeof value === 'number') return value;
  const plain = value.replace(/[ \u00a0]/g, '').replace(',', '.');
  const digits = plain.replace(/\D/g, '');
  if (!/^-?\d+(\.\d+)?$/.test(plain) || /^-?0\d/.test(plain)) return value;
  if (digits.length > MAX_EXACT_DIGITS) return value;
  const values = view.positions
    .map(({ row }) => view.grid.byRow.get(row)?.get(col)?.value)
    .filter((item) => item !== null && item !== undefined);
  const numbers = values.filter((item) => typeof item === 'number').length;
  return numbers * 2 > values.length ? Number(plain) : value;
}

type Anchor =
  | { after: number; pattern: number; apart?: boolean }
  | { ask: RowChoice[]; problem: string };

/** Ответ на вопрос о разделе: добавить после последней позиции. */
const TABLE_END = 'в конец таблицы';

/** Разделы листа с их строками; заголовок без позиций - пустой раздел. */
function sectionsOf(view: SheetView): Map<string, { after: number; hits: Hit[] }> {
  const out = new Map<string, { after: number; hits: Hit[] }>();
  for (const position of view.positions) {
    const label = position.sections.join(' / ');
    if (label === '') continue;
    const hits = [...(out.get(label)?.hits ?? []), { view, position }];
    out.set(label, { after: position.row, hits });
  }
  for (const { row, text: label } of view.sectionRows) {
    if (!view.positions.some(({ header }) => header === row)) {
      out.set(label, { after: row, hits: [] });
    }
  }
  return out;
}

/** Конец таблицы: после последней позиции с данными, до итога и сноски. */
function tableEnd(view: SheetView): Anchor {
  const first = view.positions[0]?.row ?? 0;
  const total = [...view.totals].find((row) => row > first) ?? Number.POSITIVE_INFINITY;
  const last = view.positions.filter(({ row }) => row < total).at(-1) ?? view.positions.at(-1);
  const row = last?.row ?? view.grid.headerEnd;
  return { after: row, pattern: row };
}

function anchorOf(view: SheetView, request: AddRequest): Anchor {
  const sections = sectionsOf(view);
  const askSection = (entries: Array<[string, { hits: Hit[] }]>, problem: string): Anchor => ({
    ask: [
      ...entries.map(([label, { hits }]) => ({ ...choice(label, label, hits), sheet: view.sheet })),
      { sheet: view.sheet, label: TABLE_END, match: TABLE_END, count: 0, names: [] },
    ],
    problem: `${problem}; выбранное передай в section`,
  });
  const beside = request.after ?? request.before;
  if (beside !== undefined) {
    const { positions: found, derived } = typeof beside === 'number'
      ? { positions: view.positions.filter(({ row }) => row === beside), derived: false }
      : findItem(view, beside);
    const [only] = found;
    if (only === undefined || found.length > 1 || derived) {
      return {
        ask: [choice(String(beside), '', found.map((position) => ({ view, position })))],
        problem: only === undefined
          ? `позиции «${beside}» нет: после какой строки добавить`
          : derived
            ? `точной позиции «${beside}» нет, есть похожие`
            : `«${beside}» - это несколько строк: нужна одна`,
      };
    }
    return request.after !== undefined
      ? { after: only.row, pattern: only.row }
      : { after: only.row - 1, pattern: only.row };
  }
  const filled = [...sections].filter(([, { hits }]) => hits.length > 0);
  const wanted = request.section;
  if (wanted === undefined) {
    return filled.length > 0
      ? askSection(filled, 'в прайсе разделы: в какой добавить')
      : tableEnd(view);
  }
  if (normalize(wanted) === TABLE_END) return tableEnd(view);
  // Строка раздела, под которой сразу идут разделы со своими подписями: своих позиций у неё нет
  const title = view.sectionRows.filter((item) => normalize(item.text) === normalize(wanted));
  const [heading] = title;
  if (heading !== undefined && title.length === 1) {
    const below = view.positions.filter(({ header }) => header === heading.row);
    const [first] = below;
    if (first !== undefined && below.every((item) => item.sections.length > 1)) {
      // Образец - строка выше: с образцом из раздела ниже движок втянул бы новую в него
      const above = view.positions.filter(({ row }) => row < heading.row).at(-1);
      return { after: heading.row, pattern: above?.row ?? heading.row, apart: true };
    }
  }
  const all = [...sections];
  const exact = all.filter(([label]) => normalize(label) === normalize(wanted));
  const near = preferExact(all, ([label]) => likenessOf(label, wanted));
  const found = exact.length > 0 ? exact : near.items;
  const [only] = found;
  if (only === undefined || found.length > 1 || (exact.length === 0 && near.derived)) {
    return askSection(found.length > 0 ? found : filled, `в какой раздел добавить («${wanted}»)`);
  }
  const { after, hits } = only[1];
  // Пустой раздел: оформление берётся у соседней позиции
  const neighbour = view.positions.filter(({ row }) => row < after).at(-1) ?? view.positions[0];
  return { after, pattern: hits.at(-1)?.position.row ?? neighbour?.row ?? after };
}

type Insert = RowEdits['insert'][number];

interface Added {
  insert: Insert;
  name: string;
  empty: ColumnRef[];
}

/** Новая строка: значения, копируемые формулы и столбцы, оставшиеся пустыми. */
function buildInsert(
  book: PriceWorkbook,
  view: SheetView,
  request: AddRequest,
  anchor: { after: number; pattern: number; apart?: boolean },
): Added | { unknown: string } {
  const values = new Map<number, string | number>();
  for (const { column, value } of request.values) {
    const col = columnOf(view, column);
    if (col === undefined) return { unknown: column };
    values.set(col, typed(view, col, value));
  }
  const formulas = new Set<number>();
  const empty: ColumnRef[] = [];
  const rows = view.positions.map(({ row }) => row);
  for (const col of columnsOfGrid(view.grid)) {
    if (values.has(col) || view.sectionCols.includes(col)) continue;
    const own = view.grid.byRow.get(anchor.pattern)?.get(col)?.formula === true
      ? book.formulaOf(view.sheet, anchor.pattern, col) : undefined;
    if (own !== undefined) {
      const wanted = relative(own, anchor.pattern);
      const same = rows.filter((row) => {
        const formula = view.grid.byRow.get(row)?.get(col)?.formula === true
          ? book.formulaOf(view.sheet, row, col) : undefined;
        return formula !== undefined && relative(formula, row) === wanted;
      });
      if (same.length >= rows.length * FORMULA_SHARE) {
        formulas.add(col);
        continue;
      }
    }
    const filled = rows.filter((row) => valueAt(view.grid, row, col) !== '').length;
    if (filled >= rows.length * USUAL_SHARE && col !== view.numberCol) {
      const letter = columnLetters(col);
      empty.push({ sheet: view.sheet, letter, title: titleOf(view.grid, col) || letter });
    }
  }
  const name = text(values.get(view.nameCol)) ||
    text([...values.values()].find((item) => typeof item === 'string'));
  // Раздел задан ячейкой столбца: новая строка объединяется с образцом и остаётся в разделе
  const { after, pattern, apart } = anchor;
  const joinColumns = new Set(apart === true
    ? [] : view.sectionCols.filter((col) => valueAt(view.grid, pattern, col) !== ''));
  return {
    insert: { after, pattern, values, formulas, joinColumns }, name: short(name), empty,
  };
}

/** Что сотрудник должен знать об удалении: пустые разделы и разрывы нумерации. */
function removalNotes(view: SheetView, removed: ReadonlySet<number>): string[] {
  const notes: string[] = [];
  view.sectionRows.forEach(({ row, text: label }, index) => {
    const next = view.sectionRows[index + 1]?.row ?? Number.POSITIVE_INFINITY;
    const own = view.positions.filter((item) => item.row > row && item.row < next);
    if (!removed.has(row) && own.length > 0 && own.every((item) => removed.has(item.row))) {
      notes.push(`заголовок раздела «${short(label)}» остался без позиций`);
    }
  });
  const kept = view.positions.filter(({ row }) => !removed.has(row));
  const last = kept.at(-1)?.row ?? 0;
  if (view.numberCol !== undefined && [...removed].some((row) => row < last)) {
    notes.push('в столбце «№» остались разрывы: номера не переписаны');
  }
  return notes;
}

/** Строки, отобранные условием без правки книги: тот же отбор, что у удаления. */
export type RowPick =
  | { status: 'ok'; rows: Array<{ sheet: string; row: number; name: string }> }
  | { status: 'need_choice'; choices: RowChoice[]; problem: string }
  | { status: 'no_rows' | 'refused'; problem: string };

export function pickRows(
  book: PriceWorkbook, request: DeleteRequest, removedBefore: ReadonlySet<number> = new Set(),
): RowPick {
  const views = book.sheets.map((sheet) => viewOf(book, sheet))
    .filter((view) => view.positions.length > 0);
  if (views.length === 0) return { status: 'refused', problem: 'в файле не найдено позиций' };
  const selected = selectRows(request, views, removedBefore);
  if ('refuse' in selected) return { status: 'refused', problem: selected.refuse };
  if ('ask' in selected) {
    const gone = selected.absent ?? [];
    return gone.length > 0 || selected.ask.length === 0
      ? { status: 'no_rows', problem: absentProblem(gone) }
      : { status: 'need_choice', choices: selected.ask, problem: selected.problem };
  }
  if (selected.hits.length === 0) {
    const what = request.weight ?? request.text ?? (request.items ?? request.rows ?? []).join(', ');
    return { status: 'no_rows', problem: `таких строк нет: «${what}»` };
  }
  return {
    status: 'ok',
    rows: selected.hits.map(({ view, position: { row, name } }) =>
      ({ sheet: view.sheet, row, name })),
  };
}

/** Спланировать удаление и добавление: всё по номерам строк ДО правки. */
export function planRows(
  book: PriceWorkbook,
  deletes: readonly DeleteRequest[],
  adds: readonly AddRequest[],
  removedBefore: ReadonlySet<number> = new Set(),
): RowPlan {
  const views = book.sheets.map((sheet) => viewOf(book, sheet))
    .filter((view) => view.positions.length > 0);
  if (views.length === 0) return { status: 'refused', problem: 'в файле не найдено позиций' };

  const removeHits: Hit[] = [];
  const keepHits: Hit[] = [];
  const headers: Hit[] = [];
  const asked: RowChoice[] = [];
  const problems: string[] = [];
  const notes: string[] = [];
  const missing: string[] = [];
  const absent: string[] = [];
  for (const request of deletes) {
    const selected = selectRows(request, views, removedBefore);
    if ('refuse' in selected) return { status: 'refused', problem: selected.refuse };
    if ('ask' in selected) {
      const gone = selected.absent ?? [];
      absent.push(...gone);
      // «Оставь только»: неузнанное название могли просить оставить, вариантов тогда нет
      if (selected.ask.length === 0 || (request.keep === true && gone.length > 0)) continue;
      asked.push(...selected.ask);
      problems.push(selected.problem);
      continue;
    }
    headers.push(...(request.keep === true ? [] : selected.headers ?? []));
    if (selected.hits.length === 0) {
      const what = request.weight ?? request.text ?? (request.items ?? request.rows ?? []).join(', ');
      // Вопрос по другому условию того же вызова главнее: ответ «нет строк» его бы скрыл
      missing.push(`«${what}»`);
      continue;
    }
    if (selected.note !== undefined) notes.push(selected.note);
    (request.keep === true ? keepHits : removeHits).push(...selected.hits);
  }
  const lacking = [
    ...(missing.length > 0 ? [`таких строк нет: ${missing.join(', ')}`] : []),
    ...(absent.length > 0 ? [absentProblem(absent)] : []),
  ].join('; ');
  if (lacking !== '') {
    // Во второй таблице рядом название «не находится»: честнее отказать по таблицам
    const twin = absent.length > 0 && twinSheet(views);
    if (twin) return { status: 'refused', problem: twinProblem(twin) };
    if (asked.length === 0) {
      return { status: 'no_rows', problem: lacking, absent: absent.length > 0 };
    }
    problems.push(lacking);
  }
  // «Оставь только»: лишними считаются строки только тех листов, где что-то нашлось
  const kept = views.filter((view) => keepHits.some((hit) => hit.view === view));
  const dropped = minus(hitsOf(kept, (view) => view.positions), keepHits);
  const removed = unite(removeHits, dropped);
  const titles = minus(unite(headers), removed);
  if (titles.length > 0) {
    const labels = titles.map(({ position }) => `«${short(position.name)}»`).join(', ');
    notes.push(`убраны и строки разделов: ${labels}`);
  }

  const inserts = new Map<SheetView, Added[]>();
  for (const request of adds) {
    let scope = scopeOf(views, request.sheet);
    if (typeof scope === 'string') return { status: 'refused', problem: scope };
    const beside = request.after ?? request.before;
    if (scope.length > 1 && typeof beside === 'string') {
      // Названная позиция есть на одном листе: он и имеется в виду
      const holders = scope.filter((item) => {
        const found = findItem(item, beside);
        return !found.derived && found.positions.length > 0;
      });
      if (holders.length === 1) scope = holders;
    }
    const [view] = scope;
    if (view === undefined || scope.length > 1) {
      asked.push(...scope.map((item) => ({
        sheet: item.sheet, label: `лист «${item.sheet}»`, match: '', count: 0, names: [],
      })));
      problems.push('на какой лист добавить позицию (sheet)');
      continue;
    }
    const anchor = anchorOf(view, request);
    if ('ask' in anchor) {
      asked.push(...anchor.ask);
      problems.push(anchor.problem);
      continue;
    }
    const built = buildInsert(book, view, request, anchor);
    if ('unknown' in built) {
      return {
        status: 'need_column',
        problem: `столбца «${built.unknown}» нет в шапке`,
        columns: columnsOfGrid(view.grid)
          .map((col) => ({
            sheet: view.sheet, letter: columnLetters(col), title: titleOf(view.grid, col),
          }))
          .filter(({ title }) => title !== ''),
      };
    }
    const label = (item: Position | undefined): string => item?.sections.join(' / ') ?? '';
    const home = label(view.positions.find(({ row }) => row === anchor.pattern));
    const repeated = built.name !== '' && !('apart' in anchor) && view.positions.some(
      (item) => label(item) === home && normalize(item.name) === normalize(built.name));
    if (repeated) notes.push(`позиция «${built.name}» в разделе уже была, теперь их две`);
    inserts.set(view, [...(inserts.get(view) ?? []), built]);
  }
  if (asked.length > 0) {
    // В двух таблицах рядом позиция «не находится» из-за второй таблицы: честнее отказать сразу
    const twin = deletes.length > 0 && twinSheet(views);
    if (twin) return { status: 'refused', problem: twinProblem(twin) };
    const unique = [...new Map(asked.map((item) => [stableHash(item), item])).values()];
    return { status: 'need_choice', choices: unique, problem: problems.join('; '), absent };
  }

  const sheets: SheetPlan[] = [];
  let left = 0;
  for (const view of views) {
    const remove = new Set(
      [...removed, ...titles].filter((hit) => hit.view === view)
        .map(({ position }) => position.row),
    );
    const gone = view.positions.filter(({ row }) => remove.has(row)).length;
    const insert = (inserts.get(view) ?? []).map((item) => item.insert);
    left += view.positions.length - gone + insert.length;
    if (remove.size === 0 && insert.length === 0) continue;
    // Строка заголовка позицией не считается: файл без позиций не уходит никогда
    if (gone === view.positions.length) {
      return {
        status: 'refused',
        problem: `так на листе «${view.sheet}» не останется ни одной позиции`,
      };
    }
    if (sideBySide(view, [...remove])) {
      return {
        status: 'refused',
        problem: twinProblem(view.sheet),
      };
    }
    notes.push(...removalNotes(view, remove));
    sheets.push({ sheet: view.sheet, edits: { remove, insert } });
  }
  // Просьба о строках была, а менять нечего: файл без изменений не отправляется
  if ((deletes.length > 0 || adds.length > 0) && sheets.length === 0) {
    return { status: 'no_rows', problem: 'по этой просьбе нет ни одной строки для правки' };
  }
  const added = views.flatMap((view) => inserts.get(view) ?? []);
  return {
    status: 'ok',
    sheets,
    removed: removed.map(({ view, position }) => ({
      sheet: view.sheet, row: position.row, name: short(position.name),
    })).sort((a, b) => a.row - b.row),
    added: views.flatMap((view) =>
      (inserts.get(view) ?? []).map(({ name }) => ({ sheet: view.sheet, name }))),
    left,
    emptyColumns: [...new Map(
      added.flatMap(({ empty }) => empty).map((item) => [stableHash(item), item]),
    ).values()],
    notes,
  };
}
