import { z } from 'zod';
import { defineTool, turnPredecessor, assertEmployeeChatTurn } from '@business-ai/core';
import type { ToolContext } from '@business-ai/core';
import { readChatFileBytes } from '../order-calc/chat-file-bytes';
import type { SiteExportDeps } from './deps';
import { sniffImage } from './photo-image';
import { markPhotosTurn } from './photo-rows';
import { buildZip, splitForZip, uniqueEntryNames } from './photo-zip';
import { sanitizePhotoBase, SITE_PHOTO_MAX, SITE_PHOTO_SLOTS } from './site-photo-names';

/** Позиций за один вызов. */
export const CATALOG_PHOTO_ITEMS_MAX = 300;
/** Фото в одном ходе: предел нагрузки на чат и память. */
export const CATALOG_PHOTOS_MAX = 40;
/** Предел одного фото, байт. */
export const CATALOG_PHOTO_MAX_BYTES = 3 * 1024 * 1024;
/** Меньшая сторона картинки, пикселей: меньше - логотип, значок, декор, не фото товара. */
export const CATALOG_PHOTO_MIN_SIDE = 120;
/** Артикул короче не ищется в тексте: слишком много случайных совпадений. */
const SKU_MIN_CHARS = 3;
/** Сколько знаков текста берётся по обе стороны от маркера картинки. */
const CONTEXT_CHARS = 400;
const PDF_EXTENSION = /\.pdf$/i;
const ZIP_MIME = 'application/zip';

/** Читатель встроенных картинок документа (адаптер сервиса документов); не задан - отказ. */
export interface CatalogImageReader {
  read(
    name: string,
    bytes: Uint8Array,
  ): Promise<{
    text: string;
    images: { index: number; placeholder: string; mime: string; bytes: Uint8Array; rendered: boolean }[];
    /** Замечания чтения (например, часть страниц каталога не прочитана): идут в ответ. */
    warnings?: readonly string[];
  }>;
}

/** Результат загрузки фото с подтверждённой страницы сайта (модуль загрузчика сайта). */
export type SitePhotoResult =
  | { status: 'ok'; bytes: Uint8Array; ext: 'jpg' | 'png' | 'gif' | 'webp' }
  | { status: 'not_found' | 'unconfirmed' | 'blocked'; reason: string };

/** Загрузчик фото с сайта: один на ход (счётчики страниц и картинок внутри него). */
export interface SitePhotoFetcher {
  fetch(
    input: { pageUrl: string; sku?: string; name?: string; confirmedByLink?: boolean },
    signal?: AbortSignal,
  ): Promise<SitePhotoResult>;
}

const itemSchema = z
  .object({
  /** Артикул позиции; приоритетнее названия. Нет артикула - позиция ищется по названию. */
  sku: z.string().min(1).max(80).optional(),
  /**
   * Название позиции: если рядом с картинкой нет артикула, фото привязывается по названию
   * на той же странице каталога (слова названия рядом с картинкой).
   */
  name: z.string().max(200).optional(),
  /**
   * Ссылка на карточку товара ИЗ прайса, каталога или шаблона (не найденная тобой поиском):
   * по ней берётся главное фото сайта, если в каталоге фото нет. Нет ссылки - с сайта не берём.
   */
  pageUrl: z.string().url().max(500).optional(),
  })
  .refine((item) => item.sku !== undefined || (item.name ?? '').trim() !== '', {
    message: 'у позиции нужен артикул (sku) или название (name)',
  });

const inputSchema = z.object({
  /** Имя PDF-каталога из чата или номер из списка файлов. */
  file: z.string().optional(),
  fileIndex: z.number().int().min(1).optional(),
  /** Позиции: фото ищутся рядом с артикулом (приоритет) или названием в тексте страницы каталога. */
  items: z.array(itemSchema).min(1).max(CATALOG_PHOTO_ITEMS_MAX),
  /** Расширение в именах не задаётся: оно берётся из содержимого картинки. */
});

const photoSchema = z.object({
  slot: z.string(),
  fileName: z.string(),
});

const outputSchema = z.object({
  status: z.enum(['ok', 'refused']),
  message: z.string(),
  /** Позиции с фото: имена файлов по слотам колонок шаблона (то же пиши в ячейки). */
  found: z.array(z.object({ sku: z.string(), photos: z.array(photoSchema) })),
  /** Позиции без фото: честное «не найдено», ничего не подставлено. */
  notFound: z.array(z.object({ sku: z.string(), reason: z.string() })),
  photosCount: z.number().int(),
  zipFiles: z.array(z.string()),
  delivered: z.boolean(),
});
type Output = z.infer<typeof outputSchema>;
type Item = z.infer<typeof itemSchema>;

function refused(message: string): Output {
  return {
    status: 'refused',
    message,
    found: [],
    notFound: [],
    photosCount: 0,
    zipFiles: [],
    delivered: false,
  };
}

/** Ключ позиции в ответе и в отчёте: артикул, а без него название. */
export function itemKey(item: Pick<Item, 'sku' | 'name'>): string {
  return item.sku ?? item.name ?? '';
}

/** Артикул для сравнения: регистр и разделители не важны, «AB-12» = «ab 12». */
function skuKey(sku: string): string {
  return sku.toLowerCase().replace(/[\s\-_/.]+/g, '');
}

/** Окна текста вокруг каждого маркера картинки: от середины к соседним маркерам, не дальше. */
function windowOf(text: string, at: number, length: number, prev: number, next: number): string {
  const from = Math.max(prev, at - CONTEXT_CHARS);
  const to = Math.min(next, at + length + CONTEXT_CHARS);
  return text.slice(from, at) + ' ' + text.slice(at + length, to);
}

/** Попадание позиции в текст рядом с картинкой: ключ и расстояние до маркера, знаков. */
interface Hit {
  key: string;
  dist: number;
}

function skuPattern(sku: string): RegExp | null {
  const key = skuKey(sku);
  if (key.length < SKU_MIN_CHARS) return null;
  const pattern = key
    .split('')
    .map((char) => char.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('[\\s\\-_/.]?');
  return new RegExp(`(?<![\\p{L}\\p{N}])${pattern}(?![\\p{L}\\p{N}])`, 'u');
}

/** Артикулы позиций, литерально встреченные в окне (граница слова, без учёта регистра). */
export function skusInWindow(window: string, items: readonly Item[]): string[] {
  const flat = window.toLowerCase();
  const hits: string[] = [];
  for (const item of items) {
    if (item.sku === undefined) continue;
    if (skuPattern(item.sku)?.test(flat) === true) hits.push(item.sku);
  }
  return hits;
}

/** Слово короче в названии не учитывается (предлоги, единицы). */
const NAME_WORD_MIN_CHARS = 3;
/** Слова сравниваются по началу: «шоколадный» = «шоколадная» (окончания не важны). */
const NAME_STEM_CHARS = 5;
/** Название из одного слова ищется, только если слово не короче: короткое слишком общее. */
const NAME_SINGLE_WORD_MIN_CHARS = 6;
/** Доля слов названия, которая должна стоять рядом с картинкой (не меньше двух слов). */
const NAME_MATCH_SHARE = 0.75;

/** Основы слов текста: нижний регистр, «ё» как «е». Позиция - начало слова в тексте. */
function wordStems(text: string): { stem: string; at: number }[] {
  const out: { stem: string; at: number }[] = [];
  const flat = text.toLowerCase().replace(/ё/g, 'е');
  for (const match of flat.matchAll(/[\p{L}\p{N}]+/gu)) {
    if (match[0].length < NAME_WORD_MIN_CHARS) continue;
    out.push({ stem: match[0].slice(0, NAME_STEM_CHARS), at: match.index ?? 0 });
  }
  return out;
}

interface NamedItem {
  key: string;
  stems: string[];
  need: number;
  /** Основы, которые есть не у большинства позиций: «шоколад молочный» - общее, «pistachio» - своё. */
  distinct: Set<string>;
  needDistinct: number;
}

/** Основа названия, которая встречается у стольких позиций и больше, считается общей. */
const NAME_COMMON_MIN_ITEMS = 3;
/** Своих слов позиции, которых достаточно и без слов группы рядом (список названий). */
const NAME_OWN_ALONE_MIN = 2;
/** Сколько первых слов названия берётся в поиск: дальше идёт описание, а не название. */
const NAME_CORE_WORDS_MAX = 6;
/** Начало нумерованного описания в склеенном названии: «... 540 гр. 1. Десерт 2. Конфеты». */
const NAME_LIST_START = /\s\d{1,2}[.)]\s/;
/** Масса, объём и количество в названии: к названию товара в каталоге не относятся. */
const NAME_QUANTITY =
  /(?<![\p{L}\p{N}])\d+(?:[.,]\d+)?\s*(?:гр|г|кг|мл|л|шт|см|мм|g|kg|ml|pcs)(?![\p{L}\p{N}])\.?/giu;

/**
 * Название без склеенного описания: до первого нумерованного пункта и первой новой строки,
 * без массы и количества. Для набора ««Имя», 540 гр. 1. Десерт ... 2. ...» остаётся ««Имя»».
 */
export function nameCoreOf(name: string): string {
  const line = (name.split(/\r?\n/)[0] ?? '').trim();
  const listAt = line.search(NAME_LIST_START);
  const head = listAt > 0 ? line.slice(0, listAt) : line;
  const core = head.replace(NAME_QUANTITY, ' ').replace(/\s+/g, ' ').trim();
  return core === '' ? line : core;
}

/** Позиции с названием, пригодным для поиска: основы слов и сколько из них должно совпасть. */
function namedItems(items: readonly Item[]): NamedItem[] {
  const named: NamedItem[] = [];
  for (const item of items) {
    const name = nameCoreOf((item.name ?? '').trim());
    if (name === '') continue;
    const words = wordStems(name);
    const stems = [...new Set(words.map((word) => word.stem))].slice(0, NAME_CORE_WORDS_MAX);
    const longest = Math.max(0, ...(name.match(/[\p{L}\p{N}]+/gu) ?? []).map((word) => word.length));
    if (stems.length === 0) continue;
    if (stems.length === 1 && longest < NAME_SINGLE_WORD_MIN_CHARS) continue;
    const need = stems.length === 1 ? 1 : Math.max(2, Math.ceil(stems.length * NAME_MATCH_SHARE));
    named.push({ key: itemKey(item), stems, need, distinct: new Set(), needDistinct: 0 });
  }
  const frequency = new Map<string, number>();
  for (const item of named) {
    for (const stem of item.stems) frequency.set(stem, (frequency.get(stem) ?? 0) + 1);
  }
  for (const item of named) {
    item.distinct = new Set(
      item.stems.filter((stem) => (frequency.get(stem) ?? 0) < NAME_COMMON_MIN_ITEMS),
    );
    item.needDistinct =
      item.distinct.size === 0 ? 0 : Math.max(1, Math.ceil(item.distinct.size * NAME_MATCH_SHARE));
  }
  return named;
}

/**
 * Позиции, чьё название стоит в окне: у каждой - расстояние от места картинки (`origin` - её
 * позиция в окне) до ближайшего слова названия. Название, чьи слова целиком входят в более
 * длинное название из этого же окна («Конфеты» и «Конфеты ассорти»), отбрасывается.
 */
function nameHitsIn(window: string, origin: number, named: readonly NamedItem[]): Hit[] {
  const words = wordStems(window);
  const hits = named.flatMap((item) => {
    const present = item.stems.filter((stem) => words.some((word) => word.stem === stem));
    // Общие слова группы («шоколад молочный») сами позицию не выбирают: нужны её собственные.
    const own = present.filter((stem) => item.distinct.has(stem));
    if (own.length < item.needDistinct) return [];
    // В списке сгруппированных названий слов группы рядом нет: хватает двух своих слов.
    const listed = own.length >= NAME_OWN_ALONE_MIN && own.length >= item.needDistinct;
    if (present.length < item.need && !listed) return [];
    const near = own.length > 0 ? own : present;
    const dist = Math.min(
      ...words.filter((word) => near.includes(word.stem)).map((word) => Math.abs(word.at - origin)),
    );
    return [{ key: item.key, dist, stems: present }];
  });
  return hits
    .filter(
      (hit) =>
        !hits.some(
          (other) =>
            other !== hit &&
            other.stems.length > hit.stems.length &&
            hit.stems.every((stem) => other.stems.includes(stem)),
        ),
    )
    .map(({ key, dist }) => ({ key, dist }));
}

function skuHitsIn(window: string, origin: number, items: readonly Item[]): Hit[] {
  const flat = window.toLowerCase();
  const hits: Hit[] = [];
  for (const item of items) {
    if (item.sku === undefined) continue;
    const pattern = skuPattern(item.sku);
    const found = pattern === null ? null : pattern.exec(flat);
    if (found !== null) hits.push({ key: item.sku, dist: Math.abs(found.index - origin) });
  }
  return hits;
}

/** Чем фото привязано к позиции: артикулом, названием или как допфото той же позиции. */
export type MatchVia = 'sku' | 'name' | 'gallery';

interface Candidate {
  /** Ключ позиции (`itemKey`): артикул, а без него название. */
  sku: string;
  bytes: Uint8Array;
  ext: string;
  via: MatchVia;
}

/**
 * Привязать позиции к картинкам по однозначности: позиция, одна оставшаяся рядом с картинкой,
 * занимает её и уходит из соседних окон («подпись под картинкой» и «подпись над картинкой»
 * разбираются сами). Одна позиция у двух картинок - достаётся ближней. Возвращает индекс
 * картинки -> ключ; картинки с несколькими оставшимися позициями остаются без привязки.
 */
function bindUnique(
  hits: readonly Hit[][],
  bound: Map<number, string>,
  taken: Set<string>,
  eligible: (index: number) => boolean,
): void {
  for (;;) {
    const best = new Map<string, { index: number; dist: number }>();
    hits.forEach((list, index) => {
      if (bound.has(index) || !eligible(index)) return;
      const alive = list.filter((hit) => !taken.has(hit.key));
      const [only] = alive;
      if (alive.length !== 1 || only === undefined) return;
      const current = best.get(only.key);
      if (current === undefined || only.dist < current.dist) {
        best.set(only.key, { index, dist: only.dist });
      }
    });
    if (best.size === 0) return;
    for (const [key, { index }] of best) {
      bound.set(index, key);
      taken.add(key);
    }
  }
}

/**
 * Сопоставить картинки каталога позициям. Сначала артикул (абзац с картинкой, затем соседний
 * текст), и только для картинок, где артикула нет, - название позиции. Неоднозначное (две
 * позиции рядом, и ни одна не занята соседней картинкой) отбрасывается.
 */
export function matchCatalogImages(
  text: string,
  images: readonly { placeholder: string; bytes: Uint8Array; rendered: boolean }[],
  items: readonly Item[],
): { candidates: Candidate[]; skipped: { ambiguous: number; unusable: number; noText: number } } {
  const named = namedItems(items);
  const places = images
    .map((image) => ({ image, at: image.placeholder === '' ? -1 : text.indexOf(image.placeholder) }))
    .filter((entry) => entry.at >= 0)
    .sort((a, b) => a.at - b.at);
  const candidates: Candidate[] = [];
  const skipped = { ambiguous: 0, unusable: 0, noText: images.length - places.length };
  const info = places.map((entry, position) => {
    const { image } = entry;
    const sniffed = sniffImage(image.bytes);
    const side = Math.min(sniffed?.width ?? 0, sniffed?.height ?? 0);
    const usable = !(
      image.rendered ||
      sniffed === null ||
      image.bytes.length > CATALOG_PHOTO_MAX_BYTES ||
      side < CATALOG_PHOTO_MIN_SIDE
    );
    const prev =
      position === 0
        ? 0
        : (places[position - 1]?.at ?? 0) + (places[position - 1]?.image.placeholder.length ?? 0);
    const next = places[position + 1]?.at ?? text.length;
    const length = image.placeholder.length;
    // Сначала абзац с картинкой (подпись в нём), и только если там нет - соседний текст.
    const before = text.lastIndexOf('\n\n', entry.at);
    const after = text.indexOf('\n\n', entry.at + length);
    const fromPara = Math.max(prev, before < 0 ? 0 : before);
    const toPara = Math.min(next, after < 0 ? text.length : after);
    const paragraph = text.slice(fromPara, entry.at) + ' ' + text.slice(entry.at + length, toPara);
    const paragraphOrigin = entry.at - fromPara;
    const around = windowOf(text, entry.at, length, prev, next);
    const aroundOrigin = Math.min(entry.at - prev, CONTEXT_CHARS);
    const skuOwn = skuHitsIn(paragraph, paragraphOrigin, items);
    const skuAround = skuOwn.length > 0 ? skuOwn : skuHitsIn(around, aroundOrigin, items);
    const nameOwn = nameHitsIn(paragraph, paragraphOrigin, named);
    const nameAround = nameOwn.length > 0 ? nameOwn : nameHitsIn(around, aroundOrigin, named);
    return {
      entry,
      sniffed,
      usable,
      skuHits: skuAround,
      nameHits: nameAround,
      gap: text.slice(prev, entry.at).trim(),
    };
  });
  const skuBound = new Map<number, string>();
  const taken = new Set<string>();
  const usable = (index: number): boolean => info[index]?.usable === true;
  bindUnique(info.map((entry) => entry.skuHits), skuBound, taken, usable);
  const nameBound = new Map<number, string>();
  // Название нужно картинкам, у которых артикулы рядом все достались соседним картинкам.
  const skuTaken = new Set(taken);
  bindUnique(
    info.map((entry) => entry.nameHits),
    nameBound,
    taken,
    (index) =>
      usable(index) &&
      !skuBound.has(index) &&
      (info[index]?.skuHits.every((hit) => skuTaken.has(hit.key)) ?? false),
  );
  let last: string | undefined;
  info.forEach((entry, index) => {
    const { image } = entry.entry;
    if (!entry.usable || entry.sniffed === null) {
      skipped.unusable += 1;
      return;
    }
    const sku = skuBound.get(index);
    const name = nameBound.get(index);
    const key = sku ?? name;
    if (key !== undefined) {
      last = key;
      candidates.push({ sku: key, bytes: image.bytes, ext: entry.sniffed.ext, via: sku === undefined ? 'name' : 'sku' });
      return;
    }
    // Рядом с картинкой одна и та же позиция, уже занятая соседней: это ещё её фото.
    const nearby = entry.skuHits.length > 0 ? entry.skuHits : entry.nameHits;
    const distinct = [...new Set(nearby.map((hit) => hit.key))];
    const [same] = distinct;
    if (distinct.length === 1 && same !== undefined) {
      last = same;
      candidates.push({
        sku: same,
        bytes: image.bytes,
        ext: entry.sniffed.ext,
        via: entry.skuHits.length > 0 ? 'sku' : 'name',
      });
      return;
    }
    // Галерея: картинка без текста между ней и предыдущей картинкой - допфото той же позиции.
    if (entry.skuHits.length === 0 && entry.nameHits.length === 0 && entry.gap === '' && last !== undefined) {
      candidates.push({ sku: last, bytes: image.bytes, ext: entry.sniffed.ext, via: 'gallery' });
      return;
    }
    const alive = (entry.skuHits.length > 0 ? entry.skuHits : entry.nameHits).filter(
      (hit) => !taken.has(hit.key),
    );
    if (alive.length > 1) skipped.ambiguous += 1;
  });
  return { candidates, skipped };
}

/** Привязка картинок каталога к позициям без записи и отправки: общая для инструмента и пробы. */
export function planCatalogPhotos(
  read: { text: string; images: readonly { placeholder: string; bytes: Uint8Array; rendered: boolean }[] },
  items: readonly Item[],
): {
  perKey: Map<string, Candidate[]>;
  skipped: { ambiguous: number; unusable: number; noText: number };
  images: number;
} {
  const { candidates, skipped } = matchCatalogImages(read.text, read.images, items);
  const perKey = new Map<string, Candidate[]>();
  const seen = new Set<string>();
  for (const candidate of candidates) {
    const content = `${candidate.sku}:${Buffer.from(candidate.bytes).toString('base64')}`;
    if (seen.has(content)) continue;
    seen.add(content);
    perKey.set(candidate.sku, [...(perKey.get(candidate.sku) ?? []), candidate]);
  }
  return { perKey, skipped, images: read.images.length };
}

/** PDF-каталоги из списка файлов чата. */
export function pdfNamesOf(names: readonly string[]): string[] {
  return names.filter((name) => PDF_EXTENSION.test(name));
}

async function readImages(
  deps: SiteExportDeps,
  context: ToolContext,
  input: { file?: string | undefined; fileIndex?: number | undefined },
): Promise<{ name: string; read: Awaited<ReturnType<CatalogImageReader['read']>> } | Output> {
  if (deps.catalogImages === undefined) return refused('Чтение картинок каталога не подключено.');
  const file = await readChatFileBytes(deps, context, {
    name: input.file,
    index: input.fileIndex,
    // Без имени и номера берётся единственный PDF чата: прайс xlsx рядом не мешает.
    ...(input.file === undefined && input.fileIndex === undefined ? { extension: '.pdf' } : {}),
  });
  if (file.status === 'not_configured') return refused('Чтение файлов чата не подключено.');
  if (file.status === 'not_found') {
    return refused(
      file.available.length === 0
        ? 'В чате нет файлов: попроси прислать каталог PDF.'
        : `В чате нет такого файла. Есть: ${file.available.join('; ')}.`,
    );
  }
  if (file.status === 'ambiguous') {
    return refused(`Подходит несколько файлов: ${file.candidates.join('; ')}. Назови file.`);
  }
  if (file.status === 'failed') return refused(`Файл ${file.name} не прочитан: ${file.message}`);
  if (!PDF_EXTENSION.test(file.name)) {
    return refused('Фото берутся из PDF-каталога; другой файл для этого не подходит.');
  }
  return { name: file.name, read: await deps.catalogImages.read(file.name, file.bytes) };
}

/** Итог подбора фото без отправки: файлы архива, найденное и ненайденное. */
export interface CatalogPhotoRun {
  /** Имя PDF-каталога. */
  catalog: string;
  found: Output['found'];
  notFound: Output['notFound'];
  /** Файлы архива; имена уникальны и совпадают с `found`. */
  files: { name: string; bytes: Uint8Array }[];
  skipped: { ambiguous: number; unusable: number; noText: number };
  /** Сколько фото привязано артикулом и названием (допфото галереи считаются отдельно). */
  via: Record<MatchVia, number>;
  /** Замечания чтения каталога (часть страниц не прочитана и т.п.). */
  readWarnings: string[];
}

export interface CollectOptions {
  /** Предел фото за вызов; по умолчанию {@link CATALOG_PHOTOS_MAX}. */
  maxPhotos?: number | undefined;
}

/** Подобрать фото позиций из PDF каталога (и с сайта по ссылке из прайса); ничего не отправляет. */
export async function collectCatalogPhotos(
  deps: SiteExportDeps,
  context: ToolContext,
  input: { file?: string | undefined; fileIndex?: number | undefined; items: readonly Item[] },
  options: CollectOptions = {},
): Promise<CatalogPhotoRun | Output> {
  const maxPhotos = options.maxPhotos ?? CATALOG_PHOTOS_MAX;
  const opened = await readImages(deps, context, input);
  if ('status' in opened) return opened;
  const { perKey, skipped } = planCatalogPhotos(opened.read, input.items);
  const via: Record<MatchVia, number> = { sku: 0, name: 0, gallery: 0 };
  for (const list of perKey.values()) for (const candidate of list) via[candidate.via] += 1;
  const found: Output['found'] = [];
  const files: { name: string; bytes: Uint8Array }[] = [];
  const used: string[] = [];
  const overLimit = new Set<string>();
  let total = 0;
  for (const item of input.items) {
    const key = itemKey(item);
    if (used.includes(key)) continue;
    const list = (perKey.get(key) ?? []).slice(0, SITE_PHOTO_MAX);
    const base = sanitizePhotoBase(item.sku ?? item.name ?? '');
    if (list.length === 0 || base === '') continue;
    if (total >= maxPhotos) {
      overLimit.add(key);
      continue;
    }
    const take = list.slice(0, maxPhotos - total);
    const photos = take.map((photo, index) => ({
      slot: SITE_PHOTO_SLOTS[index] ?? `Допфото ${index}`,
      fileName: `${base}${index === 0 ? '' : `-${index}`}.${photo.ext}`,
    }));
    photos.forEach((photo, index) => {
      files.push({ name: photo.fileName, bytes: take[index]?.bytes ?? new Uint8Array() });
    });
    used.push(key);
    total += take.length;
    found.push({ sku: key, photos });
  }
  const siteReasons = new Map<string, string>();
  const fetcher = deps.sitePhotos?.();
  for (const item of input.items) {
    const key = itemKey(item);
    if (item.pageUrl === undefined || used.includes(key)) continue;
    const base = sanitizePhotoBase(item.sku ?? item.name ?? '');
    if (base === '' || total >= maxPhotos) continue;
    if (fetcher === undefined) {
      siteReasons.set(key, 'загрузка фото с сайта не подключена');
      continue;
    }
    const got = await fetcher.fetch(
      {
        pageUrl: item.pageUrl,
        ...(item.sku === undefined ? {} : { sku: item.sku }),
        ...(item.name === undefined ? {} : { name: item.name }),
        confirmedByLink: true,
      },
      context.signal,
    );
    if (got.status !== 'ok') {
      siteReasons.set(key, `сайт: ${got.reason}`);
      continue;
    }
    const sniffed = sniffImage(got.bytes);
    if (sniffed === null || got.bytes.length > CATALOG_PHOTO_MAX_BYTES) {
      siteReasons.set(key, 'сайт: файл не прошёл проверку как картинка');
      continue;
    }
    files.push({ name: `${base}.${sniffed.ext}`, bytes: got.bytes });
    found.push({
      sku: key,
      photos: [{ slot: SITE_PHOTO_SLOTS[0] ?? 'Основное фото', fileName: `${base}.${sniffed.ext}` }],
    });
    used.push(key);
    total += 1;
  }
  const unique = uniqueEntryNames(files.map((file) => file.name));
  // Уникальные имена в ZIP и в колонках должны совпасть: правим и найденное тем же порядком.
  let cursor = 0;
  for (const entry of found) {
    for (const photo of entry.photos) {
      photo.fileName = unique[cursor] ?? photo.fileName;
      cursor += 1;
    }
  }
  const foundKeys = new Set(used);
  const seenKeys = new Set<string>();
  const notFound: Output['notFound'] = [];
  for (const item of input.items) {
    const key = itemKey(item);
    if (foundKeys.has(key) || seenKeys.has(key)) continue;
    seenKeys.add(key);
    notFound.push({
      sku: key,
      reason: overLimit.has(key)
        ? `фото найдено, но не влезло в предел ${maxPhotos} фото за один раз`
        : (siteReasons.get(key) ??
          'ни артикул, ни название позиции не найдены рядом с подходящей картинкой каталога'),
    });
  }
  const entries = files.map((file, index) => ({ name: unique[index] ?? file.name, bytes: file.bytes }));
  return {
    catalog: opened.name,
    found,
    notFound,
    files: entries,
    skipped,
    via,
    readWarnings: [...(opened.read.warnings ?? [])],
  };
}

/** Отправить ZIP-архив(ы) с фото в чат; ключ повтора включает ход и состав. */
export async function sendCatalogZip(
  deps: SiteExportDeps,
  context: ToolContext,
  run: Pick<CatalogPhotoRun, 'catalog' | 'files' | 'found' | 'notFound' | 'skipped'>,
  keyPart = 'site-photos',
): Promise<string[]> {
  const parts = splitForZip(run.files);
  const zipFiles: string[] = [];
  const turn = turnPredecessor(context.threadId, context.turnNumber);
  try {
    for (const [position, part] of parts.entries()) {
      const zipName = parts.length === 1 ? 'фото.zip' : `фото-${position + 1}.zip`;
      const content = buildZip(part);
      const key = `${keyPart}:${run.catalog}:${turn}:${position}:${content.length}`;
      await deps.chat.sendFile(
        context.threadId,
        { name: zipName, mimeType: ZIP_MIME, content },
        key,
      );
      zipFiles.push(zipName);
    }
  } catch (error) {
    deps.fileLog?.('site_photos_send_failed', { photos: run.files.length });
    throw error;
  }
  deps.fileLog?.('site_photos_sent', {
    photos: run.files.length,
    found: run.found.length,
    notFound: run.notFound.length,
    ambiguous: run.skipped.ambiguous,
    unusable: run.skipped.unusable,
  });
  return zipFiles;
}

/** Фото из PDF-каталога отдельными файлами: ZIP в чат, имена - в колонки шаблона. */
export const extractCatalogPhotos = defineTool<
  z.infer<typeof inputSchema>,
  Output,
  SiteExportDeps
>({
  name: 'extractCatalogPhotos',
  description:
    'Фото позиций из PDF-каталога из чата отдельными файлами. Передай items: артикул (sku) ' +
    'и название (name) каждой позиции из прайса или шаблона. Код берёт встроенные картинки ' +
    'страниц и привязывает фото к позиции: сначала по артикулу рядом с картинкой, а если ' +
    'артикула там нет - по названию позиции на той же странице. Файлы называются ' +
    '<артикул>.jpg, <артикул>-1 ... (без артикула - по названию), ZIP отправляется в этот ' +
    'чат. В ответе found - имена по слотам колонок «Основное фото», «Допфото 1-3»: запиши ' +
    'ровно их через fillTemplateRows; notFound - позиции без фото: так и скажи, фото не ' +
    'придумывай и не подставляй похожее. Скажи «фото отправил» только если delivered=true. ' +
    'Если фото в чате ещё не отправлялись, sendTemplateFile сделает это сам.',
  inputSchema,
  outputSchema,
  replay: 'confirm',
  async execute(input, deps, context) {
    assertEmployeeChatTurn(context);
    const run = await collectCatalogPhotos(deps, context, input);
    if ('status' in run) return run;
    const zipFiles = await sendCatalogZip(deps, context, run);
    await markPhotosTurn(deps, context);
    return {
      status: 'ok',
      message:
        run.files.length === 0
          ? 'Подходящих фото в каталоге не найдено, архив не отправлялся.'
          : `Найдено фото: ${run.files.length} для позиций: ${run.found.length} из ${input.items.length}. ` +
            `Архив отправлен: ${zipFiles.join(', ')}.` +
            (run.skipped.ambiguous > 0
              ? ` Картинок с несколькими позициями рядом пропущено: ${run.skipped.ambiguous}.`
              : '') +
            run.readWarnings.map((warning) => ` ${warning}`).join(''),
      found: run.found,
      notFound: run.notFound,
      photosCount: run.files.length,
      zipFiles,
      delivered: run.files.length > 0,
    };
  },
});
