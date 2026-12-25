import { DomainError } from '@business-ai/core';

import { columnName, escapeXml } from '../adapters/xlsx-core';
import { copying, dropDead, mapReferences, moving, type Place, type Visit } from './row-formula';
import { MAX_ROW, type RowMap } from './row-map';
import { CELL, ROW, SHEET_DATA, attribute, columnNumber, decodeXml } from './row-xml';

/** Адреса вне `sheetData` и в прочих частях пакета при удалении и вставке строк. */

const FORMULA_TAG = /(<(formula|formula1|formula2|xm:f)>)([^<]*)(?=<\/)/g;
const ADDRESS_ROW = /(\$?[A-Z]{0,3}\$?)(\d+)/g;
/** Блоки, адрес которых - `sqref`: пропал весь адрес - пропадает и блок. */
const SQREF_BLOCKS = [
  'conditionalFormatting', 'dataValidation', 'ignoredError', 'protectedRange',
].map((name) =>
  new RegExp(`<((?:x14:)?)${name}\\b[^>]*?(?:/>|>[\\s\\S]*?</\\1${name}>)`, 'g'));
/** Пустые контейнеры убираются: пустой список Excel не читает. Порядок - изнутри наружу. */
const CONTAINERS = [
  'dataValidations', 'x14:dataValidations', 'ignoredErrors', 'protectedRanges', 'hyperlinks',
  'mergeCells', 'x14:conditionalFormattings', 'x14:sparklines', 'x14:sparklineGroup',
  'x14:sparklineGroups', 'ext', 'extLst', 'rowBreaks',
];

/** Закрепление без строк: закреплённые слева столбцы остаются. */
export function columnsOnlyPane(tag: string): string {
  const split = attribute(tag, 'xSplit');
  if (split === undefined || Number(split) === 0) return '';
  const first = columnName(Number(split));
  return `<pane xSplit="${split}" topLeftCell="${first}1" activePane="topRight" state="frozen"/>`;
}

/** Строки адреса «A1» или «A1:B5»; у столбцов целиком строк нет. */
export function rowsOf(address: string): [number, number] | undefined {
  const rows = [...address.matchAll(ADDRESS_ROW)].map((match) => Number(match[2]));
  return rows.length === 0 ? undefined : [Math.min(...rows), Math.max(...rows)];
}

/** Один адрес атрибута; `null` - от него ничего не осталось. */
export function mapArea(map: RowMap, address: string): string | null {
  const rows = rowsOf(address);
  if (rows === undefined) return address;
  const range = map.range(rows[0], rows[1], 'range');
  if (range === null) return null;
  const [low, high] = range;
  const single = !address.includes(':');
  let index = 0;
  const mapped = address.replace(ADDRESS_ROW, (_all, head: string) => {
    index += 1;
    return `${head}${index === 1 ? low : high}`;
  });
  return single && high > low ? `${mapped}:${mapped.replace(String(low), String(high))}` : mapped;
}

/** Список адресов через пробел. */
function mapList(map: RowMap, list: string): string | null {
  const areas = list.split(/\s+/).flatMap((area) => mapArea(map, area) ?? []);
  return areas.length === 0 ? null : areas.join(' ');
}

const topOf = (list: string): number =>
  list.split(/\s+/).reduce((min, area) => Math.min(min, rowsOf(area)?.[0] ?? min), MAX_ROW);

/** Имена книги, от которых ничего не останется: формулы с ними нельзя оставить. */
export interface LostNames {
  /** Есть ли в формуле листа `sheet` такое имя. */
  used: (formula: string, sheet: string) => boolean;
  /** Открывающие теги удаляемых имён. */
  tags: ReadonlySet<string>;
}

/** Правило, убранное из-за пропавшего имени: его называют в ответе. */
export type Report = (area: string) => void;

const DEFINED_NAME = /(<definedName\b[^>]*(?<!\/)>)([^<]*)<\/definedName>/g;

/** Есть ли в формуле имя: не часть другого слова, не функция и не текст в кавычках. */
function mentionsName(formula: string, name: string): RegExpMatchArray | null {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const qualifier = `(?:(?:'((?:[^']|'')+)'|([\\p{L}\\p{N}_.]+))!)?`;
  const word = `(?<![\\p{L}\\p{N}_.])${escaped}(?![\\p{L}\\p{N}_.(!'])`;
  const pattern = new RegExp(`${qualifier}${word}`, 'iu');
  return pattern.exec(formula.replace(/"(?:[^"]|"")*"/g, '""'));
}

/**
 * Найти имена, от которых правка ничего не оставит, - и имена, построенные на них. Имя с
 * `localSheetId` действует на своём листе и закрывает там одноимённое общее.
 */
export function lostNames(
  map: RowMap,
  xml: string,
  sheet: string,
  sheets: readonly string[],
): LostNames {
  const visit = moving(map, { sheet, own: false });
  const names = [...xml.matchAll(DEFINED_NAME)].map(([, tag = '', inner = '']) => {
    const local = attribute(tag, 'localSheetId');
    const { text, dead } = mapReferences(decodeXml(inner), visit);
    const areas = text.split(/,(?=(?:[^']*'[^']*')*[^']*$)/);
    return {
      tag,
      name: attribute(tag, 'name') ?? '',
      scope: local === undefined ? undefined : sheets[Number(local)],
      formula: decodeXml(inner),
      lost: dead > 0 && areas.every((area) => area.includes('\u0000')),
    };
  });
  const same = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();
  const used = (formula: string, on: string): boolean =>
    names.some((item) => {
      if (!item.lost) return false;
      const found = mentionsName(formula, item.name);
      if (found === null) return false;
      const target = found[1]?.replaceAll("''", "'") ?? found[2] ?? on;
      if (item.scope !== undefined) return same(item.scope, target);
      return !names.some((other) =>
        other.scope !== undefined && same(other.name, item.name) && same(other.scope, target));
    });
  for (let grew = true; grew;) {
    grew = false;
    for (const item of names) {
      if (item.lost || !used(item.formula, item.scope ?? '')) continue;
      item.lost = true;
      grew = true;
    }
  }
  return { used, tags: new Set(names.filter(({ lost }) => lost).map(({ tag }) => tag)) };
}

/** Как переносить формулы правил одного листа. */
interface Rules {
  visit: Visit;
  /** Формула с пропавшим именем. */
  named: (formula: string) => boolean;
  report: () => void;
}

/** Формулы правил и списков: `null` - ссылается на удалённое или на пропавшее имя. */
function mapRuleFormulas(block: string, { visit, named, report }: Rules): string | null {
  let lost = false;
  let dead = false;
  const out = block.replace(FORMULA_TAG, (_all, open: string, _name: string, inner: string) => {
    if (named(decodeXml(inner))) {
      lost = true;
      report();
      return open;
    }
    const next = dropDead(mapReferences(decodeXml(inner), visit));
    lost ||= next === null;
    dead ||= next === null;
    return `${open}${escapeXml(next ?? '')}`;
  });
  // Правило убрано из-за удалённой строки: сказать один раз, по всему правилу
  if (dead) report();
  return lost ? null : out;
}

interface Lost {
  names: LostNames;
  /** Лист, на котором стоят правила. */
  on: string;
  report: Report;
}

const rules = (visit: Visit, { names, on, report }: Lost, area: string): Rules => ({
  visit,
  named: (formula) => names.used(formula, on),
  report: () => report(area),
});

/** Правило оформления или проверка на правленом листе: адрес и формулы вместе. */
function ruleBlock(map: RowMap, block: string, place: Place, lost: Lost): string {
  const found = /\ssqref="([^"]*)"|<xm:sqref>([^<]*)</.exec(block);
  const old = found?.[1] ?? found?.[2];
  if (old === undefined) return block;
  const next = mapList(map, old);
  if (next === null) return '';
  // Относительные ссылки правила считаются от верхней левой ячейки его области
  const visit = copying(topOf(next) - topOf(old), 0, { map, place });
  const own: Visit = (reference) =>
    reference.sheet !== undefined && reference.sheet.toLowerCase() !== place.sheet.toLowerCase()
      ? undefined
      : visit(reference);
  const moved = block
    .replace(/(\ssqref=")[^"]*"/, (_all, head: string) => `${head}${next}"`)
    .replace(/(<xm:sqref>)[^<]*/, (_all, head: string) => `${head}${next}`);
  return mapRuleFormulas(moved, rules(own, lost, next)) ?? '';
}

/** Спарклайн: данные `xm:f` и ячейка `xm:sqref`. */
function sparklines(map: RowMap, xml: string, place: Place, lost: Lost): string {
  return xml.replace(/<x14:sparkline>[\s\S]*?<\/x14:sparkline>/g, (block) => {
    const area = /<xm:sqref>([^<]*)</.exec(block)?.[1] ?? '';
    const moved = mapRuleFormulas(block, rules(moving(map, place), lost, area));
    const cell = /<xm:sqref>([^<]*)</.exec(block)?.[1];
    if (!place.own || cell === undefined || moved === null) return moved ?? '';
    const next = mapList(map, cell);
    return next === null ? '' : moved.replace(/(<xm:sqref>)[^<]*/, `$1${next}`);
  });
}

/** Цель ссылки внутри книги («Лист1!A5», «Лист1!R5C1»): удалённая строка - следующая за ней. */
function mapLocation(map: RowMap, target: string, { sheet, own }: Place): string {
  const bang = target.lastIndexOf('!');
  const name = target.slice(0, Math.max(0, bang)).replace(/^'|'$/g, '').replaceAll("''", "'");
  if (bang < 0 ? !own : name.toLowerCase() !== sheet.toLowerCase()) return target;
  const address = target.slice(bang + 1);
  const next = (row: string): number => Math.max(1, map.from(Number(row)));
  const absolute = /^R(\d+)C(\d+)$/.exec(address);
  if (absolute !== null) {
    return `${target.slice(0, bang + 1)}R${next(absolute[1] ?? '1')}C${absolute[2]}`;
  }
  if (!/^\$?[A-Z]{1,3}\$?\d+(?::\$?[A-Z]{1,3}\$?\d+)?$/.test(address)) return target;
  const moved = address.replace(ADDRESS_ROW, (_all, head: string, row: string) =>
    `${head}${next(row)}`);
  return `${target.slice(0, bang + 1)}${moved}`;
}

const locations = (map: RowMap, xml: string, place: Place): string =>
  xml.replace(/(<hyperlink\b[^>]*?\slocation=")([^"]*)"/g, (_all, head: string, target: string) =>
    `${head}${escapeXml(mapLocation(map, decodeXml(target), place))}"`);

/** Убрать опустевшие контейнеры и поправить их `count`. */
function tidy(xml: string): string {
  let out = xml;
  for (const name of CONTAINERS) {
    out = out.replace(new RegExp(`<${name}\\b[^>]*(?<!/)>\\s*</${name}>`, 'g'), '');
  }
  for (const [container, item] of [
    ['dataValidations', 'dataValidation'], ['x14:dataValidations', 'x14:dataValidation'],
    ['rowBreaks', 'brk'], ['mergeCells', 'mergeCell'],
  ] as const) {
    out = out.replace(new RegExp(`<${container}\\b[\\s\\S]*?</${container}>`, 'g'), (block) => {
      const count = [...block.matchAll(new RegExp(`<${item}\\b`, 'g'))].length;
      return block
        .replace(/(\scount=")\d+"/, `$1${count}"`)
        .replace(/(\smanualBreakCount=")\d+"/, `$1${count}"`);
    });
  }
  return out;
}

function rowBreaks(map: RowMap, block: string): string {
  const seen = new Set<number>();
  return block.replace(/<brk\b[^>]*?(?:\/>|>\s*<\/brk>)/g, (tag) => {
    const next = map.slot(Number(attribute(tag, 'id')));
    if (next < 1 || seen.has(next)) return '';
    seen.add(next);
    return tag.replace(/(\sid=")\d+"/, `$1${next}"`);
  });
}

/** Вид листа: закрепление, выделение и первая видимая ячейка. */
function view(map: RowMap, xml: string): string {
  const clamp = (list: string): string =>
    list.replace(ADDRESS_ROW, (_all, head: string, row: string) =>
      `${head}${Math.max(1, map.from(Number(row)))}`);
  return xml
    .replace(/<pane\b[^>]*\/>/g, (tag) => {
      const split = attribute(tag, 'ySplit');
      if (split === undefined || !(attribute(tag, 'state') ?? '').startsWith('frozen')) return tag;
      const next = map.slot(Number(split));
      return next > 0 ? tag.replace(/(\sySplit=")[^"]*"/, `$1${next}"`) : columnsOnlyPane(tag);
    })
    .replace(/<(?:sheetView|pane|selection)\b[^>]*>/g, (tag) =>
      tag.replace(
        /(\s(?:topLeftCell|activeCell|sqref)=")([^"]*)"/g,
        (_all, head: string, list: string) => `${head}${clamp(list)}"`,
      ));
}

/** Всё на правленом листе вне `sheetData`, кроме объединений. */
export function ownSheetParts(
  map: RowMap,
  xml: string,
  sheet: string,
  names: LostNames,
  report: Report,
): string {
  const place: Place = { sheet, own: true };
  const lost: Lost = { names, on: sheet, report };
  let out = view(map, xml);
  for (const pattern of SQREF_BLOCKS) {
    out = out.replace(pattern, (block) => ruleBlock(map, block, place, lost));
  }
  out = sparklines(map, out, place, lost)
    .replace(/<rowBreaks\b[\s\S]*?<\/rowBreaks>/g, (block) => rowBreaks(map, block))
    .replace(
      /<(hyperlink|autoFilter|sortState|sortCondition|dimension|dataRef)\b[^>]*>/g,
      (tag, name: string) => {
        const ref = attribute(tag, 'ref');
        if (ref === undefined) return tag;
        // Ссылка одной ячейки на новые строки не расползается
        const rows = rowsOf(ref);
        const single = name === 'hyperlink' && !ref.includes(':') && rows !== undefined;
        const next = single
          ? map.moved(rows[0]) === undefined
            ? null
            : ref.replace(/\d+$/, String(map.moved(rows[0])))
          : mapArea(map, ref);
        if (next !== null) return tag.replace(/(\sref=")[^"]*"/, `$1${next}"`);
        return tag.endsWith('/>') ? '' : tag;
      },
    );
  return tidy(locations(map, out, place));
}

/** Ссылки на правленый лист в другом листе (кроме ячеек). */
export function otherSheetParts(
  map: RowMap,
  xml: string,
  sheet: string,
  lost: Lost,
): string {
  const place: Place = { sheet, own: false };
  let out = xml;
  for (const pattern of SQREF_BLOCKS.slice(0, 2)) {
    out = out.replace(pattern, (block) => {
      const area = /\ssqref="([^"]*)"|<xm:sqref>([^<]*)</.exec(block);
      return mapRuleFormulas(
        block, rules(moving(map, place), lost, area?.[1] ?? area?.[2] ?? ''),
      ) ?? '';
    });
  }
  return tidy(locations(map, sparklines(map, out, place, lost), place));
}

/** Имена книги: имя, от которого ничего не осталось, удаляется. */
export function definedNames(map: RowMap, xml: string, sheet: string, lost: LostNames): string {
  const visit = moving(map, { sheet, own: false });
  const out = xml.replace(
    /<definedName\b[^>]*(?<!\/)>([^<]*)<\/definedName>/g,
    (tag, inner: string) => {
      if (lost.tags.has(/^<[^>]*>/.exec(tag)?.[0] ?? '')) return '';
      const { text, dead } = mapReferences(decodeXml(inner), visit);
      let next = text;
      if (dead > 0) {
        const areas = text.split(/,(?=(?:[^']*'[^']*')*[^']*$)/);
        next = areas.filter((area) => !area.includes('\u0000')).join(',');
      }
      return next === '' ? '' : tag.replace(/>[^<]*</, () => `>${escapeXml(next)}<`);
    },
  );
  return out.replace(/<definedNames>\s*<\/definedNames>/, '');
}

/** Примечания: удалённые строки - без примечаний, остальные переезжают. */
export function comments(map: RowMap, xml: string): string {
  return xml.replace(
    /<comment\b[^>]*?\sref="([A-Z]+)(\d+)"[^>]*?(?:\/>|>[\s\S]*?<\/comment>)/g,
    (block, letters: string, row: string) => {
      const next = map.moved(Number(row));
      return next === undefined
        ? ''
        : block.replace(`ref="${letters}${row}"`, `ref="${letters}${next}"`);
    },
  );
}

/** Рамки примечаний в старом рисунке. */
export function notes(map: RowMap, xml: string): string {
  return xml.replace(/<v:shape\b[\s\S]*?<\/v:shape>|<x:ClientData\b[\s\S]*?<\/x:ClientData>/g,
    (shape) => {
      const found = /<x:Row>\s*(\d+)/.exec(shape)?.[1];
      if (found === undefined) return shape;
      const next = map.moved(Number(found) + 1);
      if (next === undefined) return '';
      const by = next - 1 - Number(found);
      return shape
        .replace(/(<x:Row>\s*)\d+/, `$1${next - 1}`)
        .replace(/(<x:Anchor>)([^<]*)/, (_all, open: string, value: string) => {
          // Левый столбец, отступ, верхняя строка, отступ, правый столбец, отступ, нижняя строка
          const cells = value.split(',').map((item) => item.trim());
          for (const index of [2, 6]) {
            cells[index] = String(Math.max(0, Number(cells[index] ?? 0) + by));
          }
          return `${open}${cells.join(', ')}`;
        });
    });
}

/** Отказ проверки результата: такой файл сотруднику не уходит. */
export const lossy = (): DomainError =>
  new DomainError('invalid_input', 'не удалось изменить строки без потерь');

interface Snapshot {
  /** Ячейки по адресу «строка:столбец»: содержимое и признак формулы. */
  cells: Map<string, { content: string; formula: boolean }>;
  merges: Array<{ top: number; bottom: number; left: number; right: number }>;
}

/** Прочитать лист заново, не доверяя правке; строки и ячейки обязаны строго возрастать. */
function snapshot(xml: string): Snapshot {
  const cells: Snapshot['cells'] = new Map();
  let lastRow = 0;
  for (const [, attrs = '', body = ''] of (SHEET_DATA.exec(xml)?.[0] ?? '').matchAll(ROW)) {
    const row = Number(attribute(attrs, 'r'));
    if (!(row > lastRow)) throw lossy();
    lastRow = row;
    let lastCol = 0;
    for (const [, cellAttrs = '', inner = ''] of body.matchAll(CELL)) {
      const parsed = /^([A-Z]+)(\d+)$/.exec(attribute(cellAttrs, 'r') ?? '');
      const col = columnNumber(parsed?.[1] ?? '');
      if (Number(parsed?.[2]) !== row || !(col > lastCol)) throw lossy();
      lastCol = col;
      const value = /<v\b[^>]*>([\s\S]*?)<\/v>|<is\b[^>]*>([\s\S]*?)<\/is>/.exec(inner);
      const formula = /<f\b/.test(inner);
      if (value === null && !formula) continue;
      const content = `${attribute(cellAttrs, 't') ?? 'n'}|${value?.[1] ?? value?.[2] ?? ''}`;
      cells.set(`${row}:${col}`, { content, formula });
    }
  }
  const merges = [...xml.matchAll(/<mergeCell\b[^>]*>/g)].flatMap(([tag]) => {
    const parsed = /^([A-Z]+)(\d+):([A-Z]+)(\d+)$/.exec(attribute(tag, 'ref') ?? '');
    if (parsed === null) return [];
    const [, left = '', top, right = '', bottom] = parsed;
    return [{
      top: Number(top), bottom: Number(bottom),
      left: columnNumber(left), right: columnNumber(right),
    }];
  });
  return { cells, merges };
}

/**
 * Проверка результата независимо от того, как он получен: объединения не пересекаются, значения
 * оставшихся и новых строк на месте, подпись каждого объединения - в его главной ячейке.
 */
export function verifyRows(source: string, result: string, map: RowMap): void {
  const old = snapshot(source);
  const now = snapshot(result);
  const overlapping = now.merges.some((a, index) =>
    now.merges.some((b, other) =>
      other > index && a.top <= b.bottom && b.top <= a.bottom &&
      a.left <= b.right && b.left <= a.right));
  if (overlapping) throw lossy();
  const around = (row: number, col: number): Snapshot['merges'][number] | undefined =>
    now.merges.find((item) =>
      item.top <= row && row <= item.bottom && item.left <= col && col <= item.right);
  const expect = (row: number, col: number, content: string): void => {
    if (now.cells.get(`${row}:${col}`)?.content !== content) throw lossy();
  };
  const merged = new Set<string>();
  for (const { top, bottom, left, right } of old.merges) {
    for (let row = top; row <= bottom; row += 1) {
      for (let col = left; col <= right; col += 1) merged.add(`${row}:${col}`);
    }
    const label = old.cells.get(`${top}:${left}`);
    if (label === undefined) continue;
    const kept: number[] = [];
    for (let row = top; row <= bottom; row += 1) {
      const moved = map.moved(row);
      if (moved !== undefined) kept.push(moved);
    }
    const own = map.edits.insert.findIndex(({ after, pattern }) =>
      pattern >= top && pattern <= bottom && after >= top - 1 && after <= bottom);
    const member = kept[0] ?? (bottom > top ? map.inserted[own] : undefined);
    if (member === undefined) continue;
    const block = around(member, left);
    if (kept.some((row) => around(row, left) !== block)) throw lossy();
    if (!label.formula) expect(block?.top ?? member, block?.left ?? left, label.content);
  }
  for (const [key, { content, formula }] of old.cells) {
    const [row = 0, col = 0] = key.split(':').map(Number);
    const moved = map.moved(row);
    // Содержимое объединений проверено по подписи, скрытое под ними Excel не показывает
    if (formula || moved === undefined || merged.has(key)) continue;
    // Одиночный раздел, в который вставили строку выше: подпись ушла в верх нового объединения
    const block = now.cells.has(`${moved}:${col}`) ? undefined : around(moved, col);
    expect(block?.top ?? moved, block?.left ?? col, content);
  }
  map.edits.insert.forEach(({ values }, index) => {
    const row = map.inserted[index] ?? 0;
    for (const [col, value] of values) {
      const block = around(row, col);
      if (block !== undefined && (block.top !== row || block.left !== col)) continue;
      expect(row, col, typeof value === 'number'
        ? `n|${value}`
        : `inlineStr|<t xml:space="preserve">${escapeXml(value)}</t>`);
    }
  });
}
