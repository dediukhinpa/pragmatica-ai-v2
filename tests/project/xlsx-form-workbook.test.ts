import { describe, expect, test } from 'bun:test';
import { crc32, inflateRawSync } from 'node:zlib';
import { TABLE_STYLES } from '../../src/adapters/xlsx-table-style';
import { XlsxFormWorkbook } from '../../src/adapters/xlsx-form-workbook';
import type { FormSheet } from '../../src/agents/suppliers/update-form-workbook';

/** Сборка xlsx анкеты: целый архив, текст вместо формул и чисел, стили и скрытые колонки. */

const LOCAL_SIGNATURE = 0x04034b50;
const CENTRAL_SIGNATURE = 0x02014b50;
const END_SIGNATURE = 0x06054b50;
const END_SIZE = 22;
const CELL_MAX_CHARS = 32_767;

/** Прочитать архив по центральному каталогу, сверяя размеры и контрольные суммы. */
function unzip(bytes: Uint8Array): Map<string, string> {
  const data = Buffer.from(bytes);
  const end = data.length - END_SIZE;
  expect(data.readUInt32LE(end)).toBe(END_SIGNATURE);
  const parts = new Map<string, string>();
  let at = data.readUInt32LE(end + 16);
  for (let left = data.readUInt16LE(end + 10); left > 0; left -= 1) {
    expect(data.readUInt32LE(at)).toBe(CENTRAL_SIGNATURE);
    const crc = data.readUInt32LE(at + 16);
    const packedSize = data.readUInt32LE(at + 20);
    const size = data.readUInt32LE(at + 24);
    const nameLength = data.readUInt16LE(at + 28);
    const local = data.readUInt32LE(at + 42);
    const name = data.toString('utf8', at + 46, at + 46 + nameLength);
    expect(data.readUInt32LE(local)).toBe(LOCAL_SIGNATURE);
    const from = local + 30 + nameLength;
    const content = inflateRawSync(data.subarray(from, from + packedSize));
    expect(content.length).toBe(size);
    expect(crc32(content)).toBe(crc);
    parts.set(name, content.toString('utf8'));
    at += 46 + nameLength;
  }
  expect(at).toBe(end);
  return parts;
}

function sheet(rows: FormSheet['rows'], extra: Partial<FormSheet> = {}): FormSheet {
  return { name: 'Лист', columns: [{ width: 10 }], frozenColumns: 0, rows, ...extra };
}

const build = (sheets: FormSheet[]): Map<string, string> =>
  unzip(new XlsxFormWorkbook().build(sheets));

describe('сборка xlsx анкеты', () => {
  test('архив целый, листы и связи на месте, сборка повторяема', () => {
    const sheets = [sheet([]), sheet([], { name: 'Продукция & услуги' })];
    const parts = build(sheets);
    expect([...parts.keys()]).toEqual([
      '[Content_Types].xml',
      '_rels/.rels',
      'xl/workbook.xml',
      'xl/_rels/workbook.xml.rels',
      'xl/styles.xml',
      'xl/worksheets/sheet1.xml',
      'xl/worksheets/sheet2.xml',
    ]);
    expect(parts.get('xl/workbook.xml')).toContain('name="Продукция &amp; услуги"');
    expect(parts.get('xl/_rels/workbook.xml.rels')).toContain('Id="rId3"');
    const builder = new XlsxFormWorkbook();
    expect(builder.build(sheets)).toEqual(builder.build(sheets));
  });

  test('значения - только текст: формула, число и разметка остаются строками', () => {
    const texts = ['=1+1', '0012345', '<b>&"x"</b>', 'две\nстроки', 'a\u0001b'];
    const rows = [texts.map((text) => ({ text, style: 'text' as const }))];
    const xml = build([sheet(rows)]).get('xl/worksheets/sheet1.xml') ?? '';
    expect(xml).not.toContain('<f>');
    expect(xml).not.toContain('<v>');
    expect(xml.match(/t="inlineStr"/g)).toHaveLength(texts.length);
    expect(xml).toContain('>=1+1<');
    expect(xml).toContain('>0012345<');
    expect(xml).toContain('&lt;b&gt;&amp;&quot;x&quot;&lt;/b&gt;');
    expect(xml).toContain('>ab<');
  });

  test('стили различаются, пустая ячейка без значения, колонка скрыта, шапка закреплена', () => {
    const rows: FormSheet['rows'] = [
      [
        { text: 'a', style: 'header' },
        { text: 'b', style: 'text' },
        { text: '', style: 'empty' },
        { text: 'd', style: 'service' },
      ],
    ];
    const columns = [{ width: 12 }, { width: 8, hidden: true }];
    const parts = build([sheet(rows, { columns, frozenColumns: 2 })]);
    const xml = parts.get('xl/worksheets/sheet1.xml') ?? '';
    expect(xml).toContain('<c r="C1" s="3"/>');
    expect([...xml.matchAll(/ s="(\d)"/g)].map((match) => match[1])).toEqual(['1', '2', '3', '4']);
    expect(xml).toContain('<col min="2" max="2" width="8" customWidth="1" style="2" hidden="1"/>');
    expect(xml).toContain('xSplit="2" ySplit="1" topLeftCell="C2"');
    expect(parts.get('xl/styles.xml')).toContain('FFFFF2CC');
  });

  test('лист «Как заполнить»: крупный заголовок, пояснения без рамки, примеры своим цветом', () => {
    const rows: FormSheet['rows'] = [
      [{ text: 'Заголовок', style: 'title' }],
      [{ text: 'Шаг 1', style: 'section' }],
      [
        { text: '', style: 'note' },
        { text: 'длинное пояснение', style: 'note' },
      ],
      [{ text: 'пример', style: 'example' }],
    ];
    const columns = [{ width: 30, style: 'note' as const }, { width: 40 }];
    const parts = build([sheet(rows, { columns })]);
    const xml = parts.get('xl/worksheets/sheet1.xml') ?? '';
    expect([...xml.matchAll(/ s="(\d)"/g)].map((match) => match[1])).toEqual([
      '5',
      '6',
      '7',
      '7',
      '8',
    ]);
    // Пустые ячейки первой колонки - без рамки, второй - как раньше (текстовые с рамкой).
    expect(xml).toContain('<col min="1" max="1" width="30" customWidth="1" style="7"/>');
    expect(xml).toContain('<col min="2" max="2" width="40" customWidth="1" style="2"/>');
    const styles = parts.get('xl/styles.xml') ?? '';
    const formats = [...styles.matchAll(/<xf numFmtId="49"[^>]*>.*?<\/xf>/g)].map((m) => m[0]);
    expect(formats).toHaveLength(8);
    // Заголовок листа - жирный 16, пояснение и заголовок шага - без рамки и переноса.
    expect(styles).toContain('<font><b/><sz val="16"/>');
    expect(styles).toContain('<font><i/><sz val="11"/>');
    for (const index of [4, 5, 6]) {
      expect(formats[index]).toContain('borderId="0"');
      expect(formats[index]).not.toContain('wrapText');
    }
    expect(formats[7]).toContain('wrapText="1"');
    expect(styles).toContain('FFE2EFDA');
    // С patch-142 палитра - общая палитра проекта: стили анкеты 1-8 прежние, дальше числа и даты.
    expect(styles).toContain(`<cellXfs count="${Object.keys(TABLE_STYLES).length + 1}">`);
  });

  test('высота строки по переносу (общий слой patch-142): длинный текст виден без правки', () => {
    const long = 'Описание продукции поставщика, '.repeat(12);
    const xml =
      build([
        sheet([
          [{ text: 'Шапка', style: 'header' }],
          [{ text: long, style: 'text' }],
          [{ text: 'коротко', style: 'text' }],
        ]),
      ]).get('xl/worksheets/sheet1.xml') ?? '';
    const rows = [...xml.matchAll(/<row [^>]*>/gu)].map((match) => match[0]);
    expect(rows[1]).toContain('customHeight="1"');
    expect(rows[2]).not.toContain('customHeight');
  });

  test('колонок больше 26, слишком длинный текст обрезан до предела Excel', () => {
    const cells = Array.from({ length: 53 }, () => ({ text: 'x', style: 'text' as const }));
    cells[0] = { text: 'я'.repeat(CELL_MAX_CHARS + 1), style: 'text' };
    const xml = build([sheet([cells])]).get('xl/worksheets/sheet1.xml') ?? '';
    for (const name of ['Z1', 'AA1', 'AZ1', 'BA1']) expect(xml).toContain(`r="${name}"`);
    expect(xml.match(/я/g)).toHaveLength(CELL_MAX_CHARS);
  });
});
