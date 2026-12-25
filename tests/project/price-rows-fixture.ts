import { zipParts } from '../../src/adapters/zip-parts';

/**
 * Синтетический прайс той же формы, что файл жалобы 23.12: разделы объединениями в столбце A,
 * шапка в две строки без подписи столбца названий, вес коробки не равен весу в названии, строка
 * итога с формулой. Названия и цены выдуманы.
 */

const NS = 'xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"';
const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const PACKAGE = 'http://schemas.openxmlformats.org/package/2006';

export type Value = string | number | null | { f: string };

const columnOf = (index: number): string => String.fromCharCode('A'.charCodeAt(0) + index);

function cell(ref: string, value: Value): string {
  if (value === null) return `<c r="${ref}"/>`;
  if (typeof value === 'number') return `<c r="${ref}"><v>${value}</v></c>`;
  if (typeof value === 'object') return `<c r="${ref}"><f>${value.f}</f><v>0</v></c>`;
  return `<c r="${ref}" t="inlineStr"><is><t>${value}</t></is></c>`;
}

/** Книга из листов по строкам значений и объединениям. */
export function book(
  ...sheets: Array<{
    rows: ReadonlyArray<readonly Value[]>;
    merges?: readonly string[];
    /** XML после объединений: правила оформления и проверки. */
    rules?: string;
    /** Имена книги (`definedName`). */
    names?: string;
  }>
): Uint8Array<ArrayBuffer> {
  const encoder = new TextEncoder();
  const xf = '<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>';
  const parts: Array<[string, string]> = [
    ['xl/styles.xml',
      `<styleSheet ${NS}><fonts count="1"><font><sz val="11"/></font></fonts>` +
      `<cellXfs count="1">${xf}</cellXfs></styleSheet>`],
    ['[Content_Types].xml',
      `<Types xmlns="${PACKAGE}/content-types">` +
      '<Default Extension="xml" ContentType="application/xml"/></Types>'],
    ['xl/workbook.xml',
      `<workbook ${NS} xmlns:r="${REL}"><sheets>` +
      sheets.map((_s, i) => `<sheet name="Лист${i + 1}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`)
        .join('') +
      '</sheets>' +
      `<definedNames>${sheets.map(({ names = '' }) => names).join('')}</definedNames></workbook>`],
    ['xl/_rels/workbook.xml.rels',
      `<Relationships xmlns="${PACKAGE}/relationships">` +
      sheets.map((_s, i) =>
        `<Relationship Id="rId${i + 1}" Type="${REL}/worksheet" ` +
        `Target="worksheets/sheet${i + 1}.xml"/>`).join('') +
      '</Relationships>'],
    ...sheets.map(({ rows, merges = [], rules = '' }, index): [string, string] => {
      const body = rows.map((values, at) =>
        `<row r="${at + 1}">` +
        values.map((value, col) => cell(`${columnOf(col)}${at + 1}`, value)).join('') +
        '</row>').join('');
      const merged = merges.length === 0
        ? ''
        : `<mergeCells count="${merges.length}">` +
          merges.map((ref) => `<mergeCell ref="${ref}"/>`).join('') + '</mergeCells>';
      return [
        `xl/worksheets/sheet${index + 1}.xml`,
        `<worksheet ${NS}><sheetData>${body}</sheetData>${merged}${rules}</worksheet>`,
      ];
    }),
  ];
  return new Uint8Array(
    zipParts(parts.map(([name, xml]): [string, Uint8Array] => [name, encoder.encode(xml)])),
  );
}

/** Позиции: раздел, название, вес коробки, цена, штрихкод. */
const ITEMS: ReadonlyArray<[string | null, string, string, number, number]> = [
  ['Коробка', 'Мармелад Бабочки 1кг', '2кг', 100, 4600000000011],
  [null, 'Мармелад Розочки 1 кг.', '3,5кг', 110, 4600000000028],
  [null, 'Мармелад Шарики 1,0 кг', '3,5кг', 120, 4600000000035],
  [null, 'Мармелад Яблоко 1000гр', '2,5кг', 130, 4600000000042],
  ['НАБОРЫ', 'Шоу-бокс Мишки 20шт*50гр', '1000 г', 140, 4600000000059],
  [null, 'Зайка 150гр', '150гр', 150, 4600000000066],
  ['ДЖЕМЫ', 'Джем вишневый 200гр', '200гр', 160, 4600000000073],
  [null, 'Джем из манго 200гр', '200гр', 170, 4600000000080],
  ['СИРОПЫ', 'Сироп вишневый 0,5кг', '0,5кг', 180, 4600000000097],
  [null, 'Сироп большой 11кг', '11кг', 190, 4600000000103],
];

export const FIRST = 4;
export const NAMES = ITEMS.map(([, name]) => name);
export const TOTAL = FIRST + ITEMS.length;
export const HEADERS = ['СЛАДОСТИ', 'Вес', 'Цена за кг', 'РРЦ за 1 шт.', 'Штрих код'];

export function sweets(): Uint8Array<ArrayBuffer> {
  return book({
    rows: [
      [null],
      ['СЛАДОСТИ', null, 'Вес', 'Цена за кг', 'РРЦ за 1 шт.', 'Справочно'],
      [null, null, null, null, null, 'Штрих код'],
      ...ITEMS.map(([section, name, weight, price, code], index): Value[] => [
        section, name, weight, price, { f: `D${FIRST + index}*1.71` }, code,
      ]),
      ['Сумма Вашего заказа', null, null, null, { f: `SUM(E${FIRST}:E${TOTAL - 1})` }, null],
    ],
    merges: [
      'A2:B3', 'C2:C3', 'D2:D3', 'E2:E3', 'A4:A7', 'A8:A9', 'A10:A11', 'A12:A13',
      `A${TOTAL}:B${TOTAL}`,
    ],
  });
}

/** Прайс без разделов с номерами «№», не совпадающими с номерами строк Excel. */
export function numbered(): Uint8Array<ArrayBuffer> {
  return book({
    rows: [
      ['№', 'Наименование', 'Цена'],
      ...Array.from({ length: 6 }, (_, i): Value[] => [i + 1, `Товар ${'абвгде'[i]}`, 10 + i]),
      ['Итого', null, { f: 'SUM(C2:C7)' }],
    ],
  });
}
