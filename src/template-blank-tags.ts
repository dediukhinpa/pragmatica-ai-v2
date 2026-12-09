import { inflateRawSync } from 'node:zlib';
import { DomainError } from '@business-ai/core';
import { zipParts } from './adapters/zip-parts';
import {
  ANY_TAG,
  BLOCK_END_TAG,
  ZIP_FLAG_ENCRYPTED,
  ZIP_METHOD_DEFLATE,
  ZIP_METHOD_STORED,
  decodeEntities,
  findEndOfCentralDirectory,
  localDataOffset,
  looksLikeZip,
  readCentralEntries,
  readEndOfCentralDirectory,
} from './outgoing-guard-common';
import { UNFILLED_FIELD_MARKER } from './unfilled-field-marker';

/**
 * Метки шаблона в пустом документе (patch-147). Грамматика - та же, что у рендера сборки
 * документов (платформа 1.3.3, `services/documents/documents/render.py`): поле `{{имя}}`
 * (`PLACEHOLDER_RE`), директивы `{{#if имя}}`, `{{#if имя=значение}}`, `{{#unless имя}}`,
 * `{{/if}}`. Сверх неё узнаются секции и прочий синтаксис шаблонизаторов (`{{#items}}`,
 * `{{^items}}`, `{{/items}}`, `{{! ... }}`, `{{> ... }}`, `{{else}}`, `{{{поле}}}`): рендер
 * сборки их не знает, а в пустой шаблон они попасть не должны.
 *
 * Правило пустого шаблона: синтаксис убирается (текст блока остаётся), каждое поле - ровно
 * `UNFILLED_FIELD_MARKER`. Метка, разбитая Word на несколько run (или на несколько `<r>` в
 * строке xlsx), склеивается по тексту абзаца и заменяется так же, как это делает рендер:
 * значение в первом run, хвосты остальных обрезаются.
 */

/** Поле рендера сборки: ровно `PLACEHOLDER_RE` render.py (имя без пробелов и скобок). */
const RENDER_FIELD = /^\{\{\s*([^{}\s]+?)\s*\}\}$/u;
/** Длина метки без скобок, дальше которой текст меткой не считается (как у значения директивы). */
const TAG_MAX_CHARS = 500;
/** Любая метка: тройные скобки `{{{...}}}` или двойные `{{...}}`, без скобок внутри. */
const ANY_TEMPLATE_TAG = new RegExp(
  `\\{\\{\\{[^{}]{0,${TAG_MAX_CHARS}}\\}\\}\\}|\\{\\{[^{}]{0,${TAG_MAX_CHARS}}\\}\\}`,
  'gu',
);
/**
 * Начало синтаксической метки: `#` (if, unless, секция, each), `^` (инвертированная секция),
 * `/` (закрытие), `!` (комментарий), `>` (вставка), `=` (смена разделителей).
 */
const SYNTAX_LEAD = /^[#^/!>=]/u;
/** `{{else}}` - граница веток: в пустом шаблоне обе ветки остаются, граница уходит. */
const ELSE_WORD = 'else';
/** Остаток меток в тексте документа: последний рубеж ищет ровно эти две пары. */
const BRACE_PAIR = /\{\{|\}\}/gu;

/** Как поступить с полем: `render` - оставить рендеру сборки, `all` - заменить маркером. */
export type BlankMode = 'render' | 'all';

/** Вид метки для пустого шаблона. */
type TagKind = 'syntax' | 'render_field' | 'other_field';

function tagKind(tag: string): TagKind {
  if (tag.startsWith('{{{')) return 'other_field';
  const inner = tag.slice(2, -2).trim();
  if (SYNTAX_LEAD.test(inner) || inner === ELSE_WORD) return 'syntax';
  return RENDER_FIELD.test(tag) ? 'render_field' : 'other_field';
}

/** Итог обработки одного текста (абзаца, строки xlsx). */
interface SegmentsResult {
  segments: string[];
  changed: boolean;
  /** Синтаксические метки были, и кроме пробелов в тексте ничего не осталось. */
  onlySyntax: boolean;
  /** Поля, оставленные рендеру (режим `render`). */
  labels: string[];
}

/** Позиция смещения склеенного текста: номер сегмента и смещение в нём (как `locate` рендера). */
function locate(bounds: ReadonlyArray<[number, number]>, offset: number, isEnd: boolean) {
  for (const [index, [start, end]] of bounds.entries()) {
    const inside = isEnd ? start < offset && offset <= end : start <= offset && offset < end;
    if (inside) return { index, at: offset - start };
  }
  throw new RangeError('смещение вне текста');
}

/**
 * Заменить метки в тексте, разбитом на сегменты (run абзаца). Значение пишется в сегмент, где
 * метка началась, промежуточные сегменты пустеют, у последнего остаётся хвост - так же
 * поступает рендер сборки (`substitute_paragraph`), поэтому форматирование первого run живёт.
 */
export function blankSegments(segments: readonly string[], mode: BlankMode): SegmentsResult {
  const out = [...segments];
  const full = out.join('');
  const labels: string[] = [];
  const edits: Array<{ start: number; end: number; value: string }> = [];
  let syntax = 0;
  for (const match of full.matchAll(ANY_TEMPLATE_TAG)) {
    const tag = match[0];
    const start = match.index ?? 0;
    const kind = tagKind(tag);
    if (kind === 'syntax') syntax += 1;
    if (kind === 'render_field' && mode === 'render') {
      labels.push(RENDER_FIELD.exec(tag)?.[1] ?? '');
      continue;
    }
    const value = kind === 'syntax' ? '' : UNFILLED_FIELD_MARKER;
    edits.push({ start, end: start + tag.length, value });
  }
  if (edits.length === 0) return { segments: out, changed: false, onlySyntax: false, labels };
  const bounds: Array<[number, number]> = [];
  let position = 0;
  for (const segment of out) {
    bounds.push([position, position + segment.length]);
    position += segment.length;
  }
  // С конца: ранние смещения не съезжают.
  for (const edit of edits.reverse()) {
    const first = locate(bounds, edit.start, false);
    const last = locate(bounds, edit.end, true);
    const head = out[first.index] ?? '';
    if (first.index === last.index) {
      out[first.index] = head.slice(0, first.at) + edit.value + head.slice(last.at);
      continue;
    }
    const tail = (out[last.index] ?? '').slice(last.at);
    out[first.index] = head.slice(0, first.at) + edit.value;
    for (let index = first.index + 1; index < last.index; index += 1) out[index] = '';
    out[last.index] = tail;
  }
  const onlySyntax = syntax > 0 && out.join('').trim() === '';
  return { segments: out, changed: true, onlySyntax, labels };
}

/**
 * Пустой текст (заглушки рендера в тестах читают шаблон как текст). Строка, в которой были одни
 * синтаксические метки, уходит целиком - как абзац директивы у рендера.
 */
export function blankPlainText(
  text: string,
  mode: BlankMode,
): { text: string; labels: string[] } {
  const labels: string[] = [];
  const lines: string[] = [];
  for (const line of text.split('\n')) {
    const result = blankSegments([line], mode);
    labels.push(...result.labels);
    if (!result.onlySyntax) lines.push(result.segments.join(''));
  }
  return { text: lines.join('\n'), labels };
}

/**
 * Устройство текста в части пакета: контейнеры (абзацы) и узлы текста. Фонетика строки xlsx
 * (`rPh`) входит в строку: она не печатается, но лежит в файле, а меток в файле быть не должно.
 */
interface PartScheme {
  /** Единица склейки меток: абзац Word, абзац DrawingML, строка xlsx. */
  containers: ReadonlySet<string>;
  /** Узлы с текстом внутри контейнера. */
  texts: ReadonlySet<string>;
  /** Родители, из которых абзац из одних директив можно убрать целиком. */
  removableParents: ReadonlySet<string>;
}

/** Колонтитулы листа xlsx: текст лежит прямо в элементе. */
const XLSX_HEADER_FOOTER = [
  'oddHeader',
  'evenHeader',
  'firstHeader',
  'oddFooter',
  'evenFooter',
  'firstFooter',
];

const WORD_SCHEME: PartScheme = {
  containers: new Set(['w:p', 'a:p']),
  texts: new Set(['w:t', 'a:t']),
  // В ячейке абзац обязателен, в надписи и сноске - тоже: убираем только из тела и колонтитулов.
  removableParents: new Set(['w:body', 'w:hdr', 'w:ftr']),
};

const XLSX_SCHEME: PartScheme = {
  containers: new Set(['si', 'is', 'text', 'a:p', ...XLSX_HEADER_FOOTER]),
  texts: new Set(['t', 'a:t', ...XLSX_HEADER_FOOTER]),
  removableParents: new Set(),
};

/**
 * Что может стоять в абзаце, который убирается целиком: свойства абзаца и run, run, текст,
 * пометки правописания. Картинка, разрыв раздела, поле, закладка - абзац остаётся, уходит
 * только текст меток.
 */
const PLAIN_PARAGRAPH_PARTS: ReadonlySet<string> = new Set([
  'w:pPr',
  'w:rPr',
  'w:r',
  'w:t',
  'w:proofErr',
  'w:lastRenderedPageBreak',
]);
const PROPERTY_TAGS: ReadonlySet<string> = new Set(['w:pPr', 'w:rPr']);
const SECTION_BREAK = 'w:sectPr';
/** Узлы текста, у которых пробелы по краям держит `xml:space="preserve"`. */
const PRESERVE_SPACE_TAGS: ReadonlySet<string> = new Set(['w:t', 't']);

/** Токены XML: тег целиком или текст между тегами. */
const XML_TOKEN = /<[^>]*>|[^<]+/gu;
const TAG_NAME = /^<\/?([^\s/>]+)/u;

/** Экранировать текст узла обратно в XML. */
function escapeXmlText(text: string): string {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

/** Открытый контейнер при проходе по токенам. */
interface OpenContainer {
  start: number;
  parent: string;
  /** Номера текстовых токенов контейнера. */
  segments: number[];
  /** Есть что-то кроме run и текста: целиком не убирать. */
  special: boolean;
}

/** Итог обработки части пакета. */
interface PartResult {
  xml: string;
  changed: boolean;
  labels: string[];
}

/** Применить замены к контейнеру: текст сегментов и признак `xml:space`. */
function applyContainer(
  tokens: string[],
  container: OpenContainer,
  end: number,
  scheme: PartScheme,
  mode: BlankMode,
  labels: string[],
): boolean {
  const texts = container.segments.map((index) => decodeEntities(tokens[index] ?? ''));
  const result = blankSegments(texts, mode);
  labels.push(...result.labels);
  if (!result.changed) return false;
  const removable =
    result.onlySyntax && !container.special && scheme.removableParents.has(container.parent);
  if (removable) {
    for (let index = container.start; index <= end; index += 1) tokens[index] = '';
    return true;
  }
  for (const [position, index] of container.segments.entries()) {
    const text = result.segments[position] ?? '';
    tokens[index] = escapeXmlText(text);
    const open = tokens[index - 1] ?? '';
    const name = TAG_NAME.exec(open)?.[1] ?? '';
    if (PRESERVE_SPACE_TAGS.has(name) && !open.includes('xml:space')) {
      tokens[index - 1] = open.replace(/>$/u, ' xml:space="preserve">');
    }
  }
  return true;
}

/** Обработать XML одной части по схеме. */
function blankXmlPart(xml: string, scheme: PartScheme, mode: BlankMode): PartResult {
  const tokens = xml.match(XML_TOKEN) ?? [];
  const elements: string[] = [];
  const open: OpenContainer[] = [];
  const labels: string[] = [];
  let propertyDepth = 0;
  let changed = false;
  for (const [index, token] of tokens.entries()) {
    if (!token.startsWith('<')) {
      const top = elements[elements.length - 1] ?? '';
      const container = open[open.length - 1];
      if (container !== undefined && scheme.texts.has(top)) {
        container.segments.push(index);
      }
      continue;
    }
    if (token.startsWith('<?') || token.startsWith('<!')) continue;
    const name = TAG_NAME.exec(token)?.[1] ?? '';
    const container = open[open.length - 1];
    if (token.startsWith('</')) {
      elements.pop();
      if (PROPERTY_TAGS.has(name)) propertyDepth = Math.max(0, propertyDepth - 1);
      if (scheme.containers.has(name) && container !== undefined) {
        open.pop();
        changed = applyContainer(tokens, container, index, scheme, mode, labels) || changed;
      }
      continue;
    }
    const plain = PLAIN_PARAGRAPH_PARTS.has(name) || (propertyDepth > 0 && name !== SECTION_BREAK);
    if (container !== undefined && !plain) container.special = true;
    if (token.endsWith('/>')) continue;
    if (PROPERTY_TAGS.has(name)) propertyDepth += 1;
    if (scheme.containers.has(name)) {
      const parent = elements[elements.length - 1] ?? '';
      open.push({ start: index, parent, segments: [], special: false });
    }
    elements.push(name);
  }
  return { xml: changed ? tokens.join('') : xml, changed, labels };
}

/** Вид пакета: документ Word или книга Excel. */
export type PackageKind = 'docx' | 'xlsx';

/** Части с текстом документа: всё XML под `word/` или `xl/` (тело, колонтитулы, сноски...). */
const TEXT_PARTS: Readonly<Record<PackageKind, RegExp>> = {
  docx: /^word\/.+\.xml$/iu,
  xlsx: /^xl\/.+\.xml$/iu,
};
const SCHEMES: Readonly<Record<PackageKind, PartScheme>> = { docx: WORD_SCHEME, xlsx: XLSX_SCHEME };
/** Части текста документа для последнего рубежа: любой пакет Office. */
const ANY_TEXT_PART = /^(?:word|xl|ppt)\/.+\.xml$/iu;
/** Предел распакованного шаблона: столько же держит проверка исходящих файлов. */
const MAX_UNPACKED_TEMPLATE_BYTES = 64 * 1024 * 1024;
const WORD_MAIN_TYPE = 'application/vnd.openxmlformats-officedocument.wordprocessingml';
const MAIN_TEMPLATE_TYPE = `${WORD_MAIN_TYPE}.template.main+xml`;
const MAIN_DOCUMENT_TYPE = `${WORD_MAIN_TYPE}.document.main+xml`;
const CONTENT_TYPES_PART = '[Content_Types].xml';

/** Часть пакета: имя и распакованные байты. */
interface PackagePart {
  name: string;
  data: Uint8Array;
}

/** Отказ: шаблон не читается как пакет Office. Текст для сотрудника, без подробностей. */
function brokenTemplate(): DomainError {
  return new DomainError('invalid_input', 'Файл шаблона повреждён: пустой шаблон не собран.');
}

/** Распаковать все части пакета (без шифрования и zip64, с пределом размера). */
export function readPackageParts(bytes: Uint8Array): PackagePart[] {
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  try {
    const eocd = findEndOfCentralDirectory(buf);
    if (eocd < 0) throw brokenTemplate();
    const { total, offset } = readEndOfCentralDirectory(buf, eocd);
    let budget = MAX_UNPACKED_TEMPLATE_BYTES;
    return readCentralEntries(buf, offset, total).map((entry) => {
      if ((entry.flags & ZIP_FLAG_ENCRYPTED) !== 0 || entry.uncompressedSize > budget) {
        throw brokenTemplate();
      }
      const start = localDataOffset(buf.subarray(entry.localOffset), entry.localOffset);
      const packed = buf.subarray(start, start + entry.compressedSize);
      let data: Uint8Array;
      if (entry.method === ZIP_METHOD_STORED) data = packed;
      else if (entry.method === ZIP_METHOD_DEFLATE) {
        data = inflateRawSync(packed, { maxOutputLength: Math.max(1, budget) });
      } else throw brokenTemplate();
      budget -= data.length;
      return { name: entry.name, data };
    });
  } catch (error) {
    // Битый каталог, чтение за границей буфера, сбой распаковки - один понятный отказ.
    if (error instanceof DomainError) throw error;
    throw brokenTemplate();
  }
}

/** Итог обработки пакета: байты, признак изменений и поля для рендера. */
export interface BlankPackageResult {
  bytes: Uint8Array;
  changed: boolean;
  labels: string[];
}

/**
 * Пустой пакет Office: метки во всех частях текста (`word/*.xml` или `xl/*.xml`). В режиме
 * `render` поля рендера остаются (их заполнит рендер сборки, имена - в `labels`), в режиме
 * `all` каждое поле становится маркером. `asDocument` - шаблон Word (.dotx) превращается в
 * документ: рендер сборки открывает только документ. Без изменений - исходные байты.
 */
export function blankPackage(
  bytes: Uint8Array,
  kind: PackageKind,
  mode: BlankMode,
  asDocument = false,
): BlankPackageResult {
  if (!looksLikeZip(bytes)) {
    const text = new TextDecoder().decode(bytes);
    const blank = blankPlainText(text, mode);
    const changed = blank.text !== text;
    return {
      bytes: changed ? new TextEncoder().encode(blank.text) : bytes,
      changed,
      labels: [...new Set(blank.labels)],
    };
  }
  const parts = readPackageParts(bytes);
  const labels: string[] = [];
  let changed = false;
  const out: Array<[string, Uint8Array]> = parts.map(({ name, data }) => {
    let xml: string | undefined;
    if (TEXT_PARTS[kind].test(name)) {
      const result = blankXmlPart(new TextDecoder().decode(data), SCHEMES[kind], mode);
      labels.push(...result.labels);
      if (result.changed) xml = result.xml;
    } else if (asDocument && name === CONTENT_TYPES_PART) {
      const types = new TextDecoder().decode(data);
      if (types.includes(MAIN_TEMPLATE_TYPE)) {
        xml = types.replace(MAIN_TEMPLATE_TYPE, MAIN_DOCUMENT_TYPE);
      }
    }
    if (xml === undefined) return [name, data];
    changed = true;
    return [name, new TextEncoder().encode(xml)];
  });
  return {
    bytes: changed ? new Uint8Array(zipParts(out)) : bytes,
    changed,
    labels: [...new Set(labels)],
  };
}

/** Текст части без разметки: абзацы и ячейки на отдельных строках, run склеены. */
function partText(xml: string): string {
  return decodeEntities(xml.replace(BLOCK_END_TAG, '\n').replace(ANY_TAG, ''));
}

/**
 * Сколько раз в тексте документа встречается `{{` или `}}` (последний рубеж перед отправкой
 * пустого шаблона). Пакет Office - текст всех частей `word/`, `xl/`, `ppt/` (метка, разбитая
 * на run, склеивается); прочий файл - как текст UTF-8. Пакет не читается - отказ
 * (`invalid_input`).
 */
export function countTemplateBraces(bytes: Uint8Array): number {
  if (!looksLikeZip(bytes)) {
    return (new TextDecoder().decode(bytes).match(BRACE_PAIR) ?? []).length;
  }
  let count = 0;
  for (const part of readPackageParts(bytes)) {
    if (!ANY_TEXT_PART.test(part.name)) continue;
    count += (partText(new TextDecoder().decode(part.data)).match(BRACE_PAIR) ?? []).length;
  }
  return count;
}
