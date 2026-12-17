import { deflateSync } from 'node:zlib';

/** Файлы PDF для проверок обрезки страниц (задача .61): классическая и потоковая формы. */

export const enc = (text: string): Uint8Array => Buffer.from(text, 'latin1');

export function join(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

/** Страница i: текст «PAGE i» в потоке содержимого. */
function content(page: number): string {
  const body = `BT /F1 12 Tf 10 10 Td (PAGE ${page}) Tj ET`;
  return `<</Length ${body.length}>>\nstream\n${body}\nendstream`;
}

/** Классический файл: таблица xref, страницы в плоском дереве. */
export function classicPdf(pages: number, options: { encrypt?: boolean } = {}): Uint8Array {
  const parts: Uint8Array[] = [enc('%PDF-1.4\n')];
  const offsets = new Map<number, number>();
  let length = parts[0]?.length ?? 0;
  const put = (num: number, body: string): void => {
    offsets.set(num, length);
    const bytes = enc(`${num} 0 obj\n${body}\nendobj\n`);
    parts.push(bytes);
    length += bytes.length;
  };
  const kids = Array.from({ length: pages }, (_, i) => `${4 + i * 2} 0 R`).join(' ');
  put(1, '<</Type/Catalog/Pages 2 0 R>>');
  put(2, `<</Type/Pages/Kids[${kids}]/Count ${pages}>>`);
  put(3, '<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>');
  for (let i = 0; i < pages; i += 1) {
    put(
      4 + i * 2,
      `<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]/Contents ${5 + i * 2} 0 R` +
        '/Resources<</Font<</F1 3 0 R>>>>>>',
    );
    put(5 + i * 2, content(i + 1));
  }
  const size = 4 + pages * 2;
  const xrefAt = length;
  let table = `xref\n0 ${size}\n0000000000 65535 f \n`;
  for (let n = 1; n < size; n += 1) {
    table += `${String(offsets.get(n) ?? 0).padStart(10, '0')} 00000 n \n`;
  }
  const encrypt = options.encrypt === true ? '/Encrypt<</Filter/Standard/V 1>>' : '';
  table += `trailer\n<</Size ${size}/Root 1 0 R${encrypt}>>\nstartxref\n${xrefAt}\n%%EOF\n`;
  parts.push(enc(table));
  return join(parts);
}

/** Файл PDF 1.5: объекты в потоке объектов, xref-поток с PNG-предиктором «Up». */
export function streamPdf(pages: number): Uint8Array {
  const parts: Uint8Array[] = [enc('%PDF-1.5\n')];
  let length = parts[0]?.length ?? 0;
  const offsets = new Map<number, number>();
  const put = (num: number, body: string | Uint8Array, wrapped = true): void => {
    offsets.set(num, length);
    const bytes =
      typeof body === 'string'
        ? enc(wrapped ? `${num} 0 obj\n${body}\nendobj\n` : body)
        : join([enc(`${num} 0 obj\n`), body, enc('\nendobj\n')]);
    parts.push(bytes);
    length += bytes.length;
  };
  // Номера: 1 каталог, 2 страницы, 3 шрифт (в потоке объектов 4), страницы 5.., содержимое после.
  const pageNum = (i: number): number => 5 + i;
  const contentNum = (i: number): number => 5 + pages + i;
  const streamNum = 5 + pages * 2;
  const xrefNum = streamNum + 1;
  const kidsList = Array.from({ length: pages }, (_, i) => `${pageNum(i)} 0 R`).join(' ');
  const packed: [number, string][] = [
    [1, '<</Type/Catalog/Pages 2 0 R>>'],
    [2, `<</Type/Pages/Kids[${kidsList}]/Count ${pages}>>`],
    [3, '<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>'],
    ...Array.from({ length: pages }, (_, i): [number, string] => [
      pageNum(i),
      `<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]/Contents ${contentNum(i)} 0 R` +
        '/Resources<</Font<</F1 3 0 R>>>>>>',
    ]),
  ];
  for (let i = 0; i < pages; i += 1) {
    const body = `BT /F1 12 Tf 10 10 Td (PAGE ${i + 1}) Tj ET`;
    put(contentNum(i), `<</Length ${body.length}>>\nstream\n${body}\nendstream`);
  }
  let header = '';
  let bodies = '';
  for (const [num, body] of packed) {
    header += `${num} ${bodies.length} `;
    bodies += `${body} `;
  }
  const raw = deflateSync(enc(header + bodies));
  put(
    streamNum,
    join([
      enc(
        `<</Type/ObjStm/N ${packed.length}/First ${header.length}/Filter/FlateDecode` +
          `/Length ${raw.length}>>\nstream\n`,
      ),
      raw,
      enc('\nendstream'),
    ]),
  );
  // xref-поток: строки [тип, смещение(2 байта), поле3(1 байт)], предиктор Up.
  const entries: number[][] = [];
  const xrefOffset = length;
  offsets.set(xrefNum, xrefOffset);
  for (let n = 0; n <= xrefNum; n += 1) {
    const packedIndex = packed.findIndex(([num]) => num === n);
    if (n === 0) entries.push([0, 0, 0, 255]);
    else if (packedIndex >= 0) entries.push([2, 0, streamNum, packedIndex]);
    else {
      const offset = offsets.get(n) ?? 0;
      entries.push([1, (offset >> 8) & 255, offset & 255, 0]);
    }
  }
  const width = 4;
  const rows: number[] = [];
  let previous = new Array<number>(width).fill(0);
  for (const row of entries) {
    rows.push(2, ...row.map((value, i) => (value - (previous[i] ?? 0) + 256) & 255));
    previous = row;
  }
  const data = deflateSync(Uint8Array.from(rows));
  put(
    xrefNum,
    join([
      enc(
        `<</Type/XRef/Size ${xrefNum + 1}/W[1 2 1]/Root 1 0 R/Filter/FlateDecode` +
          `/DecodeParms<</Predictor 12/Columns ${width}>>/Length ${data.length}>>\nstream\n`,
      ),
      data,
      enc('\nendstream'),
    ]),
  );
  parts.push(enc(`startxref\n${xrefOffset}\n%%EOF\n`));
  return join(parts);
}

