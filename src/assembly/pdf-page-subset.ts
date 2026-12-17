import { inflateSync } from 'node:zlib';

/**
 * Обрезка PDF до выбранных страниц без внешних библиотек (задача .61). Сервис документов
 * отдаёт не больше 20 картинок на файл и страниц выбирать не умеет, поэтому каталог режется на
 * группы страниц здесь, а в documents уходит по группе. Исходный файл не меняется: к нему
 * дописывается инкрементальное обновление, где корень дерева страниц перечисляет только нужные.
 * Любая неуверенность разбора - отказ с причиной (`ok: false`), вызывающий читает файл целиком.
 */

/** Предел вложенности дерева страниц и цепочки xref: защита от циклов в битом файле. */
const MAX_DEPTH = 64;
/** Сколько последних байт просматривается в поисках startxref. */
const TAIL_BYTES = 2048;
/** Предел записей в одной таблице xref и страниц в файле. */
const MAX_OBJECTS = 2_000_000;
const MAX_PAGES = 5000;
const WHITESPACE = new Set([0, 9, 10, 12, 13, 32]);
const DELIMITERS = new Set(['(', ')', '<', '>', '[', ']', '{', '}', '/', '%']);

interface Name {
  name: string;
}
interface Str {
  str: Uint8Array;
}
interface Ref {
  num: number;
  gen: number;
}
interface Dict {
  dict: Map<string, Obj>;
}
interface StreamObj {
  dict: Dict;
  data: Uint8Array;
}
type Obj = null | boolean | number | Name | Str | Ref | Dict | StreamObj | Obj[];

/** Файл разобрать нельзя или результату нельзя доверять. */
class PdfUnsupported extends Error {}

function fail(reason: string): never {
  throw new PdfUnsupported(reason);
}

const isName = (value: Obj | Keyword | undefined): value is Name =>
  typeof value === 'object' && value !== null && !Array.isArray(value) && 'name' in value;
const isRef = (value: Obj | Keyword | undefined): value is Ref =>
  typeof value === 'object' && value !== null && !Array.isArray(value) && 'num' in value;
const isDict = (value: Obj | Keyword | undefined): value is Dict =>
  typeof value === 'object' && value !== null && !Array.isArray(value) && 'dict' in value &&
  !('data' in value);
const isStream = (value: Obj | Keyword | undefined): value is StreamObj =>
  typeof value === 'object' && value !== null && !Array.isArray(value) && 'data' in value;

/** Разбор объектов PDF: токены и значения; потоки читаются по /Length (с запасным поиском). */
class Lexer {
  constructor(
    readonly buf: Uint8Array,
    public pos: number,
    private readonly lengthOf: (value: Obj | undefined) => number | undefined = () => undefined,
  ) {}

  skip(): void {
    for (;;) {
      const byte = this.buf[this.pos];
      if (byte === undefined) return;
      if (WHITESPACE.has(byte)) this.pos += 1;
      else if (byte === 0x25) {
        while (this.pos < this.buf.length) {
          const eol = this.buf[this.pos];
          if (eol === 10 || eol === 13) break;
          this.pos += 1;
        }
      } else return;
    }
  }

  private word(): string {
    const start = this.pos;
    while (this.pos < this.buf.length) {
      const byte = this.buf[this.pos] ?? 0;
      if (WHITESPACE.has(byte) || DELIMITERS.has(String.fromCharCode(byte))) break;
      this.pos += 1;
    }
    return latin1(this.buf, start, this.pos);
  }

  /** Следующее значение; ключевые слова (obj, endobj, stream, R) возвращаются как `Keyword`. */
  value(depth = 0): Obj | Keyword {
    if (depth > MAX_DEPTH) fail('слишком глубокая вложенность объектов');
    this.skip();
    const byte = this.buf[this.pos];
    if (byte === undefined) fail('неожиданный конец файла');
    const char = String.fromCharCode(byte);
    if (char === '/') {
      this.pos += 1;
      return { name: this.word().replace(/#([0-9a-fA-F]{2})/g, (_m, hex: string) =>
        String.fromCharCode(parseInt(hex, 16))) };
    }
    if (char === '<' && this.buf[this.pos + 1] === 0x3c) {
      this.pos += 2;
      const map = new Map<string, Obj>();
      for (;;) {
        this.skip();
        if (this.buf[this.pos] === 0x3e && this.buf[this.pos + 1] === 0x3e) {
          this.pos += 2;
          break;
        }
        const key = this.value(depth + 1);
        if (!isName(key)) fail('ключ словаря не имя');
        const item = this.value(depth + 1);
        if (item instanceof Keyword) fail('ключевое слово в словаре');
        map.set(key.name, item);
      }
      return { dict: map };
    }
    if (char === '<') return this.hexString();
    if (char === '[') {
      this.pos += 1;
      const list: Obj[] = [];
      for (;;) {
        this.skip();
        if (this.buf[this.pos] === 0x5d) {
          this.pos += 1;
          break;
        }
        const item = this.value(depth + 1);
        if (item instanceof Keyword) fail('ключевое слово в массиве');
        list.push(item);
      }
      return list;
    }
    if (char === '(') return this.literalString();
    if (char === ')' || char === '>' || char === ']' || char === '{' || char === '}') {
      fail('неожиданный разделитель');
    }
    const word = this.word();
    if (word === '') fail('пустой токен');
    if (/^[+-]?(\d+\.?\d*|\.\d+)$/.test(word)) {
      const number = Number(word);
      if (/^\d+$/.test(word)) {
        const saved = this.pos;
        this.skip();
        const next = this.word();
        if (/^\d+$/.test(next)) {
          this.skip();
          if (this.word() === 'R') return { num: number, gen: Number(next) };
        }
        this.pos = saved;
      }
      return number;
    }
    if (word === 'true') return true;
    if (word === 'false') return false;
    if (word === 'null') return null;
    return new Keyword(word);
  }

  private hexString(): Str {
    this.pos += 1;
    let hex = '';
    while (this.pos < this.buf.length && this.buf[this.pos] !== 0x3e) {
      const char = String.fromCharCode(this.buf[this.pos] ?? 0);
      if (/[0-9a-fA-F]/.test(char)) hex += char;
      this.pos += 1;
    }
    this.pos += 1;
    if (hex.length % 2 === 1) hex += '0';
    const out = new Uint8Array(hex.length / 2);
    for (let i = 0; i < out.length; i += 1) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
    return { str: out };
  }

  private literalString(): Str {
    this.pos += 1;
    const out: number[] = [];
    let depth = 1;
    while (this.pos < this.buf.length) {
      const byte = this.buf[this.pos] ?? 0;
      this.pos += 1;
      if (byte === 0x5c) {
        const next = this.buf[this.pos] ?? 0;
        this.pos += 1;
        const map: Record<number, number> = { 110: 10, 114: 13, 116: 9, 98: 8, 102: 12 };
        if (map[next] !== undefined) out.push(map[next] ?? 0);
        else if (next >= 0x30 && next <= 0x37) {
          let value = next - 0x30;
          for (let i = 0; i < 2; i += 1) {
            const digit = this.buf[this.pos] ?? 0;
            if (digit < 0x30 || digit > 0x37) break;
            value = value * 8 + (digit - 0x30);
            this.pos += 1;
          }
          out.push(value & 0xff);
        } else if (next === 10 || next === 13) {
          if (next === 13 && this.buf[this.pos] === 10) this.pos += 1;
        } else out.push(next);
      } else if (byte === 0x28) {
        depth += 1;
        out.push(byte);
      } else if (byte === 0x29) {
        depth -= 1;
        if (depth === 0) return { str: Uint8Array.from(out) };
        out.push(byte);
      } else out.push(byte);
    }
    return fail('строка не закрыта');
  }

  /** После словаря: «stream» и тело, иначе сам словарь. */
  maybeStream(dict: Dict): Obj {
    const saved = this.pos;
    this.skip();
    if (latin1(this.buf, this.pos, this.pos + 6) !== 'stream') {
      this.pos = saved;
      return dict;
    }
    this.pos += 6;
    if (this.buf[this.pos] === 13) this.pos += 1;
    if (this.buf[this.pos] === 10) this.pos += 1;
    const start = this.pos;
    const declared = this.lengthOf(dict.dict.get('Length'));
    let end = -1;
    if (declared !== undefined && declared >= 0 && start + declared <= this.buf.length) {
      const probe = new Lexer(this.buf, start + declared);
      probe.skip();
      if (latin1(this.buf, probe.pos, probe.pos + 9) === 'endstream') end = start + declared;
    }
    if (end < 0) {
      const found = indexOfAscii(this.buf, 'endstream', start);
      if (found < 0) fail('поток без endstream');
      end = found;
      while (end > start && (this.buf[end - 1] === 10 || this.buf[end - 1] === 13)) end -= 1;
    }
    this.pos = end;
    return { dict, data: this.buf.subarray(start, end) };
  }
}

class Keyword {
  constructor(readonly word: string) {}
}

function latin1(buf: Uint8Array, from: number, to: number): string {
  let out = '';
  for (let i = from; i < Math.min(to, buf.length); i += 1) out += String.fromCharCode(buf[i] ?? 0);
  return out;
}

function indexOfAscii(buf: Uint8Array, text: string, from: number): number {
  const needle = Buffer.from(text, 'latin1');
  return Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength).indexOf(needle, from);
}

type XrefEntry =
  | { kind: 'offset'; offset: number; gen: number }
  | { kind: 'packed'; stream: number; index: number };

/** Распаковка Flate с PNG-предиктором (xref-потоки и потоки объектов). */
function decodeStream(stream: StreamObj): Uint8Array {
  const filter = stream.dict.dict.get('Filter');
  const names = filter === undefined ? [] : Array.isArray(filter) ? filter : [filter];
  if (names.length === 0) return stream.data;
  if (names.length !== 1 || !isName(names[0]) || !['FlateDecode', 'Fl'].includes(names[0].name)) {
    fail('фильтр потока не поддерживается');
  }
  let data: Uint8Array;
  try {
    data = inflateSync(stream.data);
  } catch {
    return fail('поток не распаковался');
  }
  const parmsRaw = stream.dict.dict.get('DecodeParms');
  const parms = Array.isArray(parmsRaw) ? parmsRaw[0] : parmsRaw;
  if (!isDict(parms)) return data;
  const predictor = Number(parms.dict.get('Predictor') ?? 1);
  if (predictor === 1) return data;
  if (predictor < 10) return fail('предиктор не поддерживается');
  const columns = Number(parms.dict.get('Columns') ?? 1);
  const colors = Number(parms.dict.get('Colors') ?? 1);
  const bits = Number(parms.dict.get('BitsPerComponent') ?? 8);
  const bpp = Math.max(1, Math.ceil((colors * bits) / 8));
  const rowBytes = Math.ceil((columns * colors * bits) / 8);
  const rows = Math.floor(data.length / (rowBytes + 1));
  const out = new Uint8Array(rows * rowBytes);
  for (let row = 0; row < rows; row += 1) {
    const kind = data[row * (rowBytes + 1)] ?? 0;
    for (let i = 0; i < rowBytes; i += 1) {
      const raw = data[row * (rowBytes + 1) + 1 + i] ?? 0;
      const left = i >= bpp ? (out[row * rowBytes + i - bpp] ?? 0) : 0;
      const up = row > 0 ? (out[(row - 1) * rowBytes + i] ?? 0) : 0;
      const upLeft = row > 0 && i >= bpp ? (out[(row - 1) * rowBytes + i - bpp] ?? 0) : 0;
      let value: number;
      if (kind === 0) value = raw;
      else if (kind === 1) value = raw + left;
      else if (kind === 2) value = raw + up;
      else if (kind === 3) value = raw + ((left + up) >> 1);
      else if (kind === 4) {
        const p = left + up - upLeft;
        const pa = Math.abs(p - left);
        const pb = Math.abs(p - up);
        const pc = Math.abs(p - upLeft);
        value = raw + (pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft);
      } else return fail('неизвестный PNG-фильтр');
      out[row * rowBytes + i] = value & 0xff;
    }
  }
  return out;
}

const toNumber = (value: Obj | undefined): number => (typeof value === 'number' ? value : NaN);

/** Разобранная структура файла: таблица объектов, трейлер и способ чтения объектов. */
class PdfFile {
  readonly xref = new Map<number, XrefEntry>();
  trailer: Dict | undefined;
  /** Последний (самый новый) раздел xref записан потоком, а не таблицей. */
  newestIsStream = false;
  newestStartxref = 0;
  private readonly cache = new Map<number, Obj>();
  private readonly objStreams = new Map<number, { objects: Map<number, Obj> }>();

  constructor(readonly buf: Uint8Array) {
    this.readXref();
  }

  private readXref(): void {
    const tailStart = Math.max(0, this.buf.length - TAIL_BYTES);
    const tail = latin1(this.buf, tailStart, this.buf.length);
    const at = tail.lastIndexOf('startxref');
    if (at < 0) fail('нет startxref');
    const lexer = new Lexer(this.buf, tailStart + at + 9);
    const first = lexer.value();
    if (typeof first !== 'number') fail('startxref без смещения');
    this.newestStartxref = first;
    const visited = new Set<number>();
    const queue: { offset: number; hybrid: boolean }[] = [{ offset: first, hybrid: false }];
    let isFirst = true;
    while (queue.length > 0) {
      const next = queue.shift();
      if (next === undefined) break;
      if (visited.has(next.offset) || visited.size > MAX_DEPTH) {
        if (visited.size > MAX_DEPTH) fail('слишком длинная цепочка xref');
        continue;
      }
      visited.add(next.offset);
      const trailer = this.readSection(next.offset, isFirst);
      if (isFirst) this.trailer = trailer;
      isFirst = false;
      const stm = trailer.dict.get('XRefStm');
      if (typeof stm === 'number') queue.unshift({ offset: stm, hybrid: true });
      const prev = trailer.dict.get('Prev');
      if (typeof prev === 'number') queue.push({ offset: prev, hybrid: false });
    }
    if (this.trailer === undefined) fail('нет трейлера');
    if (this.trailer.dict.has('Encrypt')) fail('файл зашифрован');
  }

  private define(num: number, entry: XrefEntry): void {
    if (!this.xref.has(num)) this.xref.set(num, entry);
  }

  private readSection(offset: number, newest: boolean): Dict {
    if (offset < 0 || offset >= this.buf.length) fail('смещение xref вне файла');
    const lexer = new Lexer(this.buf, offset);
    lexer.skip();
    if (latin1(this.buf, lexer.pos, lexer.pos + 4) === 'xref') {
      if (newest) this.newestIsStream = false;
      lexer.pos += 4;
      for (;;) {
        lexer.skip();
        if (latin1(this.buf, lexer.pos, lexer.pos + 7) === 'trailer') break;
        const start = lexer.value();
        const count = lexer.value();
        if (typeof start !== 'number' || typeof count !== 'number' || count > MAX_OBJECTS) {
          fail('таблица xref повреждена');
        }
        for (let i = 0; i < count; i += 1) {
          const off = lexer.value();
          const gen = lexer.value();
          const kind = lexer.value();
          if (typeof off !== 'number' || typeof gen !== 'number' || !(kind instanceof Keyword)) {
            fail('запись xref повреждена');
          }
          if (kind.word === 'n') this.define(start + i, { kind: 'offset', offset: off, gen });
        }
      }
      lexer.pos += 7;
      const trailer = lexer.value();
      if (!isDict(trailer)) fail('трейлер не словарь');
      return trailer;
    }
    // Раздел-поток: «N G obj << /Type /XRef ... >> stream».
    if (newest) this.newestIsStream = true;
    const header = [lexer.value(), lexer.value(), lexer.value()];
    if (!(header[2] instanceof Keyword) || header[2].word !== 'obj') fail('раздел xref не найден');
    const dictValue = lexer.value();
    if (!isDict(dictValue)) fail('xref-поток без словаря');
    const stream = lexer.maybeStream(dictValue);
    if (!isStream(stream)) fail('xref-поток без данных');
    const data = decodeStream(stream);
    const widths = stream.dict.dict.get('W');
    if (!Array.isArray(widths) || widths.length !== 3) fail('нет W в xref-потоке');
    const [w1, w2, w3] = widths.map(toNumber) as [number, number, number];
    if (![w1, w2, w3].every((w) => Number.isInteger(w) && w >= 0 && w <= 8)) fail('плохой W');
    const size = toNumber(stream.dict.dict.get('Size'));
    const indexRaw = stream.dict.dict.get('Index');
    const index = Array.isArray(indexRaw) ? indexRaw.map(toNumber) : [0, size];
    const rowWidth = w1 + w2 + w3;
    if (rowWidth === 0 || index.length % 2 === 1 || index.some((n) => !Number.isFinite(n))) {
      fail('индекс xref-потока повреждён');
    }
    const read = (from: number, width: number): number => {
      let value = 0;
      for (let i = 0; i < width; i += 1) value = value * 256 + (data[from + i] ?? 0);
      return value;
    };
    let cursor = 0;
    for (let part = 0; part < index.length; part += 2) {
      const first = index[part] ?? 0;
      const count = index[part + 1] ?? 0;
      if (count > MAX_OBJECTS) fail('слишком много записей xref');
      for (let i = 0; i < count; i += 1) {
        if (cursor + rowWidth > data.length) fail('xref-поток короче индекса');
        const type = w1 === 0 ? 1 : read(cursor, w1);
        const f2 = read(cursor + w1, w2);
        const f3 = read(cursor + w1 + w2, w3);
        cursor += rowWidth;
        if (type === 1) this.define(first + i, { kind: 'offset', offset: f2, gen: f3 });
        else if (type === 2) this.define(first + i, { kind: 'packed', stream: f2, index: f3 });
      }
    }
    return stream.dict;
  }

  /** Объект по номеру; нет такого - `undefined`. */
  get(num: number, depth = 0): Obj | undefined {
    if (depth > MAX_DEPTH) fail('слишком длинная цепочка ссылок');
    const cached = this.cache.get(num);
    if (cached !== undefined) return cached;
    const entry = this.xref.get(num);
    if (entry === undefined) return undefined;
    let value: Obj;
    if (entry.kind === 'offset') {
      const lexer = new Lexer(this.buf, entry.offset, (len) => this.lengthOf(len, depth));
      const head = [lexer.value(), lexer.value(), lexer.value()];
      if (head[0] !== num || !(head[2] instanceof Keyword) || head[2].word !== 'obj') {
        fail(`объект ${num} не на своём месте`);
      }
      const body = lexer.value();
      if (body instanceof Keyword) fail('пустой объект');
      value = isDict(body) ? lexer.maybeStream(body) : body;
    } else {
      value = this.packed(entry.stream, num, depth);
    }
    this.cache.set(num, value);
    return value;
  }

  private lengthOf(value: Obj | undefined, depth: number): number | undefined {
    if (typeof value === 'number') return value;
    if (isRef(value)) {
      const resolved = this.get(value.num, depth + 1);
      return typeof resolved === 'number' ? resolved : undefined;
    }
    return undefined;
  }

  private packed(streamNum: number, num: number, depth: number): Obj {
    let holder = this.objStreams.get(streamNum);
    if (holder === undefined) {
      const stream = this.get(streamNum, depth + 1);
      if (!isStream(stream)) fail('поток объектов не найден');
      const data = decodeStream(stream);
      const count = toNumber(stream.dict.dict.get('N'));
      const first = toNumber(stream.dict.dict.get('First'));
      if (!Number.isInteger(count) || !Number.isInteger(first) || count > MAX_OBJECTS) {
        fail('поток объектов повреждён');
      }
      const lexer = new Lexer(data, 0);
      const pairs: [number, number][] = [];
      for (let i = 0; i < count; i += 1) {
        const objNum = lexer.value();
        const off = lexer.value();
        if (typeof objNum !== 'number' || typeof off !== 'number') {
          fail('заголовок потока объектов');
        }
        pairs.push([objNum, off]);
      }
      const objects = new Map<number, Obj>();
      for (const [objNum, off] of pairs) {
        const inner = new Lexer(data, first + off);
        const body = inner.value();
        if (body instanceof Keyword) fail('пустой объект в потоке');
        objects.set(objNum, body);
      }
      holder = { objects };
      this.objStreams.set(streamNum, holder);
    }
    const found = holder.objects.get(num);
    if (found === undefined) fail(`объект ${num} не найден в потоке объектов`);
    return found;
  }

  resolve(value: Obj | undefined): Obj | undefined {
    return isRef(value) ? this.get(value.num) : value;
  }
}

function serialize(value: Obj): string {
  if (value === null) return 'null';
  if (typeof value === 'boolean' || typeof value === 'number') return String(value);
  if (Array.isArray(value)) return `[${value.map(serialize).join(' ')}]`;
  if (isName(value)) {
    const hex = (c: string): string => `#${c.charCodeAt(0).toString(16).padStart(2, '0')}`;
    return `/${value.name.replace(/[^A-Za-z0-9._+-]/g, hex)}`;
  }
  if (isRef(value)) return `${value.num} ${value.gen} R`;
  if ('str' in value) {
    return `<${Array.from(value.str, (b) => b.toString(16).padStart(2, '0')).join('')}>`;
  }
  if (isStream(value)) fail('поток нельзя записать как значение');
  const parts: string[] = [];
  for (const [key, item] of value.dict) {
    parts.push(`${serialize({ name: key })} ${serialize(item)}`);
  }
  return `<<${parts.join(' ')}>>`;
}

/** Результат открытия PDF. */
export type PdfPages =
  | { ok: true; pageCount: number; subset(pages: readonly number[]): Uint8Array }
  | { ok: false; reason: string };

/** Источник PDF только с выбранными страницами (сменный: в .62 это может быть сервис). */
export type PdfPageSource = (bytes: Uint8Array) => PdfPages;

function pageList(file: PdfFile, rootPages: Ref): Ref[] {
  const pages: Ref[] = [];
  const seen = new Set<number>();
  const walk = (ref: Ref, depth: number): void => {
    if (depth > MAX_DEPTH) fail('слишком глубокое дерево страниц');
    if (seen.has(ref.num)) fail('цикл в дереве страниц');
    seen.add(ref.num);
    const node = file.get(ref.num);
    if (!isDict(node)) fail('узел страниц не словарь');
    const kids = file.resolve(node.dict.get('Kids'));
    if (Array.isArray(kids)) {
      for (const kid of kids) {
        if (!isRef(kid)) fail('потомок страницы не ссылка');
        walk(kid, depth + 1);
      }
    } else {
      pages.push(ref);
      if (pages.length > MAX_PAGES) fail('слишком много страниц');
    }
  };
  walk(rootPages, 0);
  return pages;
}

/** Открыть PDF; при любой неуверенности - `ok: false` с причиной. */
export function openPdfPages(bytes: Uint8Array): PdfPages {
  try {
    const file = new PdfFile(bytes);
    const trailer = file.trailer;
    const rootRef = trailer?.dict.get('Root');
    if (trailer === undefined || !isRef(rootRef)) fail('нет Root');
    const catalog = file.get(rootRef.num);
    if (!isDict(catalog)) fail('корень не словарь');
    const pagesRef = catalog.dict.get('Pages');
    if (!isRef(pagesRef)) fail('нет дерева страниц');
    const pages = pageList(file, pagesRef);
    if (pages.length === 0) fail('в файле нет страниц');
    const rootNode = file.get(pagesRef.num);
    if (!isDict(rootNode)) fail('корень страниц не словарь');
    const entry = file.xref.get(pagesRef.num);
    const gen = entry?.kind === 'offset' ? entry.gen : 0;
    const size = Math.max(
      toNumber(trailer.dict.get('Size')),
      ...[...file.xref.keys()].map((n) => n + 1),
    );
    return {
      ok: true,
      pageCount: pages.length,
      subset(selected) {
        if (selected.length === 0) fail('не выбрано ни одной страницы');
        const refs = selected.map((page) => {
          const ref = pages[page - 1];
          if (ref === undefined) fail(`страницы ${page} нет`);
          return ref;
        });
        const dict = new Map(rootNode.dict);
        dict.set('Kids', refs);
        dict.set('Count', refs.length);
        const out = appendUpdate(file, {
          pagesNum: pagesRef.num,
          gen,
          pagesDict: { dict },
          root: rootRef,
          size,
          info: trailer.dict.get('Info'),
          id: trailer.dict.get('ID'),
        });
        // Самопроверка: обрезанный файл должен читаться и содержать ровно выбранные страницы.
        const check = new PdfFile(out);
        const checkRoot = check.get(rootRef.num);
        const checkPages = isDict(checkRoot) ? checkRoot.dict.get('Pages') : undefined;
        if (!isRef(checkPages) || pageList(check, checkPages).length !== refs.length) {
          fail('обрезанный файл не прошёл проверку');
        }
        return out;
      },
    };
  } catch (error) {
    if (error instanceof PdfUnsupported) return { ok: false, reason: error.message };
    return { ok: false, reason: 'файл не разобран' };
  }
}

interface UpdateInput {
  pagesNum: number;
  gen: number;
  pagesDict: Dict;
  root: Ref;
  size: number;
  info: Obj | undefined;
  id: Obj | undefined;
}

/** Исходные байты + новый корень дерева страниц + раздел xref того же вида, что у файла. */
function appendUpdate(file: PdfFile, input: UpdateInput): Uint8Array {
  const original = file.buf;
  const chunks: Uint8Array[] = [original];
  let length = original.length;
  const push = (text: string | Uint8Array): void => {
    const bytes = typeof text === 'string' ? Buffer.from(text, 'latin1') : text;
    chunks.push(bytes);
    length += bytes.length;
  };
  if (original[original.length - 1] !== 10) push('\n');
  const objOffset = length;
  push(`${input.pagesNum} ${input.gen} obj\n${serialize(input.pagesDict)}\nendobj\n`);
  const extra = [
    input.info === undefined ? '' : ` /Info ${serialize(input.info)}`,
    input.id === undefined ? '' : ` /ID ${serialize(input.id)}`,
  ].join('');
  const prev = file.newestStartxref;
  if (file.newestIsStream) {
    const xrefNum = input.size;
    const xrefOffset = length;
    const row = (offset: number, gen: number): number[] => [
      1, (offset >>> 24) & 255, (offset >>> 16) & 255, (offset >>> 8) & 255, offset & 255,
      (gen >> 8) & 255, gen & 255,
    ];
    const data = Uint8Array.from([...row(objOffset, input.gen), ...row(xrefOffset, 0)]);
    push(
      `${xrefNum} 0 obj\n<</Type/XRef/Size ${xrefNum + 1}/W[1 4 2]` +
        `/Index[${input.pagesNum} 1 ${xrefNum} 1]/Root ${serialize(input.root)}` +
        `/Prev ${prev}${extra}/Length ${data.length}>>\nstream\n`,
    );
    push(data);
    push(`\nendstream\nendobj\nstartxref\n${xrefOffset}\n%%EOF\n`);
  } else {
    const xrefOffset = length;
    push(
      `xref\n${input.pagesNum} 1\n${String(objOffset).padStart(10, '0')} ` +
        `${String(input.gen).padStart(5, '0')} n \ntrailer\n<</Size ${input.size}` +
        `/Root ${serialize(input.root)}/Prev ${prev}${extra}>>\nstartxref\n${xrefOffset}\n%%EOF\n`,
    );
  }
  const out = new Uint8Array(length);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.length;
  }
  return out;
}
