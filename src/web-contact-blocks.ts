/**
 * Разметка страницы для разбора контактов (fix/web-contact-blocks). Платформенный `htmlToText`
 * отдаёт страницу одной строкой; здесь разметка раскладывается на строки по блочным тегам, и у
 * каждой строки видно, где она стоит: шапка, подвал, блок фирмы по микроразметке schema.org,
 * её контейнер (для заголовка блока), ссылки `tel:`/`mailto:`. Скрытые блоки и меню - не
 * текст. Сведения о фирме из JSON-LD (Organization, LocalBusiness) собираются отдельно.
 *
 * Разбор линейный по размеру разметки: один проход вперёд, `>` и закрывающие теги ищутся
 * только впереди текущей позиции, глубина контейнеров, число строк, размер входа и JSON-LD
 * ограничены. Общего реестра нет: читатель проекта прикрепляет разметку к объекту своей
 * страницы (`WeakMap`) - страница не теряется при параллельных чтениях и уходит вместе с ней,
 * а разбор идёт лениво, только когда нужны контакты.
 */

/** Область, где строка стоит: шапка, подвал, блок фирмы по микроразметке schema.org. */
export type LineRegion = 'header' | 'footer' | 'org';

/** Строка страницы и где она стоит. */
export interface BlockLine {
  /** Текст строки: пробелы схлопнуты, ячейки строки таблицы - через пробел. */
  text: string;
  /** Номер ближайшего блочного контейнера строки (0 - корень). */
  block: number;
  /** Строка - заголовок (h1-h6, caption, legend, th). */
  heading: boolean;
  /** Заголовок всей страницы (h1). */
  pageHeading: boolean;
  /** Области, в которых строка стоит. */
  regions: readonly LineRegion[];
  /** Значения ссылок `tel:` и `mailto:` в строке. */
  links: readonly string[];
}

/** Сведения одного объекта schema.org о фирме из JSON-LD. */
export interface OrgFacts {
  name: string;
  url: string;
  phones: string[];
  emails: string[];
}

/** Разобранная страница: строки, родители контейнеров, сведения о фирме из JSON-LD. */
export interface ParsedPage {
  lines: BlockLine[];
  /** Родитель каждого контейнера по номеру; у корня -1. */
  parents: number[];
  orgs: OrgFacts[];
}

/** Пределы разбора: вход, строки, длина строки, глубина, тег, JSON-LD. */
const MAX_HTML_CHARS = 2_000_000;
const MAX_LINES = 5000;
const MAX_LINE_CHARS = 500;
const MAX_DEPTH = 200;
const MAX_TAG_CHARS = 2000;
const MAX_JSON_LD_CHARS = 200_000;
const MAX_JSON_NODES = 2000;
const MAX_JSON_DEPTH = 12;
/** Цифр в номере ссылки `tel:` не меньше: короче - заглушка. */
const MIN_LINK_DIGITS = 10;

/** Блоки, чьё содержимое не текст страницы (JSON-LD из script читается отдельно). */
const RAW_BLOCKS: ReadonlySet<string> = new Set([
  'script',
  'style',
  'noscript',
  'svg',
  'template',
  'head',
  'textarea',
  'iframe',
]);

/** Блочные контейнеры: на них кончается строка, строки внутри - один блок. */
const BLOCKS: ReadonlySet<string> = new Set([
  'body',
  'div',
  'section',
  'article',
  'aside',
  'header',
  'footer',
  'main',
  'nav',
  'ul',
  'ol',
  'li',
  'dl',
  'table',
  'form',
  'address',
  'blockquote',
  'fieldset',
  'figure',
  'p',
]);

/** Встроенные контейнеры: строку не рвут, но могут быть скрыты или помечены. */
const INLINE: ReadonlySet<string> = new Set(['span', 'a', 'b', 'strong', 'small', 'label']);

/** Теги-разрывы строки без контейнера. */
const BREAKS: ReadonlySet<string> = new Set([
  'br',
  'tr',
  'dt',
  'dd',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'caption',
  'legend',
  'hr',
]);

/** Заголовочные теги. */
const HEADINGS: ReadonlySet<string> = new Set([
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'caption',
  'legend',
  'th',
]);

/** Список-меню: ul/ol с menu/nav/breadcrumb в классе или id. */
const MENU_ATTR = /\b(?:class|id)\s*=\s*["'][^"'>]{0,512}(?:menu|nav|breadcrumb)/iu;
/** Шапка и подвал по классу или id (слово целиком: header, site-footer, footer_top). */
const HEADER_ATTR = /\b(?:class|id)\s*=\s*["'][^"'>]{0,512}(?<![a-z])header(?![a-z])/iu;
const FOOTER_ATTR = /\b(?:class|id)\s*=\s*["'][^"'>]{0,512}(?<![a-z])footer(?![a-z])/iu;
/** Скрытый блок: такой текст пользователь не видит. */
const HIDDEN_ATTR = new RegExp(
  '(?:\\sstyle\\s*=\\s*["\'][^"\'>]{0,512}(?:display\\s*:\\s*none|visibility\\s*:\\s*hidden)' +
    '|\\shidden(?:[\\s=/]|$)|\\saria-hidden\\s*=\\s*["\']?true)',
  'iu',
);
/** Блок фирмы по микроразметке schema.org. */
const ORG_ITEMTYPE =
  /\bitemtype\s*=\s*["'][^"'>]{0,200}(?:Organization|LocalBusiness|Corporation|Store)\b/iu;
/** Ссылки tel: и mailto:. */
/**
 * Ссылки tel: и mailto:. Пробелы перед схемой - только после кавычки и не больше
 * восьми: у соседних `\s*` нет общего разбиения, поиск линеен по атрибутам.
 */
const HREF_CONTACT = /\bhref\s*=\s*(?:["'][ \t]{0,8})?(?:tel|mailto):([^"'\s>?]{1,200})/iu;
const JSON_LD_TYPE = /\btype\s*=\s*["']?application\/ld\+json/iu;
const TAG_NAME = /\/?([a-zA-Z][a-zA-Z0-9]*)/y;

const NAMED_ENTITIES: Readonly<Record<string, string>> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  laquo: '«',
  raquo: '»',
  mdash: '—',
  ndash: '–',
  hellip: '…',
  copy: '©',
};
const MAX_CODE_POINT = 0x10ffff;
const HEX = 16;

function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]{1,8}|#\d{1,8}|[a-z]{2,8});/giu, (whole, body: string) => {
    if (body.startsWith('#')) {
      const hex = body[1] === 'x' || body[1] === 'X';
      const code = parseInt(body.slice(hex ? 2 : 1), hex ? HEX : 10);
      if (!Number.isFinite(code) || code <= 0 || code > MAX_CODE_POINT) return ' ';
      return String.fromCodePoint(code);
    }
    return NAMED_ENTITIES[body.toLowerCase()] ?? whole;
  });
}

function decodeUriSafe(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

/** Открытый контейнер. */
interface Open {
  name: string;
  /** Номер блочного контейнера, к которому относятся строки (у встроенного - родительский). */
  block: number;
  skip: boolean;
  regions: readonly LineRegion[];
}

const ROOT: Open = { name: '#root', block: 0, skip: false, regions: [] };

/** Состояние разбора одной страницы. */
class Parser {
  readonly lines: BlockLine[] = [];
  readonly parents: number[] = [-1];
  readonly jsonLd: string[] = [];
  private readonly stack: Open[] = [ROOT];
  private parts: string[] = [];
  private links: string[] = [];
  private lineSkip = false;
  private heading = 0;
  private headingLine = false;
  private top = 0;
  private topLine = false;

  private get current(): Open {
    return this.stack[this.stack.length - 1] ?? ROOT;
  }

  text(chunk: string): void {
    this.parts.push(chunk);
    if (this.current.skip && chunk.trim() !== '') this.lineSkip = true;
  }

  flush(): void {
    const text = decodeEntities(this.parts.join(''))
      .replace(/[\p{Cc}\p{Cf}]/gu, ' ')
      .replace(/\s+/gu, ' ')
      .trim()
      .slice(0, MAX_LINE_CHARS);
    const open = this.current;
    const visible = !this.lineSkip && !open.skip;
    if ((text !== '' || this.links.length > 0) && visible && this.lines.length < MAX_LINES) {
      this.lines.push({
        text,
        block: open.block,
        heading: this.headingLine,
        pageHeading: this.topLine,
        regions: open.regions,
        links: this.links,
      });
    }
    this.parts = [];
    this.links = [];
    this.lineSkip = false;
    this.headingLine = this.heading > 0;
    this.topLine = this.top > 0;
  }

  tag(name: string, closing: boolean, attrs: string): void {
    const block = BLOCKS.has(name);
    if (block || BREAKS.has(name)) this.flush();
    if (name === 'td' || name === 'th') this.parts.push(' ');
    if (HEADINGS.has(name)) {
      this.heading = Math.max(0, this.heading + (closing ? -1 : 1));
      this.headingLine = this.heading > 0;
    }
    if (name === 'h1') {
      this.top = Math.max(0, this.top + (closing ? -1 : 1));
      this.topLine = this.top > 0;
    }
    if (!closing && !this.current.skip) {
      const contact = HREF_CONTACT.exec(attrs);
      const value = decodeUriSafe(contact?.[1] ?? '');
      // Заглушки (`tel:1`, `tel:#`) - не значение.
      if (value.includes('@') || value.replace(/\D/gu, '').length >= MIN_LINK_DIGITS) {
        this.links.push(value);
      }
    }
    if (!block && !INLINE.has(name)) return;
    if (closing) this.close(name);
    else this.open(name, attrs, block);
  }

  private open(name: string, attrs: string, block: boolean): void {
    // Глубже предела стек не растёт: строки идут в текущий контейнер.
    if (this.stack.length >= MAX_DEPTH) return;
    const parent = this.current;
    const regions = new Set(parent.regions);
    if (name === 'header' || HEADER_ATTR.test(attrs)) regions.add('header');
    if (name === 'footer' || FOOTER_ATTR.test(attrs)) regions.add('footer');
    if (ORG_ITEMTYPE.test(attrs)) regions.add('org');
    const list = name === 'ul' || name === 'ol';
    const skip =
      parent.skip || name === 'nav' || (list && MENU_ATTR.test(attrs)) || HIDDEN_ATTR.test(attrs);
    let id = parent.block;
    if (block) {
      id = this.parents.length;
      this.parents.push(parent.block);
    }
    this.stack.push({ name, block: id, skip, regions: [...regions] });
  }

  private close(name: string): void {
    // Открытый с тем же именем ищется сверху; стек не глубже предела - проход ограничен.
    for (let at = this.stack.length - 1; at > 0; at -= 1) {
      if (this.stack[at]?.name === name) {
        this.stack.length = at;
        return;
      }
    }
  }
}

/** Разобрать разметку одним проходом вперёд. */
export function parseHtml(rawHtml: string): ParsedPage {
  const html = rawHtml.length > MAX_HTML_CHARS ? rawHtml.slice(0, MAX_HTML_CHARS) : rawHtml;
  const parser = new Parser();
  // Копия в нижнем регистре - для поиска закрывающих тегов script/style без учёта регистра.
  const lower = html.toLowerCase();
  // Ближайший `>` впереди ищется заново, только когда пройден: в сумме - один проход.
  let gt = -1;
  let pos = 0;
  while (pos < html.length) {
    const lt = html.indexOf('<', pos);
    if (lt < 0) {
      parser.text(html.slice(pos));
      break;
    }
    if (lt > pos) parser.text(html.slice(pos, lt));
    if (html.startsWith('<!--', lt)) {
      const end = html.indexOf('-->', lt + 4);
      if (end < 0) break;
      pos = end + 3;
      continue;
    }
    if (gt <= lt) gt = html.indexOf('>', lt + 1);
    if (gt < 0) {
      parser.text(html.slice(lt));
      break;
    }
    if (gt - lt > MAX_TAG_CHARS) {
      // Не тег (одиночный `<` или битая разметка): пробел вместо знака.
      parser.text(' ');
      pos = lt + 1;
      continue;
    }
    TAG_NAME.lastIndex = lt + 1;
    const match = TAG_NAME.exec(html);
    pos = gt + 1;
    // `<!DOCTYPE>`, `<?xml?>` и подобное - не текст.
    if (match === null) continue;
    const name = (match[1] ?? '').toLowerCase();
    const closing = match[0].startsWith('/');
    const attrs = html.slice(lt + 1 + match[0].length, gt);
    if (!closing && RAW_BLOCKS.has(name)) {
      pos = skipRaw(html, lower, name, attrs, pos, parser.jsonLd);
      continue;
    }
    parser.tag(name, closing, attrs);
  }
  parser.flush();
  return { lines: parser.lines, parents: parser.parents, orgs: orgsFromJsonLd(parser.jsonLd) };
}

/** Пропустить содержимое script/style/...; JSON-LD сохранить. Возвращает позицию после. */
function skipRaw(
  html: string,
  lower: string,
  name: string,
  attrs: string,
  from: number,
  jsonLd: string[],
): number {
  // Ищется ближайший закрывающий тег: каждый блок просматривается один раз.
  const end = lower.indexOf(`</${name}`, from);
  const stop = end < 0 ? html.length : end;
  if (name === 'script' && JSON_LD_TYPE.test(attrs) && stop - from <= MAX_JSON_LD_CHARS) {
    jsonLd.push(html.slice(from, stop));
  }
  if (end < 0) return html.length;
  const close = html.indexOf('>', end);
  return close < 0 ? html.length : close + 1;
}

/** Тип schema.org - организация (в том числе вид бизнеса или магазина самой фирмы). */
const ORG_TYPE = /^(?:Organization|Corporation|LocalBusiness|Store|[A-Za-z]+(?:Business|Store))$/u;

function stringsOf(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === 'string');
}

/** Телефоны и почты объектов о фирме из JSON-LD; битый JSON пропускается. */
function orgsFromJsonLd(blocks: readonly string[]): OrgFacts[] {
  const orgs: OrgFacts[] = [];
  let budget = MAX_JSON_NODES;
  const visit = (node: unknown, depth: number): void => {
    if (budget <= 0 || depth > MAX_JSON_DEPTH || node === null || typeof node !== 'object') return;
    budget -= 1;
    if (Array.isArray(node)) {
      for (const item of node) visit(item, depth + 1);
      return;
    }
    const record = node as Record<string, unknown>;
    if (stringsOf(record['@type']).some((type) => ORG_TYPE.test(type))) {
      const raw = record['contactPoint'];
      const points: unknown[] = Array.isArray(raw) ? raw : [raw];
      const pointPhones = points.flatMap((point) =>
        point !== null && typeof point === 'object'
          ? stringsOf((point as Record<string, unknown>)['telephone'])
          : [],
      );
      orgs.push({
        name: stringsOf(record['name'])[0] ?? '',
        url: stringsOf(record['url'])[0] ?? stringsOf(record['@id'])[0] ?? '',
        phones: [...stringsOf(record['telephone']), ...pointPhones],
        emails: stringsOf(record['email']).map((email) => email.replace(/^mailto:/iu, '')),
      });
    }
    for (const value of Object.values(record)) visit(value, depth + 1);
  };
  for (const block of blocks) {
    try {
      visit(JSON.parse(block) as unknown, 0);
    } catch {
      // Битый JSON-LD - сведений нет.
    }
  }
  return orgs;
}

/** Контейнер `inner` вложен в `outer` (или это он сам); проход вверх не глубже предела. */
export function insideBlock(parsed: ParsedPage, inner: number, outer: number): boolean {
  let at = inner;
  for (let step = 0; at >= 0 && step <= MAX_DEPTH; step += 1) {
    if (at === outer) return true;
    at = parsed.parents[at] ?? -1;
  }
  return false;
}

/** Предок контейнера на `levels` уровней выше, но не выше `floor` уровней от корня. */
export function ancestorOf(
  parsed: ParsedPage,
  block: number,
  levels: number,
  floor: number,
): number {
  const path: number[] = [];
  for (let at = block, step = 0; at >= 0 && step <= MAX_DEPTH; step += 1) {
    path.push(at);
    at = parsed.parents[at] ?? -1;
  }
  // path: от блока к корню; глубина блока = path.length - 1.
  const index = Math.min(levels, Math.max(0, path.length - 1 - floor));
  return path[index] ?? block;
}

/**
 * Страница без разметки (текст): абзац (строки до пустой) - свой блок под корнем; областей и
 * ссылок нет.
 */
export function parseText(text: string): ParsedPage {
  const lines: BlockLine[] = [];
  const parents: number[] = [-1];
  for (const paragraph of text.split(/\r?\n\s*\r?\n/u)) {
    const block = parents.length;
    parents.push(0);
    for (const raw of paragraph.split(/\r?\n/u)) {
      const line = raw.replace(/\s+/gu, ' ').trim();
      if (line === '' || lines.length >= MAX_LINES) continue;
      lines.push({
        text: line.slice(0, MAX_LINE_CHARS),
        block,
        heading: false,
        pageHeading: false,
        regions: [],
        links: [],
      });
    }
  }
  return { lines, parents, orgs: [] };
}

/** Разметка страниц читателя проекта: по объекту страницы, без общего реестра. */
const pageHtml = new WeakMap<object, string>();

/** Прикрепить разметку к странице (читатель проекта). */
export function attachPageHtml(page: object, html: string): void {
  pageHtml.set(page, html);
}

/** Разметка страницы: прикреплённая читателем или из `readUrl`; нет - `undefined`. */
export function pageHtmlOf(page: { html?: string | undefined }): string | undefined {
  return pageHtml.get(page) ?? page.html;
}

/** Кодировка из Content-Type или `<meta charset>`; нет - UTF-8. */
const HEADER_CHARSET = /charset\s*=\s*["']?\s*([a-z0-9_.:-]+)/iu;
const META_CHARSET = /<meta\s[^>]{0,500}?charset\s*=\s*["']?\s*([a-z0-9_.:-]+)/iu;
const SNIFF_BYTES = 4096;
/** windows-1251, байты 0x80-0xBF (0xC0-0xFF - подряд А-я). */
const CP1251_HIGH =
  'ЂЃ‚ѓ„…†‡€‰Љ‹ЊЌЋЏђ‘’“”•–—\uFFFD™љ›њќћџ\u00A0ЎўЈ¤Ґ¦§Ё©Є«¬\u00AD®Ї°±Ііґµ¶·ё№є»јЅѕї';
const CP1251_LETTERS_FROM = 0xc0;
const CP1251_A = 0x410;
const ASCII_END = 0x80;

function decodeCp1251(bytes: Uint8Array): string {
  const out: string[] = [];
  for (const byte of bytes) {
    if (byte < ASCII_END) out.push(String.fromCharCode(byte));
    else if (byte >= CP1251_LETTERS_FROM) {
      out.push(String.fromCharCode(CP1251_A + byte - CP1251_LETTERS_FROM));
    } else out.push(CP1251_HIGH.charAt(byte - ASCII_END));
  }
  return out.join('');
}

/**
 * Разметка из байтов ответа; кодировка, которую не знаем, - `undefined` (тогда разбора по
 * разметке нет и контакты со страницы не берутся).
 */
export function decodeHtml(bytes: Uint8Array, contentType: string): string | undefined {
  const head = new TextDecoder('latin1').decode(bytes.subarray(0, SNIFF_BYTES));
  const found = HEADER_CHARSET.exec(contentType)?.[1] ?? META_CHARSET.exec(head)?.[1];
  const label = (found ?? 'utf-8').toLowerCase();
  if (label === 'windows-1251' || label === 'cp1251' || label === 'win-1251') {
    return decodeCp1251(bytes);
  }
  try {
    return new TextDecoder(label).decode(bytes);
  } catch {
    return undefined;
  }
}
