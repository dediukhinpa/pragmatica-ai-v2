import { UnfilledPlaceholdersError } from '@business-ai/core';
import type { DocumentRenderer, RenderedDocument, RenderRequest } from '@business-ai/core';
import { zipParts } from '../../src/adapters/zip-parts';
import { readPackageParts } from '../../src/template-blank-tags';
import { buildTestZip, type TestZipPart } from './outgoing-zip-support';

/**
 * Синтетика для пустых шаблонов (patch-147). Боевые шаблоны не читаются: здесь те же виды меток
 * (поля, строки таблицы, условия, метки из нескольких run, колонтитулы, сноски, xlsx).
 *
 * `DocxRenderContract` - двойник рендера сборки документов по контракту платформы 1.3.3
 * (`services/documents/documents/render.py`): подставляет `{{имя}}` только в прямые run
 * абзацев тела, ячеек и колонтитулов (`paragraph.runs`), значение пишет в первый run метки,
 * хвосты обрезает; остаток меток в тексте тела и колонтитулов (включая надписи и ссылки) -
 * 422 `unfilled_placeholders`. Директивы до него доходить не должны: пустой шаблон убирает их
 * раньше, поэтому двойник на них падает.
 */

const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const W_NS = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';
const PLACEHOLDER_RE = /\{\{\s*([^{}\s]+?)\s*\}\}/gu;
const DIRECTIVE_RE =
  /\{\{\s*(?:#(?:if|unless)\s+[^{}\s=]+\s*(?:=\s*[^{}\s][^{}]{0,199}?)?|\/if)\s*\}\}/u;
/** Части, которые обходит рендер: тело и колонтитулы. */
const RENDERED_PART = /^word\/(?:document|header\d*|footer\d*)\.xml$/u;
const TOKEN = /<[^>]*>|[^<]+/gu;
const NAME = /^<\/?([^\s/>]+)/u;

/** Двойник рендера сборки: запросы видны тесту. */
export class DocxRenderContract implements DocumentRenderer {
  readonly requests: RenderRequest[] = [];

  async render(request: RenderRequest): Promise<RenderedDocument> {
    this.requests.push(request);
    if (request.template.kind !== 'bytes') throw new Error('двойник читает только байты');
    if (Object.keys(request.data.lists).length > 0) throw new Error('списки двойник не знает');
    const fields = new Map(
      Object.entries(request.data.fields).map(([key, value]) => [key, String(value)]),
    );
    const leftover = new Set<string>();
    const parts = readPackageParts(request.template.content).map(({ name, data }) => {
      if (!RENDERED_PART.test(name)) return [name, data] as [string, Uint8Array];
      const xml = renderPart(new TextDecoder().decode(data), fields, leftover);
      return [name, new TextEncoder().encode(xml)] as [string, Uint8Array];
    });
    if (leftover.size > 0) throw new UnfilledPlaceholdersError([...leftover].sort());
    return {
      name: request.outputName,
      mimeType: DOCX_MIME,
      content: new Uint8Array(zipParts(parts)),
      unusedKeys: [],
    };
  }
}

/** Подстановка в прямые run абзацев верхнего уровня и поиск остатка во всех абзацах. */
function renderPart(xml: string, fields: Map<string, string>, leftover: Set<string>): string {
  const tokens = xml.match(TOKEN) ?? [];
  const stack: string[] = [];
  let direct: number[] = [];
  let all: string[] = [];
  for (const [index, token] of tokens.entries()) {
    if (!token.startsWith('<')) {
      if (stack.includes('w:p') && stack[stack.length - 1] === 'w:t') {
        all.push(token);
        const depth = stack.filter((name) => name === 'w:p').length;
        const parent = stack[stack.length - 2];
        const paragraph = stack[stack.length - 3];
        if (depth === 1 && parent === 'w:r' && paragraph === 'w:p') direct.push(index);
      }
      continue;
    }
    if (token.startsWith('<?')) continue;
    const name = NAME.exec(token)?.[1] ?? '';
    if (token.startsWith('</')) {
      stack.pop();
      if (name === 'w:p' && !stack.includes('w:p')) {
        const text = all.join('');
        if (DIRECTIVE_RE.test(text)) throw new Error('директива дошла до рендера');
        substitute(tokens, direct, fields);
        direct = [];
        all = [];
      }
      continue;
    }
    if (!token.endsWith('/>')) stack.push(name);
  }
  const result = tokens.join('');
  // Остаток ищется после подстановки по всему тексту абзацев (как `_all_text` рендера).
  for (const paragraph of textsAfter(result)) {
    for (const match of paragraph.matchAll(PLACEHOLDER_RE)) leftover.add(match[1] ?? '');
  }
  return result;
}

/** Тексты абзацев верхнего уровня со всем вложенным текстом. */
function textsAfter(xml: string): string[] {
  const texts: string[] = [];
  const stack: string[] = [];
  let current: string[] = [];
  for (const token of xml.match(TOKEN) ?? []) {
    if (!token.startsWith('<')) {
      if (stack.includes('w:p') && stack[stack.length - 1] === 'w:t') current.push(token);
      continue;
    }
    if (token.startsWith('<?')) continue;
    const name = NAME.exec(token)?.[1] ?? '';
    if (token.startsWith('</')) {
      stack.pop();
      if (name === 'w:p' && !stack.includes('w:p')) {
        texts.push(current.join(''));
        current = [];
      }
      continue;
    }
    if (!token.endsWith('/>')) stack.push(name);
  }
  return texts;
}

/** `substitute_paragraph`: значение в первый run метки, промежуточные пусты, хвост в последнем. */
function substitute(tokens: string[], runs: readonly number[], fields: Map<string, string>): void {
  const texts = runs.map((index) => tokens[index] ?? '');
  const full = texts.join('');
  const matches = [...full.matchAll(PLACEHOLDER_RE)].filter((m) => fields.has(m[1] ?? ''));
  const bounds: Array<[number, number]> = [];
  let position = 0;
  for (const text of texts) {
    bounds.push([position, position + text.length]);
    position += text.length;
  }
  const find = (offset: number, isEnd: boolean): [number, number] => {
    const index = bounds.findIndex(([a, b]) =>
      isEnd ? a < offset && offset <= b : a <= offset && offset < b,
    );
    return [index, offset - (bounds[index]?.[0] ?? 0)];
  };
  for (const match of matches.reverse()) {
    const value = fields.get(match[1] ?? '') ?? '';
    const start = match.index ?? 0;
    const [i, so] = find(start, false);
    const [j, eo] = find(start + match[0].length, true);
    if (i === j) {
      texts[i] = (texts[i] ?? '').slice(0, so) + value + (texts[i] ?? '').slice(eo);
      continue;
    }
    const tail = (texts[j] ?? '').slice(eo);
    texts[i] = (texts[i] ?? '').slice(0, so) + value;
    for (let k = i + 1; k < j; k += 1) texts[k] = '';
    texts[j] = tail;
  }
  for (const [position, index] of runs.entries()) tokens[index] = texts[position] ?? '';
}

/** Абзац из run: каждый аргумент - отдельный run (так Word разбивает метки). */
export function para(...runs: string[]): string {
  const body = runs.map((text) => `<w:r><w:t xml:space="preserve">${text}</w:t></w:r>`);
  return `<w:p><w:pPr><w:jc w:val="both"/></w:pPr>${body.join('')}</w:p>`;
}

/** Строка таблицы: по абзацу в ячейке. */
export function tableRow(...cells: string[]): string {
  return `<w:tr>${cells.map((cell) => `<w:tc>${para(cell)}</w:tc>`).join('')}</w:tr>`;
}

/** Таблица из строк. */
export function table(...rows: string[]): string {
  return `<w:tbl><w:tblPr/>${rows.join('')}</w:tbl>`;
}

/** Надпись (текстовое поле) с абзацем внутри: вложенный абзац, куда рендер не заходит. */
export function textBox(text: string): string {
  return (
    `<w:p><w:r><w:drawing><wp:inline><a:graphic><a:graphicData><wps:wsp><wps:txbx>` +
    `<w:txbxContent>${para(text)}</w:txbxContent></wps:txbx></wps:wsp></a:graphicData>` +
    `</a:graphic></wp:inline></w:drawing></w:r></w:p>`
  );
}

/** Абзац со ссылкой: run внутри `w:hyperlink` - не прямой run абзаца. */
export function hyperlink(lead: string, text: string): string {
  return (
    `<w:p><w:r><w:t xml:space="preserve">${lead}</w:t></w:r><w:hyperlink r:id="rId9">` +
    `<w:r><w:t>${text}</w:t></w:r></w:hyperlink></w:p>`
  );
}

/** Части синтетического docx. */
export interface DocxParts {
  body: string;
  header?: string;
  footer?: string;
  footnotes?: string;
  /** Тип основной части: шаблон Word (.dotx) или документ. */
  template?: boolean;
  /** Двоичная часть (картинка): должна пережить пересборку без изменений. */
  media?: Uint8Array;
}

const MAIN_TYPE = 'application/vnd.openxmlformats-officedocument.wordprocessingml';

/** Собрать синтетический docx. */
export function syntheticDocx(parts: DocxParts): Uint8Array {
  const kind = parts.template === true ? 'template' : 'document';
  const zip: TestZipPart[] = [
    {
      name: '[Content_Types].xml',
      data:
        '<Types><Override PartName="/word/document.xml" ' +
        `ContentType="${MAIN_TYPE}.${kind}.main+xml"/></Types>`,
    },
    {
      name: 'word/document.xml',
      data: `<w:document ${W_NS}><w:body>${parts.body}<w:sectPr/></w:body></w:document>`,
    },
  ];
  if (parts.header !== undefined) {
    zip.push({ name: 'word/header1.xml', data: `<w:hdr ${W_NS}>${parts.header}</w:hdr>` });
  }
  if (parts.footer !== undefined) {
    zip.push({ name: 'word/footer1.xml', data: `<w:ftr ${W_NS}>${parts.footer}</w:ftr>` });
  }
  if (parts.footnotes !== undefined) {
    zip.push({
      name: 'word/footnotes.xml',
      data:
        `<w:footnotes ${W_NS}><w:footnote w:id="1">${parts.footnotes}</w:footnote>` +
        '</w:footnotes>',
    });
  }
  if (parts.media !== undefined) zip.push({ name: 'word/media/image1.png', data: parts.media });
  return new Uint8Array(buildTestZip(zip));
}

/** Синтетическая книга xlsx: общие строки и лист. */
export function syntheticXlsx(sharedStrings: readonly string[], sheetCells: string): Uint8Array {
  const sst = `<sst count="${sharedStrings.length}">${sharedStrings.join('')}</sst>`;
  return new Uint8Array(
    buildTestZip([
      { name: '[Content_Types].xml', data: '<Types/>' },
      {
        name: 'xl/workbook.xml',
        data: '<workbook><sheets><sheet name="Счёт"/></sheets></workbook>',
      },
      { name: 'xl/sharedStrings.xml', data: sst },
      { name: 'xl/worksheets/sheet1.xml', data: sheetCells },
    ]),
  );
}

/** XML части пакета по имени. */
export function partXml(bytes: Uint8Array, name: string): string {
  const part = readPackageParts(bytes).find((item) => item.name === name);
  return part === undefined ? '' : new TextDecoder().decode(part.data);
}

/** Тексты абзацев части Word (тело, ячейки - по порядку; вложенные абзацы - отдельно). */
export function paragraphTexts(xml: string): string[] {
  return [...xml.matchAll(/<w:p>(?:(?!<w:p>).)*?<\/w:p>/gsu)].map((match) =>
    match[0].replace(/<[^>]*>/gu, ''),
  );
}

/** Тексты строк xlsx (`<si>`, `<is>`, колонтитулы) по порядку. */
export function xlsxTexts(xml: string): string[] {
  return [...xml.matchAll(/<(si|is|oddHeader)>(.*?)<\/\1>/gsu)].map((match) =>
    (match[2] ?? '').replace(/<[^>]*>/gu, ''),
  );
}

/** Сколько раз встречается подстрока. */
export function countOf(text: string, needle: string): number {
  return text.split(needle).length - 1;
}
