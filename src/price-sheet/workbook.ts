import { DomainError } from '@business-ai/core';
import { columnName, escapeXml } from '../adapters/xlsx-core';
import { zipParts } from '../adapters/zip-parts';
import { readPackageParts } from '../template-blank-tags';
import { editSheetRows, expandShared, type BookParts } from './row-edit';
import type { RowEditResult, RowEdits } from './row-map';
import { columnsOnlyPane } from './row-sheet';
import {
  CELL, ROW, SHEET_DATA, attribute, columnNumber, decodeXml, relsOf, resolveTarget,
} from './row-xml';

export type { RowEditResult, RowEdits, RowInsert } from './row-map';
export { columnNumber };

/**
 * Правка xlsx на месте (жалоба 21.12): меняются только названные ячейки и, если нужна шапка,
 * номера строк. Книга не пересобирается, поэтому картинки, стили, объединения и ширины остаются
 * исходными. Чего код не умеет сдвинуть безопасно (умные таблицы, примечания), то отклоняется с
 * причиной: испорченный прайс хуже отказа.
 */

const WORKBOOK = 'xl/workbook.xml';
const WORKBOOK_RELS = 'xl/_rels/workbook.xml.rels';
const SHARED_STRINGS = 'xl/sharedStrings.xml';
const STYLES = 'xl/styles.xml';
const CONTENT_TYPES = '[Content_Types].xml';
const CALC_CHAIN = 'xl/calcChain.xml';
const MAX_ROW = 1_048_576;

/** Части листа, привязку которых к строкам код не сдвигает. */
const UNSHIFTABLE = /<(?:legacyDrawingHF|tableParts|oleObjects|controls)\b/;
/** Ссылка в формуле: книга, лист и адрес ячейки, области или строк. */
const FORMULA_REF =
  /(?<![\p{L}\p{N}_.\]!$'])(\[[^\]]*\])?(?:'((?:[^']|'')+)'!|([\p{L}\p{N}_.]+)!)?(\$?[A-Z]{1,3}\$?\d+(?::\$?[A-Z]{1,3}\$?\d+)?|\$?\d+:\$?\d+)(?![\p{L}\p{N}_(.!])/gu;
/** Элементы, которые по схеме стоят до `mergeCells`: новый блок вставляется после последнего. */
const BEFORE_MERGE = [
  'sheetData', 'sheetCalcPr', 'sheetProtection', 'protectedRanges', 'scenarios', 'autoFilter',
  'sortState', 'dataConsolidate', 'customSheetViews',
] as const;

/** Значение ячейки: формула видна отдельно, значение - последнее посчитанное Excel. */
export interface SheetCell {
  row: number;
  col: number;
  value: string | number | null;
  style: string | undefined;
  formula: boolean;
}

/** Объединённая область (границы включительно, с 1). */
export interface MergedRange {
  top: number;
  left: number;
  bottom: number;
  right: number;
}

/** Правка одной ячейки. */
export interface CellWrite {
  row: number;
  col: number;
  value: string | number;
  /** Номер стиля; нет - остаётся стиль ячейки. */
  style?: string | undefined;
}

const refuse = (message: string): DomainError => new DomainError('invalid_input', message);

/** Буквы столбца по номеру с 1. */
export const columnLetters = (column: number): string => columnName(column - 1);

/** Текст строки xlsx: все `<t>`, кроме подсказок произношения. */
function textOf(xml: string): string {
  const plain = xml.replace(/<rPh\b[\s\S]*?<\/rPh>/g, '');
  return [...plain.matchAll(/<t\b[^>]*?(?:\/>|>([\s\S]*?)<\/t>)/g)]
    .map((match) => decodeXml(match[1] ?? ''))
    .join('');
}

/** Сдвинуть номера строк в адресе («$A$3:R406», «3:5»); дальше последней строки Excel - предел. */
export function shiftAddress(address: string, by: number): string {
  return address.replace(/(\$?[A-Z]{0,3}\$?)(\d+)/g, (_all, head: string, row: string) =>
    `${head}${Math.min(MAX_ROW, Number(row) + by)}`,
  );
}

/**
 * Сдвинуть в формуле ссылки на лист `sheet`. Ссылки без имени листа относятся к листу самой
 * формулы (`own`). Текст в кавычках, имена функций и ссылки на другие книги не меняются.
 */
export function shiftFormula(formula: string, sheet: string, own: boolean, by: number): string {
  return formula
    .split(/("(?:[^"]|"")*")/)
    .map((piece, index) => {
      if (index % 2 === 1) return piece;
      return piece.replace(
        FORMULA_REF,
        (all: string, book?: string, quoted?: string, plain?: string, address = '') => {
          if (book !== undefined) return all;
          const name = quoted?.replaceAll("''", "'") ?? plain;
          const hit = name === undefined ? own : name.toLowerCase() === sheet.toLowerCase();
          if (!hit) return all;
          return `${all.slice(0, all.length - address.length)}${shiftAddress(address, by)}`;
        },
      );
    })
    .join('');
}

const shiftXmlFormula = (xml: string, sheet: string, own: boolean, by: number): string =>
  escapeXml(shiftFormula(decodeXml(xml), sheet, own, by));

/** Открытая книга: части пакета в памяти, изменённые части пересобираются при `save`. */
export class PriceWorkbook {
  private readonly parts = new Map<string, Uint8Array>();
  private readonly texts = new Map<string, string>();
  private readonly sheetParts = new Map<string, string>();
  private readonly strings: string[];
  /** Видимые листы в порядке книги. */
  readonly sheets: string[] = [];
  /** Скрытые листы: не правятся, но о них сообщается. */
  readonly hiddenSheets: string[] = [];

  constructor(bytes: Uint8Array) {
    try {
      for (const { name, data } of readPackageParts(bytes)) this.parts.set(name, data);
    } catch {
      throw refuse('Файл xlsx повреждён, защищён паролем или слишком большой.');
    }
    const targets = this.relations(WORKBOOK);
    for (const [tag] of this.text(WORKBOOK).matchAll(/<sheet\b[^>]*>/g)) {
      const name = attribute(tag, 'name');
      const part = targets.get(attribute(tag, 'r:id') ?? '')?.part;
      if (name === undefined || part === undefined || !part.includes('worksheets/')) continue;
      this.sheetParts.set(name, part);
      const visible = (attribute(tag, 'state') ?? 'visible') === 'visible';
      (visible ? this.sheets : this.hiddenSheets).push(name);
    }
    if (this.sheets.length === 0) throw refuse('В файле не найдено ни одного листа xlsx.');
    this.strings = this.parts.has(SHARED_STRINGS)
      ? [...this.text(SHARED_STRINGS).matchAll(/<si\b[^>]*?(?:\/>|>([\s\S]*?)<\/si>)/g)].map(
          (match) => textOf(match[1] ?? ''),
        )
      : [];
  }

  /** Непустые и пустые ячейки листа. */
  cells(sheet: string): SheetCell[] {
    const out: SheetCell[] = [];
    this.eachRow(this.sheetData(sheet), (_attrs, body) => {
      for (const [, attrs = '', inner = ''] of body.matchAll(CELL)) {
        const { row, col } = this.address(attrs);
        const type = attribute(attrs, 't') ?? 'n';
        const raw = /<v\b[^>]*>([\s\S]*?)<\/v>/.exec(inner)?.[1];
        let value: string | number | null = null;
        if (type === 'inlineStr') value = textOf(inner);
        else if (raw !== undefined && type === 's') value = this.strings[Number(raw)] ?? '';
        else if (raw !== undefined && type === 'n') value = Number(raw);
        else if (raw !== undefined) value = decodeXml(raw);
        out.push({
          row,
          col,
          value: value === '' ? null : value,
          style: attribute(attrs, 's'),
          formula: /<f\b/.test(inner),
        });
      }
    });
    return out;
  }

  /** Объединённые области листа. */
  merged(sheet: string): MergedRange[] {
    return [...this.sheetXml(sheet).matchAll(/<mergeCell\b[^>]*>/g)].flatMap(([tag]) => {
      const parsed = /^([A-Z]+)(\d+):([A-Z]+)(\d+)$/.exec(attribute(tag, 'ref') ?? '');
      if (parsed === null) return [];
      const [, left = '', top, right = '', bottom] = parsed;
      return [{
        top: Number(top),
        left: columnNumber(left),
        bottom: Number(bottom),
        right: columnNumber(right),
      }];
    });
  }

  /** Ширина столбцов листа в знаках (по `cols`; без записи - обычная ширина Excel). */
  widthOf(sheet: string, left: number, right: number): number {
    const DEFAULT_WIDTH = 9;
    const widths = [...this.sheetXml(sheet).matchAll(/<col\b[^>]*>/g)].map(([tag]) => ({
      min: Number(attribute(tag, 'min')),
      max: Number(attribute(tag, 'max')),
      width: attribute(tag, 'hidden') === '1' ? 0 : Number(attribute(tag, 'width') ?? DEFAULT_WIDTH),
    }));
    let total = 0;
    for (let col = left; col <= right; col += 1) {
      total += widths.find(({ min, max }) => min <= col && col <= max)?.width ?? DEFAULT_WIDTH;
    }
    return total;
  }

  /** Записать значения. Формула в целевой ячейке заменяется числом. */
  write(sheet: string, writes: readonly CellWrite[]): void {
    const byRow = new Map<number, Map<number, CellWrite>>();
    for (const item of writes) {
      const row = byRow.get(item.row) ?? new Map<number, CellWrite>();
      byRow.set(item.row, row.set(item.col, item));
    }
    const rows: Array<{ row: number; xml: string }> = [];
    this.eachRow(this.sheetData(sheet), (attrs, body, xml) => {
      const row = Number(attribute(attrs, 'r'));
      const edits = byRow.get(row);
      byRow.delete(row);
      rows.push({ row, xml: edits === undefined ? xml : this.rowXml(attrs, body, edits) });
    });
    for (const [row, edits] of byRow) {
      rows.push({ row, xml: this.rowXml(` r="${row}"`, '', edits) });
    }
    rows.sort((a, b) => a.row - b.row);
    const data = `<sheetData>${rows.map(({ xml }) => xml).join('')}</sheetData>`;
    this.checkSharedFormulas(data);
    this.setSheet(sheet, this.sheetXml(sheet).replace(SHEET_DATA, () => data));
    this.growDimension(sheet, writes);
    this.recalculateOnOpen();
  }

  /**
   * Вставить строки текста над таблицей. Всё содержимое листа (ячейки, объединения, фильтр,
   * ссылки, условное оформление, картинки) сдвигается вниз; ссылки на лист правятся во всей книге.
   *
   * @returns снято ли закрепление строк: с длинной шапкой оно заняло бы весь экран.
   */
  insertTop(
    sheet: string,
    lines: ReadonlyArray<{ text: string; bold: boolean; height: number }>,
    left: number,
    right: number,
  ): { freezeRemoved: boolean } {
    const by = lines.length;
    const part = this.partOf(sheet);
    const source = this.sheetXml(sheet);
    if (UNSHIFTABLE.test(source)) {
      throw refuse(
        `Лист «${sheet}» содержит умную таблицу или элементы управления: вставить ` +
          'строки над таблицей без потерь нельзя. Попросите файл без них.',
      );
    }
    const relations = [...this.relations(part).values()];
    if (relations.some(({ type }) => type.endsWith('/pivotTable'))) {
      throw refuse(`На листе «${sheet}» сводная таблица: вставить строки над ней нельзя.`);
    }
    const drawings = relations.filter(({ type }) => type.endsWith('/drawing'));
    if (drawings.some((item) => /<(?:\w+:)?absoluteAnchor\b/.test(this.text(item.part)))) {
      throw refuse(`На листе «${sheet}» есть картинка без привязки к ячейке: шапка её сместит.`);
    }
    const comments = relations.filter(({ type }) => type.endsWith('/comments'));
    const legacy = relations.filter(({ type }) => type.endsWith('/vmlDrawing'));
    // В старом рисунке бывают кнопки и списки: их привязку код не знает, примечания - знает
    if (
      relations.some(({ type }) => type.endsWith('/threadedComment')) ||
      legacy.some(({ part: item }) => /ObjectType="(?!Note")/.test(this.text(item)))
    ) {
      throw refuse(`На листе «${sheet}» есть элементы управления: вставить строки над ними нельзя.`);
    }
    const styles = this.addTextStyles();
    const [head = '', tail = ''] = source.split(SHEET_DATA);
    const freezeRemoved = /<pane\b[^>]*\bySplit="[^"]*"[^>]*state="frozen/.test(head);
    const shifted = this.shiftRows(this.sheetData(sheet), sheet, by);
    const added = lines
      .map(({ text, bold, height }, index) => {
        const row = index + 1;
        const cell = this.cellXml(row, left, text, bold ? styles.title : styles.text);
        return `<row r="${row}" ht="${height}" customHeight="1">${cell}</row>`;
      })
      .join('');
    const merges = lines
      .map((_line, index) => `${columnLetters(left)}${index + 1}:${columnLetters(right)}${index + 1}`)
      .filter(() => right > left);
    const newHead = freezeRemoved
      ? head.replace(/<pane\b[^>]*\/>/, columnsOnlyPane).replace(/<selection\b[^>]*\/>/g, '')
      : head;
    const body =
      `${this.shiftAttributes(newHead, sheet, by)}<sheetData>${added}${shifted}</sheetData>` +
      this.shiftAttributes(tail, sheet, by);
    this.setSheet(sheet, withMerges(body, merges));
    for (const item of drawings) this.shiftDrawing(item.part, by);
    for (const item of comments) this.shiftComments(item.part, by);
    for (const item of legacy) this.shiftNotes(item.part, by);
    this.shiftReferences(sheet, by);
    this.growDimension(sheet, [{ row: 1, col: left, value: '' }]);
    return { freezeRemoved };
  }

  /**
   * Удалить и вставить строки листа (все номера - по листу до правки). Всё привязанное к строкам
   * переезжает вместе с ними; при отказе книга не меняется.
   */
  editRows(sheet: string, edits: RowEdits): RowEditResult {
    const parts = new Map(this.parts);
    const texts = new Map(this.texts);
    const book: BookParts = {
      sheetParts: this.sheetParts,
      names: () => [...this.parts.keys()],
      text: (part) => this.text(part),
      setText: (part, text) => void this.texts.set(part, text),
      remove: (part) => {
        this.parts.delete(part);
        this.texts.delete(part);
      },
      relations: (part) => this.relations(part),
    };
    try {
      const result = editSheetRows(book, sheet, edits);
      this.recalculateOnOpen();
      return result;
    } catch (error) {
      for (const [target, saved] of [[this.parts, parts], [this.texts, texts]] as const) {
        target.clear();
        // Порядок частей в архиве сохраняется
        for (const [key, value] of saved) (target as Map<string, unknown>).set(key, value);
      }
      throw error;
    }
  }

  /** Текст формулы ячейки без `=`; общая формула развёрнута. */
  formulaOf(sheet: string, row: number, col: number): string | undefined {
    const address = `${columnLetters(col)}${row}`;
    const cell = new RegExp(`<c\\b[^>]*?\\sr="${address}"[^>]*?(?:/>|>([\\s\\S]*?)</c>)`);
    const xml = this.sheetXml(sheet);
    let inner = cell.exec(xml)?.[1];
    if (inner?.includes('t="shared"') === true) inner = cell.exec(expandShared(xml))?.[1];
    const text = /<f\b[^>]*?(?<!\/)>([\s\S]*?)<\/f>/.exec(inner ?? '')?.[1];
    return text === undefined ? undefined : decodeXml(text);
  }

  /** Собрать файл: неизменённые части - прежние байты. */
  save(): Uint8Array<ArrayBuffer> {
    const encoder = new TextEncoder();
    const out = [...this.parts].map(([name, data]): [string, Uint8Array] => {
      const text = this.texts.get(name);
      return [name, text === undefined ? data : encoder.encode(text)];
    });
    return new Uint8Array(zipParts(out));
  }

  private text(part: string): string {
    const known = this.texts.get(part);
    if (known !== undefined) return known;
    const data = this.parts.get(part);
    if (data === undefined) throw refuse('Файл не похож на обычную книгу xlsx.');
    const text = new TextDecoder().decode(data);
    // Буквенный префикс у всех элементов (`<x:row>`) пишут редкие выгрузки: их код не правит.
    if (part.includes('worksheets/sheet') && !/<worksheet\b/.test(text)) {
      throw refuse('Лист записан в необычном виде: пересохраните файл в Excel и пришлите снова.');
    }
    this.texts.set(part, text);
    return text;
  }

  private partOf(sheet: string): string {
    const part = this.sheetParts.get(sheet);
    if (part === undefined) throw refuse(`В файле нет листа «${sheet}».`);
    return part;
  }

  private sheetXml(sheet: string): string {
    return this.text(this.partOf(sheet));
  }

  private setSheet(sheet: string, xml: string): void {
    this.texts.set(this.partOf(sheet), xml);
  }

  private sheetData(sheet: string): string {
    return SHEET_DATA.exec(this.sheetXml(sheet))?.[0] ?? '';
  }

  private relations(part: string): Map<string, { part: string; type: string }> {
    const rels = relsOf(part);
    const out = new Map<string, { part: string; type: string }>();
    if (!this.parts.has(rels)) return out;
    for (const [tag] of this.text(rels).matchAll(/<Relationship\b[^>]*>/g)) {
      if (attribute(tag, 'TargetMode') === 'External') continue;
      out.set(attribute(tag, 'Id') ?? '', {
        part: resolveTarget(part, attribute(tag, 'Target') ?? ''),
        type: attribute(tag, 'Type') ?? '',
      });
    }
    return out;
  }

  private eachRow(
    data: string,
    visit: (attrs: string, body: string, xml: string) => void,
  ): void {
    for (const [xml, attrs = '', body = ''] of data.matchAll(ROW)) {
      if (attribute(attrs, 'r') === undefined) {
        throw refuse('В листе не записаны номера строк: пересохраните файл в Excel.');
      }
      visit(attrs, body, xml);
    }
  }

  private address(attrs: string): { row: number; col: number } {
    const parsed = /^([A-Z]+)(\d+)$/.exec(attribute(attrs, 'r') ?? '');
    if (parsed === null) {
      throw refuse('В листе не записаны адреса ячеек: пересохраните файл в Excel.');
    }
    return { row: Number(parsed[2]), col: columnNumber(parsed[1] ?? '') };
  }

  private cellXml(row: number, col: number, value: string | number, style?: string): string {
    const styled = style === undefined ? '' : ` s="${style}"`;
    const open = `<c r="${columnLetters(col)}${row}"${styled}`;
    if (typeof value === 'number') return `${open}><v>${value}</v></c>`;
    return `${open} t="inlineStr"><is><t xml:space="preserve">${escapeXml(value)}</t></is></c>`;
  }

  private rowXml(attrs: string, body: string, edits: ReadonlyMap<number, CellWrite>): string {
    const cells = new Map<number, string>();
    for (const [xml, cellAttrs = ''] of body.matchAll(CELL)) {
      const { row, col } = this.address(cellAttrs);
      const edit = edits.get(col);
      cells.set(
        col,
        edit === undefined
          ? xml
          : this.cellXml(row, col, edit.value, edit.style ?? attribute(cellAttrs, 's')),
      );
    }
    for (const [col, edit] of edits) {
      if (!cells.has(col)) cells.set(col, this.cellXml(edit.row, col, edit.value, edit.style));
    }
    const ordered = [...cells].sort(([a], [b]) => a - b).map(([, xml]) => xml);
    // `spans` - подсказка Excel о занятых столбцах: с новым столбцом она неверна, без неё можно
    return `<row${attrs.replace(/\sspans="[^"]*"/, '')}>${ordered.join('')}</row>`;
  }

  /** Общая формула без своей главной ячейки в Excel не читается. */
  private checkSharedFormulas(data: string): void {
    const masters = new Set<string>();
    const used = new Set<string>();
    for (const [tag] of data.matchAll(/<f\b[^>]*\bt="shared"[^>]*>/g)) {
      const id = attribute(tag, 'si') ?? '';
      used.add(id);
      if (attribute(tag, 'ref') !== undefined) masters.add(id);
    }
    if ([...used].some((id) => !masters.has(id))) {
      throw refuse(
        'В этом столбце общие формулы, и часть строк в расчёт не попала: запишите результат в ' +
          'другой столбец.',
      );
    }
  }

  private shiftRows(data: string, sheet: string, by: number): string {
    const rows: string[] = [];
    this.eachRow(data, (attrs, body) => {
      const cells = body
        .replace(/(<c\b[^>]*?\sr=")([A-Z]+\d+)"/g, (_all, head: string, ref: string) =>
          `${head}${shiftAddress(ref, by)}"`)
        .replace(
          /<f\b([^>]*?)(?:\/>|>([\s\S]*?)<\/f>)/g,
          (_all, formulaAttrs: string, inner?: string) => {
            const moved = formulaAttrs.replace(/(\sref=")([^"]*)"/, (_ref, head: string, ref: string) =>
              `${head}${shiftAddress(ref, by)}"`);
            if (inner === undefined) return `<f${moved}/>`;
            return `<f${moved}>${shiftXmlFormula(inner, sheet, true, by)}</f>`;
          },
        );
      const moved = attrs.replace(/(\sr=")(\d+)"/, (_all, head: string, row: string) =>
        `${head}${Number(row) + by}"`);
      rows.push(`<row${moved}>${cells}</row>`);
    });
    return rows.join('');
  }

  /** Адреса вне `sheetData`: объединения, фильтр, проверки, условное оформление, разрывы. */
  private shiftAttributes(xml: string, sheet: string, by: number): string {
    return xml
      .replace(
        /(\s(?:ref|sqref|topLeftCell|activeCell)=")([^"]*)"/g,
        (_all, head: string, refs: string) => `${head}${shiftAddress(refs, by)}"`,
      )
      .replace(/<rowBreaks\b[\s\S]*?<\/rowBreaks>/g, (block) =>
        block.replace(/(\sid=")(\d+)"/g, (_all, head: string, row: string) =>
          `${head}${Number(row) + by}"`),
      )
      .replace(/(<(?:\w+:)?sqref>)([^<]*)</g, (_all, open: string, refs: string) =>
        `${open}${shiftAddress(refs, by)}<`)
      .replace(
        /(<(formula|formula1|formula2|\w+:f)>)([^<]*)</g,
        (_all, open: string, _name: string, inner: string) =>
          `${open}${shiftXmlFormula(inner, sheet, true, by)}<`,
      );
  }

  /** Примечания привязаны к ячейке дважды: адресом и рамкой в старом рисунке. */
  private shiftComments(part: string, by: number): void {
    this.texts.set(
      part,
      this.text(part).replace(
        /(<comment\b[^>]*?\sref="[A-Z]+)(\d+)"/g,
        (_all, open: string, row: string) => `${open}${Number(row) + by}"`,
      ),
    );
  }

  private shiftNotes(part: string, by: number): void {
    const moved = this.text(part)
      .replace(/(<x:Row>\s*)(\d+)/g, (_all, open: string, row: string) =>
        `${open}${Number(row) + by}`)
      .replace(/(<x:Anchor>)([^<]*)/g, (_all, open: string, value: string) => {
        // Левый столбец, отступ, верхняя строка, отступ, правый столбец, отступ, нижняя строка
        const cells = value.split(',').map((item) => item.trim());
        for (const index of [2, 6]) cells[index] = String(Number(cells[index] ?? 0) + by);
        return `${open}${cells.join(', ')}`;
      });
    this.texts.set(part, moved);
  }

  private shiftDrawing(part: string, by: number): void {
    const moved = this.text(part).replace(
      /(<(\w+:)?row>)(\d+)(<\/(?:\w+:)?row>)/g,
      (_all, open: string, _prefix: string | undefined, row: string, close: string) =>
        `${open}${Number(row) + by}${close}`,
    );
    this.texts.set(part, moved);
  }

  /** Ссылки на сдвинутый лист из остальной книги: имена, формулы, гиперссылки, диаграммы. */
  private shiftReferences(sheet: string, by: number): void {
    const book = this.text(WORKBOOK).replace(
      /(<definedName\b[^>]*>)([^<]*)</g,
      (_all, open: string, inner: string) => `${open}${shiftXmlFormula(inner, sheet, false, by)}<`,
    );
    this.texts.set(WORKBOOK, book);
    for (const [name, part] of this.sheetParts) {
      const own = name === sheet;
      let xml = this.text(part).replace(/<hyperlink\b[^>]*>/g, (tag) =>
        tag.replace(/(\slocation=")([^"]*)"/, (_all, head: string, target: string) =>
          `${head}${escapeXml(shiftLocation(decodeXml(target), sheet, own, by))}"`),
      );
      if (!own) {
        xml = xml.replace(
          /(<(?:f|formula|formula1|formula2|\w+:f)\b[^>/]*>)([^<]*)</g,
          (_all, open: string, inner: string) =>
            `${open}${shiftXmlFormula(inner, sheet, false, by)}<`,
        );
      }
      this.texts.set(part, xml);
    }
    for (const part of this.parts.keys()) {
      if (!/^xl\/charts\/chart[^/]*\.xml$/.test(part)) continue;
      const xml = this.text(part).replace(
        /(<(?:\w+:)?f>)([^<]*)</g,
        (_all, open: string, inner: string) =>
          `${open}${shiftXmlFormula(inner, sheet, false, by)}<`,
      );
      this.texts.set(part, xml);
    }
    this.recalculateOnOpen();
  }

  /** Порядок расчёта Excel построит заново; при формулах просим пересчитать книгу при открытии. */
  private recalculateOnOpen(): void {
    const formulas = [...this.sheetParts.values()].some((part) => /<f\b/.test(this.text(part)));
    if (formulas) {
      const book = this.text(WORKBOOK);
      const marked = /<calcPr\b/.test(book)
        ? book.replace(/<calcPr\b((?:(?!fullCalcOnLoad)[^>])*?)(\/?)>/, '<calcPr$1 fullCalcOnLoad="1"$2>')
        : book;
      this.texts.set(WORKBOOK, marked);
    }
    if (!this.parts.has(CALC_CHAIN)) return;
    this.parts.delete(CALC_CHAIN);
    this.texts.set(
      CONTENT_TYPES,
      this.text(CONTENT_TYPES).replace(/<Override\b[^>]*calcChain\.xml"[^>]*>/, ''),
    );
    this.texts.set(
      WORKBOOK_RELS,
      this.text(WORKBOOK_RELS).replace(/<Relationship\b[^>]*calcChain\.xml"[^>]*>/, ''),
    );
  }

  private growDimension(sheet: string, writes: readonly CellWrite[]): void {
    const xml = this.sheetXml(sheet).replace(
      /(<dimension\b[^>]*\sref=")([A-Z]+)(\d+)(?::([A-Z]+)(\d+))?"/,
      (_all, head: string, left: string, top: string, right?: string, bottom?: string) => {
        const box = {
          left: columnNumber(left),
          top: Number(top),
          right: columnNumber(right ?? left),
          bottom: Number(bottom ?? top),
        };
        for (const { row, col } of writes) {
          box.left = Math.min(box.left, col);
          box.top = Math.min(box.top, row);
          box.right = Math.max(box.right, col);
          box.bottom = Math.max(box.bottom, row);
        }
        const from = `${columnLetters(box.left)}${box.top}`;
        return `${head}${from}:${columnLetters(box.right)}${box.bottom}"`;
      },
    );
    this.setSheet(sheet, xml);
  }

  /** Дописать в конец стилей два вида текста шапки; номера прежних стилей не меняются. */
  private addTextStyles(): { title: string; text: string } {
    const xml = this.text(STYLES);
    const fonts = /<fonts\b[^>]*>([\s\S]*?)<\/fonts>/.exec(xml);
    const formats = /<cellXfs\b[^>]*>([\s\S]*?)<\/cellXfs>/.exec(xml);
    if (fonts === null || formats === null) throw refuse('Стили файла записаны в необычном виде.');
    const fontCount = [...(fonts[1] ?? '').matchAll(/<font\b/g)].length;
    const formatCount = [...(formats[1] ?? '').matchAll(/<xf\b/g)].length;
    const font = (bold: string, size: number): string =>
      `<font>${bold}<sz val="${size}"/><name val="Calibri"/></font>`;
    const format = (id: number): string =>
      `<xf numFmtId="0" fontId="${id}" fillId="0" borderId="0" xfId="0" applyFont="1" ` +
      'applyAlignment="1"><alignment horizontal="left" vertical="top" wrapText="1"/></xf>';
    const TITLE_SIZE = 14;
    const TEXT_SIZE = 11;
    this.texts.set(
      STYLES,
      xml
        .replace(
          fonts[0],
          () =>
            `<fonts count="${fontCount + 2}">${fonts[1]}` +
            `${font('<b/>', TITLE_SIZE)}${font('', TEXT_SIZE)}</fonts>`,
        )
        .replace(
          formats[0],
          () =>
            `<cellXfs count="${formatCount + 2}">${formats[1]}` +
            `${format(fontCount)}${format(fontCount + 1)}</cellXfs>`,
        ),
    );
    return { title: String(formatCount), text: String(formatCount + 1) };
  }
}

/** Цель гиперссылки внутри книги: «Лист1!A5» или «Лист1!R5C1». */
function shiftLocation(target: string, sheet: string, own: boolean, by: number): string {
  const bang = target.lastIndexOf('!');
  const name = target.slice(0, Math.max(0, bang)).replace(/^'|'$/g, '').replaceAll("''", "'");
  const hit = bang < 0 ? own : name.toLowerCase() === sheet.toLowerCase();
  if (!hit) return target;
  const address = target.slice(bang + 1);
  const absolute = /^R(\d+)C(\d+)$/.exec(address);
  if (absolute !== null) {
    return `${target.slice(0, bang + 1)}R${Number(absolute[1]) + by}C${absolute[2]}`;
  }
  if (!/^\$?[A-Z]{1,3}\$?\d+(?::\$?[A-Z]{1,3}\$?\d+)?$/.test(address)) return target;
  return `${target.slice(0, bang + 1)}${shiftAddress(address, by)}`;
}

/** Добавить объединения строк шапки к уже имеющимся. */
function withMerges(xml: string, refs: readonly string[]): string {
  if (refs.length === 0) return xml;
  const added = refs.map((ref) => `<mergeCell ref="${ref}"/>`).join('');
  const existing = /<mergeCells\b[^>]*>([\s\S]*?)<\/mergeCells>/.exec(xml);
  if (existing !== null) {
    const count = [...(existing[1] ?? '').matchAll(/<mergeCell\b/g)].length + refs.length;
    return xml.replace(
      existing[0],
      () => `<mergeCells count="${count}">${added}${existing[1]}</mergeCells>`,
    );
  }
  let at = 0;
  for (const name of BEFORE_MERGE) {
    const closed = xml.lastIndexOf(`</${name}>`);
    if (closed >= 0) at = Math.max(at, closed + name.length + 3);
    const single = new RegExp(`<${name}\\b[^>]*/>`).exec(xml);
    if (single !== null) at = Math.max(at, single.index + single[0].length);
  }
  return `${xml.slice(0, at)}<mergeCells count="${refs.length}">${added}</mergeCells>${xml.slice(at)}`;
}
