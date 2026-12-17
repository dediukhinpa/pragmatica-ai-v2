import { CancelledError } from '@business-ai/core';
import type {
  CatalogCropItem,
  CatalogImageReader,
  CatalogCropOutcome,
} from '../agents/site-export/extract-catalog-photos';
import {
  captionsOf,
  cropRegionOf,
  crossingRegions,
  matchCells,
  planRegion,
  type Box,
  type Caption,
} from './catalog-caption-match';
import { articleBaseOf, slotFileName } from '../agents/site-export/site-photo-names';
import { openPdfPages, type PdfPageSource } from './pdf-page-subset';
import {
  CROPS_TOO_LARGE,
  PHOTO_EXTENSION,
  PDF_CROP_MAX_REGIONS,
  PDF_LAYOUT_MAX_PAGES,
  type CropOutcome,
  type CropRegion,
  type PdfFile,
  type PdfLayoutPage,
  type PdfLayoutPort,
} from './pdf-layout-client';

/**
 * Фото каталога вырезкой по координатам (задача .63): раскладка страниц, привязка названий
 * ячеек к подписям, области, вырезка. Любая неуверенность - позиция «не найдена»; недоступность
 * сервиса или каталог без подписей - `unavailable`, и вызывающий откатывается на прежнюю
 * нарезку с предупреждением.
 */

/** Страниц в порции, когда файл не помещается в один ответ раскладки (предел сервиса - 200). */
export const LAYOUT_PORTION_PAGES = 100;
/** Предел вызовов раскладки на один каталог (с делением порций). */
export const LAYOUT_MAX_CALLS = 60;
/** Предел вызовов вырезки на один каталог (с делением порций областей). */
export const CROP_MAX_CALLS = 60;
/** Предел одного фото, байт: ТЗ шаблона сайта - не больше 2 МБ; больше - не отдаётся. */
export const CROP_PHOTO_MAX_BYTES = 2 * 1024 * 1024;
/** Меньшая сторона фото, пикселей: меньше - обрезок, а не фото товара. */
export const CROP_PHOTO_MIN_SIDE_PX = 40;
/** Предел длины имени файла без расширения: как у архива (`ZIP_NAME_MAX_CHARS`). */
export const PHOTO_FILE_NAME_MAX_CHARS = 120;
// eslint-disable-next-line no-control-regex
const FORBIDDEN_IN_NAME = /[\u0000-\u001F\u007F-\u009F<>:"|?*\\/]/g;
const FORBIDDEN_TAIL = /[. ]+$/;
const REPLACEMENT = '_';

const FIRST_QUOTE = /[«"]\s*([^»"]+?)\s*[»"]/u;

/**
 * Название для имени файла: из ячейки как есть; длиннее предела (в ячейку попал состав) -
 * тип товара и текст в кавычках («Подарочный набор «Радость в коробке»»).
 */
export function displayNameOf(cell: string): string {
  if (cell.length <= PHOTO_FILE_NAME_MAX_CHARS) return cell;
  const name = cell.replace(/\s+/g, ' ').trim();
  const quote = FIRST_QUOTE.exec(name);
  if (quote === null) return name;
  const type = name.slice(0, quote.index).trim();
  return `${type === '' ? '' : `${type} `}«${quote[1] ?? ''}»`;
}

/** Имя файла: название из ячейки, заменены только знаки, запрещённые в именах файлов. */
export function photoFileNameOf(cell: string): string | undefined {
  const name = displayNameOf(cell)
    .replace(FORBIDDEN_IN_NAME, REPLACEMENT)
    .replace(FORBIDDEN_TAIL, (tail) => REPLACEMENT.repeat(tail.length));
  if (name.trim() === '' || name.length > PHOTO_FILE_NAME_MAX_CHARS) return undefined;
  return `${name}${PHOTO_EXTENSION}`;
}

/** Часть файла, отданная сервису одним запросом: страницы исходного файла по порядку. */
interface Source {
  file: PdfFile;
  /** Номер страницы исходного файла для страницы части (индекс + 1). */
  pages: number[];
}

class Unavailable extends Error {}

/** Раскладка файла: части, страницы с номером части и страницы, которые не прочитаны. */
interface Layout {
  sources: Source[];
  pages: { page: PdfLayoutPage; source: number }[];
  lost: number[];
}

/** Раскладка всего файла: целиком или порциями страниц. */
async function readLayout(
  port: PdfLayoutPort,
  file: PdfFile,
  pageSource: PdfPageSource,
  signal: AbortSignal | undefined,
): Promise<Layout> {
  const whole = await port.layout(file, signal);
  if (!whole.ok) throw new Unavailable(whole.reason);
  if (!whole.truncated && whole.pageCount <= PDF_LAYOUT_MAX_PAGES) {
    const pages = whole.pages.map((page) => ({ page, source: 0 }));
    return { sources: [{ file, pages: whole.pages.map((page) => page.number) }], pages, lost: [] };
  }
  const pdf = pageSource(file.bytes);
  if (!pdf.ok) throw new Unavailable(`файл не режется на порции: ${pdf.reason}`);
  const sources: Source[] = [];
  const pages: { page: PdfLayoutPage; source: number }[] = [];
  const lost: number[] = [];
  let calls = 0;
  const read = async (numbers: number[]): Promise<void> => {
    calls += 1;
    if (calls > LAYOUT_MAX_CALLS) throw new Unavailable('слишком много вызовов раскладки');
    const part: PdfFile = { name: file.name, bytes: pdf.subset(numbers) };
    const got = await port.layout(part, signal);
    if (!got.ok) throw new Unavailable(got.reason);
    if (got.pageCount > numbers.length) {
      throw new Unavailable('в порции больше страниц, чем заказано');
    }
    if (got.truncated && numbers.length > 1) {
      const middle = Math.ceil(numbers.length / 2);
      await read(numbers.slice(0, middle));
      await read(numbers.slice(middle));
      return;
    }
    const index = sources.push({ file: part, pages: numbers }) - 1;
    for (const page of got.pages) {
      const original = numbers[page.number - 1];
      if (original === undefined) throw new Unavailable('номер страницы вне порции');
      // Страница, где строки или картинки не поместились в ответ, не читается: подписи неполны.
      if (got.truncated) lost.push(original);
      else pages.push({ page: { ...page, number: original }, source: index });
    }
  };
  for (let first = 1; first <= pdf.pageCount; first += LAYOUT_PORTION_PAGES) {
    const last = Math.min(first + LAYOUT_PORTION_PAGES - 1, pdf.pageCount);
    await read(Array.from({ length: last - first + 1 }, (_, i) => first + i));
  }
  return { sources, pages, lost };
}

/** Вырезка областей одного файла порциями: слишком большой ответ делится пополам. */
async function cropAll(
  port: PdfLayoutPort,
  source: Source,
  regions: readonly CropRegion[],
  signal: AbortSignal | undefined,
  budget: { calls: number },
): Promise<CropOutcome[]> {
  const out: CropOutcome[] = [];
  const run = async (part: readonly CropRegion[]): Promise<void> => {
    budget.calls += 1;
    if (budget.calls > CROP_MAX_CALLS) throw new Unavailable('слишком много вызовов вырезки');
    const got = await port.crop(source.file, part, signal);
    if (got.ok) {
      out.push(...got.crops);
      return;
    }
    if (got.reason !== CROPS_TOO_LARGE) throw new Unavailable(got.reason);
    if (part.length === 1) {
      out.push({ id: part[0]?.id ?? '', status: 'failed', reason: CROPS_TOO_LARGE });
      return;
    }
    const middle = Math.ceil(part.length / 2);
    await run(part.slice(0, middle));
    await run(part.slice(middle));
  };
  for (let from = 0; from < regions.length; from += PDF_CROP_MAX_REGIONS) {
    await run(regions.slice(from, from + PDF_CROP_MAX_REGIONS));
  }
  return out;
}

/**
 * Подобрать фото позиций вырезкой по подписям каталога. `ok`: найденные фото и позиции без
 * фото с причиной; `unavailable`: сервис недоступен или в каталоге нет подписей «...».
 */
export async function cropCatalogPhotos(
  port: PdfLayoutPort,
  file: PdfFile,
  items: readonly CatalogCropItem[],
  signal?: AbortSignal,
  pageSource: PdfPageSource = openPdfPages,
): Promise<CatalogCropOutcome> {
  try {
    const layout = await readLayout(port, file, pageSource, signal);
    const captionsByPage = new Map<number, Caption[]>();
    for (const { page } of layout.pages) captionsByPage.set(page.number, captionsOf(page));
    const all = [...captionsByPage.values()].flat();
    if (all.length === 0) throw new Unavailable('в каталоге нет подписей в «...»');
    const warnings: string[] = [];
    if (layout.lost.length > 0) {
      warnings.push(
        'Страницы каталога не прочитаны полностью (слишком много текста): ' +
          `${layout.lost.join(', ')}.`,
      );
    }
    const matches = matchCells(items, all);
    const notFound = new Map<string, string>();
    const planned: { item: CatalogCropItem; page: number; box: Box; source: number }[] = [];
    const sourceOf = new Map(layout.pages.map(({ page, source }) => [page.number, source]));
    const pageOf = new Map(layout.pages.map(({ page }) => [page.number, page]));
    for (const item of items) {
      const match = matches.get(item.key);
      if (match === undefined || match.status === 'not_found') {
        notFound.set(item.key, match?.reason ?? 'подпись не найдена');
        continue;
      }
      const page = pageOf.get(match.caption.page);
      if (page === undefined) {
        notFound.set(item.key, 'страница подписи не прочитана');
        continue;
      }
      const plan = planRegion(match.caption, captionsByPage.get(page.number) ?? [], page);
      if (!plan.ok) {
        notFound.set(item.key, plan.reason);
        continue;
      }
      planned.push({
        item,
        page: match.caption.page,
        box: plan.region,
        source: sourceOf.get(match.caption.page) ?? 0,
      });
    }
    // Области одной страницы не должны пересекаться: иначе непонятно, чьё это фото.
    const byPage = new Map<number, number[]>();
    planned.forEach((entry, index) => {
      byPage.set(entry.page, [...(byPage.get(entry.page) ?? []), index]);
    });
    const dropped = new Set<number>();
    for (const indexes of byPage.values()) {
      const crossing = crossingRegions(indexes.map((index) => planned[index]?.box as Box));
      crossing.forEach((at) => dropped.add(indexes[at] ?? -1));
    }
    const kept = planned.filter((_, index) => !dropped.has(index));
    for (const index of dropped) {
      const entry = planned[index];
      if (entry !== undefined) notFound.set(entry.item.key, 'области подписей пересекаются');
    }
    const crops = new Map<string, CropOutcome>();
    const budget = { calls: 0 };
    for (let source = 0; source < layout.sources.length; source += 1) {
      const part = layout.sources[source];
      const mine = kept.filter((entry) => entry.source === source);
      if (part === undefined || mine.length === 0) continue;
      const regions = mine.map((entry) =>
        cropRegionOf(entry.item.key, part.pages.indexOf(entry.page) + 1, entry.box),
      );
      for (const crop of await cropAll(port, part, regions, signal, budget)) {
        crops.set(crop.id, crop);
      }
    }
    const notes = items.flatMap((item) => {
      const match = matches.get(item.key);
      return match?.status === 'matched' && match.note !== undefined
        ? [{ key: item.key, text: `${displayNameOf(item.name)}: ${match.note}` }]
        : [];
    });
    return finish(items, kept, crops, notFound, warnings, notes);
  } catch (error) {
    if (error instanceof CancelledError) throw error;
    if (signal?.aborted === true) throw new CancelledError('Подбор фото отменён.');
    if (error instanceof Unavailable) return { status: 'unavailable', reason: error.message };
    return { status: 'unavailable', reason: 'сбой вырезки по координатам' };
  }
}

/** Фото в ответ: проверка вырезок, имена файлов, позиции без фото с причинами. */
function finish(
  items: readonly CatalogCropItem[],
  kept: readonly { item: CatalogCropItem }[],
  crops: ReadonlyMap<string, CropOutcome>,
  notFound: Map<string, string>,
  warnings: string[],
  notes: readonly { key: string; text: string }[],
): CatalogCropOutcome {
  const photos: { key: string; fileName: string; bytes: Uint8Array }[] = [];
  const names = new Map<string, string>();
  for (const { item } of kept) {
    const crop = crops.get(item.key);
    // Артикул (не штрихкод) даёт имя файла по ТЗ шаблона: `<артикул>.jpg`; иначе - название.
    const article = articleBaseOf(item.sku);
    const fileName =
      article === undefined
        ? photoFileNameOf(item.name)
        : slotFileName(article, 0, PHOTO_EXTENSION.slice(1));
    const taken = fileName === undefined ? undefined : names.get(fileName.toLowerCase());
    if (crop === undefined || crop.status === 'failed') {
      notFound.set(item.key, 'фото не вырезано');
    } else if (fileName === undefined) {
      notFound.set(item.key, 'название не подходит для имени файла');
    } else if (crop.bytes.length > CROP_PHOTO_MAX_BYTES) {
      notFound.set(item.key, 'фото больше 2 МБ (предел шаблона сайта)');
      warnings.push(`${displayNameOf(item.name)}: фото больше 2 МБ, в архив не положено.`);
    } else if (Math.min(crop.width, crop.height) < CROP_PHOTO_MIN_SIDE_PX) {
      notFound.set(item.key, 'вырезка не годится как фото');
    } else if (taken !== undefined && taken !== item.name) {
      const reason =
        article === undefined
          ? 'название совпадает с другим по имени файла'
          : 'артикул совпадает с другим товаром: файл не перезаписан';
      notFound.set(item.key, reason);
      warnings.push(`${displayNameOf(item.name)}: ${reason} (${fileName}).`);
    } else {
      names.set(fileName.toLowerCase(), item.name);
      photos.push({ key: item.key, fileName, bytes: crop.bytes });
    }
  }
  const got = new Set(photos.map((photo) => photo.key));
  for (const note of notes) if (got.has(note.key)) warnings.push(note.text);
  return {
    status: 'ok',
    photos,
    notFound: items
      .filter((item) => !got.has(item.key))
      .map((item) => ({ key: item.key, reason: notFound.get(item.key) ?? 'фото не найдено' })),
    warnings,
  };
}

/** Вырезка по подписям для читателя каталога: клиент сервиса и (по желанию) источник страниц. */
export function cropByCaptionsOf(
  port: PdfLayoutPort,
  pageSource: PdfPageSource = openPdfPages,
): NonNullable<CatalogImageReader['cropByCaptions']> {
  return (name, bytes, items, signal) =>
    cropCatalogPhotos(port, { name, bytes }, items, signal, pageSource);
}
