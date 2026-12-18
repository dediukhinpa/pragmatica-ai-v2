import { z } from 'zod';
import { defineTool, turnPredecessor, assertEmployeeChatTurn } from '@business-ai/core';
import type { ToolContext } from '@business-ai/core';
import { readChatFileBytes } from '../order-calc/chat-file-bytes';
import type { SiteExportDeps } from './deps';
import { sniffImage } from './photo-image';
import { markPhotosTurn } from './photo-rows';
import { buildZip, splitForZip, uniqueEntryNames } from './photo-zip';
import {
  articleBaseOf,
  sanitizePhotoBase,
  SITE_PHOTO_MAX,
  SITE_PHOTO_SLOTS,
  slotFileName,
} from './site-photo-names';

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
  /**
   * Фото вырезкой по координатам подписей каталога (задача .63). Нет метода - только прежняя
   * нарезка. `unavailable` - маршрут недоступен или в каталоге нет подписей «...»: вызывающий
   * откатывается на `read` с предупреждением.
   */
  cropByCaptions?(
    name: string,
    bytes: Uint8Array,
    items: readonly CatalogCropItem[],
    signal?: AbortSignal,
  ): Promise<CatalogCropOutcome>;
}

/** Позиция для привязки к подписи: ключ (`itemKey`) и название ровно из ячейки шаблона. */
export interface CatalogCropItem {
  key: string;
  name: string;
  /** Артикул позиции: есть (и это не штрихкод) - имя файла по нему, иначе по названию. */
  sku?: string;
}

/** Итог вырезки: фото с именами файлов, позиции без фото с причиной, замечания. */
export type CatalogCropOutcome =
  | {
      status: 'ok';
      photos: { key: string; fileName: string; bytes: Uint8Array }[];
      notFound: { key: string; reason: string }[];
      warnings: string[];
    }
  | { status: 'unavailable'; reason: string };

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
  /**
   * Страница товара на сайте, названном сотрудником (карта сайта, без поиска сайта; строгое
   * совпадение артикула или названия). Нет метода - страницы по сайту не ищутся.
   */
  findPage?(
    input: { siteUrl: string; sku?: string | undefined; name?: string | undefined },
    signal?: AbortSignal,
  ): Promise<
    | { status: 'found'; pageUrl: string }
    | { status: 'not_found' | 'unsure' | 'blocked'; reason: string }
  >;
  /**
   * Индексы позиций, чей артикул есть в адресах карты сайта: их страницы находятся без лишних
   * чтений, поэтому они идут первыми. Нет метода - порядок позиций прежний.
   */
  mappedBySku?(
    siteUrl: string,
    items: readonly { sku?: string | undefined }[],
    signal?: AbortSignal,
  ): Promise<number[]>;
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
  /**
   * Сайт, который сотрудник САМ назвал в этой просьбе («с сайта возьми фото» и адрес): страницы
   * товара для позиций без ссылки ищутся по карте сайта строго по артикулу или названию. Без
   * PDF-каталога в чате фото берутся только с этого сайта. Чужие сайты и адреса не из просьбы
   * не передавай.
   */
  siteUrl: z.string().url().max(500).optional(),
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
  /** Позиции, до которых за один раз не дошли: для «продолжай» передай только их. */
  remaining: z.array(z.string()).optional(),
  /** Те же позиции целиком (артикул и название): по «Продолжить» передай их как items. */
  remainingItems: z.array(z.object({ sku: z.string().optional(), name: z.string().optional() })).optional(),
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

/** Чем фото привязано к позиции: артикулом или названием. */
export type MatchVia = 'sku' | 'name';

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
      candidates.push({ sku: key, bytes: image.bytes, ext: entry.sniffed.ext, via: sku === undefined ? 'name' : 'sku' });
      return;
    }
    // Рядом с картинкой одна и та же позиция, уже занятая соседней: это ещё её фото.
    const nearby = entry.skuHits.length > 0 ? entry.skuHits : entry.nameHits;
    const distinct = [...new Set(nearby.map((hit) => hit.key))];
    const [same] = distinct;
    if (distinct.length === 1 && same !== undefined) {
      candidates.push({
        sku: same,
        bytes: image.bytes,
        ext: entry.sniffed.ext,
        via: entry.skuHits.length > 0 ? 'sku' : 'name',
      });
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

async function openCatalogFile(
  deps: SiteExportDeps,
  context: ToolContext,
  input: { file?: string | undefined; fileIndex?: number | undefined },
): Promise<{ name: string; bytes: Uint8Array } | Output> {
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
  return { name: file.name, bytes: file.bytes };
}

/**
 * Имена записей архива: имена вырезок по координатам (`exact`) остаются как есть (название
 * ровно из ячейки), остальные - безопасные; повтор без учёта регистра получает суффикс.
 */
export function distinctNames(files: readonly { name: string; exact?: boolean }[]): string[] {
  const used = new Set<string>();
  const out: string[] = files.map(() => '');
  const take = (name: string): string => {
    const dot = name.lastIndexOf('.');
    const stem = dot > 0 ? name.slice(0, dot) : name;
    const ext = dot > 0 ? name.slice(dot) : '';
    let candidate = name;
    for (let n = 2; used.has(candidate.toLowerCase()); n += 1) candidate = `${stem}_${n}${ext}`;
    used.add(candidate.toLowerCase());
    return candidate;
  };
  files.forEach((file, index) => {
    if (file.exact === true) out[index] = take(file.name);
  });
  files.forEach((file, index) => {
    if (file.exact !== true) out[index] = take(uniqueEntryNames([file.name])[0] ?? file.name);
  });
  return out;
}

/** Вырезка по координатам: позиции без названия не ищутся (подпись находится по названию). */
async function cropPhotos(
  reader: CatalogImageReader,
  file: { name: string; bytes: Uint8Array },
  items: readonly Item[],
  signal: AbortSignal | undefined,
): Promise<CatalogCropOutcome & { ambiguous: number }> {
  if (reader.cropByCaptions === undefined) {
    return { status: 'unavailable', reason: 'не подключена', ambiguous: 0 };
  }
  const named = new Map<string, CatalogCropItem>();
  for (const item of items) {
    const name = (item.name ?? '').trim();
    if (name === '' || named.has(itemKey(item))) continue;
    named.set(itemKey(item), {
      key: itemKey(item),
      name,
      ...(item.sku === undefined ? {} : { sku: item.sku }),
    });
  }
  if (named.size === 0) return { status: 'unavailable', reason: 'у позиций нет названий', ambiguous: 0 };
  const outcome = await reader.cropByCaptions(file.name, file.bytes, [...named.values()], signal);
  if (outcome.status === 'unavailable') return { ...outcome, ambiguous: 0 };
  const nameless = items
    .filter((item) => !named.has(itemKey(item)))
    .map((item) => ({ key: itemKey(item), reason: 'у позиции нет названия для поиска подписи' }));
  const ambiguous = outcome.notFound.filter((entry) => /нескольк|пересека|ближе/.test(entry.reason));
  return {
    ...outcome,
    notFound: [...outcome.notFound, ...nameless],
    ambiguous: ambiguous.length,
  };
}

/** Итог подбора фото без отправки: файлы архива, найденное и ненайденное. */
export interface CatalogPhotoRun {
  /** Имя PDF-каталога. */
  catalog: string;
  found: Output['found'];
  notFound: Output['notFound'];
  /** Файлы архива; имена уникальны и совпадают с `found`. */
  files: { name: string; bytes: Uint8Array; exact?: boolean }[];
  skipped: { ambiguous: number; unusable: number; noText: number };
  /** Сколько фото привязано артикулом и названием. */
  via: Record<MatchVia, number>;
  /** Замечания чтения каталога (часть страниц не прочитана и т.п.). */
  readWarnings: string[];
  /** Позиции, для которых страницы не искались из-за предела за один раз (жалоба 5). */
  notReachedKeys?: string[];
}

export interface CollectOptions {
  /** Предел фото за вызов; по умолчанию {@link CATALOG_PHOTOS_MAX}. */
  maxPhotos?: number | undefined;
}

/** Причина для второй позиции с тем же артикулом, но другим названием. */
/** Сайт назван, а страницы товара у позиций не указаны и найти их по сайту нечем. */
export const NO_PAGE_LINK_REASON =
  'страницы товара на сайте не указаны, нужна ссылка на страницу или раздел каждой позиции';

export const DUPLICATE_SKU_REASON = 'артикул совпадает с другим товаром: файл не перезаписан';

/** Название для сравнения: регистр, ё, пробелы (в том числе неразрывные) и виды кавычек. */
function nameForCompare(name: string | undefined): string {
  return (name ?? '')
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/[«»„“”"]/g, '"')
    .replace(/[\s\u00A0]+/g, ' ')
    .trim();
}

interface SkuNamed {
  sku?: string | undefined;
  name?: string | undefined;
}

/**
 * Одна проверка дубля артикула на оба пути (вырезка и авто-фото). Ключ - основа имени файла по
 * артикулу без регистра (`articleBaseOf`): штрихкод и негодный артикул ключа не дают (файл
 * называется по названию, перезаписи нет). Первое непустое название задаёт товар; позиция с
 * тем же артикулом и другим названием - дубль: она выходит из подбора, в «не найдено» идёт с
 * причиной (одна запись на пару «артикул + название»). Строка без названия ничего не замораживает.
 */
export function splitDuplicateSkus<T extends SkuNamed>(
  items: readonly T[],
): { items: T[]; duplicates: { label: string; reason: string }[] } {
  const firstName = new Map<string, string>();
  const spelling = new Map<string, string>();
  const kept: T[] = [];
  const duplicates = new Map<string, { label: string; reason: string }>();
  for (const item of items) {
    // AB-12 и AB12 - один артикул: регистр, дефисы и пробелы в ключе не считаются.
    const skuKey = articleBaseOf(item.sku)?.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
    const name = nameForCompare(item.name);
    const first = skuKey === undefined ? undefined : firstName.get(skuKey);
    if (skuKey !== undefined && name !== '' && (first === undefined || first === '')) {
      firstName.set(skuKey, name);
    } else if (skuKey !== undefined && first === undefined) {
      firstName.set(skuKey, '');
    }
    const known = skuKey === undefined ? undefined : firstName.get(skuKey);
    if (skuKey !== undefined && name !== '' && known !== undefined && known !== name) {
      const label = `${item.sku ?? ''} (${(item.name ?? '').trim()})`;
      duplicates.set(`${skuKey}|${name}`, { label, reason: DUPLICATE_SKU_REASON });
    } else {
      // Тот же артикул в другом регистре - та же позиция: пишется как в первой строке.
      const canonical = skuKey === undefined ? undefined : spelling.get(skuKey) ?? item.sku;
      if (skuKey !== undefined && canonical !== undefined) spelling.set(skuKey, canonical);
      const same = canonical === undefined || canonical === item.sku;
      kept.push(same ? item : { ...item, sku: canonical });
    }
  }
  return { items: kept, duplicates: [...duplicates.values()] };
}

/**
 * Позиция без «артикула», который артикулом не является (штрихкод): ключ - название, иначе
 * варианты с одним штрихкодом слились бы в одну позицию. Без названия остаётся как есть.
 */
export function withoutBarcodeSku<T extends SkuNamed>(item: T): T {
  if (item.sku === undefined || articleBaseOf(item.sku) !== undefined) return item;
  if ((item.name ?? '').trim() === '') return item;
  const { sku: _barcode, ...rest } = item;
  return rest as T;
}

/** Подобрать фото позиций из PDF каталога (и с сайта по ссылке из прайса); ничего не отправляет. */
export async function collectCatalogPhotos(
  deps: SiteExportDeps,
  context: ToolContext,
  input: {
    file?: string | undefined;
    fileIndex?: number | undefined;
    items: readonly Item[];
    siteUrl?: string | undefined;
  },
  options: CollectOptions = {},
): Promise<CatalogPhotoRun | Output> {
  const maxPhotos = options.maxPhotos ?? CATALOG_PHOTOS_MAX;
  const maybeOpened = await openCatalogFile(deps, context, input);
  // Сайт назван, PDF-каталога в чате нет (и файл не называли): фото берутся только с сайта.
  const siteOnly =
    'status' in maybeOpened &&
    input.siteUrl !== undefined &&
    input.file === undefined &&
    input.fileIndex === undefined &&
    deps.sitePhotos !== undefined;
  if ('status' in maybeOpened && !siteOnly) return maybeOpened;
  const opened = 'status' in maybeOpened ? { name: 'сайт', bytes: new Uint8Array() } : maybeOpened;
  const split = splitDuplicateSkus(input.items.map(withoutBarcodeSku));
  const itemsOf = split.items;
  const reader = deps.catalogImages;
  if (reader === undefined && !siteOnly) {
    return refused('Чтение картинок каталога не подключено.');
  }
  // Сначала вырезка по координатам подписей: одна позиция - одно фото ровно по названию.
  const cropped =
    siteOnly || reader === undefined
      ? { status: 'ok' as const, photos: [], notFound: [], warnings: [], ambiguous: 0 }
      : await cropPhotos(reader, opened, itemsOf, context.signal);
  const readWarnings: string[] = split.duplicates.map(
    (entry) => `${entry.label}: ${entry.reason}.`,
  );
  let perKey = new Map<string, Candidate[]>();
  let skipped = { ambiguous: 0, unusable: 0, noText: 0 };
  if (cropped.status === 'unavailable' && reader !== undefined) {
    // Откат на прежнюю нарезку по тексту страниц: сотруднику честно сказано, что точность ниже.
    const read = await reader.read(opened.name, opened.bytes);
    ({ perKey, skipped } = planCatalogPhotos(read, itemsOf));
    readWarnings.push(
      'Вырезка фото по координатам подписей недоступна (' +
        `${cropped.reason}): фото подобраны по тексту страниц, возможны неточности.`,
      ...(read.warnings ?? []),
    );
  } else if (cropped.status === 'ok') {
    readWarnings.push(...cropped.warnings);
  }
  const exact = new Map(cropped.status === 'ok' ? cropped.photos.map((p) => [p.key, p]) : []);
  const via: Record<MatchVia, number> = { sku: 0, name: 0 };
  for (const list of perKey.values()) for (const candidate of list) via[candidate.via] += 1;
  via.name += exact.size;
  const found: Output['found'] = [];
  const files: { name: string; bytes: Uint8Array; exact?: boolean }[] = [];
  const used: string[] = [];
  const overLimit = new Set<string>();
  let total = 0;
  for (const item of itemsOf) {
    const key = itemKey(item);
    if (used.includes(key)) continue;
    const photo = exact.get(key);
    if (photo !== undefined) {
      if (total >= maxPhotos) {
        overLimit.add(key);
        continue;
      }
      files.push({ name: photo.fileName, bytes: photo.bytes, exact: true });
      found.push({
        sku: key,
        photos: [{ slot: SITE_PHOTO_SLOTS[0] ?? 'Основное фото', fileName: photo.fileName }],
      });
      used.push(key);
      total += 1;
      continue;
    }
    // Вырезка сработала, а позиция не найдена: прежняя нарезка её не подбирает (без догадок).
    const list = (perKey.get(key) ?? []).slice(0, SITE_PHOTO_MAX);
    const base = articleBaseOf(item.sku) ?? sanitizePhotoBase(item.name ?? '');
    if (list.length === 0 || base === '') continue;
    if (total >= maxPhotos) {
      overLimit.add(key);
      continue;
    }
    const take = list.slice(0, maxPhotos - total);
    const photos = take.map((photo, index) => ({
      slot: SITE_PHOTO_SLOTS[index] ?? `Допфото ${index}`,
      fileName: slotFileName(base, index, photo.ext),
    }));
    photos.forEach((photo, index) => {
      files.push({ name: photo.fileName, bytes: take[index]?.bytes ?? new Uint8Array() });
    });
    used.push(key);
    total += take.length;
    found.push({ sku: key, photos });
  }
  const siteReasons = new Map<string, string>();
  const cropReasons = new Map(
    cropped.status === 'ok' ? cropped.notFound.map((entry) => [entry.key, entry.reason]) : [],
  );
  if (cropped.status === 'ok') skipped = { ...skipped, ambiguous: cropped.ambiguous };
  const fetcher = deps.sitePhotos?.();
  const notReachedKeys: string[] = [];
  // Сначала позиции с артикулом в адресах карты сайта (страница находится одним чтением),
  // затем остальные: за вызов с пределом страниц успевает больше позиций. Порядок внутри групп
  // прежний, набор позиций тот же.
  let siteOrder = itemsOf;
  if (fetcher?.mappedBySku !== undefined && input.siteUrl !== undefined) {
    const mapped = new Set(await fetcher.mappedBySku(input.siteUrl, itemsOf, context.signal));
    siteOrder = [
      ...itemsOf.filter((_, index) => mapped.has(index)),
      ...itemsOf.filter((_, index) => !mapped.has(index)),
    ];
  }
  for (const item of siteOrder) {
    const key = itemKey(item);
    if (used.includes(key)) continue;
    if (item.pageUrl === undefined && input.siteUrl === undefined) continue;
    const base = articleBaseOf(item.sku) ?? sanitizePhotoBase(item.name ?? '');
    if (base === '' || total >= maxPhotos) continue;
    if (fetcher === undefined) {
      siteReasons.set(key, 'загрузка фото с сайта не подключена');
      continue;
    }
    let pageUrl = item.pageUrl;
    if (pageUrl === undefined && input.siteUrl !== undefined) {
      if (fetcher.findPage === undefined) {
        siteReasons.set(key, NO_PAGE_LINK_REASON);
        continue;
      }
      // Страница ищется только на сайте из просьбы сотрудника, по карте сайта и строго.
      const located = await fetcher.findPage(
        {
          siteUrl: input.siteUrl,
          ...(item.sku === undefined ? {} : { sku: item.sku }),
          ...(item.name === undefined ? {} : { name: item.name }),
        },
        context.signal,
      );
      if (located.status !== 'found') {
        if (located.status === 'blocked') notReachedKeys.push(key);
        siteReasons.set(key, `сайт: ${located.reason}`);
        continue;
      }
      pageUrl = located.pageUrl;
    }
    if (pageUrl === undefined) continue;
    const got = await fetcher.fetch(
      {
        pageUrl,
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
  if (notReachedKeys.length > 0) {
    readWarnings.push(
      `Осталось позиций: ${notReachedKeys.length} (предел страниц и времени за один раз, ` +
        'пауза между запросами к сайту прежняя). Предложи сотруднику написать «продолжай» ' +
        'и повтори вызов с тем же siteUrl и только оставшимися позициями (remaining).',
    );
  }
  const unique = distinctNames(files);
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
  for (const item of itemsOf) {
    const key = itemKey(item);
    if (foundKeys.has(key) || seenKeys.has(key)) continue;
    seenKeys.add(key);
    notFound.push({
      sku: key,
      reason: overLimit.has(key)
        ? `фото найдено, но не влезло в предел ${maxPhotos} фото за один раз`
        : (siteReasons.get(key) ??
          cropReasons.get(key) ??
          'ни артикул, ни название позиции не найдены рядом с подходящей картинкой каталога'),
    });
  }
  const seenNames = new Set<string>();
  for (const file of files) {
    const lower = file.name.toLowerCase();
    if (seenNames.has(lower)) {
      readWarnings.push(
        `${file.name}: имя файла у двух позиций одно, второй добавлен суффикс (_2).`,
      );
    }
    seenNames.add(lower);
  }
  notFound.push(...split.duplicates.map((entry) => ({ sku: entry.label, reason: entry.reason })));
  const entries = files.map((file, index) => ({
    name: unique[index] ?? file.name,
    bytes: file.bytes,
    exact: file.exact === true,
  }));
  return {
    catalog: opened.name,
    found,
    notFound,
    files: entries,
    skipped,
    via,
    readWarnings,
    notReachedKeys,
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
    'Фото позиций из PDF-каталога из чата отдельными файлами. Передай items: название (name) ' +
    'каждой позиции ровно как в ячейке шаблона (и артикул sku, если есть). Код сопоставляет ' +
    'название с подписью «...» в каталоге и вырезает фото над подписью по координатам; ' +
    'неоднозначное (несколько вариантов, другой вес или тип) не отдаётся. Файл называется ' +
    'ровно как название в ячейке, ZIP с найденными позициями отправляется в этот ' +
    'чат. В ответе found - имена по слотам колонок «Основное фото»: запиши ' +
    'ровно их через fillTemplateRows; notFound - позиции без фото: так и скажи, фото не ' +
    'придумывай и не подставляй похожее. Скажи «фото отправил» только если delivered=true. ' +
    'Если фото в чате ещё не отправлялись, sendTemplateFile сделает это сам. Сотрудник просит ' +
    'фото «с сайта» и называет адрес сайта: передай его в siteUrl (только названный им самим); ' +
    'PDF-каталог тогда не обязателен, страницы товара код ищет по карте сайта строго по ' +
    'артикулу или названию, сомнительное не берёт и называет в notFound. Если в ответе есть ' +
    'remaining (позиции, до которых за один раз не дошли), назови сотруднику их число и ' +
    'предложи написать «Продолжить»; по «Продолжить» («продолжай») вызови инструмент снова с тем же siteUrl ' +
    'и ТОЛЬКО позициями из remainingItems (items = remainingItems как есть, найденные раньше не ' +
    'повторяй); пределы не обходи.',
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
          ? 'Подходящих фото в каталоге не найдено, архив не отправлялся.' +
            run.readWarnings.map((warning) => ` ${warning}`).join('')
          : `Найдено фото: ${run.files.length} для позиций: ${run.found.length} из ${input.items.length}. ` +
            `Архив отправлен: ${zipFiles.join(', ')}.` +
            (run.skipped.ambiguous > 0
              ? ` Позиций с неоднозначной подписью пропущено: ${run.skipped.ambiguous}.`
              : '') +
            (run.notFound.length > 0
              ? ` Без фото: ${run.notFound.map((entry) => entry.sku).join('; ')}.`
              : '') +
            run.readWarnings.map((warning) => ` ${warning}`).join(''),
      found: run.found,
      notFound: run.notFound,
      photosCount: run.files.length,
      zipFiles,
      delivered: run.files.length > 0,
      ...(run.notReachedKeys === undefined || run.notReachedKeys.length === 0
        ? {}
        : {
            remaining: run.notReachedKeys,
            // Остаток целиком: по ключу (артикулу) страницу без названия не найти.
            remainingItems: input.items
              .filter((item) => run.notReachedKeys?.includes(itemKey(item)))
              .map((item) => ({
                ...(item.sku === undefined ? {} : { sku: item.sku }),
                ...(item.name === undefined ? {} : { name: item.name }),
              })),
          }),
    };
  },
});
