import { z } from 'zod';
import { defineTool, turnPredecessor, assertEmployeeChatTurn } from '@business-ai/core';
import type { ToolContext } from '@business-ai/core';
import { readChatFileBytes } from '../order-calc/chat-file-bytes';
import type { SiteExportDeps } from './deps';
import { sniffImage } from './photo-image';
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

const itemSchema = z.object({
  sku: z.string().min(1).max(80),
  /** Название нужно только для отчёта: по нему фото не подбирается. */
  name: z.string().max(200).optional(),
  /**
   * Ссылка на карточку товара ИЗ прайса, каталога или шаблона (не найденная тобой поиском):
   * по ней берётся главное фото сайта, если в каталоге фото нет. Нет ссылки - с сайта не берём.
   */
  pageUrl: z.string().url().max(500).optional(),
});

const inputSchema = z.object({
  /** Имя PDF-каталога из чата или номер из списка файлов. */
  file: z.string().optional(),
  fileIndex: z.number().int().min(1).optional(),
  /** Позиции с артикулами: фото ищутся рядом с артикулом в тексте страницы каталога. */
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

/** Артикулы позиций, литерально встреченные в окне (граница слова, без учёта регистра). */
export function skusInWindow(window: string, items: readonly Item[]): string[] {
  const flat = window.toLowerCase();
  const hits: string[] = [];
  for (const item of items) {
    const key = skuKey(item.sku);
    if (key.length < SKU_MIN_CHARS) continue;
    const pattern = key
      .split('')
      .map((char) => char.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
      .join('[\\s\\-_/.]?');
    if (new RegExp(`(?<![\\p{L}\\p{N}])${pattern}(?![\\p{L}\\p{N}])`, 'u').test(flat)) {
      hits.push(item.sku);
    }
  }
  return hits;
}

interface Candidate {
  sku: string;
  bytes: Uint8Array;
  ext: string;
}

/** Сопоставить картинки каталога позициям; неоднозначное (две позиции в окне) отбрасывается. */
export function matchCatalogImages(
  text: string,
  images: readonly { placeholder: string; bytes: Uint8Array; rendered: boolean }[],
  items: readonly Item[],
): { candidates: Candidate[]; skipped: { ambiguous: number; unusable: number; noText: number } } {
  const places = images
    .map((image) => ({ image, at: image.placeholder === '' ? -1 : text.indexOf(image.placeholder) }))
    .filter((entry) => entry.at >= 0)
    .sort((a, b) => a.at - b.at);
  const candidates: Candidate[] = [];
  const skipped = { ambiguous: 0, unusable: 0, noText: images.length - places.length };
  let last: string | undefined;
  places.forEach((entry, position) => {
    const { image } = entry;
    const sniffed = sniffImage(image.bytes);
    const side = Math.min(sniffed?.width ?? 0, sniffed?.height ?? 0);
    if (
      image.rendered ||
      sniffed === null ||
      image.bytes.length > CATALOG_PHOTO_MAX_BYTES ||
      side < CATALOG_PHOTO_MIN_SIDE
    ) {
      skipped.unusable += 1;
      return;
    }
    const prev = position === 0 ? 0 : (places[position - 1]?.at ?? 0) + (places[position - 1]?.image.placeholder.length ?? 0);
    const next = places[position + 1]?.at ?? text.length;
    // Сначала абзац с картинкой (подпись в нём), и только если артикула там нет - соседний текст.
    const length = image.placeholder.length;
    const before = text.lastIndexOf('\n\n', entry.at);
    const after = text.indexOf('\n\n', entry.at + length);
    const paragraph = text.slice(
      Math.max(prev, before < 0 ? 0 : before),
      Math.min(next, after < 0 ? text.length : after),
    );
    const own = skusInWindow(paragraph.replace(image.placeholder, ' '), items);
    const hits = own.length > 0 ? own : skusInWindow(windowOf(text, entry.at, length, prev, next), items);
    // Галерея: картинка без текста между ней и предыдущей картинкой - допфото той же позиции.
    const gap = text.slice(prev, entry.at).trim();
    if (hits.length === 0 && gap === '' && last !== undefined) {
      candidates.push({ sku: last, bytes: image.bytes, ext: sniffed.ext });
      return;
    }
    if (hits.length !== 1 || hits[0] === undefined) {
      if (hits.length > 1) skipped.ambiguous += 1;
      return;
    }
    last = hits[0];
    candidates.push({ sku: hits[0], bytes: image.bytes, ext: sniffed.ext });
  });
  return { candidates, skipped };
}

async function readImages(
  deps: SiteExportDeps,
  context: ToolContext,
  input: z.infer<typeof inputSchema>,
): Promise<{ name: string; read: Awaited<ReturnType<CatalogImageReader['read']>> } | Output> {
  if (deps.catalogImages === undefined) return refused('Чтение картинок каталога не подключено.');
  const file = await readChatFileBytes(deps, context, { name: input.file, index: input.fileIndex });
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

/** Фото из PDF-каталога отдельными файлами: ZIP в чат, имена - в колонки шаблона. */
export const extractCatalogPhotos = defineTool<
  z.infer<typeof inputSchema>,
  Output,
  SiteExportDeps
>({
  name: 'extractCatalogPhotos',
  description:
    'Фото позиций из PDF-каталога из чата отдельными файлами. Передай items с артикулами ' +
    '(sku из прайса или шаблона). Код берёт встроенные картинки страниц, привязывает фото к ' +
    'позиции, только если артикул литерально стоит рядом с картинкой, называет файлы ' +
    '<артикул>.jpg, <артикул>-1 ... и отправляет ZIP в этот чат. В ответе found - имена по ' +
    'слотам колонок «Основное фото», «Допфото 1-3»: запиши ровно их через fillTemplateRows; ' +
    'notFound - позиции без фото: так и скажи, фото не придумывай и не подставляй похожее. ' +
    'Скажи «фото отправил» только если delivered=true.',
  inputSchema,
  outputSchema,
  replay: 'confirm',
  async execute(input, deps, context) {
    assertEmployeeChatTurn(context);
    const opened = await readImages(deps, context, input);
    if ('status' in opened) return opened;
    const { candidates, skipped } = matchCatalogImages(
      opened.read.text,
      opened.read.images,
      input.items,
    );
    const perSku = new Map<string, Candidate[]>();
    const seen = new Set<string>();
    for (const candidate of candidates) {
      const content = `${candidate.sku}:${Buffer.from(candidate.bytes).toString('base64')}`;
      if (seen.has(content)) continue;
      seen.add(content);
      perSku.set(candidate.sku, [...(perSku.get(candidate.sku) ?? []), candidate]);
    }
    const found: Output['found'] = [];
    const files: { name: string; bytes: Uint8Array }[] = [];
    const used: string[] = [];
    let total = 0;
    for (const item of input.items) {
      const list = (perSku.get(item.sku) ?? []).slice(0, SITE_PHOTO_MAX);
      const base = sanitizePhotoBase(item.sku);
      if (list.length === 0 || base === '' || total >= CATALOG_PHOTOS_MAX) continue;
      const take = list.slice(0, CATALOG_PHOTOS_MAX - total);
      const photos = take.map((photo, index) => ({
        slot: SITE_PHOTO_SLOTS[index] ?? `Допфото ${index}`,
        fileName: `${base}${index === 0 ? '' : `-${index}`}.${photo.ext}`,
      }));
      photos.forEach((photo, index) => {
        files.push({ name: photo.fileName, bytes: take[index]?.bytes ?? new Uint8Array() });
      });
      used.push(item.sku);
      total += take.length;
      found.push({ sku: item.sku, photos });
    }
    const siteReasons = new Map<string, string>();
    const fetcher = deps.sitePhotos?.();
    for (const item of input.items) {
      if (item.pageUrl === undefined || used.includes(item.sku)) continue;
      const base = sanitizePhotoBase(item.sku);
      if (base === '' || total >= CATALOG_PHOTOS_MAX) continue;
      if (fetcher === undefined) {
        siteReasons.set(item.sku, 'загрузка фото с сайта не подключена');
        continue;
      }
      const got = await fetcher.fetch(
        {
          pageUrl: item.pageUrl,
          sku: item.sku,
          ...(item.name === undefined ? {} : { name: item.name }),
          confirmedByLink: true,
        },
        context.signal,
      );
      if (got.status !== 'ok') {
        siteReasons.set(item.sku, `сайт: ${got.reason}`);
        continue;
      }
      const sniffed = sniffImage(got.bytes);
      if (sniffed === null || got.bytes.length > CATALOG_PHOTO_MAX_BYTES) {
        siteReasons.set(item.sku, 'сайт: файл не прошёл проверку как картинка');
        continue;
      }
      files.push({ name: `${base}.${sniffed.ext}`, bytes: got.bytes });
      found.push({
        sku: item.sku,
        photos: [{ slot: SITE_PHOTO_SLOTS[0] ?? 'Основное фото', fileName: `${base}.${sniffed.ext}` }],
      });
      used.push(item.sku);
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
    const foundSkus = new Set(used);
    const notFound = input.items
      .filter((item) => !foundSkus.has(item.sku))
      .map((item) => ({
        sku: item.sku,
        reason:
          siteReasons.get(item.sku) ?? 'артикул не найден рядом с подходящей картинкой каталога',
      }));
    const entries = files.map((file, index) => ({ name: unique[index] ?? file.name, bytes: file.bytes }));
    const parts = splitForZip(entries);
    const zipFiles: string[] = [];
    const turn = turnPredecessor(context.threadId, context.turnNumber);
    try {
      for (const [position, part] of parts.entries()) {
        const zipName = parts.length === 1 ? 'фото.zip' : `фото-${position + 1}.zip`;
        const content = buildZip(part);
        const key = `site-photos:${opened.name}:${turn}:${position}:${content.length}`;
        await deps.chat.sendFile(
          context.threadId,
          { name: zipName, mimeType: ZIP_MIME, content },
          key,
        );
        zipFiles.push(zipName);
      }
    } catch (error) {
      deps.fileLog?.('site_photos_send_failed', { photos: entries.length });
      throw error;
    }
    deps.fileLog?.('site_photos_sent', {
      photos: entries.length,
      found: found.length,
      notFound: notFound.length,
      ambiguous: skipped.ambiguous,
      unusable: skipped.unusable,
    });
    return {
      status: 'ok',
      message:
        entries.length === 0
          ? 'Подходящих фото в каталоге не найдено, архив не отправлялся.'
          : `Найдено фото: ${entries.length} для позиций: ${found.length} из ${input.items.length}. ` +
            `Архив отправлен: ${zipFiles.join(', ')}.` +
            (skipped.ambiguous > 0
              ? ` Картинок с несколькими артикулами рядом пропущено: ${skipped.ambiguous}.`
              : ''),
      found,
      notFound,
      photosCount: entries.length,
      zipFiles,
      delivered: entries.length > 0,
    };
  },
});
