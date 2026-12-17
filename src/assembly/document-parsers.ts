import { HttpDocumentParser, VisionTableDocumentParser } from '@business-ai/adapters';
import { isArchiveName } from '@business-ai/core';
import { withScanTableParser } from '../scan-price-parser';
import type { CatalogImageReader } from '../agents/site-export/extract-catalog-photos';
import { readCatalogImages } from './catalog-pdf-reader';
import type { PdfPageSource } from './pdf-page-subset';
import type {
  DiskFile,
  DocumentParser,
  ImageReader,
  ParseOptions,
  ParsedDocument,
} from '@business-ai/core';

/** Расширения файлов-картинок: их целиком читает зрение (как у разборщика прайсов). */
const IMAGE_FILE_PATTERN = /\.(jpe?g|png|webp|gif|bmp|tiff?)$/i;

/** Файлы-таблицы: текст строк читается без зрения, если он есть (TextRowsFirstTableParser). */
const TABLE_FILE_PATTERN = /\.(xlsx|xlsm|xls|csv)$/i;
/** Строк с текстом, начиная с которых таблица считается прочитанной без картинок. */
export const TEXT_ROWS_MIN = 5;
const HAS_LETTER = /\p{L}/u;
/** Предупреждение вместо чтения картинок: цены и названия берутся из ячеек. */
export const IMAGES_SKIPPED_WARNING =
  'Картинки внутри таблицы не распознавались: в строках файла есть текст, данные взяты из ячеек.';

/** В таблицах документа есть строки с текстом (не одни числа и пустые ячейки). */
export function hasTextRows(document: ParsedDocument): boolean {
  let rows = 0;
  for (const table of document.tables) {
    for (const row of table) {
      if (!row.some((cell) => HAS_LETTER.test(cell))) continue;
      rows += 1;
      if (rows >= TEXT_ROWS_MIN) return true;
    }
  }
  return false;
}

/**
 * Табличный разборщик, который не гоняет зрение по картинкам xlsx/csv, когда текст строк уже
 * есть (бой .51: прайс чайных пар на ~200 строк с картинками, шесть проходов по 20 картинок
 * впустую и пустой вызов модели на каждый). Сначала файл разбирается без картинок; хватает
 * текста (`hasTextRows`) - результат отдаётся с предупреждением. Нет текста (прайс - реальные
 * картинки) или файл не таблица - прежний путь с чтением картинок. Остаётся
 * `VisionTableDocumentParser`: разборщик с диска (`parseFile`) вызывает этот `parse`.
 */
export class TextRowsFirstTableParser extends VisionTableDocumentParser {
  constructor(
    private readonly plain: HttpDocumentParser,
    reader: ImageReader,
    options: ConstructorParameters<typeof VisionTableDocumentParser>[2] = {},
  ) {
    super(plain, reader, options);
  }

  override async parse(
    name: string,
    content: Uint8Array,
    options?: ParseOptions,
  ): Promise<ParsedDocument> {
    if (TABLE_FILE_PATTERN.test(name)) {
      const text = await this.plain.parse(name, content, options);
      if (hasTextRows(text)) {
        return { ...text, warnings: [...text.warnings, IMAGES_SKIPPED_WARNING] };
      }
    }
    return super.parse(name, content, options);
  }
}

/** Страницы скана вместе с разбором: то, что отдаёт `HttpDocumentParser.parseWithImages`. */
type ScanRead = Awaited<ReturnType<HttpDocumentParser['parseWithImages']>>;

/** Разборщик для документов (текст) и для прайсов (таблицы). */
export interface DocumentParsers {
  /** Прайсы и таблицы: картинки и сканы читает зрение в режиме `table`, остальное - таблицы. */
  table: DocumentParser;
  /** Документы: сканы PDF уходят страницами в чтение изображений целиком (текст и таблицы). */
  text: DocumentParser;
}

/**
 * Разборщик документов (договор, счёт, карточка компании), где скан читается целиком.
 *
 * Табличный разборщик (`VisionTableDocumentParser`) читает страницы скана в режиме `table`,
 * оставляет только таблицы и теряет остальной текст (реквизиты в шапке счёта); если таблиц нет,
 * скан остаётся нечитаемым, а страниц картинками он не отдаёт. Здесь скан PDF возвращается
 * как есть (`needsOcr`), а `parseWithImages` отдаёт его страницы: чтение вложений
 * (`buildAttachmentContext`) отправляет их в чтение изображений в действующем режиме
 * (`IMAGE_TEXT_MODE`, распознавание и маскирование ПДн как у любого фото в чате).
 * Всё, что не скан PDF, идёт прежним табличным разборщиком без изменений.
 */
export class ScanTextDocumentParser implements DocumentParser {
  /** Страницы последнего прочитанного скана: тот же файл не разбирается во второй раз. */
  private readonly scans = new WeakMap<Uint8Array, ScanRead>();

  constructor(
    private readonly base: HttpDocumentParser,
    private readonly fallback: DocumentParser,
  ) {}

  /** Сканы сам не читает (их берёт чтение вложений), поэтому для прайсов он не «читающий». */
  readonly readsImages = false;

  /** Архивы раскрывает базовый разборщик через табличный. */
  get readsArchives(): boolean {
    return this.fallback.readsArchives === true;
  }

  async parse(name: string, content: Uint8Array, options?: ParseOptions): Promise<ParsedDocument> {
    // Архивы и файлы-картинки табличный разборщик обрабатывает сам и без нашего вмешательства.
    if (isArchiveName(name) || IMAGE_FILE_PATTERN.test(name)) {
      return this.fallback.parse(name, content, options);
    }
    const read = await this.base.parseWithImages(name, content, options);
    if (read.document.needsOcr) {
      // Скан: текста нет, страницы заберёт `parseWithImages` по тому же объекту байтов.
      this.scans.set(content, read);
      return read.document;
    }
    if (read.images.length === 0) return read.document;
    // Картинки внутри обычного документа читает табличный разборщик, как раньше.
    return this.fallback.parse(name, content, options);
  }

  /**
   * Разбор файла с диска по пути, без чтения в память: таблица больше общего предела вложения
   * приходит из чтения вложений файлом спула (платформа 1.3.3). Это таблица, а не скан, поэтому
   * она идёт прямо базовым разборщиком.
   */
  async parseFile(name: string, file: DiskFile, options?: ParseOptions): Promise<ParsedDocument> {
    return this.base.parseFile(name, file, options);
  }

  /** Страницы скана картинками; повторного запроса к сервису разбора нет после `parse`. */
  async parseWithImages(
    name: string,
    content: Uint8Array,
    options?: ParseOptions,
  ): Promise<ScanRead> {
    const cached = this.scans.get(content);
    if (cached !== undefined) {
      this.scans.delete(content);
      return cached;
    }
    return this.base.parseWithImages(name, content, options);
  }
}

/** Параметры сборки разборщиков: новое поведение этапа 9v включается явно, без них - прежнее. */
export interface DocumentParserOptions {
  /**
   * Сканы прайсов (`PRICES_SCAN_FLOW_ENABLED`): табличный разборщик оставляет распознанный
   * текст скана, а позиции скана становятся таблицей. Разборщик документов не меняется.
   */
  scanFlow?: boolean;
  /** Предупреждение о картинках с текстом по слайдам (`VISION_TEXT_FIRST`); false - прежнее. */
  textFirstWarnings?: boolean;
}

/**
 * Разборщики проекта. Для боевого `HttpDocumentParser` - табличный (прайсы) и текстовый
 * (документы); для любого другого (тестовая заглушка) - один и тот же исходный, как раньше.
 */
export function buildDocumentParsers(
  source: DocumentParser,
  imageReader: ImageReader,
  options: DocumentParserOptions = {},
): DocumentParsers {
  if (!(source instanceof HttpDocumentParser)) return { table: source, text: source };
  const textFirstWarnings = options.textFirstWarnings ?? true;
  const plain = new TextRowsFirstTableParser(source, imageReader, { textFirstWarnings });
  const text = new ScanTextDocumentParser(source, plain);
  if (options.scanFlow !== true) return { table: plain, text };
  const prices = withScanTableParser(
    new TextRowsFirstTableParser(source, imageReader, { textFirstWarnings, keepScanText: true }),
    true,
  );
  // Документам скан нужен целиком страницами: их разборщик остаётся прежним табличным.
  return { table: prices, text };
}

/**
 * Читатель встроенных картинок PDF-каталога для `extractCatalogPhotos`: текст с маркерами
 * картинок и сами картинки из сервиса документов. Не боевой разборщик (заглушка тестов) -
 * `undefined`: инструмент честно откажет, а не станет угадывать.
 */
export function catalogImageReaderOf(
  source: DocumentParser,
  pageSource?: PdfPageSource,
  cropper?: CatalogImageReader['cropByCaptions'],
): CatalogImageReader | undefined {
  if (!(source instanceof HttpDocumentParser)) return undefined;
  const parse = (fileName: string, content: Uint8Array) =>
    source.parseWithImages(fileName, content);
  return {
    read: (name, bytes) => readCatalogImages(parse, name, bytes, pageSource),
    ...(cropper === undefined ? {} : { cropByCaptions: cropper }),
  };
}
