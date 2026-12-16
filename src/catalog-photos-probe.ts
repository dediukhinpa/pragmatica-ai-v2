import type { DocumentParser } from '@business-ai/core';
import {
  planCatalogPhotos,
  type CatalogImageReader,
} from './agents/site-export/extract-catalog-photos';

/**
 * Проба привязки фото PDF-каталога к позициям прайса (задача 214): только считает. Файлы читаются
 * с диска, каталог и прайс разбирает сервис документов (без моделей), в чат, базу и файлы ничего
 * не пишется, ничего не отправляется. Нужна, чтобы на боевых файлах увидеть цифры найдено/нет до
 * выдачи шаблона. Запуск: `bun run src/background-cli.ts catalog-photos-probe <каталог.pdf>
 * [<прайс.xlsx|csv>]`; без прайса считаются только картинки каталога.
 */

/** Имя команды. */
export const CATALOG_PROBE_COMMAND = 'catalog-photos-probe';
export const CATALOG_PROBE_EXIT_OK = 0;
export const CATALOG_PROBE_EXIT_ERROR = 1;
/** Сколько позиций без фото показывается в выводе. */
const NOT_FOUND_SHOWN = 25;
/** Сколько первых строк таблицы просматривается в поисках шапки. */
const HEADER_SCAN_ROWS = 30;
const SKU_HEADER = /^\s*(артикул|арт\.?|sku|код\s*(товара|позиции)?)\s*$/i;
const NAME_HEADER = /(наименован|назван|товар|позици)/i;

/** Зависимости пробы. */
export interface CatalogProbeDeps {
  reader: CatalogImageReader;
  /** Разборщик таблиц прайса (сервис документов); нет - прайс не читается. */
  parser: DocumentParser | undefined;
  readFile: (path: string) => Promise<Uint8Array>;
}

export interface CatalogProbeArgs {
  catalog: string;
  price?: string | undefined;
}

export function parseCatalogProbeArgs(
  argv: readonly string[],
): CatalogProbeArgs | { error: string } {
  const files = argv.filter((arg) => !arg.startsWith('--'));
  const [catalog, price, ...rest] = files;
  if (argv.some((arg) => arg.startsWith('--'))) return { error: 'у команды нет флагов' };
  if (catalog === undefined || rest.length > 0) {
    return { error: 'использование: catalog-photos-probe <каталог.pdf> [<прайс.xlsx|csv>]' };
  }
  return { catalog, ...(price === undefined ? {} : { price }) };
}

function basename(path: string): string {
  return path.split(/[\\/]/).pop() ?? path;
}

/** Позиция прайса для пробы. */
export interface ProbeItem {
  sku?: string;
  name?: string;
}

/**
 * Позиции из таблиц прайса: шапка - первая строка с колонкой артикула и/или названия среди
 * первых строк таблицы; значения ниже шапки. Колонок нет - позиций нет.
 */
export function probeItemsOf(tables: readonly (readonly (readonly string[])[])[]): ProbeItem[] {
  const items: ProbeItem[] = [];
  for (const table of tables) {
    const scan = table.slice(0, HEADER_SCAN_ROWS);
    const headerAt = scan.findIndex(
      (row) =>
        row.some((cell) => SKU_HEADER.test(cell)) && row.some((cell) => NAME_HEADER.test(cell)),
    );
    const fallbackAt =
      headerAt >= 0 ? headerAt : scan.findIndex((row) => row.some((cell) => SKU_HEADER.test(cell)));
    const at = fallbackAt;
    if (at < 0) continue;
    const header = table[at] ?? [];
    const skuColumn = header.findIndex((cell) => SKU_HEADER.test(cell));
    const nameColumn = header.findIndex((cell) => NAME_HEADER.test(cell));
    for (const row of table.slice(at + 1)) {
      const sku = skuColumn < 0 ? '' : (row[skuColumn] ?? '').trim();
      const name = nameColumn < 0 ? '' : (row[nameColumn] ?? '').trim();
      if (sku === '' && name === '') continue;
      items.push({
        ...(sku === '' ? {} : { sku }),
        ...(name === '' ? {} : { name: name.slice(0, 200) }),
      });
    }
  }
  return items;
}

/** Выполнить пробу. Возвращает код выхода; вывод - построчно. */
export async function runCatalogProbe(
  args: CatalogProbeArgs,
  deps: CatalogProbeDeps,
  print: (line: string) => void,
): Promise<number> {
  if (!/\.pdf$/i.test(args.catalog)) {
    print('каталог должен быть PDF');
    return CATALOG_PROBE_EXIT_ERROR;
  }
  let items: ProbeItem[] = [];
  if (args.price !== undefined) {
    if (deps.parser === undefined) {
      print('разборщик таблиц не собран: прайс прочитать нечем');
      return CATALOG_PROBE_EXIT_ERROR;
    }
    const parsed = await deps.parser.parse(basename(args.price), await deps.readFile(args.price));
    items = probeItemsOf(parsed.tables);
    if (items.length === 0) print('в прайсе не найдена шапка с колонкой «Артикул» или названием');
  }
  const read = await deps.reader.read(basename(args.catalog), await deps.readFile(args.catalog));
  const plan = planCatalogPhotos(read, items);
  print(`каталог: ${basename(args.catalog)}; картинок: ${plan.images}`);
  print(
    `отброшено: мелкие, декор или страница целиком ${plan.skipped.unusable}; ` +
      `без места в тексте ${plan.skipped.noText}; ` +
      `с несколькими позициями рядом ${plan.skipped.ambiguous}`,
  );
  if (args.price === undefined) {
    print('прайс не задан: привязка к позициям не считалась');
    return CATALOG_PROBE_EXIT_OK;
  }
  const keyOf = (item: ProbeItem): string => item.sku ?? item.name ?? '';
  const unique = new Map(items.map((item) => [keyOf(item), item]));
  const withSku = [...unique.values()].filter((item) => item.sku !== undefined).length;
  let bySku = 0;
  let byName = 0;
  const notFound: string[] = [];
  for (const [key] of unique) {
    const first = plan.perKey.get(key)?.find((candidate) => candidate.via !== 'gallery');
    if (first === undefined) notFound.push(key);
    else if (first.via === 'sku') bySku += 1;
    else byName += 1;
  }
  const found = bySku + byName;
  print(
    `позиций в прайсе: ${unique.size} (с артикулом ${withSku}, ` +
      `только с названием ${unique.size - withSku})`,
  );
  print(`найдено фото: ${found} из ${unique.size} (по артикулу ${bySku}, по названию ${byName})`);
  print(`не найдено: ${notFound.length}`);
  if (notFound.length > 0) {
    const shown = notFound.slice(0, NOT_FOUND_SHOWN).join('; ');
    const rest = notFound.length - NOT_FOUND_SHOWN;
    print(`без фото: ${shown}${rest > 0 ? `; ещё ${rest}` : ''}`);
  }
  return CATALOG_PROBE_EXIT_OK;
}
