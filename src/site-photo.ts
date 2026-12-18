import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { robotsAllows, robotsRules } from './lead-time-site';
import { parseSitemap } from './site-page-text';
import { transliterate } from './supplier-site-map';

/**
 * Фото товара со страницы сайта поставщика. Только подтверждённая страница, только публичные
 * http(s), robots.txt соблюдается, на диск ничего не пишется: возвращаются байты.
 */

export const MAX_PHOTO_BYTES = 3 * 1024 * 1024;
export const MAX_PAGE_BYTES = 2 * 1024 * 1024;
export const MAX_ROBOTS_BYTES = 512 * 1024;
export const MAX_REDIRECTS = 3;
export const MAX_PAGES_PER_SESSION = 40;
export const MAX_IMAGES_PER_SESSION = 40;
export const HOST_PAUSE_MS = 1000;
export const REQUEST_TIMEOUT_MS = 15_000;
/** Поиск страниц товара на названном сайте: файлов карты, страниц-кандидатов на позицию, время. */
export const FIND_SITEMAP_FILES = 4;
export const FIND_PAGES_PER_ITEM = 3;
export const FIND_SESSION_MS = 90_000;
/**
 * Сессия на весь прайс за один вызов (бот сайта): срок поиска 600 с (меньше срока хода 840 с),
 * до 300 страниц и картинок; пауза на хост прежняя. Бой site/2508: 90 с и 40 страниц хватало
 * на ~30 позиций из 214.
 */
export const WHOLE_BOOK_SESSION = {
  findSessionMs: 600_000,
  maxPages: 300,
  maxImages: 300,
} as const;
const SITEMAP_URLS_MAX = 50_000;
const YIELD_EVERY_ITEMS = 20;
const SLUG_STEM_CHARS = 5;
const SLUG_MIN_WORD_CHARS = 4;
const PHOTO_USER_AGENT = 'agentplatformpagereader';
const DEFAULT_PORTS = new Set(['', '80', '443']);
const REDIRECT_CODES = new Set([301, 302, 303, 307, 308]);
const HTTP_NOT_FOUND = 404;
const HTTP_CLIENT_ERROR_MAX = 499;
const HTTP_OK_MAX = 299;

export type PhotoExt = 'jpg' | 'png' | 'gif' | 'webp';

export interface PhotoInput {
  pageUrl: string;
  sku?: string | undefined;
  name?: string | undefined;
  /** Ссылка пришла из прайса, каталога или шаблона: страница подтверждена. */
  confirmedByLink?: boolean | undefined;
}

export type PhotoResult =
  | { status: 'ok'; bytes: Uint8Array; ext: PhotoExt; sourceUrl: string; pageUrl: string }
  | { status: 'not_found' | 'unconfirmed' | 'blocked'; reason: string };

/** Позиция, страницу товара которой ищут на сайте, названном сотрудником. */
export interface PageFindInput {
  /** Адрес сайта из просьбы сотрудника (корень или любая страница сайта). */
  siteUrl: string;
  sku?: string | undefined;
  name?: string | undefined;
}

/** Итог поиска: страница есть, нет, их несколько (сомнение) или поиск не дошёл до неё. */
export type PageFindResult =
  | { status: 'found'; pageUrl: string }
  | { status: 'not_found' | 'unsure' | 'blocked'; reason: string };

export interface SitePhotoFetcher {
  fetch(input: PhotoInput, signal?: AbortSignal): Promise<PhotoResult>;
  /**
   * Страница товара на сайте, названном сотрудником: по карте сайта (robots.txt, sitemap.xml), без
   * поиска сайта. Строго: при артикуле он должен стоять на странице целиком, без артикула
   * название страницы совпадает с названием позиции; при сомнении страницы нет.
   */
  findPage(input: PageFindInput, signal?: AbortSignal): Promise<PageFindResult>;
  /**
   * Позиции, чей артикул есть в адресах карты сайта (страница находится без лишних чтений):
   * их обрабатывают первыми. Возвращает индексы входного списка; сбой карты - пустой список.
   */
  mappedBySku?(
    siteUrl: string,
    items: readonly { sku?: string | undefined }[],
    signal?: AbortSignal,
  ): Promise<number[]>;
  readonly pages: number;
  readonly images: number;
}

interface MapEntry {
  url: string;
  path: string;
}

type PageRead =
  | { kind: 'ok'; html: string; href: string }
  | { kind: 'status'; code: number }
  | { kind: 'not_html' };

export interface SitePhotoOptions {
  fetchFn?: typeof fetch;
  /** Адреса хоста для проверки SSRF; по умолчанию системный DNS. */
  resolve?: (host: string) => Promise<string[]>;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  maxPages?: number;
  maxImages?: number;
  hostPauseMs?: number;
  /** Срок поиска страниц за сессию, мс (по умолчанию `FIND_SESSION_MS`). */
  findSessionMs?: number;
}

// ---------- защита адресов ----------

/** Закрытый, локальный, link-local и служебный адрес (IPv4 или IPv6). */
export function isPrivateAddress(address: string): boolean {
  const raw = address.replace(/^\[|\]$/gu, '').toLowerCase();
  const version = isIP(raw);
  if (version === 4) return privateV4(raw);
  if (version !== 6) return true;
  const mapped = /^(?:::ffff:|::)(\d+\.\d+\.\d+\.\d+)$/u.exec(raw);
  if (mapped !== null) return privateV4(mapped[1] ?? '');
  // Привязанный к IPv4 адрес в шестнадцатеричной записи (::ffff:7f00:1).
  const hexMapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/u.exec(raw);
  if (hexMapped !== null) {
    const high = Number.parseInt(hexMapped[1] ?? '0', 16);
    const low = Number.parseInt(hexMapped[2] ?? '0', 16);
    return privateV4(`${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`);
  }
  if (raw === '::' || raw === '::1') return true;
  const first = Number.parseInt(raw.split(':')[0] || '0', 16);
  // fc00::/7 (ULA), fe80::/10 (link-local), ff00::/8 (multicast), 2001:db8::/32 (документация).
  if ((first & 0xfe00) === 0xfc00 || (first & 0xffc0) === 0xfe80 || (first & 0xff00) === 0xff00) {
    return true;
  }
  return raw.startsWith('2001:db8:') || raw.startsWith('64:ff9b:');
}

function privateV4(address: string): boolean {
  const parts = address.split('.').map(Number);
  const [a = 0, b = 0, c = 0] = parts;
  if (parts.length !== 4 || parts.some((p) => !Number.isInteger(p) || p < 0 || p > 255)) {
    return true;
  }
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0 && (c === 0 || c === 2)) ||
    (a === 198 && (b === 18 || b === 19)) ||
    (a === 198 && b === 51 && c === 100) ||
    (a === 203 && b === 0 && c === 113)
  );
}

const LOCAL_SUFFIXES = ['.local', '.localhost', '.internal', '.lan', '.intranet', '.home'];

async function defaultResolve(host: string): Promise<string[]> {
  return (await lookup(host, { all: true })).map((entry) => entry.address);
}

// ---------- байты картинки ----------

/** Расширение по содержимому; SVG и всё прочее - undefined. */
export function sniffImage(bytes: Uint8Array): PhotoExt | undefined {
  const at = (i: number): number => bytes[i] ?? -1;
  if (at(0) === 0xff && at(1) === 0xd8 && at(2) === 0xff) return 'jpg';
  if (at(0) === 0x89 && at(1) === 0x50 && at(2) === 0x4e && at(3) === 0x47) return 'png';
  const head = String.fromCharCode(...bytes.slice(0, 12));
  if (head.startsWith('GIF87a') || head.startsWith('GIF89a')) return 'gif';
  if (head.startsWith('RIFF') && head.slice(8, 12) === 'WEBP') return 'webp';
  return undefined;
}

// ---------- разбор страницы ----------

const HTML_ENTITIES: Record<string, string> = { amp: '&', quot: '"', apos: "'", lt: '<', gt: '>' };

function decodeAttr(value: string): string {
  return value.replace(/&(#x?[0-9a-f]+|[a-z]+);/giu, (whole, code: string) => {
    if (code.startsWith('#')) {
      const num = code[1]?.toLowerCase() === 'x' ? parseInt(code.slice(2), 16) : +code.slice(1);
      return Number.isFinite(num) && num > 0 && num < 0x110000 ? String.fromCodePoint(num) : '';
    }
    return HTML_ENTITIES[code.toLowerCase()] ?? whole;
  });
}

function attrsOf(tag: string): Map<string, string> {
  const result = new Map<string, string>();
  for (const m of tag.matchAll(/([a-z:_-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/giu)) {
    result.set((m[1] ?? '').toLowerCase(), decodeAttr(m[2] ?? m[3] ?? m[4] ?? ''));
  }
  return result;
}

/** Адреса основной картинки по убыванию надёжности: og:image, JSON-LD, twitter, image_src. */
export function imageCandidates(html: string, pageUrl: string): string[] {
  const found: string[] = [];
  const add = (value: string | undefined): void => {
    if (value === undefined || value.trim() === '') return;
    try {
      const url = new URL(value.trim(), pageUrl);
      if (/^https?:$/u.test(url.protocol) && !found.includes(url.href)) found.push(url.href);
    } catch {
      /* битый адрес пропускаем */
    }
  };
  const metas = [...html.matchAll(/<meta\b[^>]*>/giu)].map((m) => attrsOf(m[0]));
  const meta = (key: string): string[] =>
    metas
      .filter((a) => (a.get('property') ?? a.get('name'))?.toLowerCase() === key)
      .map((a) => a.get('content') ?? '');
  [...meta('og:image'), ...meta('og:image:url'), ...meta('og:image:secure_url')].forEach(add);
  for (const block of html.matchAll(/<script\b[^>]*ld\+json[^>]*>([\s\S]*?)<\/script>/giu)) {
    try {
      collectLdImages(JSON.parse(block[1] ?? ''), add);
    } catch {
      /* битый JSON-LD пропускаем */
    }
  }
  meta('twitter:image').forEach(add);
  for (const m of html.matchAll(/<link\b[^>]*>/giu)) {
    const a = attrsOf(m[0]);
    if ((a.get('rel') ?? '').toLowerCase() === 'image_src') add(a.get('href'));
  }
  return found;
}

function collectLdImages(node: unknown, add: (value: string) => void): void {
  if (Array.isArray(node)) {
    node.forEach((item) => collectLdImages(item, add));
  } else if (node !== null && typeof node === 'object') {
    const record = node as Record<string, unknown>;
    const type = JSON.stringify(record['@type'] ?? '');
    if (/product/iu.test(type)) addLdValue(record['image'], add);
    for (const value of Object.values(record)) {
      if (typeof value === 'object') collectLdImages(value, add);
    }
  }
}

function addLdValue(value: unknown, add: (value: string) => void): void {
  if (typeof value === 'string') add(value);
  else if (Array.isArray(value)) value.forEach((item) => addLdValue(item, add));
  else if (value !== null && typeof value === 'object') {
    addLdValue((value as Record<string, unknown>)['url'], add);
  }
}

function textOfHtml(html: string): string {
  return decodeAttr(
    html
      .replace(/<(script|style|noscript)\b[\s\S]*?<\/\1>/giu, ' ')
      .replace(/<[^>]+>/gu, ' ')
      .replace(/\s+/gu, ' '),
  );
}

function pageHeadings(html: string): string[] {
  const pick = (re: RegExp): string => decodeAttr(textOfHtml(re.exec(html)?.[1] ?? ''));
  const og = attrsOfFirstMeta(html, 'og:title');
  return [pick(/<h1\b[^>]*>([\s\S]*?)<\/h1>/iu), pick(/<title\b[^>]*>([\s\S]*?)<\/title>/iu), og]
    .filter((part) => part !== '');
}

function pageHeading(html: string): string {
  return pageHeadings(html).join(' ');
}

function attrsOfFirstMeta(html: string, key: string): string {
  for (const m of html.matchAll(/<meta\b[^>]*>/giu)) {
    const a = attrsOf(m[0]);
    if ((a.get('property') ?? a.get('name'))?.toLowerCase() === key) return a.get('content') ?? '';
  }
  return '';
}

/** Артикул буквально есть в тексте: без учёта регистра, с границами из не-букв и не-цифр. */
export function skuOnPage(sku: string, text: string): boolean {
  const needle = sku.trim().toLowerCase();
  if (needle.length < 2) return false;
  const hay = text.toLowerCase();
  let from = hay.indexOf(needle);
  while (from !== -1) {
    const before = hay[from - 1];
    const after = hay[from + needle.length];
    const edge = (c: string | undefined): boolean => c === undefined || !/[\p{L}\p{N}]/u.test(c);
    if (edge(before) && edge(after)) return true;
    from = hay.indexOf(needle, from + 1);
  }
  return false;
}

// Порт nameFitsPosition из ветки fix/site-product-scale (в prod её пока нет): числа и коды и
// латинские слова обязаны совпасть, русские слова - не меньше половины по основе в 5 знаков.
const STEM_CHARS = 5;
const MIN_WORD_CHARS = 4;
const MIN_SHARE = 0.5;
const QUOTED = /["«“„]([^"»”“]{2,60})["»”“]/gu;
const QUOTED_MIN_CHARS = 3;

function tokensOf(text: string): string[] {
  return text.toLowerCase().replace(/ё/gu, 'е').match(/[\p{L}\p{N}]+/gu) ?? [];
}

/** Слово кириллицей записано латиницей: «блоссом» -> «blossom» (сайты пишут бренд по-разному). */
function latinForm(token: string): string {
  return /[а-я]/u.test(token) ? transliterate(token, false) : token;
}

/**
 * Доля слов позиции (основы в 5 знаков), найденных в названии страницы; 0 - числа, коды или
 * латинские слова не совпали (страница чужая). Латинское слово позиции совпадает и с тем же
 * словом кириллицей на странице (Blossom - БЛОССОМ).
 */
export function nameShare(position: string, pageName: string): number {
  const haveText = tokensOf(pageName);
  const parts = (t: string): string[] => (/\d/u.test(t) ? (t.match(/\d+|[a-z]+/gu) ?? []) : []);
  const have = new Set(haveText.flatMap((t) => [t, latinForm(t), ...parts(t)]));
  const exact: string[] = [];
  const words: string[] = [];
  for (const token of tokensOf(position)) {
    if (/^[a-z]$/u.test(token)) continue;
    if (/^\d+$/u.test(token) || /^[a-z]+$/u.test(token)) exact.push(token);
    else if (/\d/u.test(token)) exact.push(...(token.match(/\d+|[a-z]+/gu) ?? []));
    else if (token.length >= MIN_WORD_CHARS) words.push(token.slice(0, STEM_CHARS));
  }
  if (!exact.every((token) => have.has(token))) return 0;
  const named = [...position.matchAll(QUOTED)].flatMap((found) =>
    tokensOf(found[1] ?? '').filter(
      (token) => token.length >= QUOTED_MIN_CHARS && !/[\da-z]/u.test(token),
    ),
  );
  if (named.some((t) => !haveText.some((w) => w.startsWith(t.slice(0, STEM_CHARS))))) return 0;
  if (words.length === 0) return 1;
  const hit = words.filter((stem) => haveText.some((word) => word.startsWith(stem))).length;
  return hit / words.length;
}

export function nameFitsPosition(position: string, pageName: string): boolean {
  return nameShare(position, pageName) >= MIN_SHARE;
}

/** Слова названия в основах: кириллицей и в обеих транслитерациях (адреса бывают латиницей). */
function slugStems(name: string): string[] {
  const stems = new Set<string>();
  for (const token of tokensOf(name)) {
    if (token.length < SLUG_MIN_WORD_CHARS || /\d/u.test(token)) continue;
    const stem = token.slice(0, SLUG_STEM_CHARS);
    stems.add(stem);
    stems.add(transliterate(stem, false));
    stems.add(transliterate(stem, true));
  }
  return [...stems].filter((stem) => stem !== '');
}

/** Название страницы совпадает с названием позиции слово в слово (регистр, кавычки не важны). */
export function sameProductName(position: string, pageName: string): boolean {
  const same = (text: string): string =>
    tokensOf(text.replace(PACKING_TAIL, ' '))
      .map(latinForm)
      .join(' ');
  const left = same(position);
  return left !== '' && left === same(pageName);
}

/** Хвост упаковки в скобках на сайтах-оптовиках: «(КОР=16НАБ.)»; к названию не относится. */
const PACKING_TAIL = /\(\s*кор[^)]*\)/giu;

/** Оценка адреса из карты сайта: артикул в адресе целым словом и слова названия. */
/** Путь адреса в нижнем регистре (разбор один раз при чтении карты); сбой разбора - пусто. */
/** Сайт без различия «www.»: адрес из просьбы и адреса карты сайта часто расходятся в нём. */
function siteKey(url: string): string {
  const parsed = new URL(url);
  return `${parsed.protocol}//${parsed.hostname.toLowerCase().replace(/^www\./u, '')}`;
}

function pathOf(url: string): string {
  try {
    return decodeURIComponent(new URL(url).pathname).toLowerCase();
  } catch {
    return '';
  }
}

/** Оценка уже разобранного пути (без разбора адреса на каждую позицию). */
function pathScore(path: string, sku: string, stems: readonly string[]): number {
  if (path === '') return 0;
  const edge = (c: string | undefined): boolean => c === undefined || !/[\p{L}\p{N}]/u.test(c);
  const needle = sku.trim().toLowerCase();
  let score = 0;
  for (let at = needle.length < 2 ? -1 : path.indexOf(needle); at !== -1; ) {
    if (edge(path[at - 1]) && edge(path[at + needle.length])) {
      score += 3;
      break;
    }
    at = path.indexOf(needle, at + 1);
  }
  return score + stems.filter((stem) => path.includes(stem)).length;
}

// ---------- сам загрузчик ----------

class Blocked extends Error {}

type Rules = ReturnType<typeof robotsRules>;

/**
 * Создаёт загрузчик на одну сессию (ход): счётчики страниц и картинок и паузы между
 * запросами к одному хосту живут в нём.
 */
export function createSitePhotoFetcher(options: SitePhotoOptions = {}): SitePhotoFetcher {
  const fetchFn = options.fetchFn ?? fetch;
  const resolveHost = options.resolve ?? defaultResolve;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = options.now ?? Date.now;
  const maxPages = options.maxPages ?? MAX_PAGES_PER_SESSION;
  const maxImages = options.maxImages ?? MAX_IMAGES_PER_SESSION;
  const pause = options.hostPauseMs ?? HOST_PAUSE_MS;
  const lastAt = new Map<string, number>();
  const robots = new Map<string, Promise<Rules | 'closed'>>();
  const state = { pages: 0, images: 0 };

  async function checkUrl(raw: string): Promise<URL> {
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      throw new Blocked('адрес не разобран');
    }
    if (!/^https?:$/u.test(url.protocol)) throw new Blocked('не http(s)');
    if (url.username !== '' || url.password !== '') throw new Blocked('учётные данные в адресе');
    if (!DEFAULT_PORTS.has(url.port)) throw new Blocked('нестандартный порт');
    const host = url.hostname.toLowerCase().replace(/\.$/u, '');
    if (host === 'localhost' || LOCAL_SUFFIXES.some((s) => host.endsWith(s))) {
      throw new Blocked('локальный хост');
    }
    const literal = host.replace(/^\[|\]$/gu, '');
    if (isIP(literal) !== 0) {
      if (isPrivateAddress(literal)) throw new Blocked('закрытый адрес');
      return url;
    }
    // Числовые формы IPv4 (0x7f.1, 2130706433) разбирает URL: здесь они уже точечные.
    let addresses: string[];
    try {
      addresses = await resolveHost(host);
    } catch {
      throw new Blocked('имя не разрешилось');
    }
    if (addresses.length === 0 || addresses.some(isPrivateAddress)) {
      throw new Blocked('адрес хоста закрытый');
    }
    return url;
  }

  async function paced(host: string, signal?: AbortSignal): Promise<void> {
    const wait = (lastAt.get(host) ?? -Infinity) + pause - now();
    if (wait > 0) await sleep(wait);
    if (signal?.aborted === true) throw new Blocked('прервано');
    lastAt.set(host, now());
  }

  /** Один GET с ручным разбором перенаправлений: каждый переход проверяется заново. */
  async function get(
    start: string,
    accept: string,
    limit: number,
    signal?: AbortSignal,
  ): Promise<{ response: Response; url: URL; bytes: Uint8Array } | { status: number }> {
    let target = start;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      const url = await checkUrl(target);
      await paced(url.hostname, signal);
      const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
      const joined = signal === undefined ? timeout : AbortSignal.any([signal, timeout]);
      let response: Response;
      try {
        response = await fetchFn(url.href, {
          redirect: 'manual',
          signal: joined,
          headers: { 'user-agent': PHOTO_USER_AGENT, accept },
        });
      } catch {
        throw new Blocked('сайт не ответил');
      }
      if (REDIRECT_CODES.has(response.status)) {
        const location = response.headers.get('location');
        await response.body?.cancel();
        if (location === null) throw new Blocked('перенаправление без адреса');
        if (hop === MAX_REDIRECTS) throw new Blocked('больше трёх перенаправлений');
        target = new URL(location, url).href;
        continue;
      }
      if (response.status > HTTP_OK_MAX) {
        await response.body?.cancel();
        return { status: response.status };
      }
      const declared = Number(response.headers.get('content-length') ?? '0');
      if (declared > limit) {
        await response.body?.cancel();
        throw new Blocked('файл больше предела');
      }
      return { response, url, bytes: await readLimited(response, limit) };
    }
    throw new Blocked('больше трёх перенаправлений');
  }

  async function readLimited(response: Response, limit: number): Promise<Uint8Array> {
    const reader = response.body?.getReader();
    if (reader === undefined) return new Uint8Array();
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > limit) {
        await reader.cancel();
        throw new Blocked('файл больше предела');
      }
      chunks.push(value);
    }
    const out = new Uint8Array(total);
    let at = 0;
    for (const chunk of chunks) {
      out.set(chunk, at);
      at += chunk.byteLength;
    }
    return out;
  }

  function rulesOf(url: URL, signal?: AbortSignal): Promise<Rules | 'closed'> {
    const key = url.origin;
    let known = robots.get(key);
    if (known === undefined) {
      known = (async (): Promise<Rules | 'closed'> => {
        try {
          const got = await get(
            new URL('/robots.txt', url.origin).href,
            'text/plain',
            MAX_ROBOTS_BYTES,
            signal,
          );
          if ('status' in got) {
            // 4xx - файла нет, ограничений нет; 5xx - правил не узнать, не ходим.
            const open = got.status >= HTTP_NOT_FOUND && got.status <= HTTP_CLIENT_ERROR_MAX;
            return open ? [] : 'closed';
          }
          return robotsRules(new TextDecoder().decode(got.bytes));
        } catch {
          return 'closed';
        }
      })();
      robots.set(key, known);
    }
    return known;
  }

  async function allowed(raw: string, signal?: AbortSignal): Promise<boolean> {
    const url = await checkUrl(raw);
    const rules = await rulesOf(url, signal);
    return rules !== 'closed' && robotsAllows(rules, `${url.pathname}${url.search}`);
  }

  /**
   * Страница товара с кэшем в пределах сессии: прочитанная в findPage страница не качается
   * второй раз в fetch (лишний запрос и секунда паузы на каждую позицию).
   */
  const pageCache = new Map<string, PageRead>();
  async function readPage(
    target: string,
    signal?: AbortSignal,
  ): Promise<PageRead | { limit: true }> {
    const cached = pageCache.get(target);
    if (cached !== undefined) return cached;
    if (state.pages >= maxPages) return { limit: true };
    state.pages += 1;
    const page = await get(target, 'text/html', MAX_PAGE_BYTES, signal);
    let read: PageRead;
    if ('status' in page) read = { kind: 'status', code: page.status };
    else if (!/html/iu.test(page.response.headers.get('content-type') ?? '')) {
      read = { kind: 'not_html' };
    } else {
      read = { kind: 'ok', html: new TextDecoder().decode(page.bytes), href: page.url.href };
    }
    pageCache.set(target, read);
    if (read.kind === 'ok') pageCache.set(read.href, read);
    return read;
  }

  async function run(input: PhotoInput, signal?: AbortSignal): Promise<PhotoResult> {
    if (!(await allowed(input.pageUrl, signal))) {
      return { status: 'blocked', reason: 'robots.txt не разрешает страницу' };
    }
    const page = await readPage(input.pageUrl, signal);
    if ('limit' in page) return { status: 'blocked', reason: 'лимит страниц сессии' };
    if (page.kind === 'status') {
      return { status: 'not_found', reason: `страница ответила кодом ${page.code}` };
    }
    if (page.kind === 'not_html') return { status: 'not_found', reason: 'страница не html' };
    const html = page.html;
    const pageUrl = page.href;
    if (input.confirmedByLink !== true) {
      const sku = input.sku?.trim() ?? '';
      const name = input.name?.trim() ?? '';
      if (sku === '' || !skuOnPage(sku, textOfHtml(html))) {
        return { status: 'unconfirmed', reason: 'артикула позиции нет на странице' };
      }
      if (name === '' || !nameFitsPosition(name, pageHeading(html))) {
        return { status: 'unconfirmed', reason: 'название страницы не подходит позиции' };
      }
    }
    const candidates = imageCandidates(html, pageUrl);
    if (candidates.length === 0) return { status: 'not_found', reason: 'на странице нет фото' };
    let blocked = 'фото запрещено robots.txt';
    for (const candidate of candidates) {
      if (state.images >= maxImages) return { status: 'blocked', reason: 'лимит картинок сессии' };
      try {
        if (!(await allowed(candidate, signal))) continue;
        state.images += 1;
        const image = await get(candidate, 'image/*', MAX_PHOTO_BYTES, signal);
        if ('status' in image) {
          blocked = `картинка ответила кодом ${image.status}`;
          continue;
        }
        const ext = sniffImage(image.bytes);
        if (ext === undefined) {
          blocked = 'содержимое не jpeg, png, webp или gif';
          continue;
        }
        return { status: 'ok', bytes: image.bytes, ext, sourceUrl: image.url.href, pageUrl };
      } catch (error) {
        if (!(error instanceof Blocked)) throw error;
        blocked = error.message;
      }
    }
    return { status: 'not_found', reason: blocked };
  }

  const siteMaps = new Map<string, Promise<MapEntry[]>>();
  let findDeadline: number | undefined;

  /** Адреса карты сайта (robots.txt -> Sitemap, /sitemap.xml, вложенные), только этого хоста. */
  function sitemapOf(origin: string, signal?: AbortSignal): Promise<MapEntry[]> {
    let known = siteMaps.get(origin);
    if (known === undefined) {
      known = (async (): Promise<MapEntry[]> => {
        const declared: string[] = [];
        const robotsUrl = `${origin}/robots.txt`;
        const robotsFile = await get(robotsUrl, 'text/plain', MAX_ROBOTS_BYTES, signal);
        if (!('status' in robotsFile)) {
          const text = new TextDecoder().decode(robotsFile.bytes);
          for (const match of text.matchAll(/^\s*sitemap\s*:\s*(\S+)/gimu)) {
            declared.push(match[1] ?? '');
          }
        }
        const queue = [...new Set([...declared, `${origin}/sitemap.xml`])];
        const found = new Set<string>();
        for (let files = 0; queue.length > 0 && files < FIND_SITEMAP_FILES; ) {
          const url = queue.shift() ?? '';
          const sameSite = siteKey(new URL(url, origin).href) === siteKey(origin);
          if (!sameSite || !(await allowed(url, signal))) continue;
          files += 1;
          const file = await get(url, 'application/xml', MAX_PAGE_BYTES, signal);
          if ('status' in file) continue;
          const map = parseSitemap(new TextDecoder().decode(file.bytes), SITEMAP_URLS_MAX);
          if (map.isIndex) queue.unshift(...map.urls);
          else for (const item of map.urls) found.add(item);
        }
        return [...found]
          .filter((item) => item.startsWith('http') && siteKey(item) === siteKey(origin))
          .map((url) => ({ url, path: pathOf(url) }));
      })();
      siteMaps.set(origin, known);
    }
    return known;
  }

  async function findPage(input: PageFindInput, signal?: AbortSignal): Promise<PageFindResult> {
    const sku = input.sku?.trim() ?? '';
    const name = input.name?.trim() ?? '';
    if (sku === '' && name === '') {
      return { status: 'not_found', reason: 'нет артикула и названия' };
    }
    findDeadline ??= now() + (options.findSessionMs ?? FIND_SESSION_MS);
    if (now() > findDeadline) return { status: 'blocked', reason: 'время поиска страниц вышло' };
    const origin = (await checkUrl(input.siteUrl)).origin;
    const urls = await sitemapOf(origin, signal);
    if (urls.length === 0) {
      return { status: 'not_found', reason: 'карта сайта недоступна или пуста' };
    }
    const stems = slugStems(name);
    const scored = urls
      .map(({ url, path }, order) => ({
        url,
        order,
        score: pathScore(path, sku, stems),
        bySku: sku !== '' && pathScore(path, sku, []) > 0,
      }))
      .filter((item) => item.score > 0)
      .sort((a, b) => b.score - a.score || a.order - b.order);
    // Артикул есть в адресе карты - страницы только с ним: лишние чтения предел не тратят.
    const candidates = (scored.some((item) => item.bySku)
      ? scored.filter((item) => item.bySku)
      : scored
    ).slice(0, FIND_PAGES_PER_ITEM);
    if (candidates.length === 0) {
      return { status: 'not_found', reason: 'в карте сайта нет подходящей страницы' };
    }
    const matched = new Map<string, number>();
    for (const candidate of candidates) {
      if (now() > findDeadline) return { status: 'blocked', reason: 'время поиска страниц вышло' };
      if (!(await allowed(candidate.url, signal))) continue;
      const page = await readPage(candidate.url, signal);
      if ('limit' in page) return { status: 'blocked', reason: 'лимит страниц сессии' };
      if (page.kind !== 'ok') continue;
      const html = page.html;
      // Каждое название страницы (заголовок, title, og:title) сверяется отдельно: склейка
      // с цепочкой разделов и кодом товара не годится для точного сравнения.
      const headings = pageHeadings(html);
      // Чужое фото хуже отсутствия: при артикуле нужны и он на странице целиком, и название
      // страницы, подходящее позиции (артикулы разных поставщиков совпадают случайно). Без
      // артикула название страницы - то же, что у позиции, слово в слово.
      if (sku !== '') {
        if (name === '' || !skuOnPage(sku, textOfHtml(html))) continue;
        const share = Math.max(0, ...headings.map((heading) => nameShare(name, heading)));
        if (share >= MIN_SHARE) matched.set(page.href, share);
      } else if (headings.some((heading) => sameProductName(name, heading))) {
        matched.set(page.href, 1);
      }
    }
    if (matched.size === 0) {
      return {
        status: 'not_found',
        reason: 'на сайте нет страницы с этим артикулом и названием',
      };
    }
    // Артикул на нескольких страницах (варианты одной модели): берётся та, где названию
    // соответствуют все слова позиции, если она одна; иначе сомнение - фото не берётся.
    const exact = [...matched].filter(([, share]) => share >= 1).map(([url]) => url);
    if (matched.size === 1 || exact.length === 1) {
      return { status: 'found', pageUrl: exact[0] ?? [...matched.keys()][0] ?? '' };
    }
    return { status: 'unsure', reason: 'подходит несколько страниц сайта: фото не взято' };
  }

  return {
    get pages() {
      return state.pages;
    },
    get images() {
      return state.images;
    },
    async mappedBySku(siteUrl, items, signal) {
      try {
        const origin = (await checkUrl(siteUrl)).origin;
        const urls = await sitemapOf(origin, signal);
        const out: number[] = [];
        for (const [index, item] of items.entries()) {
          const sku = item.sku?.trim() ?? '';
          if (sku !== '' && urls.some(({ path }) => pathScore(path, sku, []) > 0)) out.push(index);
          // Карта на тысячи адресов: цикл событий уступается, остальные боты не стоят.
          if ((index + 1) % YIELD_EVERY_ITEMS === 0) await new Promise((r) => setTimeout(r, 0));
        }
        return out;
      } catch {
        return [];
      }
    },
    async findPage(input, signal) {
      try {
        return await findPage(input, signal);
      } catch (error) {
        if (error instanceof Blocked) return { status: 'blocked', reason: error.message };
        return { status: 'blocked', reason: 'сбой чтения' };
      }
    },
    async fetch(input, signal) {
      try {
        return await run(input, signal);
      } catch (error) {
        if (error instanceof Blocked) return { status: 'blocked', reason: error.message };
        return { status: 'blocked', reason: 'сбой чтения' };
      }
    },
  };
}

/** Одиночный вызов без общей сессии (счётчики не переносятся). */
export function fetchProductPhoto(
  input: PhotoInput,
  options: SitePhotoOptions = {},
  signal?: AbortSignal,
): Promise<PhotoResult> {
  return createSitePhotoFetcher(options).fetch(input, signal);
}
