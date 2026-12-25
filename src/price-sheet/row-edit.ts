import { DomainError } from '@business-ai/core';
import { columnName, escapeXml } from '../adapters/xlsx-core';
import { gridOf, moveDrawing, type Section } from './row-drawing';
import { cellKey, recalculate, type EvalCell } from './row-eval';
import { copying, dropDead, mapReferences, moving, type Place } from './row-formula';
import { RowMap, type RowEditResult, type RowEdits } from './row-map';
import {
  comments, definedNames, lostNames, lossy, mapArea, notes, otherSheetParts, ownSheetParts, rowsOf,
  verifyRows,
  type LostNames,
} from './row-sheet';
import {
  CELL, ROW, SHEET_DATA, attribute, columnNumber, decodeXml, relsOf,
} from './row-xml';

/**
 * Удаление и вставка строк листа прямо в пакете xlsx: всё привязанное к номерам строк переезжает
 * вместе со своими строками. Чего код не умеет без потерь, то отклоняется с причиной.
 */

/** Доступ к частям открытой книги. */
export interface BookParts {
  readonly sheetParts: ReadonlyMap<string, string>;
  names: () => string[];
  text: (part: string) => string;
  setText: (part: string, text: string) => void;
  remove: (part: string) => void;
  relations: (part: string) => Map<string, { part: string; type: string }>;
}

const WORKBOOK = 'xl/workbook.xml';
const CONTENT_TYPES = '[Content_Types].xml';
const FORMULA = /<f\b([^>]*?)(?:\/>|>([\s\S]*?)<\/f>)/;
const MERGE = /<mergeCell\b[^>]*?(?:\/>|>\s*<\/mergeCell>)/g;
/** Элементы листа, которые по схеме стоят до `mergeCells`. */
const BEFORE_MERGE = [
  'sheetCalcPr', 'sheetProtection', 'protectedRanges', 'scenarios', 'autoFilter', 'sortState',
  'dataConsolidate', 'customSheetViews',
];
const KEPT_ROW_ATTRIBUTES = ['ht', 'customHeight', 's', 'customFormat', 'outlineLevel'];

const refuse = (message: string): DomainError => new DomainError('invalid_input', message);

interface Row {
  attrs: string;
  /** Ячейки по номерам столбцов. */
  cells: Map<number, string>;
}

function colOf(attrs: string): { row: number; col: number } {
  const parsed = /^([A-Z]+)(\d+)$/.exec(attribute(attrs, 'r') ?? '');
  if (parsed === null) {
    throw refuse('В листе не записаны адреса ячеек: пересохраните файл в Excel.');
  }
  return { row: Number(parsed[2]), col: columnNumber(parsed[1] ?? '') };
}

function readRows(sheetXml: string): Map<number, Row> {
  const out = new Map<number, Row>();
  for (const [, attrs = '', body = ''] of (SHEET_DATA.exec(sheetXml)?.[0] ?? '').matchAll(ROW)) {
    const row = Number(attribute(attrs, 'r'));
    if (!Number.isInteger(row) || row < 1) {
      throw refuse('В листе не записаны номера строк: пересохраните файл в Excel.');
    }
    const cells = new Map<number, string>();
    for (const [xml, cellAttrs = ''] of body.matchAll(CELL)) cells.set(colOf(cellAttrs).col, xml);
    out.set(row, { attrs, cells });
  }
  return out;
}

/** Развернуть общие формулы: у каждой ячейки своя, смысл прежний. */
export function expandShared(sheetXml: string): string {
  const masters = new Map<string, { row: number; col: number; text: string }>();
  const cells = (visit: (xml: string, attrs: string, inner: string) => string): string =>
    sheetXml.replace(CELL, (xml, attrs: string, inner?: string) =>
      inner === undefined || !inner.includes('t="shared"') ? xml : visit(xml, attrs, inner));
  cells((xml, attrs, inner) => {
    const [, formula = '', text] = FORMULA.exec(inner) ?? [];
    if (attribute(formula, 'ref') !== undefined && text !== undefined) {
      masters.set(attribute(formula, 'si') ?? '', { ...colOf(attrs), text: decodeXml(text) });
    }
    return xml;
  });
  return cells((xml, attrs) => xml.replace(FORMULA, (all, formula: string) => {
    if (attribute(formula, 't') !== 'shared') return all;
    const master = masters.get(attribute(formula, 'si') ?? '');
    if (master === undefined) throw refuse('Общие формулы файла записаны с ошибкой.');
    const { row, col } = colOf(attrs);
    const { text, dead } = mapReferences(master.text, copying(row - master.row, col - master.col));
    const kept = formula.replace(/\s(?:t|si|ref)="[^"]*"/g, '');
    return `<f${kept}>${dead > 0 ? '#REF!' : escapeXml(text)}</f>`;
  }));
}

/** Отказы: то, что при правке строк потерялось бы или испортилось. */
function check(book: BookParts, sheet: string, part: string, map: RowMap): void {
  const xml = book.text(part);
  const where = `На листе «${sheet}»`;
  if (/<(?:legacyDrawingHF|oleObjects|controls)\b/.test(xml)) {
    throw refuse(`${where} есть элементы управления: строки без потерь не изменить.`);
  }
  const relations = [...book.relations(part).values()];
  if (relations.some(({ type }) => type.endsWith('/pivotTable'))) {
    throw refuse(`${where} сводная таблица: строки изменить нельзя.`);
  }
  const pivoted = book.names().some((name) =>
    name.includes('pivotCacheDefinition') && name.endsWith('.xml') &&
    [...book.text(name).matchAll(/<worksheetSource\b[^>]*>/g)].some(
      ([tag]) => attribute(tag, 'sheet')?.toLowerCase() === sheet.toLowerCase()));
  if (pivoted) throw refuse(`${where} данные сводной таблицы: строки изменить нельзя.`);
  if (
    relations.some(({ type }) => type.endsWith('/threadedComment')) ||
    relations.some(({ type, part: item }) =>
      type.endsWith('/vmlDrawing') && /ObjectType="(?!Note")/.test(book.text(item)))
  ) {
    throw refuse(`${where} есть обсуждения или элементы управления: строки изменить нельзя.`);
  }
  for (const [tag] of xml.matchAll(/<f\b[^>]*\bt="(?:array|dataTable)"[^>]*>/g)) {
    const rows = rowsOf(attribute(tag, 'ref') ?? '');
    if (rows === undefined) continue;
    const [top, bottom] = rows;
    const size = bottom - top + 1;
    const removed = [...map.edits.remove].filter((row) => row >= top && row <= bottom).length;
    const split = map.edits.insert.some(({ after }) => after >= top && after < bottom);
    const inputs = [attribute(tag, 'r1'), attribute(tag, 'r2')].some(
      (ref) => ref !== undefined && mapArea(map, ref) === null);
    if (split || inputs || (removed > 0 && removed < size)) {
      throw refuse(`${where} формула массива на строках ${top}-${bottom}: её не разрезать.`);
    }
  }
  const tables = relations.filter(({ type }) => type.endsWith('/table')).map(({ part: item }) => {
    const tag = /<table\b[^>]*>/.exec(book.text(item))?.[0] ?? '';
    const [top, bottom] = rowsOf(attribute(tag, 'ref') ?? '') ?? [0, 0];
    const header = Number(attribute(tag, 'headerRowCount') ?? 1);
    const totals = Number(attribute(tag, 'totalsRowCount') ?? 0);
    return { top, bottom, first: top + header, last: bottom - totals };
  });
  for (const [index, table] of tables.entries()) {
    if (tables.some((other, at) =>
      at > index && other.top <= table.bottom && table.top <= other.bottom)) {
      throw refuse(`${where} две таблицы рядом на одних строках: строки изменить нельзя.`);
    }
    for (let row = table.top; row < table.first; row += 1) {
      if (map.isRemoved(row)) throw refuse(`${where} нельзя удалить шапку умной таблицы.`);
    }
    const data = map.range(table.first, table.last, 'range');
    if (table.last >= table.first && data === null) {
      throw refuse(`${where} нельзя удалить все строки умной таблицы.`);
    }
  }
}

interface CellContext {
  map: RowMap;
  place: Place;
  /** Новые адреса формул, значения которых изменились. */
  touched: Set<string>;
  frozen: RowEditResult['frozen'];
  name: string;
  names: LostNames;
}

/** Ячейка на новом месте: адрес, формула; пропавшая ссылка - сохранённое значение. */
function moveCell(cell: string, row: number, context: CellContext): string {
  const { map, place, touched, frozen, name, names } = context;
  const { col } = colOf(/<c\b([^>]*?)\/?>/.exec(cell)?.[1] ?? '');
  const address = `${columnName(col - 1)}${row}`;
  let out = place.own ? cell.replace(/^(<c\b[^>]*?\sr=")[A-Z]+\d+"/, `$1${address}"`) : cell;
  const [all, attrs = '', inner] = FORMULA.exec(out) ?? [];
  if (all === undefined) return out;
  const ref = attribute(attrs, 'ref');
  const moved = place.own && ref !== undefined
    ? attrs.replace(/(\sref=")[^"]*"/, `$1${mapArea(map, ref) ?? ref}"`)
    : attrs;
  if (inner === undefined) return out.replace(all, () => `<f${moved}/>`);
  const visit = moving(map, place);
  let changed = false;
  const mapped = mapReferences(decodeXml(inner), (reference) => {
    const { from, to, sheet } = reference;
    const own = sheet === undefined ? place.own : sheet.toLowerCase() === place.sheet.toLowerCase();
    if (own && from.row !== undefined) {
      const end = to?.row ?? from.row;
      changed ||= map.touches(Math.min(from.row, end), Math.max(from.row, end));
    } else if (own) changed = true;
    return visit(reference);
  });
  const text = names.used(decodeXml(inner), name) ? null : dropDead(mapped);
  if (text === null) {
    frozen.push({ sheet: name, address });
    out = out.replace(all, '');
    if (!/\st="str"/.test(out)) return out;
    const value = /<v\b[^>]*>([\s\S]*?)<\/v>/.exec(out)?.[1] ?? '';
    return `${out.slice(0, out.indexOf('>')).replace('t="str"', 't="inlineStr"')}>` +
      `<is><t xml:space="preserve">${value}</t></is></c>`;
  }
  if (changed || mapped.dead > 0) touched.add(cellKey(row, col));
  return out.replace(all, () => `<f${moved}>${escapeXml(text)}</f>`);
}

function newCell(row: number, col: number, style: string | undefined, body = ''): string {
  const styled = style === undefined ? '' : ` s="${style}"`;
  const open = `<c r="${columnName(col - 1)}${row}"${styled}`;
  return body === '' ? `${open}/>` : `${open}${body}</c>`;
}

const valueBody = (value: string | number): string =>
  typeof value === 'number'
    ? `><v>${value}</v>`
    : ` t="inlineStr"><is><t xml:space="preserve">${escapeXml(value)}</t></is>`;

/** Новая строка по образцу. */
function insertedRow(
  insert: RowEdits['insert'][number],
  number: number,
  pattern: Row | undefined,
  context: CellContext,
): Row {
  const attrs = KEPT_ROW_ATTRIBUTES.flatMap((name) => {
    const value = attribute(pattern?.attrs ?? '', name);
    return value === undefined ? [] : [` ${name}="${value}"`];
  }).join('');
  const cols = new Set([...(pattern?.cells.keys() ?? []), ...insert.values.keys()]);
  const cells = new Map<number, string>();
  for (const col of cols) {
    const source = pattern?.cells.get(col) ?? '';
    const style = attribute(/<c\b([^>]*?)\/?>/.exec(source)?.[1] ?? '', 's');
    const value = insert.values.get(col);
    let body = value === undefined ? '' : valueBody(value);
    const formula = FORMULA.exec(source)?.[2];
    if (
      value === undefined && insert.formulas.has(col) && formula !== undefined &&
      !context.names.used(decodeXml(formula), context.name)
    ) {
      const { map, place } = context;
      const copy = dropDead(mapReferences(
        decodeXml(formula),
        copying(number - insert.pattern, 0, { map, place }),
      ));
      if (copy !== null) {
        body = `><f>${escapeXml(copy)}</f>`;
        context.touched.add(cellKey(number, col));
      }
    }
    cells.set(col, newCell(number, col, style, body));
  }
  return { attrs: ` r="${number}"${attrs}`, cells };
}

interface Merge extends Section {
  /** Однострочное объединение образца повторяется в новых строках. */
  repeat: boolean;
}

function readMerges(xml: string, map: RowMap): Merge[] {
  return [...xml.matchAll(MERGE)].flatMap(([tag]) => {
    const parsed = /^([A-Z]+)(\d+):([A-Z]+)(\d+)$/.exec(attribute(tag, 'ref') ?? '');
    if (parsed === null) return [];
    const [, left = '', top, right = '', bottom] = parsed;
    const rows = [Number(top), Number(bottom)] as const;
    return [{
      top: rows[0], bottom: rows[1], left: columnNumber(left), right: columnNumber(right),
      now: map.range(rows[0], rows[1], rows[1] > rows[0] ? 'section' : 'none'),
      repeat: rows[0] === rows[1],
    }];
  });
}

/**
 * Место образца среди вставок одного промежутка: первая строка сплошного куска с тем же набором
 * вертикальных объединений, вне объединений - сама строка.
 */
function ranking(xml: string): (pattern: number) => number {
  const blocks = [...xml.matchAll(MERGE)].flatMap(([tag]) => {
    const rows = rowsOf(attribute(tag, 'ref') ?? '');
    return rows === undefined || rows[0] === rows[1] ? [] : [rows];
  });
  return (pattern) => {
    const around = blocks.filter(([top, bottom]) => top <= pattern && pattern <= bottom);
    if (around.length === 0) return pattern;
    return Math.max(
      ...around.map(([top]) => top),
      ...blocks.filter(([, bottom]) => bottom < pattern).map(([, bottom]) => bottom + 1),
    );
  };
}

/** `joinColumns`: новые строки входят в объединение образца; нет объединения - оно создаётся. */
function joinMerges(merges: Merge[], map: RowMap): void {
  map.edits.insert.forEach(({ pattern, joinColumns }, index) => {
    const row = map.inserted[index] ?? 0;
    for (const col of joinColumns ?? []) {
      let merge = merges.find((item) =>
        item.top <= pattern && pattern <= item.bottom && item.left <= col && col <= item.right);
      if (merge === undefined) {
        const own = map.moved(pattern);
        merge = {
          top: pattern, bottom: pattern, left: col, right: col, repeat: false,
          now: own === undefined ? null : [own, own],
        };
        merges.push(merge);
      }
      const [top, bottom] = merge.now ?? [row, row];
      merge.now = [Math.min(top, row), Math.max(bottom, row)];
      merge.joined = true;
    }
  });
  for (const merge of merges) {
    if (merge.joined !== true) continue;
    // Строки с тем же образцом - тоже этот раздел, даже без `joinColumns`
    map.edits.insert.forEach(({ after, pattern }, index) => {
      if (pattern < merge.top || pattern > merge.bottom) return;
      if (after < merge.top - 1 || after > merge.bottom) return;
      const row = map.inserted[index] ?? 0;
      const [top, bottom] = merge.now ?? [row, row];
      merge.now = [Math.min(top, row), Math.max(bottom, row)];
    });
    if (merge.now === null) continue;
    // Чужих строк внутри быть не должно: ни новых с другим образцом, ни старых из других разделов
    const [top, bottom] = merge.now;
    const own = new Set<number>();
    const kept: number[] = [];
    for (let old = merge.top; old <= merge.bottom; old += 1) {
      const moved = map.moved(old);
      if (moved !== undefined) kept.push(moved);
    }
    map.edits.insert.forEach(({ pattern }, index) => {
      if (pattern >= merge.top && pattern <= merge.bottom) own.add(map.inserted[index] ?? 0);
    });
    for (const row of kept) own.add(row);
    for (let row = top; row <= bottom; row += 1) {
      const between = row > Math.min(...kept) && row < Math.max(...kept);
      if (!own.has(row) && !between) throw refuse('Новая строка не примыкает к разделу образца.');
    }
  }
}

const mergeTag = (merge: Merge, top: number, bottom: number): string =>
  `<mergeCell ref="${columnName(merge.left - 1)}${top}:${columnName(merge.right - 1)}${bottom}"/>`;

/** Объединения: сжатые, расширенные и однострочные копии образца. */
function writeMerges(xml: string, merges: readonly Merge[], map: RowMap): string {
  const tags = merges.flatMap((merge) => {
    if (merge.now === null) return [];
    const [top, bottom] = merge.now;
    return top === bottom && merge.left === merge.right ? [] : [mergeTag(merge, top, bottom)];
  });
  map.edits.insert.forEach(({ pattern, joinColumns }, index) => {
    const row = map.inserted[index] ?? 0;
    for (const merge of merges) {
      const joined = [...(joinColumns ?? [])].some(
        (col) => merge.left <= col && col <= merge.right);
      if (merge.repeat && merge.top === pattern && !joined) tags.push(mergeTag(merge, row, row));
    }
  });
  const block = tags.length === 0
    ? '' : `<mergeCells count="${tags.length}">${tags.join('')}</mergeCells>`;
  const present = /<mergeCells\b[^>]*>[\s\S]*?<\/mergeCells>/;
  if (present.test(xml)) return xml.replace(present, () => block);
  return block === '' ? xml : insertMergeBlock(xml, block);
}

/** Блок объединений встаёт после последнего из элементов, которые по схеме стоят раньше. */
function insertMergeBlock(tail: string, block: string): string {
  let at = 0;
  for (const name of BEFORE_MERGE) {
    const found = new RegExp(`<${name}\\b[^>]*/>|<${name}\\b[\\s\\S]*?</${name}>`).exec(tail);
    if (found !== null) at = Math.max(at, found.index + found[0].length);
  }
  return `${tail.slice(0, at)}${block}${tail.slice(at)}`;
}

/** Ячейка только со стилем: содержимое ушло в главную ячейку объединения. */
function blank(cell: string): string {
  const open = /^<c\b[^>]*?(?=\/?>)/.exec(cell)?.[0] ?? '';
  return `${open.replace(/\st="[^"]*"/, '')}/>`;
}

const hasContent = (cell: string): boolean => /<(?:v|f|is)\b/.test(cell);

/**
 * Верх объединения стал другой строкой (верхняя удалена или строки вставлены над ней): подпись и
 * стиль главной ячейки переезжают туда.
 */
function carryMasters(
  rows: ReadonlyMap<number, Row>,
  next: Map<number, Row>,
  merges: readonly Merge[],
  context: CellContext,
): void {
  const { map } = context;
  for (const { top, left, now, joined } of merges) {
    if (now === null) continue;
    const [high, low] = now;
    const cell = rows.get(top)?.cells.get(left);
    const old = map.moved(top);
    if (cell !== undefined && old !== high) {
      const row = next.get(high) ?? { attrs: ` r="${high}"`, cells: new Map<number, string>() };
      const present = row.cells.get(left);
      if (hasContent(cell) || present === undefined || !hasContent(present)) {
        row.cells.set(left, moveCell(cell, high, context));
      }
      next.set(high, row);
      const source = old === undefined ? undefined : next.get(old)?.cells;
      const stale = source?.get(left);
      if (stale !== undefined) source?.set(left, blank(stale));
    }
    if (joined !== true) continue;
    // Значения новых строк внутри объединения Excel не покажет: не храним
    for (const number of map.inserted) {
      const cells = next.get(number)?.cells;
      const inner = cells?.get(left);
      if (number > high && number <= low && inner !== undefined) cells?.set(left, blank(inner));
    }
  }
}

const writeRows = (rows: ReadonlyMap<number, Row>): string =>
  `<sheetData>${[...rows]
    .sort(([a], [b]) => a - b)
    .map(([number, { attrs, cells }]) => {
      const body = [...cells].sort(([a], [b]) => a - b).map(([, xml]) => xml).join('');
      const head = attrs
        .replace(/(\sr=")\d+"/, `$1${number}"`)
        .replace(/\sspans="[^"]*"/, '')
        .replace(/\/$/, '');
      return `<row${head}>${body}</row>`;
    })
    .join('')}</sheetData>`;

/** Пересчитать сохранённые значения формул, задетых правкой. */
function refresh(rows: Map<number, Row>, sheet: string, touched: ReadonlySet<string>): void {
  const cells: EvalCell[] = [];
  for (const [row, { cells: own }] of rows) {
    for (const [col, xml] of own) {
      const attrs = /<c\b([^>]*?)\/?>/.exec(xml)?.[1] ?? '';
      const type = attribute(attrs, 't') ?? 'n';
      const raw = /<v\b[^>]*>([\s\S]*?)<\/v>/.exec(xml)?.[1];
      const formula = FORMULA.exec(xml)?.[2];
      let value: EvalCell['value'] = formula === undefined ? null : undefined;
      if (type === 'n' && raw !== undefined) value = Number(raw);
      else if (type === 'inlineStr') value = 'текст';
      else if (type === 'e') value = undefined;
      else if (raw !== undefined) value = raw;
      cells.push({
        row, col, value, formula: formula === undefined ? undefined : decodeXml(formula),
      });
    }
  }
  for (const [key, value] of recalculate(cells, sheet, touched)) {
    if (value === undefined) continue;
    const [row = 0, col = 0] = key.split(':').map(Number);
    const own = rows.get(row)?.cells;
    const xml = own?.get(col);
    if (own === undefined || xml === undefined) continue;
    const bare = xml
      .replace(/<v\b[^>]*>[\s\S]*?<\/v>|<v\/>/, '')
      .replace(/^(<c\b[^>]*?)\st="[^"]*"/, '$1');
    own.set(col, bare.replace(/<\/f>|<f\b[^>]*\/>/, (end) => `${end}<v>${value}</v>`));
  }
}

/** Убрать части, на которые после удаления якорей никто не ссылается. */
function dropOrphans(book: BookParts, parts: readonly string[]): void {
  const queue = [...parts];
  for (let part = queue.pop(); part !== undefined; part = queue.pop()) {
    const used = book.names().some((name) => {
      if (!name.endsWith('.rels')) return false;
      const owner = name.replace(/_rels\/([^/]*)\.rels$/, '$1');
      return [...book.relations(owner).values()].some((item) => item.part === part);
    });
    if (used || !book.names().includes(part)) continue;
    const own = relsOf(part);
    if (book.names().includes(own)) {
      queue.push(...[...book.relations(part).values()].map((item) => item.part));
      book.remove(own);
    }
    book.remove(part);
    const name = part.replaceAll('.', '\\.');
    book.setText(
      CONTENT_TYPES,
      book.text(CONTENT_TYPES).replace(new RegExp(`<Override\\b[^>]*"/${name}"[^>]*>`), ''),
    );
  }
}

/** Убрать связи убранных якорей и ставшие ничьими файлы. */
function dropAnchorTargets(book: BookParts, drawing: string, removed: readonly string[]): void {
  const ids = new Set(
    removed.flatMap((anchor) =>
      [...anchor.matchAll(/\sr:\w+="([^"]+)"/g)].map((match) => match[1] ?? '')),
  );
  const kept = book.text(drawing);
  const gone = [...ids].filter((id) => !new RegExp(`\\sr:\\w+="${id}"`).test(kept));
  if (gone.length === 0) return;
  const relations = book.relations(drawing);
  const targets = gone.flatMap((id) => relations.get(id)?.part ?? []);
  book.setText(
    relsOf(drawing),
    book.text(relsOf(drawing)).replace(/<Relationship\b[^>]*>/g, (tag) =>
      gone.includes(attribute(tag, 'Id') ?? '') ? '' : tag),
  );
  dropOrphans(book, targets);
}

/** Привязанное к листу отдельными частями: рисунки, примечания, умные таблицы. */
function moveAttached(
  book: BookParts,
  part: string,
  sheet: string,
  layout: Parameters<typeof moveDrawing>[1],
): { removed: number; shrunk: number } {
  const total = { removed: 0, shrunk: 0 };
  const { map } = layout;
  const place: Place = { sheet, own: true };
  for (const { part: item, type } of book.relations(part).values()) {
    if (type.endsWith('/drawing')) {
      const { xml, removed, shrunk } = moveDrawing(book.text(item), layout);
      book.setText(item, xml);
      dropAnchorTargets(book, item, removed);
      total.removed += removed.length;
      total.shrunk += shrunk;
    } else if (type.endsWith('/comments')) book.setText(item, comments(map, book.text(item)));
    else if (type.endsWith('/vmlDrawing')) book.setText(item, notes(map, book.text(item)));
    else if (type.endsWith('/table')) {
      const visit = moving(map, place);
      const xml = book.text(item)
        .replace(/(<(?:table|autoFilter|sortState|sortCondition)\b[^>]*?\sref=")([^"]*)"/g,
          (_all, head: string, ref: string) => `${head}${mapArea(map, ref) ?? ref}"`)
        .replace(/(<(calculatedColumnFormula|totalsRowFormula)\b[^>]*>)([^<]*)</g,
          (all, open: string, _name: string, inner: string) => {
            const next = dropDead(mapReferences(decodeXml(inner), visit));
            return next === null ? all : `${open}${escapeXml(next)}<`;
          });
      book.setText(item, xml);
    }
  }
  return total;
}

/** Диаграммы, оставшиеся в книге: их ряды ссылаются на строки. */
function moveCharts(book: BookParts, map: RowMap, sheet: string, names: LostNames): void {
  const visit = moving(map, { sheet, own: false });
  for (const part of book.names()) {
    if (!/^xl\/charts\/chart[^/]*\.xml$/.test(part)) continue;
    const xml = book.text(part).replace(
      /(<(?:\w+:)?f>)([^<]*)</g,
      (_all, open: string, inner: string) => {
        const next = names.used(decodeXml(inner), sheet)
          ? null
          : dropDead(mapReferences(decodeXml(inner), visit));
        if (next === null) throw refuse('Диаграмма построена на удаляемых строках.');
        return `${open}${escapeXml(next)}<`;
      },
    );
    book.setText(part, xml);
  }
}

/** Ячейки других листов, ссылающиеся на правленый. */
type SharedContext = Omit<CellContext, 'place' | 'name'>;

function moveOtherSheets(book: BookParts, sheet: string, context: SharedContext): void {
  const { map } = context;
  for (const [name, part] of book.sheetParts) {
    if (name === sheet) continue;
    let xml = book.text(part);
    const unnamed = context.names.tags.size > 0;
    if (xml.includes('t="shared"') && (unnamed || mentions(xml, sheet))) xml = expandShared(xml);
    const place = { sheet, own: false };
    xml = xml.replace(CELL, (cell, attrs: string, inner?: string) =>
      inner === undefined || !inner.includes('<f')
        ? cell
        : moveCell(cell, colOf(attrs).row, { ...context, touched: new Set(), place, name }));
    const report = (address: string): void => void context.frozen.push({ sheet: name, address });
    const lost = { names: context.names, on: name, report };
    book.setText(part, otherSheetParts(map, xml, sheet, lost));
  }
}

const mentions = (xml: string, sheet: string): boolean =>
  decodeXml(xml).toLowerCase().replaceAll("''", "'").includes(sheet.toLowerCase());

function validate(edits: RowEdits): void {
  const rows = [
    ...edits.remove,
    ...edits.insert.flatMap(({ after, pattern }) => [after + 1, pattern]),
  ];
  if (rows.some((row) => !Number.isInteger(row) || row < 1)) {
    throw refuse('Номера строк заданы неверно.');
  }
}

/** Сколько в книге пропавших ссылок. */
const brokenReferences = (book: BookParts): number =>
  [WORKBOOK, ...book.sheetParts.values()].reduce(
    (total, part) => total + book.text(part).split('#REF!').length - 1, 0);

/** Удалить и вставить строки листа. Книгу при отказе восстанавливает вызывающий. */
export function editSheetRows(book: BookParts, sheet: string, edits: RowEdits): RowEditResult {
  const part = book.sheetParts.get(sheet);
  if (part === undefined) throw refuse(`В файле нет листа «${sheet}».`);
  validate(edits);
  const before = brokenReferences(book);
  const source = expandShared(book.text(part));
  const map = new RowMap(edits, ranking(source));
  check(book, sheet, part, map);
  const rows = readRows(source);
  const merges = readMerges(source, map);
  joinMerges(merges, map);
  const place: Place = { sheet, own: true };
  const frozen: RowEditResult['frozen'] = [];
  const names = lostNames(map, book.text(WORKBOOK), sheet, [...book.sheetParts.keys()]);
  const context: CellContext = { map, place, touched: new Set(), frozen, name: sheet, names };

  const next = new Map<number, Row>();
  for (const [number, { attrs, cells }] of rows) {
    const moved = map.moved(number);
    if (moved === undefined) continue;
    const own = new Map([...cells].map(([col, cell]) => [col, moveCell(cell, moved, context)]));
    next.set(moved, { attrs, cells: own });
  }
  edits.insert.forEach((insert, index) => {
    const number = map.inserted[index] ?? 0;
    next.set(number, insertedRow(insert, number, rows.get(insert.pattern), context));
  });
  carryMasters(rows, next, merges, context);
  refresh(next, sheet, context.touched);

  const [head = '', tail = ''] = source.split(SHEET_DATA);
  const report = (address: string): void => void frozen.push({ sheet, address });
  const body = `${ownSheetParts(map, head, sheet, names, report)}${writeRows(next)}` +
    ownSheetParts(map, writeMerges(tail, merges, map), sheet, names, report);
  verifyRows(source, body, map);
  book.setText(part, body);

  const tags = (all: ReadonlyMap<number, Row>): Map<number, string> =>
    new Map([...all].map(([number, { attrs }]) => [number, attrs]));
  const pictures = moveAttached(book, part, sheet, {
    map, merges, before: gridOf(source, tags(rows)), after: gridOf(body, tags(next)),
  });
  moveOtherSheets(book, sheet, context);
  book.setText(WORKBOOK, definedNames(map, book.text(WORKBOOK), sheet, names));
  moveCharts(book, map, sheet, names);
  if (brokenReferences(book) > before) throw lossy();

  const moved = new Map<number, number>();
  const last = Math.max(0, ...rows.keys(), ...edits.remove);
  for (let row = 1; row <= last; row += 1) {
    const to = map.moved(row);
    if (to !== undefined) moved.set(row, to);
  }
  return {
    moved,
    inserted: map.inserted,
    picturesRemoved: pictures.removed,
    picturesShrunk: pictures.shrunk,
    frozen,
  };
}
