/**
 * Строки страницы по блокам разметки (fix/web-contact-blocks). Платформенный `htmlToText`
 * схлопывает все пробелы, и страница приходит одной строкой: строка с подписью «Телефон:» и
 * заголовок блока («Наши дилеры») для неё неотличимы от остального текста. Здесь разметка
 * раскладывается на строки по блочным тегам; у каждой строки - цепочка блоков-контейнеров
 * (div, section, ul, table...), в которых она стоит. По цепочке видно, какие строки выше -
 * заголовки того же блока или блока, его содержащего: это структура разметки, а не число строк.
 *
 * Разметка в модель и вывод инструментов не идёт: строки лежат в ограниченном реестре по
 * адресу страницы и берутся только разбором контактов (`pageBlockLines`).
 */

/** Строка страницы и где она стоит. */
export interface BlockLine {
  /** Текст строки: пробелы схлопнуты, ячейки строки таблицы - через пробел. */
  text: string;
  /** Номера блоков-контейнеров от корня к самому вложенному. */
  chain: readonly number[];
  /** Строка - заголовок (h1-h6, caption, legend). */
  heading: boolean;
  /** Заголовок всей страницы (h1): о чём страница - «Фирменный магазин», «Наши дилеры». */
  pageHeading?: boolean | undefined;
}

/** Предел строк одной страницы и знаков строки: защита от разбора огромных страниц. */
const MAX_LINES = 5000;
const MAX_LINE_CHARS = 500;
/** Самый длинный список атрибутов тега, который разбирается. */
const MAX_TAG_ATTRS = 2000;

/** Блоки, которые не текст страницы. */
const SKIPPED_BLOCKS = ['script', 'style', 'noscript', 'svg', 'template', 'head'] as const;

/** Контейнеры: строки внутри них - один блок. */
const CONTAINERS: ReadonlySet<string> = new Set([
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
]);

/** Теги, на которых кончается строка. */
const LINE_BREAKS: ReadonlySet<string> = new Set([
  ...CONTAINERS,
  'p',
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
]);

/** Меню: nav и списки или обёртки с menu/nav/breadcrumb в классе или id - не текст. */
const MENU_ATTR = /\b(?:class|id)\s*=\s*["'][^"'>]{0,512}(?:menu|nav|breadcrumb)/iu;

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
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/giu, (whole, body: string) => {
    if (body.startsWith('#')) {
      const hex = body[1] === 'x' || body[1] === 'X';
      const code = parseInt(body.slice(hex ? 2 : 1), hex ? HEX : 10);
      if (!Number.isFinite(code) || code <= 0 || code > MAX_CODE_POINT) return ' ';
      return String.fromCodePoint(code);
    }
    return NAMED_ENTITIES[body.toLowerCase()] ?? whole;
  });
}

/** Вырезать комментарии и блоки script/style/...; поиск линейный, без регулярных выражений. */
function stripSkipped(html: string): string {
  const lower = html.toLowerCase();
  let out = '';
  let cursor = 0;
  for (;;) {
    let next = -1;
    let close = '';
    const comment = lower.indexOf('<!--', cursor);
    if (comment >= 0) {
      next = comment;
      close = '-->';
    }
    for (const name of SKIPPED_BLOCKS) {
      const at = lower.indexOf(`<${name}`, cursor);
      const boundary = lower.charAt(at + name.length + 1);
      if (at >= 0 && /[\s>/]/u.test(boundary) && (next < 0 || at < next)) {
        next = at;
        close = `</${name}`;
      }
    }
    if (next < 0) return out + html.slice(cursor);
    out += `${html.slice(cursor, next)} `;
    const end = lower.indexOf(close, next + 1);
    // Блок не закрыт - дальше текста нет (как у платформы: незакрытый скрипт не текст).
    if (end < 0) return out;
    const gt = lower.indexOf('>', end);
    cursor = gt < 0 ? lower.length : gt + 1;
  }
}

/** Открытый контейнер: имя, номер и признак «меню, не текст». */
interface Open {
  name: string;
  id: number;
  skip: boolean;
}

/** Тег (имя и атрибуты), служебная конструкция `<!...>`/`<?...>`, текст или одиночный `<`. */
const TOKEN = new RegExp(
  `<(/?)([a-zA-Z][a-zA-Z0-9]*)\\b([^>]{0,${MAX_TAG_ATTRS}})>` +
    `|<[!?][^>]{0,${MAX_TAG_ATTRS}}>|([^<]+)|<`,
  'gu',
);

/** Разложить разметку на строки по блокам. */
export function htmlBlockLines(html: string): BlockLine[] {
  const text = stripSkipped(html);
  const lines: BlockLine[] = [];
  const stack: Open[] = [];
  let nextId = 0;
  let parts: string[] = [];
  let heading = 0;
  let headingLine = false;
  let top = 0;
  let topLine = false;
  const flush = (): void => {
    const line = decodeEntities(parts.join(''))
      .replace(/[\p{Cc}\p{Cf}]/gu, ' ')
      .replace(/\s+/gu, ' ')
      .trim()
      .slice(0, MAX_LINE_CHARS);
    parts = [];
    const skipped = stack.some((item) => item.skip);
    if (line !== '' && !skipped && lines.length < MAX_LINES) {
      const chain = stack.map((item) => item.id);
      const page = topLine ? { pageHeading: true } : {};
      lines.push({ text: line, chain, heading: headingLine, ...page });
    }
    headingLine = heading > 0;
    topLine = top > 0;
  };
  TOKEN.lastIndex = 0;
  for (let match = TOKEN.exec(text); match !== null; match = TOKEN.exec(text)) {
    const [whole, slash, rawName, attrs, chunk] = match;
    if (rawName === undefined) {
      // `<!DOCTYPE>`, `<?xml?>` - не текст; одиночный `<` - пробел.
      parts.push(chunk ?? (whole.length > 1 ? '' : ' '));
      continue;
    }
    const name = rawName.toLowerCase();
    const closing = slash === '/';
    if (name === 'td' || name === 'th') {
      parts.push(' ');
      continue;
    }
    if (LINE_BREAKS.has(name)) flush();
    if (HEADINGS.has(name)) {
      heading = Math.max(0, heading + (closing ? -1 : 1));
      headingLine = heading > 0;
    }
    if (name === 'h1') {
      top = Math.max(0, top + (closing ? -1 : 1));
      topLine = top > 0;
    }
    if (!CONTAINERS.has(name)) continue;
    if (closing) {
      const at = stack.map((item) => item.name).lastIndexOf(name);
      if (at >= 0) stack.length = at;
    } else {
      const menu = name === 'nav' || (name !== 'body' && MENU_ATTR.test(attrs ?? ''));
      stack.push({ name, id: nextId, skip: menu });
      nextId += 1;
    }
  }
  flush();
  return lines;
}

/** Строка `inner` стоит внутри блока строки `outer` (или в том же блоке). */
export function withinBlockOf(inner: BlockLine, outer: BlockLine): boolean {
  if (outer.chain.length > inner.chain.length) return false;
  return outer.chain.every((id, at) => inner.chain[at] === id);
}

/** Сколько страниц держит реестр: недавние чтения одного хода. */
const REGISTRY_SIZE = 256;
const registry = new Map<string, { text: string; lines: BlockLine[] }>();

/** Запомнить строки прочитанной страницы (адрес и текст, который отдал читатель). */
export function rememberPageBlocks(url: string, text: string, lines: BlockLine[]): void {
  registry.delete(url);
  registry.set(url, { text, lines });
  while (registry.size > REGISTRY_SIZE) {
    const oldest = registry.keys().next().value;
    if (oldest === undefined) break;
    registry.delete(oldest);
  }
}

/**
 * Строки страницы по блокам; `undefined` - страница прочитана не читателем проекта (шлюз,
 * тест на тексте) или текст уже другой. Тогда строки берутся из текста как есть.
 */
export function pageBlockLines(page: { url: string; text: string }): BlockLine[] | undefined {
  const found = registry.get(page.url);
  return found !== undefined && found.text === page.text ? found.lines : undefined;
}

/** Строки из готового текста: каждая - свой блок под общим корнем (заголовков не видно). */
export function textBlockLines(text: string): BlockLine[] {
  return text
    .split(/\r?\n/u)
    .map((line) => line.replace(/\s+/gu, ' ').trim())
    .filter((line) => line !== '')
    .map((line) => ({ text: line.slice(0, MAX_LINE_CHARS), chain: [0], heading: false }));
}

/** Кодировка из Content-Type или `<meta charset>`; нет - UTF-8. */
const HEADER_CHARSET = /charset\s*=\s*["']?\s*([a-z0-9_.:-]+)/iu;
const META_CHARSET = /<meta\s[^>]*?charset\s*=\s*["']?\s*([a-z0-9_.:-]+)/iu;
const SNIFF_BYTES = 4096;
/** windows-1251, байты 0x80-0xBF (0xC0-0xFF - подряд А-я). */
const CP1251_HIGH =
  'ЂЃ‚ѓ„…†‡€‰Љ‹ЊЌЋЏђ‘’“”•–—�™љ›њќћџ ЎўЈ¤Ґ¦§Ё©Є«¬­®Ї°±Ііґµ¶·ё№є»јЅѕї';
const CP1251_LETTERS_FROM = 0xc0;
const CP1251_A = 0x410;
const ASCII_END = 0x80;

function decodeCp1251(bytes: Uint8Array): string {
  let out = '';
  for (const byte of bytes) {
    if (byte < ASCII_END) out += String.fromCharCode(byte);
    else if (byte >= CP1251_LETTERS_FROM) {
      out += String.fromCharCode(CP1251_A + byte - CP1251_LETTERS_FROM);
    } else out += CP1251_HIGH.charAt(byte - ASCII_END);
  }
  return out;
}

/**
 * Разметка из байтов ответа; кодировка, которую не знаем, - `undefined` (тогда строк по
 * блокам нет, разбор идёт по тексту читателя).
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
