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
  /** Запись образцов фото в каталог `--samples=`; нет - образцы не пишутся. */
  writeFile?: ((path: string, bytes: Uint8Array) => Promise<void>) | undefined;
  /** Разборщик таблиц прайса (сервис документов); нет - прайс не читается. */
  parser: DocumentParser | undefined;
  readFile: (path: string) => Promise<Uint8Array>;
}

export interface CatalogProbeArgs {
  catalog: string;
  price?: string | undefined;
  /** Каталог для образцов «позиция - фото» (по умолчанию ничего не пишется). */
  samplesDir?: string | undefined;
}

/** Сколько пар «позиция - фото» выводится и пишется как образцы. */
const SAMPLES_SHOWN = 10;
const SAMPLES_FLAG = '--samples=';

export function parseCatalogProbeArgs(
  argv: readonly string[],
): CatalogProbeArgs | { error: string } {
  const files = argv.filter((arg) => !arg.startsWith('--'));
  const [catalog, price, ...rest] = files;
  const flags = argv.filter((arg) => arg.startsWith('--'));
  const samples = flags.find((arg) => arg.startsWith(SAMPLES_FLAG));
  const samplesDir = samples?.slice(SAMPLES_FLAG.length);
  if (flags.length > (samples === undefined ? 0 : 1) || samplesDir === '') {
    return { error: 'из флагов есть только --samples=<каталог>' };
  }
  if (catalog === undefined || rest.length > 0) {
    return { error: 'использование: catalog-photos-probe <каталог.pdf> [<прайс.xlsx|csv>]' };
  }
  return {
    catalog,
    ...(price === undefined ? {} : { price }),
    ...(samplesDir === undefined ? {} : { samplesDir }),
  };
}

function basename(path: string): string {
  return path.split(/[\\/]/).pop() ?? path;
}

/** Позиция прайса для пробы. */
export interface ProbeItem {
  sku?: string;
  name?: string;
}

/** Строк с текстом в колонке, чтобы считать её колонкой названий (без шапки). */
const CONTENT_NAME_MIN_ROWS = 3;
/** Средняя длина текста колонки названий, знаков: короче - это коды и единицы, не названия. */
const CONTENT_NAME_MIN_AVG = 8;
/** Ячейка похожа на число или цену: колонкой названий её не считаем. */
const NUMERIC_CELL = /^[\s\d.,%\-+/xх×*]*$/u;

/**
 * Колонка названий по содержимому, когда шапки нет: колонка с самыми длинными текстами
 * (ячейки-числа не в счёт). Значения короче порога или слишком мало строк - колонки нет.
 */
export function nameColumnByContent(table: readonly (readonly string[])[]): number {
  const width = Math.max(0, ...table.map((row) => row.length));
  let best = -1;
  let bestAvg = 0;
  for (let col = 0; col < width; col += 1) {
    const texts = table
      .map((row) => (row[col] ?? '').trim())
      .filter((cell) => cell !== '' && !NUMERIC_CELL.test(cell));
    if (texts.length < CONTENT_NAME_MIN_ROWS) continue;
    const avg = texts.reduce((sum, cell) => sum + cell.length, 0) / texts.length;
    if (avg >= CONTENT_NAME_MIN_AVG && avg > bestAvg) {
      best = col;
      bestAvg = avg;
    }
  }
  return best;
}

/**
 * Позиции из таблиц прайса: шапка - первая строка с колонкой артикула и/или названия среди
 * первых строк таблицы; значения ниже шапки. Шапки нет - колонка названий по содержимому
 * (самые длинные тексты), артикулов тогда нет.
 */
export function probeItemsOf(tables: readonly (readonly (readonly string[])[])[]): ProbeItem[] {
  const items: ProbeItem[] = [];
  for (const table of tables) {
    const scan = table.slice(0, HEADER_SCAN_ROWS);
    const headerAt = scan.findIndex(
      (row) =>
        row.some((cell) => SKU_HEADER.test(cell)) && row.some((cell) => NAME_HEADER.test(cell)),
    );
    const at =
      headerAt >= 0 ? headerAt : scan.findIndex((row) => row.some((cell) => SKU_HEADER.test(cell)));
    const header = at < 0 ? [] : (table[at] ?? []);
    const skuColumn = header.findIndex((cell) => SKU_HEADER.test(cell));
    let nameColumn = header.findIndex((cell) => NAME_HEADER.test(cell));
    if (at < 0 || (skuColumn < 0 && nameColumn < 0)) nameColumn = nameColumnByContent(table);
    if (at < 0 && nameColumn < 0) continue;
    for (const row of table.slice(at + 1)) {
      const sku = skuColumn < 0 ? '' : (row[skuColumn] ?? '').trim();
      const text = nameColumn < 0 ? '' : (row[nameColumn] ?? '').trim();
      // Без шапки позицией считается строка с ценой или числом: заголовки разделов не нужны.
      const priced = row.some((cell) => /\d/.test(cell) && NUMERIC_CELL.test(cell));
      const name = at < 0 && (NUMERIC_CELL.test(text) || !priced) ? '' : text;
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
    if (items.length === 0) {
      print('в прайсе не найдены ни шапка, ни колонка названий по содержимому');
    }
  }
  const catalogBytes = await deps.readFile(args.catalog);
  if (items.length > 0 && deps.reader.cropByCaptions !== undefined) {
    const done = await probeByCaptions(args, deps, items, catalogBytes, print);
    if (done) return CATALOG_PROBE_EXIT_OK;
  }
  const read = await deps.reader.read(basename(args.catalog), catalogBytes);
  const plan = planCatalogPhotos(read, items);
  print(`каталог: ${basename(args.catalog)}; картинок: ${plan.images}`);
  for (const warning of read.warnings ?? []) print(`замечание: ${warning}`);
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
    const first = plan.perKey.get(key)?.[0];
    if (first === undefined) notFound.push(key);
    else if (first.via === 'sku') bySku += 1;
    else byName += 1;
  }
  const found = bySku + byName;
  await writeSamples(args, deps, plan.perKey, print);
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

/**
 * Проба вырезки по координатам подписей (задача .63): те же названия из прайса, что уйдут в
 * `cropByCaptions` в боте, включая короткие названия без кавычек. `false` - вырезка недоступна
 * (причина выведена), проба продолжается прежней привязкой.
 */
async function probeByCaptions(
  args: CatalogProbeArgs,
  deps: CatalogProbeDeps,
  items: readonly ProbeItem[],
  bytes: Uint8Array,
  print: (line: string) => void,
): Promise<boolean> {
  const named = new Map<string, string>();
  for (const item of items) {
    if (item.name !== undefined) named.set(item.name, item.name);
  }
  if (named.size === 0 || deps.reader.cropByCaptions === undefined) return false;
  const out = await deps.reader.cropByCaptions(
    basename(args.catalog),
    bytes,
    [...named.values()].map((name) => ({ key: name, name })),
  );
  if (out.status === 'unavailable') {
    print(`вырезка по координатам недоступна: ${out.reason}; прежняя привязка`);
    return false;
  }
  print(`каталог: ${basename(args.catalog)}; вырезка по координатам подписей`);
  for (const warning of out.warnings) print(`замечание: ${warning}`);
  print(`позиций с названием: ${named.size}`);
  print(`найдено фото: ${out.photos.length} из ${named.size}`);
  print(`не найдено: ${out.notFound.length}`);
  const reasons = new Map<string, number>();
  for (const entry of out.notFound) {
    const reason = entry.reason.replace(/\s*\(.*$/, '');
    reasons.set(reason, (reasons.get(reason) ?? 0) + 1);
  }
  for (const [reason, count] of reasons) print(`  ${count}: ${reason}`);
  const shown = out.notFound.slice(0, NOT_FOUND_SHOWN).map((entry) => entry.key.slice(0, 80));
  if (shown.length > 0) print(`без фото: ${shown.join('; ')}`);
  let number = 0;
  for (const photo of out.photos.slice(0, SAMPLES_SHOWN)) {
    number += 1;
    print(`пара ${number}: ${photo.key.slice(0, 80)} -> ${photo.fileName}`);
    if (args.samplesDir !== undefined && deps.writeFile !== undefined) {
      await deps.writeFile(`${args.samplesDir.replace(/\/+$/, '')}/${photo.fileName}`, photo.bytes);
    }
  }
  return true;
}

/** Пары «позиция - фото»: первые найденные; файлы пишутся только при `--samples=`. */
async function writeSamples(
  args: CatalogProbeArgs,
  deps: CatalogProbeDeps,
  perKey: ReturnType<typeof planCatalogPhotos>['perKey'],
  print: (line: string) => void,
): Promise<void> {
  let number = 0;
  for (const [key, list] of perKey) {
    const first = list[0];
    if (first === undefined) continue;
    number += 1;
    if (number > SAMPLES_SHOWN) break;
    const file = `${String(number).padStart(2, '0')}.${first.ext}`;
    print(`пара ${number}: ${key.slice(0, 80)} -> ${file} (${first.via})`);
    if (args.samplesDir !== undefined && deps.writeFile !== undefined) {
      await deps.writeFile(`${args.samplesDir.replace(/\/+$/, '')}/${file}`, first.bytes);
    }
  }
}
