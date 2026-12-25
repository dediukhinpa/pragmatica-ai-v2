import { describe, expect, test } from 'bun:test';
import { zipTextParts } from '../../src/adapters/zip-parts';
import { PriceWorkbook, type RowEdits, type RowInsert } from '../../src/price-sheet/workbook';
import { partText } from './price-sheet-fixture';

/** Пакет 227: удаление и вставка строк на месте. Книги синтетические, проверяется XML частей. */

const NS = 'xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"';
const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const PACKAGE = 'http://schemas.openxmlformats.org/package/2006/relationships';
const SHEET = 'xl/worksheets/sheet1.xml';
const EMU = 12_700;
const HEIGHT = 20;

const relations = (items: ReadonlyArray<[id: string, type: string, target: string]>): string =>
  `<Relationships xmlns="${PACKAGE}">` +
  items.map(([id, type, target]) =>
    `<Relationship Id="${id}" Type="${REL}/${type}" Target="${target}"/>`).join('') +
  '</Relationships>';

const str = (ref: string, value: string, style = 1): string =>
  `<c r="${ref}" s="${style}" t="inlineStr"><is><t>${value}</t></is></c>`;
const num = (ref: string, value: number): string => `<c r="${ref}" s="2"><v>${value}</v></c>`;
const fx = (ref: string, formula: string, value: number): string =>
  `<c r="${ref}" s="2"><f>${formula}</f><v>${value}</v></c>`;
const row = (number: number, cells: string, extra = ''): string =>
  `<row r="${number}" ht="${HEIGHT}" customHeight="1"${extra}>${cells}</row>`;

interface Anchor {
  /** Строка с 0 и отступ, пункты. */
  from: [number, number];
  to: [number, number];
  id: string;
  /** Столбец с 0. */
  col?: number;
}

const marker = (name: string, [line, offset]: [number, number], col = 1): string =>
  `<xdr:${name}><xdr:col>${col}</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>${line}</xdr:row>` +
  `<xdr:rowOff>${offset * EMU}</xdr:rowOff></xdr:${name}>`;

const anchor = ({ from, to, id, col }: Anchor): string =>
  `<xdr:twoCellAnchor>${marker('from', from, col)}${marker('to', to, col)}<xdr:pic><xdr:blipFill>` +
  `<a:blip r:embed="${id}"/></xdr:blipFill><xdr:spPr><a:xfrm><a:ext cx="100000" cy="200000"/>` +
  '</a:xfrm></xdr:spPr></xdr:pic><xdr:clientData/></xdr:twoCellAnchor>';

interface Book {
  rows: string;
  tail?: string;
  head?: string;
  names?: string;
  second?: string;
  anchors?: Anchor[];
  extra?: Array<[string, string]>;
  sheetRels?: Array<[string, string, string]>;
}

function workbook(spec: Book): Uint8Array {
  const anchors = spec.anchors ?? [];
  const drawing = anchors.length === 0 ? '' : '<drawing r:id="rId1"/>';
  const parts: Array<[string, string]> = [
    ['[Content_Types].xml', '<Types/>'],
    ['xl/workbook.xml',
      `<workbook ${NS} xmlns:r="${REL}"><sheets><sheet name="Прайс" sheetId="1" r:id="rId1"/>` +
      '<sheet name="Итоги" sheetId="2" r:id="rId2"/></sheets>' +
      `${spec.names === undefined ? '' : `<definedNames>${spec.names}</definedNames>`}` +
      '<calcPr calcId="1"/></workbook>'],
    ['xl/_rels/workbook.xml.rels', relations([
      ['rId1', 'worksheet', 'worksheets/sheet1.xml'],
      ['rId2', 'worksheet', 'worksheets/sheet2.xml'],
    ])],
    [SHEET,
      `<worksheet ${NS} xmlns:r="${REL}">${spec.head ?? ''}<sheetData>${spec.rows}</sheetData>` +
      `${spec.tail ?? ''}${drawing}</worksheet>`],
    ['xl/worksheets/sheet2.xml',
      `<worksheet ${NS}><sheetData>${spec.second ?? ''}</sheetData></worksheet>`],
    ['xl/worksheets/_rels/sheet1.xml.rels', relations([
      ...(anchors.length === 0 ? [] : [['rId1', 'drawing', '../drawings/drawing1.xml'] as
        [string, string, string]]),
      ...(spec.sheetRels ?? []),
    ])],
  ];
  if (anchors.length > 0) {
    parts.push(
      ['xl/drawings/drawing1.xml', `<xdr:wsDr>${anchors.map(anchor).join('')}</xdr:wsDr>`],
      ['xl/drawings/_rels/drawing1.xml.rels', relations(
        [...new Set(anchors.map(({ id }) => id))].map((id) =>
          [id, 'image', `../media/${id}.png`]))],
      ...[...new Set(anchors.map(({ id }) => id))].map(
        (id): [string, string] => [`xl/media/${id}.png`, `bytes-${id}`]),
    );
  }
  // Последними: часть из `extra` заменяет одноимённую
  parts.push(...(spec.extra ?? []));
  return new Uint8Array(zipTextParts([...new Map(parts)]));
}

const edits = (remove: number[], insert: RowInsert[] = []): RowEdits =>
  ({ remove: new Set(remove), insert });
const add = (
  after: number, pattern: number, values: Array<[number, string | number]>, formulas: number[] = [],
): RowInsert => ({ after, pattern, values: new Map(values), formulas: new Set(formulas) });

/** Прайс: шапка, два раздела (A2:A4 и A5:A6), итог в строке 7. Цена C, кол-во D, сумма E. */
function price(more: Partial<Book> = {}): Uint8Array {
  const item = (number: number, section: string): string =>
    row(number,
      (section === '' ? `<c r="A${number}" s="3"/>` : str(`A${number}`, section, 3)) +
      str(`B${number}`, `Товар ${number}`) + num(`C${number}`, number * 10) +
      num(`D${number}`, 2) + fx(`E${number}`, `C${number}*D${number}`, number * 20));
  return workbook({
    rows:
      row(1, str('A1', 'Раздел') + str('B1', 'Название')) +
      item(2, 'Чай') + item(3, '') + item(4, '') + item(5, 'Кофе') + item(6, '') +
      row(7, str('B7', 'Итого') + fx('E7', 'SUM(E2:E6)', 400)),
    tail: '<mergeCells count="2"><mergeCell ref="A2:A4"/><mergeCell ref="A5:A6"/></mergeCells>',
    ...more,
  });
}

function run(bytes: Uint8Array, change: RowEdits) {
  const book = new PriceWorkbook(bytes);
  const result = book.editRows('Прайс', change);
  const saved = book.save();
  return { result, bytes: saved, book: new PriceWorkbook(saved), sheet: partText(saved, SHEET) };
}

const values = (book: PriceWorkbook, col: number): Array<[number, unknown]> =>
  book.cells('Прайс').filter((cell) => cell.col === col).map((cell) => [cell.row, cell.value]);

describe('editRows: удаление', () => {
  test('строки, объединения, формулы и итог переезжают; подпись раздела сохраняется', () => {
    const { result, book, sheet } = run(price(), edits([2, 6]));
    expect(values(book, 2)).toEqual([
      [1, 'Название'], [2, 'Товар 3'], [3, 'Товар 4'], [4, 'Товар 5'], [5, 'Итого'],
    ]);
    expect([...result.moved]).toEqual([[1, 1], [3, 2], [4, 3], [5, 4], [7, 5]]);
    expect(sheet).toContain('<mergeCells count="1"><mergeCell ref="A2:A3"/></mergeCells>');
    expect(values(book, 1)).toEqual(
      [[1, 'Раздел'], [2, 'Чай'], [3, null], [4, 'Кофе']]);
    expect(sheet).toContain('<c r="A2" s="3" t="inlineStr">');
    expect(book.formulaOf('Прайс', 2, 5)).toBe('C2*D2');
    expect(book.formulaOf('Прайс', 5, 5)).toBe('SUM(E2:E4)');
    expect(values(book, 5)).toContainEqual([5, 240]);
  });

  test('раздел удалён целиком - объединения и пустого контейнера нет', () => {
    const { sheet } = run(price(), edits([2, 3, 4, 5, 6]));
    expect(sheet).not.toContain('mergeCell');
    expect(sheet).toContain('<row r="2" ht="20" customHeight="1"><c r="B2"');
  });

  test('ссылка только на удалённую строку - значение; слагаемое суммы убирается', () => {
    const second = row(1,
      fx('A1', "'Прайс'!C3", 30) + fx('B1', 'Прайс!C3*2', 60) + fx('C1', 'Прайс!C3+Прайс!C5', 80) +
      fx('D1', 'SUM(Прайс!E2:E6)', 400) + fx('E1', 'Прайс!$C$6', 60));
    const { result, bytes } = run(price({ second }), edits([3]));
    const other = partText(bytes, 'xl/worksheets/sheet2.xml');
    expect(other).toContain('<c r="A1" s="2"><v>30</v></c>');
    expect(other).toContain('<c r="B1" s="2"><v>60</v></c>');
    expect(other).toContain('<f>Прайс!C4</f>');
    expect(other).toContain('<f>SUM(Прайс!E2:E5)</f>');
    expect(other).toContain('<f>Прайс!$C$5</f>');
    expect(result.frozen).toEqual([
      { sheet: 'Итоги', address: 'A1' }, { sheet: 'Итоги', address: 'B1' },
    ]);
    expect(other).not.toContain('#REF');
  });

  test('общие формулы развёрнуты со сдвигом строк и столбцов, $ на месте', () => {
    const shared = (ref: string, body: string): string => `<c r="${ref}">${body}<v>0</v></c>`;
    const rows =
      row(1, num('A1', 5)) +
      row(2, shared('B2', '<f t="shared" ref="B2:C3" si="0">A1+$A$1+A:A+SUM($1:1)</f>') +
        shared('C2', '<f t="shared" si="0"/>')) +
      row(3, shared('B3', '<f t="shared" si="0"/>') + shared('C3', '<f t="shared" si="0"/>'));
    const book = new PriceWorkbook(workbook({ rows }));
    expect(book.formulaOf('Прайс', 3, 3)).toBe('B2+$A$1+B:B+SUM($1:2)');
    const out = run(workbook({ rows }), edits([3]));
    expect(out.book.formulaOf('Прайс', 2, 3)).toBe('B1+$A$1+B:B+SUM($1:1)');
    expect(out.sheet).not.toContain('shared');
  });

  test('имена, правила, проверки, фильтр, ссылки, разрывы, закрепление, выделение', () => {
    const names =
      '<definedName name="_xlnm.Print_Area" localSheetId="0">Прайс!$A$1:$E$7</definedName>' +
      '<definedName name="one">Прайс!$C$3</definedName>' +
      '<definedName name="two">Прайс!$C$3,Прайс!$C$5</definedName>';
    const head =
      '<sheetViews><sheetView workbookViewId="0"><pane ySplit="3" topLeftCell="A4" ' +
      'state="frozen"/><selection activeCell="B6" sqref="B6"/></sheetView></sheetViews>';
    const tail =
      '<autoFilter ref="A1:E6"/><conditionalFormatting sqref="C2:C6"><cfRule type="expression">' +
      '<formula>$C2&gt;$D$5</formula></cfRule></conditionalFormatting>' +
      '<conditionalFormatting sqref="D3"><cfRule><formula>1</formula></cfRule>' +
      '</conditionalFormatting><dataValidations count="1"><dataValidation sqref="D3">' +
      '<formula1>$C$2</formula1></dataValidation></dataValidations>' +
      '<hyperlinks><hyperlink ref="B3" location="Прайс!A3"/>' +
      '<hyperlink ref="B5" location="Прайс!R6C2"/></hyperlinks>' +
      '<rowBreaks count="2" manualBreakCount="2"><brk id="3"/><brk id="6"/></rowBreaks>' +
      '<ignoredErrors><ignoredError sqref="E3" formula="1"/></ignoredErrors>';
    const { sheet, bytes } = run(price({ names, head, tail }), edits([3]));
    const book = partText(bytes, 'xl/workbook.xml');
    expect(book).toContain('Прайс!$A$1:$E$6');
    expect(book).not.toContain('name="one"');
    expect(book).toContain('<definedName name="two">Прайс!$C$4</definedName>');
    expect(sheet).toContain('ySplit="2" topLeftCell="A3"');
    expect(sheet).toContain('activeCell="B5" sqref="B5"');
    expect(sheet).toContain('<autoFilter ref="A1:E5"/>');
    expect(sheet).toContain('<conditionalFormatting sqref="C2:C5">');
    expect(sheet).toContain('<formula>$C2&gt;$D$4</formula>');
    expect(sheet).not.toContain('sqref="D3"');
    expect(sheet).not.toContain('dataValidation');
    expect(sheet).toContain('<hyperlinks><hyperlink ref="B4" location="Прайс!R5C2"/></hyperlinks>');
    expect(sheet).toContain('<rowBreaks count="2" manualBreakCount="2"><brk id="2"/><brk id="5"/>');
    expect(sheet).not.toContain('ignoredError');
  });

  test('примечания удалённых строк убраны, остальные переезжают', () => {
    const note = (line: number): string =>
      '<v:shape id="s"><x:ClientData ObjectType="Note">' +
      `<x:Anchor>3, 0, ${line}, 0, 4, 0, ${line + 2}, 0</x:Anchor><x:Row>${line}</x:Row>` +
      '</x:ClientData></v:shape>';
    const { bytes } = run(price({
      sheetRels: [['rId2', 'vmlDrawing', '../drawings/v.vml'], ['rId3', 'comments', '../c.xml']],
      extra: [
        ['xl/drawings/v.vml', `<xml>${note(2)}${note(4)}</xml>`],
        ['xl/c.xml', '<comments><commentList><comment ref="C3"><text/></comment>' +
          '<comment ref="C5"><text/></comment></commentList></comments>'],
      ],
    }), edits([3]));
    expect(partText(bytes, 'xl/c.xml')).toBe(
      '<comments><commentList><comment ref="C4"><text/></comment></commentList></comments>');
    expect(partText(bytes, 'xl/drawings/v.vml')).toBe(
      `<xml>${note(3)}</xml>`);
  });
});

describe('editRows: картинки', () => {
  const photo = (line: number, id: string): Anchor =>
    ({ from: [line, 1], to: [line, 19], id });

  test('снимок удалённой строки уходит с файлом, общий файл остаётся', () => {
    const anchors = [photo(1, 'a'), photo(2, 'b'), photo(3, 'a'), photo(4, 'c')];
    const { result, bytes } = run(price({ anchors }), edits([2, 3]));
    const drawing = partText(bytes, 'xl/drawings/drawing1.xml');
    expect(result.picturesRemoved).toBe(2);
    expect(drawing).toBe(
      `<xdr:wsDr>${anchor(photo(1, 'a'))}${anchor(photo(2, 'c'))}</xdr:wsDr>`);
    expect(partText(bytes, 'xl/media/a.png')).toBe('bytes-a');
    expect(partText(bytes, 'xl/media/b.png')).toBe('');
    expect(partText(bytes, 'xl/drawings/_rels/drawing1.xml.rels')).not.toContain('b.png');
  });

  test('снимок, чуть заходящий на удаляемую соседнюю строку, сохраняет размер', () => {
    const { bytes } = run(price({ anchors: [{ from: [1, 2], to: [2, 3], id: 'a' }] }), edits([3]));
    expect(partText(bytes, 'xl/drawings/drawing1.xml')).toContain(
      `${marker('from', [1, 2])}${marker('to', [2, 3])}`);
  });

  test('снимок раздела остаётся, пока есть строка, и уменьшается', () => {
    // Раздел A2:A4 высотой 60, снимок 50 пунктов
    const section: Anchor = { from: [1, 5], to: [3, 15], id: 'a', col: 0 };
    const bytesIn = price({ anchors: [section] });
    const one = run(bytesIn, edits([2]));
    expect(one.result).toMatchObject({ picturesRemoved: 0, picturesShrunk: 1 });
    const drawing = partText(one.bytes, 'xl/drawings/drawing1.xml');
    expect(drawing).toContain(`${marker('from', [1, 0], 0)}${marker('to', [2, 20], 0)}`);
    expect(drawing).toContain('cx="80000" cy="160000"');
    expect(run(bytesIn, edits([2, 3, 4])).result.picturesRemoved).toBe(1);
  });

  test('снимок раздела, начатый в узком столбце левее, относится к разделу', () => {
    const wide = anchor({ from: [1, 5], to: [3, 15], id: 'a', col: 0 })
      // От правого края узкого столбца A до середины столбца C
      .replace('<xdr:colOff>0</xdr:colOff>', `<xdr:colOff>${EMU}</xdr:colOff>`)
      .replace(/(<xdr:to><xdr:col>)0/, '$12');
    const out = run(price({
      head: '<cols><col min="1" max="1" width="1"/></cols>',
      tail: '<mergeCells count="1"><mergeCell ref="B2:B4"/></mergeCells>',
      anchors: [{ from: [6, 1], to: [6, 2], id: 'a' }],
      extra: [['xl/drawings/drawing1.xml', `<xdr:wsDr>${wide}</xdr:wsDr>`]],
    }), edits([3]));
    expect(out.result).toMatchObject({ picturesShrunk: 1, picturesRemoved: 0 });
  });
});

describe('editRows: вставка', () => {
  test('конец раздела: раздел и итог расширяются, значения и формулы на месте', () => {
    const { result, book, sheet } = run(
      price(), edits([], [add(4, 4, [[2, 'Новый'], [3, 7], [4, 3]], [5])]),
    );
    expect(result.inserted).toEqual([5]);
    expect(sheet).toContain('<mergeCell ref="A2:A5"/><mergeCell ref="A6:A7"/>');
    expect(sheet).toContain(
      '<row r="5" ht="20" customHeight="1"><c r="A5" s="3"/><c r="B5" s="1" t="inlineStr">');
    expect(book.formulaOf('Прайс', 5, 5)).toBe('C5*D5');
    expect(book.formulaOf('Прайс', 8, 5)).toBe('SUM(E2:E7)');
    expect(values(book, 5)).toContainEqual([5, 21]);
    expect(values(book, 5)).toContainEqual([8, 421]);
  });

  test('перед первой позицией раздела и перед итогом; замена удалённой строки', () => {
    const before = run(price(), edits([], [add(4, 5, [[3, 1], [4, 1]], [5])]));
    expect(before.sheet).toContain('<mergeCell ref="A2:A4"/><mergeCell ref="A5:A7"/>');
    const last = run(price(), edits([], [add(6, 6, [[3, 1], [4, 1]], [5])]));
    expect(last.book.formulaOf('Прайс', 8, 5)).toBe('SUM(E2:E7)');
    const swap = run(price(), edits([5, 6], [add(6, 5, [[2, 'Замена'], [3, 1], [4, 1]], [5])]));
    expect(swap.result.inserted).toEqual([5]);
    expect(swap.book.formulaOf('Прайс', 6, 5)).toBe('SUM(E2:E5)');
    expect(swap.sheet).toContain('<mergeCell ref="A2:A4"/></mergeCells>');
    expect(values(swap.book, 5)).toContainEqual([6, 181]);
  });

  test('несколько вставок после одной строки идут по порядку, одиночная ссылка не растёт', () => {
    const tail = '<mergeCells count="1"><mergeCell ref="B6:C6"/></mergeCells>';
    const second = row(1, fx('A1', 'Прайс!E6', 120));
    const out = run(price({ tail, second }),
      edits([], [add(6, 6, [[2, 'п']]), add(6, 6, [[2, 'в']])]));
    expect(out.result.inserted).toEqual([7, 8]);
    expect(values(out.book, 2).slice(-3)).toEqual([[7, 'п'], [8, 'в'], [9, 'Итого']]);
    expect(out.sheet).toContain(
      '<mergeCells count="3"><mergeCell ref="B6:C6"/><mergeCell ref="B7:C7"/>' +
      '<mergeCell ref="B8:C8"/></mergeCells>');
    expect(partText(out.bytes, 'xl/worksheets/sheet2.xml')).toContain('<f>Прайс!E6</f>');
  });
});

describe('editRows: отказы', () => {
  const table = (ref: string): Partial<Book> => ({
    sheetRels: [['rId2', 'table', '../tables/t.xml']],
    extra: [['xl/tables/t.xml', `<table ref="${ref}"><autoFilter ref="${ref}"/></table>`]],
  });
  const cases: Array<[string, Partial<Book>, number[], string]> = [
    ['сводная', { sheetRels: [['rId2', 'pivotTable', '../p.xml']] }, [3], 'сводная'],
    ['элементы', { tail: '<controls/>' }, [3], 'элементы'],
    ['шапка таблицы', table('A1:E6'), [1], 'шапку'],
    ['все строки таблицы', table('A1:E6'), [2, 3, 4, 5, 6], 'все строки'],
    ['цикл', {
      rows: row(2, num('A2', 1)) + row(3, fx('A3', 'B3+SUM(A1:A2)', 0) + fx('B3', 'A3', 0)),
    }, [1], 'циклическая'],
    ['массив', {
      rows: row(2, '<c r="A2"><f t="array" ref="A2:A4">1</f><v>1</v></c>'),
    }, [3], 'массива'],
  ];
  for (const [title, book, remove, message] of cases) {
    test(`${title}: отказ, книга не изменена`, () => {
      const opened = new PriceWorkbook(price(book));
      const before = opened.save();
      expect(() => opened.editRows('Прайс', edits(remove))).toThrow(message);
      expect(opened.save()).toEqual(before);
    });
  }

  test('умная таблица сжимается', () => {
    expect(partText(run(price(table('A1:E6')), edits([3])).bytes, 'xl/tables/t.xml'))
      .toBe('<table ref="A1:E5"><autoFilter ref="A1:E5"/></table>');
  });
});

describe('editRows: свойство - случайные удаления против независимой модели', () => {
  const ROWS = 30;
  const RUNS = 150;
  const PICK = 0.3;

  test('значения, формулы по смыслу и объединения', () => {
    let seed = 227;
    const random = (): number => {
      seed = (seed * 48_271) % 2_147_483_647;
      return seed / 2_147_483_647;
    };
    const int = (from: number, to: number): number => from + Math.floor(random() * (to - from + 1));
    for (let round = 0; round < RUNS; round += 1) {
      const merges: Array<[number, number]> = [];
      for (let top = 1; top <= ROWS;) {
        const bottom = Math.min(ROWS, top + int(0, 5));
        if (bottom > top) merges.push([top, bottom]);
        top = bottom + 1;
      }
      const sums = Array.from({ length: ROWS }, () => {
        const top = int(1, ROWS);
        return [top, int(top, ROWS), int(1, ROWS)] as const;
      });
      const rows = sums.map(([top, bottom, one], index) => {
        const line = index + 1;
        return row(line,
          num(`B${line}`, line) + fx(`C${line}`, `SUM(B${top}:B${bottom})`, -1) +
          fx(`D${line}`, `B${one}*2`, one * 2));
      }).join('');
      const tail = `<mergeCells count="${merges.length}">` +
        merges.map(([a, b]) => `<mergeCell ref="A${a}:A${b}"/>`).join('') + '</mergeCells>';
      const remove = new Set(
        Array.from({ length: ROWS }, (_, index) => index + 1).filter(() => random() < PICK));
      const { book, sheet } = run(workbook({ rows, tail }), edits([...remove]));
      // Модель: оставшиеся исходные номера по порядку
      const kept = Array.from({ length: ROWS }, (_, i) => i + 1).filter((n) => !remove.has(n));
      const got = (col: number): unknown[] => values(book, col).map(([, value]) => value);
      expect(got(2)).toEqual(kept);
      kept.forEach((old, at) => {
        const [top, bottom, one] = sums[old - 1] ?? [0, 0, 0];
        const members = kept.filter((n) => n >= top && n <= bottom);
        const formula = book.formulaOf('Прайс', at + 1, 3);
        if (members.length === 0) expect(formula).toBeUndefined();
        else {
          const first = kept.indexOf(members[0] ?? 0) + 1;
          expect(formula).toBe(`SUM(B${first}:B${first + members.length - 1})`);
          // Пересчитано, если диапазон задет; иначе прежнее (намеренно неверное) значение
          const total = members.reduce((sum, n) => sum + n, 0);
          const touched = members.length !== bottom - top + 1;
          expect(got(3)[at]).toBe(touched ? total : -1);
        }
        expect(book.formulaOf('Прайс', at + 1, 4))
          .toBe(remove.has(one) ? undefined : `B${kept.indexOf(one) + 1}*2`);
        expect(got(4)[at]).toBe(one * 2);
      });
      const expected = merges.flatMap(([a, b]) => {
        const members = kept.filter((n) => n >= a && n <= b);
        const first = kept.indexOf(members[0] ?? 0) + 1;
        return members.length < 2 ? [] : [`A${first}:A${first + members.length - 1}`];
      });
      expect([...sheet.matchAll(/<mergeCell ref="([^"]+)"/g)].map(([, ref]) => ref))
        .toEqual(expected);
      expect(sheet).not.toContain('#REF');
    }
  });
});

describe('editRows: замечания ревью 1', () => {
  test('слагаемое убирается только из суммы одних ссылок', () => {
    const second = row(1,
      fx('A1', 'Прайс!E3+100', 160) + fx('B1', 'SUM(Прайс!E3,100)', 160) +
      fx('C1', 'Прайс!E3*2+Прайс!E5*2', 320) + fx('D1', 'Прайс!E5-Прайс!E3', 40) +
      fx('E1', 'Прайс!E3+Прайс!E5', 160) + fx('F1', 'SUM(Прайс!E3,Прайс!E5:E6)', 280) +
      fx('G1', 'SUM(Прайс!E3,Прайс!E5)+Прайс!E6', 280));
    const { result, bytes } = run(price({ second }), edits([3]));
    const other = partText(bytes, 'xl/worksheets/sheet2.xml');
    expect(result.frozen.map(({ address }) => address)).toEqual(['A1', 'B1', 'C1', 'D1', 'G1']);
    expect(other).toContain('<c r="A1" s="2"><v>160</v></c>');
    expect(other).toContain('<f>Прайс!E4</f>');
    expect(other).toContain('<f>SUM(Прайс!E4:E5)</f>');
  });

  test('вставка перед первой строкой раздела: подпись и стиль переезжают наверх', () => {
    const { sheet, book } = run(price(), edits([], [add(4, 5, [[2, 'Новый']])]));
    expect(sheet).toContain('<mergeCell ref="A5:A7"/>');
    expect(sheet).toContain('<c r="A5" s="3" t="inlineStr"><is><t>Кофе</t></is></c>');
    expect(sheet).toContain('<c r="A6" s="3"/>');
    expect(values(book, 1)).toContainEqual([5, 'Кофе']);
  });

  test('вставка сразу под шапкой не растягивает объединения шапки', () => {
    const tail = '<mergeCells count="1"><mergeCell ref="A2:B3"/></mergeCells>';
    const rows = [1, 2, 3, 4, 5].map((n) => row(n, str(`A${n}`, `т${n}`))).join('');
    const { sheet } = run(workbook({ rows, tail }), edits([], [add(3, 4, [[1, 'н']])]));
    expect(sheet).toContain('<mergeCells count="1"><mergeCell ref="A2:B3"/></mergeCells>');
  });

  test('имя, от которого ничего не осталось: формулы и правила с ним заморожены и названы', () => {
    const names =
      '<definedName name="Выбор">Прайс!$E$3</definedName>' +
      '<definedName name="Двойной">Выбор*2</definedName>' +
      '<definedName name="ВыборДругой">Прайс!$E$5</definedName>';
    const second = row(1,
      fx('A1', 'Выбор+Прайс!E5', 160) + fx('B1', 'Двойной', 120) + fx('C1', 'ВыборДругой', 100) +
      fx('D1', '"Выбор"&amp;1', 1));
    const tail = '<conditionalFormatting sqref="C2:C6"><cfRule><formula>C2&gt;Двойной</formula>' +
      '</cfRule></conditionalFormatting><dataValidations count="1"><dataValidation sqref="D5">' +
      '<formula1>Выбор</formula1></dataValidation></dataValidations>';
    const { result, bytes, sheet } = run(price({ names, second, tail }), edits([3]));
    const other = partText(bytes, 'xl/worksheets/sheet2.xml');
    expect(other).toContain('<c r="A1" s="2"><v>160</v></c><c r="B1" s="2"><v>120</v></c>');
    expect(other).toContain('<f>ВыборДругой</f>');
    expect(other).toContain('&quot;Выбор&quot;');
    expect(sheet).not.toContain('conditionalFormatting');
    expect(sheet).not.toContain('dataValidation');
    expect(result.frozen).toEqual([
      { sheet: 'Прайс', address: 'C2:C5' }, { sheet: 'Прайс', address: 'D4' },
      { sheet: 'Итоги', address: 'A1' }, { sheet: 'Итоги', address: 'B1' },
    ]);
    const workbookXml = partText(bytes, 'xl/workbook.xml');
    expect(workbookXml).not.toContain('name="Выбор"');
    expect(workbookXml).not.toContain('name="Двойной"');
    expect(workbookXml).toContain('<definedName name="ВыборДругой">Прайс!$E$4</definedName>');
  });

  const single = (): Uint8Array => price({
    tail: '<mergeCells count="1"><mergeCell ref="A2:A4"/></mergeCells>',
    anchors: [{ from: [4, 1], to: [4, 19], id: 'a', col: 0 }],
  });
  const join = (after: number): RowInsert =>
    ({ ...add(after, 5, [[2, 'Новый']]), joinColumns: new Set([1]) });

  test('раздел из одной строки расширяется по joinColumns, снимок принадлежит ему', () => {
    const below = run(single(), edits([], [join(5)]));
    expect(below.sheet).toContain('<mergeCell ref="A5:A6"/>');
    expect(below.sheet).toContain('<c r="A6" s="3"/>');
    expect(values(below.book, 1)).toContainEqual([5, 'Кофе']);
    const above = run(single(), edits([], [join(4)]));
    expect(above.sheet).toContain('<mergeCell ref="A5:A6"/>');
    expect(above.sheet).toContain('<c r="A5" s="3" t="inlineStr"><is><t>Кофе</t>');
    expect(above.sheet).toContain('<c r="A6" s="3"/>');
    const swapped = run(single(), edits([5], [join(5)]));
    expect(swapped.result.picturesRemoved).toBe(0);
    expect(values(swapped.book, 1)).toContainEqual([5, 'Кофе']);
  });

  test('joinColumns расширяет готовое объединение; не соседняя строка - отказ', () => {
    const grown = run(price(), edits([], [join(6)]));
    expect(grown.sheet).toContain('<mergeCell ref="A5:A7"/>');
    const book = new PriceWorkbook(price());
    expect(() => book.editRows('Прайс', edits([], [join(2)]))).toThrow('не примыкает');
  });
});

describe('editRows: прочие части', () => {
  const drawingOf = (body: string): Partial<Book> => ({
    anchors: [{ from: [6, 1], to: [6, 2], id: 'a' }],
    extra: [['xl/drawings/drawing1.xml', `<xdr:wsDr>${body}</xdr:wsDr>`]],
  });
  const oneCell = (line: number, tall: number): string =>
    `<xdr:oneCellAnchor>${marker('from', [line, 0], 0)}<xdr:ext cx="100000" cy="${tall * EMU}"/>` +
    '<xdr:pic><a:blip r:embed="a"/></xdr:pic><xdr:clientData/></xdr:oneCellAnchor>';

  test('oneCellAnchor: переезд, уменьшение в разделе, удаление', () => {
    const file = price(drawingOf(oneCell(1, 50)));
    const moved = run(price(drawingOf(oneCell(4, 10))), edits([2]));
    expect(partText(moved.bytes, 'xl/drawings/drawing1.xml')).toContain(marker('from', [3, 0], 0));
    const shrunk = run(file, edits([2]));
    expect(shrunk.result.picturesShrunk).toBe(1);
    expect(partText(shrunk.bytes, 'xl/drawings/drawing1.xml'))
      .toContain(`<xdr:ext cx="80000" cy="${40 * EMU}"/>`);
    expect(run(file, edits([2, 3, 4])).result.picturesRemoved).toBe(1);
  });

  test('группа фигур: сжимается только сама группа, удаляется целиком', () => {
    const group = `<xdr:twoCellAnchor>${marker('from', [1, 0], 0)}${marker('to', [3, 10], 0)}` +
      '<xdr:grpSp><xdr:grpSpPr><a:xfrm><a:ext cx="1000" cy="2000"/><a:chExt cx="1000" cy="2000"/>' +
      '</a:xfrm></xdr:grpSpPr><xdr:pic><a:blip r:embed="a"/><xdr:spPr><a:xfrm>' +
      '<a:ext cx="500" cy="700"/></a:xfrm></xdr:spPr></xdr:pic></xdr:grpSp><xdr:clientData/>' +
      '</xdr:twoCellAnchor>';
    const shrunk = partText(
      run(price(drawingOf(group)), edits([2])).bytes, 'xl/drawings/drawing1.xml');
    expect(shrunk).toContain('<a:ext cx="800" cy="1600"/><a:chExt cx="1000" cy="2000"/>');
    expect(shrunk).toContain('<a:ext cx="500" cy="700"/>');
    const gone = run(price(drawingOf(group)), edits([2, 3, 4]));
    expect(partText(gone.bytes, 'xl/media/a.png')).toBe('');
  });

  test('диаграмма: ряд сжимается, на удалённой строке уходит вместе с частью', () => {
    const chart = `<xdr:twoCellAnchor>${marker('from', [6, 0])}${marker('to', [6, 15])}` +
      '<xdr:graphicFrame><c:chart r:id="c1"/></xdr:graphicFrame><xdr:clientData/>' +
      '</xdr:twoCellAnchor>';
    const file = price({
      anchors: [{ from: [6, 1], to: [6, 2], id: 'a' }],
      extra: [
        ['xl/drawings/drawing1.xml', `<xdr:wsDr>${chart}</xdr:wsDr>`],
        ['xl/drawings/_rels/drawing1.xml.rels',
          relations([['c1', 'chart', '../charts/chart1.xml']])],
        ['xl/charts/chart1.xml', '<c:chartSpace><c:f>\'Прайс\'!$E$2:$E$6</c:f></c:chartSpace>'],
      ],
    });
    expect(partText(run(file, edits([3])).bytes, 'xl/charts/chart1.xml'))
      .toContain('$E$2:$E$5');
    const gone = run(file, edits([7]));
    expect(partText(gone.bytes, 'xl/charts/chart1.xml')).toBe('');
    expect(partText(gone.bytes, 'xl/drawings/_rels/drawing1.xml.rels')).not.toContain('chart1');
  });

  test('x14 оформление, спарклайны и защищённые диапазоны', () => {
    const spark = (from: string, at: string): string =>
      `<x14:sparkline><xm:f>Прайс!${from}</xm:f><xm:sqref>${at}</xm:sqref></x14:sparkline>`;
    const tail =
      '<protectedRanges><protectedRange sqref="C2:C6" name="a"/>' +
      '<protectedRange sqref="D3" name="b"/></protectedRanges>' +
      '<extLst><ext><x14:conditionalFormattings><x14:conditionalFormatting><x14:cfRule>' +
      '<xm:f>$C2&gt;$D$5</xm:f></x14:cfRule><xm:sqref>C2:C6</xm:sqref>' +
      '</x14:conditionalFormatting><x14:conditionalFormatting><x14:cfRule><xm:f>1</xm:f>' +
      '</x14:cfRule><xm:sqref>D3</xm:sqref></x14:conditionalFormatting>' +
      '</x14:conditionalFormattings></ext><ext><x14:sparklineGroups><x14:sparklineGroup>' +
      `<x14:sparklines>${spark('C2:D2', 'F2')}${spark('C3:D3', 'F3')}${spark('C5:D5', 'F5')}` +
      '</x14:sparklines></x14:sparklineGroup></x14:sparklineGroups></ext></extLst>';
    const { sheet } = run(price({ tail }), edits([3]));
    expect(sheet).toContain(
      '<protectedRanges><protectedRange sqref="C2:C5" name="a"/></protectedRanges>');
    expect(sheet).toContain('<xm:f>$C2&gt;$D$4</xm:f></x14:cfRule><xm:sqref>C2:C5</xm:sqref>');
    expect(sheet).not.toContain('<xm:sqref>D3</xm:sqref>');
    expect(sheet).toContain(`${spark('C2:D2', 'F2')}${spark('C4:D4', 'F4')}</x14:sparklines>`);
  });
});

describe('editRows: две вставки на границе разделов и проверка результата', () => {
  test('«перед разделом», затем «после предыдущего»: объединения не пересекаются', () => {
    const { result, book, sheet } = run(price(), edits([], [
      add(4, 5, [[2, 'вниз']]), add(4, 4, [[2, 'вверх']]),
    ]));
    expect(result.inserted).toEqual([6, 5]);
    expect(sheet).toContain('<mergeCell ref="A2:A5"/><mergeCell ref="A6:A8"/>');
    expect(values(book, 1)).toContainEqual([6, 'Кофе']);
    expect(values(book, 2)).toContainEqual([5, 'вверх']);
  });

  test('пересекающиеся объединения - отказ, книга прежняя', () => {
    const tail = '<mergeCells count="2"><mergeCell ref="A2:A4"/><mergeCell ref="A4:A5"/>' +
      '</mergeCells>';
    const book = new PriceWorkbook(price({ tail }));
    const before = book.save();
    expect(() => book.editRows('Прайс', edits([6])))
      .toThrow('не удалось изменить строки без потерь');
    expect(book.save()).toEqual(before);
  });
});

/** Короткий перебор в наборе; длинный - отдельно: PRICE_ROWS_ROUNDS=2000 PRICE_ROWS_SEED=7. */
const FUZZ_ROUNDS = Number(process.env['PRICE_ROWS_ROUNDS'] ?? 150);
const FUZZ_SEED = Number(process.env['PRICE_ROWS_SEED'] ?? 227);

describe('editRows: перебор удалений и вставок у границ разделов', () => {
  test('разделы, подписи, значения и формулы - по независимой модели; отказов нет', () => {
    let seed = FUZZ_SEED;
    const random = (): number => {
      seed = (seed * 48_271) % 2_147_483_647;
      return seed / 2_147_483_647;
    };
    const int = (from: number, to: number): number => from + Math.floor(random() * (to - from + 1));
    const failures: string[] = [];

    for (let round = 0; round < FUZZ_ROUNDS; round += 1) {
      const header = int(1, 2);
      // Разделы подряд: [первая, последняя строка]; внутри - вложенные объединения цены (E)
      const sections: Array<[number, number]> = [];
      const blocks: Array<[number, number]> = [];
      for (let k = int(1, 5), top = header + 1; k > 0; k -= 1) {
        const bottom = top + (random() < 0.4 ? 0 : int(1, 4));
        sections.push([top, bottom]);
        if (bottom > top && random() < 0.4) {
          const start = int(top, bottom - 1);
          blocks.push([start, int(start + 1, bottom)]);
        }
        top = bottom + 1;
      }
      const first = header + 1;
      const last = sections.at(-1)?.[1] ?? first;
      const items = Array.from({ length: last - header }, (_, i) => first + i);
      const sharedTop = int(first, last);
      const formula = (line: number): string => {
        if (line < sharedTop) return `<f>D${line}*2</f>`;
        return line === sharedTop
          ? `<f t="shared" ref="C${sharedTop}:C${last}" si="0">D${line}*2</f>`
          : '<f t="shared" si="0"/>';
      };
      const rows = Array.from({ length: header }, (_, i) =>
        row(i + 1, str(`A${i + 1}`, i === 0 ? 'Шапка' : ''))).join('') +
        items.map((line) => {
          const section = sections.findIndex(([a, b]) => a <= line && line <= b);
          const label = sections[section]?.[0] === line
            ? str(`A${line}`, `Р${section}`, 3) : `<c r="A${line}" s="3"/>`;
          const block = blocks.findIndex(([a]) => a === line);
          return row(line, label + str(`B${line}`, `i${line}`) +
            `<c r="C${line}" s="2">${formula(line)}<v>${line * 2}</v></c>` + num(`D${line}`, line) +
            (block < 0 ? `<c r="E${line}" s="3"/>` : str(`E${line}`, `Ц${block}`, 3)));
        }).join('') +
        row(last + 1, str(`B${last + 1}`, 'Итого') +
          fx(`D${last + 1}`, `SUM(D${first}:D${last})`, -1));
      const merges = [
        ...(header === 2 ? ['A1:B2'] : []),
        ...sections.filter(([a, b]) => b > a).map(([a, b]) => `A${a}:A${b}`),
        ...blocks.map(([a, b]) => `E${a}:E${b}`),
      ];
      const tail = merges.length === 0 ? '' : `<mergeCells count="${merges.length}">` +
        merges.map((ref) => `<mergeCell ref="${ref}"/>`).join('') + '</mergeCells>';

      const rate = random() * 0.6;
      const remove = new Set(items.filter(() => random() < rate));
      const inserts: Array<{ edit: RowInsert; section: number }> = [];
      for (let k = int(random() < 0.3 ? 0 : 1, 4), made = 0; made < k; made += 1) {
        const section = int(0, sections.length - 1);
        const [top, bottom] = sections[section] ?? [first, first];
        const pick = random();
        const line = pick < 0.4 ? top : pick < 0.8 ? bottom : int(top, bottom);
        const before = random() < 0.5;
        const join = random() < (top === bottom ? 0.6 : 0.2);
        inserts.push({
          section,
          edit: {
            ...add(before ? line - 1 : line, line, [[2, `n${made}`], [4, 1000 + made]], [3]),
            ...(join ? { joinColumns: new Set([1]) } : {}),
          },
        });
      }
      const note = JSON.stringify({
        round, header, sections, blocks, remove: [...remove],
        add: inserts.map(({ edit }) => [edit.after, edit.pattern, edit.joinColumns !== undefined]),
      });
      try {
        const { result, book, sheet } = run(
          workbook({ rows, tail }), edits([...remove], inserts.map(({ edit }) => edit)));
        const at = new Map(book.cells('Прайс').map((c) => [`${c.row}:${c.col}`, c.value]));
        const merged = [...sheet.matchAll(/<mergeCell ref="([A-Z])(\d+):([A-Z])(\d+)"/g)]
          
            .map(([, left = '', top, , bottom]) => ({ left, top: Number(top), bottom: Number(bottom) }));
        const kept = items.filter((line) => !remove.has(line));
        const newItems: number[] = [];
        /** Строки объединения после правки: сплошной кусок с подписью наверху. */
        const block = (
          column: string, col: number, members: number[], label: string,
        ): void => {
          if (members.length === 0) return;
          const low = Math.min(...members);
          const high = Math.max(...members);
          expect(high - low + 1).toBe(members.length);
          expect(at.get(`${low}:${col}`)).toBe(label);
          const found = merged.filter((m) => m.left === column && m.top <= high && m.bottom >= low);
          expect(found).toEqual(
            members.length > 1 ? [{ left: column, top: low, bottom: high }] : []);
        };
        let previous = header;
        sections.forEach(([top, bottom], section) => {
          const own = inserts.flatMap((item, k) =>
            item.section === section ? [{ ...item.edit, row: result.inserted[k] ?? 0 }] : []);
          const old = kept.filter((line) => line >= top && line <= bottom)
            .map((line) => result.moved.get(line) ?? 0);
          const all = [...old, ...own.map((item) => item.row)].sort((a, b) => a - b);
          // Строки раздела идут подряд и после предыдущего раздела
          all.forEach((line, i) => expect(line).toBe(previous + 1 + i));
          previous += all.length;
          newItems.push(...all);
          const grouped = bottom > top || own.some((item) => item.joinColumns !== undefined);
          if (grouped) block('A', 1, all, `Р${section}`);
          else {
            for (const line of old) expect(at.get(`${line}:1`)).toBe(`Р${section}`);
            for (const item of own) expect(at.get(`${item.row}:1`) ?? null).toBeNull();
          }
        });
        blocks.forEach(([top, bottom], index) => {
          const members = [
            ...kept.filter((line) => line >= top && line <= bottom)
              .map((line) => result.moved.get(line) ?? 0),
            ...inserts.flatMap(({ edit }, k) =>
              edit.pattern >= top && edit.pattern <= bottom &&
              edit.after >= top - 1 && edit.after <= bottom ? [result.inserted[k] ?? 0] : []),
          ];
          block('E', 5, members, `Ц${index}`);
        });
        for (const line of kept) {
          expect(at.get(`${result.moved.get(line)}:2`)).toBe(`i${line}`);
        }
        inserts.forEach((_item, k) => expect(at.get(`${result.inserted[k]}:2`)).toBe(`n${k}`));
        for (const line of newItems) expect(book.formulaOf('Прайс', line, 3)).toBe(`D${line}*2`);
        const total = previous + 1;
        expect(at.get(`${total}:2`)).toBe('Итого');
        if (newItems.length > 0) {
          expect(book.formulaOf('Прайс', total, 4)).toBe(`SUM(D${header + 1}:D${previous})`);
        }
        expect(sheet).not.toContain('#REF');
      } catch (error) {
        failures.push(`${String(error).split('\n').slice(0, 6).join(' ')} ${note}`);
      }
    }
    expect({ bad: failures.length, first: failures.slice(0, 3) }).toEqual({ bad: 0, first: [] });
  }, 600_000);
});
