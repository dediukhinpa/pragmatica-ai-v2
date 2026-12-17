import { CancelledError } from '@business-ai/core';
import { openPdfPages, type PdfPageSource } from './pdf-page-subset';

/**
 * Чтение картинок PDF-каталога группами страниц (задача .61). Сервис документов отдаёт не больше
 * 20 картинок на файл и берёт их с первых страниц, поэтому в большом каталоге до фото товаров
 * дело не доходит. Пока общий предел сервиса не трогаем (он общий и для зрения), файл режется
 * на группы страниц, и каждая группа читается отдельным вызовом. Картинки идут в память
 * приложения и в ZIP, в модель не уходят. Любая неуверенность - прежнее чтение целиком с
 * предупреждением.
 */

/** Страниц в группе по умолчанию; при длинном файле группа растёт, чтобы уложиться в вызовы. */
export const CATALOG_CHUNK_PAGES = 3;
/** Предел вызовов documents на один каталог. */
export const CATALOG_MAX_CALLS = 60;
/** Предел байт картинок в памяти за одно чтение каталога. */
export const CATALOG_MAX_IMAGE_BYTES = 300 * 1024 * 1024;
const LIMIT_WARNING = /лимиту числа/;
const PAGE_HEADING = /^## Страница (\d+)/gm;
const PLACEHOLDER = /\[\[IMAGE:(\d+)\]\]/g;

/** Картинка документа в том виде, как её отдаёт разборщик. */
export interface CatalogRawImage {
  index: number;
  placeholder: string;
  mime: string;
  bytes: Uint8Array;
  rendered: boolean;
}

/** Результат одного вызова разборщика с картинками. */
export interface CatalogParsed {
  document: { text: string; warnings: readonly string[] };
  images: readonly CatalogRawImage[];
}

/** Что отдаёт чтение каталога инструменту: текст с маркерами, картинки и замечания. */
export interface CatalogRead {
  text: string;
  images: CatalogRawImage[];
  warnings: string[];
}

export type CatalogParse = (name: string, bytes: Uint8Array) => Promise<CatalogParsed>;

const asRead = (parsed: CatalogParsed): CatalogRead => ({
  text: parsed.document.text,
  images: parsed.images.map((image) => ({
    index: image.index,
    placeholder: image.placeholder,
    mime: image.mime,
    bytes: image.bytes,
    rendered: image.rendered,
  })),
  warnings: [],
});

const limited = (parsed: CatalogParsed): boolean =>
  parsed.document.warnings.some((warning) => LIMIT_WARNING.test(warning));

/** Группа страниц вышла не такой, как заказано: файлу после обрезки доверять нельзя. */
class Unsure extends Error {}

interface Part {
  pages: number[];
  parsed: CatalogParsed;
  /** Картинки одной страницы всё равно не влезли в предел сервиса. */
  overLimit: boolean;
}

/** Читает каталог; упёрлось в предел - группами страниц, иначе как прежде. */
export async function readCatalogImages(
  parse: CatalogParse,
  name: string,
  bytes: Uint8Array,
  pageSource: PdfPageSource = openPdfPages,
): Promise<CatalogRead> {
  const whole = await parse(name, bytes);
  const base = asRead(whole);
  if (!/\.pdf$/i.test(name) || !limited(whole)) return base;
  const note = (reason: string): CatalogRead => ({
    ...base,
    warnings: [`Каталог прочитан не полностью (картинок больше предела сервиса): ${reason}.`],
  });
  const pdf = pageSource(bytes);
  if (!pdf.ok) return note(pdf.reason);
  const size = Math.max(CATALOG_CHUNK_PAGES, Math.ceil(pdf.pageCount / CATALOG_MAX_CALLS));
  const parts: Part[] = [];
  let calls = 0;
  let imageBytes = 0;
  const read = async (pages: number[]): Promise<void> => {
    calls += 1;
    if (calls > CATALOG_MAX_CALLS * 2) throw new Unsure('слишком много вызовов');
    const parsed = await parse(name, pdf.subset(pages));
    for (const match of parsed.document.text.matchAll(PAGE_HEADING)) {
      if (Number(match[1]) > pages.length) {
        throw new Unsure('в группе больше страниц, чем заказано');
      }
    }
    if (limited(parsed) && pages.length > 1) {
      const middle = Math.ceil(pages.length / 2);
      await read(pages.slice(0, middle));
      await read(pages.slice(middle));
      return;
    }
    imageBytes += parsed.images.reduce((sum, image) => sum + image.bytes.length, 0);
    if (imageBytes > CATALOG_MAX_IMAGE_BYTES) throw new Unsure('картинок слишком много по объёму');
    parts.push({ pages, parsed, overLimit: limited(parsed) });
  };
  try {
    for (let first = 1; first <= pdf.pageCount; first += size) {
      const pages = Array.from(
        { length: Math.min(size, pdf.pageCount - first + 1) },
        (_, i) => first + i,
      );
      await read(pages);
    }
  } catch (error) {
    if (error instanceof CancelledError) throw error;
    return note(error instanceof Unsure ? error.message : 'сбой чтения группы страниц');
  }
  return merge(parts);
}

/** Склейка групп: страницы получают исходные номера, маркеры - сквозные. */
function merge(parts: Part[]): CatalogRead {
  const texts: string[] = [];
  const images: CatalogRawImage[] = [];
  const warnings: string[] = [];
  for (const part of parts) {
    const mapping = new Map<number, number>();
    for (const image of part.parsed.images) {
      const index = images.length + 1;
      mapping.set(image.index, index);
      images.push({ ...image, index, placeholder: `[[IMAGE:${index}]]` });
    }
    const text = part.parsed.document.text
      .replace(PAGE_HEADING, (_m, page: string) => {
        return `## Страница ${part.pages[Number(page) - 1] ?? page}`;
      })
      .replace(PLACEHOLDER, (all, id: string) => {
        const mapped = mapping.get(Number(id));
        return mapped === undefined ? all : `[[IMAGE:${mapped}]]`;
      });
    texts.push(text);
    if (part.overLimit) {
      const first = part.pages[0] ?? '?';
      warnings.push(`Страница ${first}: картинок больше предела сервиса, часть фото не получена.`);
    }
  }
  return { text: texts.join('\n'), images, warnings };
}
