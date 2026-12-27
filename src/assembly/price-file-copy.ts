import { z } from 'zod';
import {
  DomainError, defineTool, extensionOf, requirePort, validateTableSheets,
} from '@business-ai/core';
import type { TableCell, TableSheet } from '@business-ai/core';
import { chatThreadOf, turnPredecessor } from '@business-ai/core';
import { stableHash } from '@business-ai/core';
import type { PricesDeps } from '../agents/prices/deps';
import { parseSource } from '../agents/prices/parse-cache';
import { parsePriceCell } from '../agents/prices/table-rows';
import { openPriceSource } from '../agents/prices/price-sources';
import { scalePriceText, SCALE_MAX_DECIMALS } from './price-text-scale';

/**
 * Копия прайса в xlsx, собранная кодом (этап 9t, живой баг: большой docx со 212 картинками).
 *
 * Раньше копию собирала модель: разбирала таблицу скриптом и передавала ВСЕ строки в
 * `createFile`. Результат скрипта до модели доходит только в пределах 20 тыс. знаков и 200
 * строк, а переписать сотни строк в один вызов она не может (предел ответа модели): ход
 * заканчивался без текста. Здесь таблицы читаются из файла напрямую, цены меняются кодом, xlsx
 * уходит сотруднику, а модели возвращается короткая сводка.
 */

/** Наценка: больше - почти наверняка ошибка ввода. */
const MAX_MULTIPLIER = 100;
/** Снижение в процентах не больше этого: -100 дало бы нулевые цены. */
const MAX_DECREASE_PERCENT = 99;
/** Увеличение в процентах не больше этого. */
const MAX_INCREASE_PERCENT = 10_000;
const PERCENT = 100;
/** Столбцов цен за один вызов не больше этого. */
const MAX_PRICE_COLUMNS = 10;
/** Сколько пропущенных ячеек перечисляем модели (остальные - числом). */
const MAX_SKIPPED_LISTED = 30;
/** Сколько названий шапки показываем в вопросе о неизвестном столбце. */
const MAX_HEADERS_LISTED = 30;
/** Предел длины имени листа Excel. */
const SHEET_NAME_MAX_CHARS = 31;
/** Знаки, которых нет в имени листа Excel. */
const SHEET_NAME_FORBIDDEN = /[[\]:*?/\\]/gu;
/** Длина короткого хэша в ключе операции. */
const KEY_HASH_CHARS = 16;
/** Шапка похожа на столбец цены: «Цена», «Цена опт», «Стоимость», «Розница», «руб.». */
const PRICE_HEADER = /(?:цен|стоим|price|опт|розн|руб)/iu;
/** Расширение выгрузки. */
const COPY_FORMAT = 'xlsx';
/** Окончание имени файла-копии. */
const COPY_SUFFIX = ' (копия)';
const STATUSES = [
  'sent', 'unknown_column', 'too_large', 'nothing_to_copy', 'use_price_sheet',
] as const;
/** Книга Excel: столбцы в ней считаются на месте, без потери фото. */
const XLSX_EXTENSION = '.xlsx';
const XLS_EXTENSION = '.xls';

interface CopyInput {
  path: string;
  multiplier?: number | undefined;
  percent?: number | undefined;
  priceColumns?: string[] | undefined;
  decimals?: number | undefined;
  /** Сотрудник согласился получить таблицу без фото и оформления. */
  withoutPictures?: boolean | undefined;
}

const skippedSchema = z.object({ place: z.string(), reason: z.string() });

interface CopyOutput {
  status: (typeof STATUSES)[number];
  delivered: boolean;
  fileName?: string | undefined;
  sheets: number;
  rows: number;
  changed: number;
  skippedCount: number;
  skipped: Array<z.infer<typeof skippedSchema>>;
  /** Столбцы, цены в которых изменены (по шапке файла). */
  changedColumns: string[];
  message: string;
}

/** Нормализация названия столбца для сравнения: регистр и пробелы не важны. */
function normalizeHeader(text: string): string {
  return text.toLowerCase().replace(/\s+/gu, ' ').trim();
}

/** Имя листа Excel: без запретных знаков, не длиннее 31 знака, уникальное. */
function sheetNameOf(raw: string, taken: Set<string>): string {
  const base = raw.replace(SHEET_NAME_FORBIDDEN, ' ').replace(/\s+/gu, ' ').trim();
  const short = (base === '' ? 'Лист' : base).slice(0, SHEET_NAME_MAX_CHARS);
  let name = short;
  for (let n = 2; taken.has(name.toLowerCase()); n += 1) {
    const suffix = ` ${n}`;
    name = `${short.slice(0, SHEET_NAME_MAX_CHARS - suffix.length)}${suffix}`;
  }
  taken.add(name.toLowerCase());
  return name;
}

/** Имя файла без расширения и пути. */
function stemOf(name: string): string {
  const last = name.split(/[\\/]/u).pop() ?? name;
  const dot = last.lastIndexOf('.');
  return dot > 0 ? last.slice(0, dot) : last;
}

/** Уникальные непустые названия столбцов по шапке таблицы. */
function columnNames(header: readonly string[], width: number): string[] {
  const seen = new Map<string, number>();
  return Array.from({ length: width }, (_, index) => {
    const text = (header[index] ?? '').trim();
    const base = text === '' ? `Столбец ${index + 1}` : text;
    const count = (seen.get(base) ?? 0) + 1;
    seen.set(base, count);
    return count === 1 ? base : `${base} (${count})`;
  });
}

/** Сколько первых строк просматриваем в поисках первой строки данных (многострочная шапка). */
const MAX_HEADER_SCAN_ROWS = 20;
/** Строка шапки и строка данных - не меньше стольких заполненных ячеек. */
const MIN_HEADER_CELLS = 2;
/** Голое число в ячейке: цифры, пробелы-разделители, точка или запятая. */
const BARE_NUMBER = /^\d[\d\s.,]*$/u;
/** Название столбца, который не цена: диаметр, артикул, размер, вес, количество, штрихкод. */
const NOT_PRICE_HEADER =
  /^(?:диаметр|артикул|размер|вес|масса|кол-во|колич|штрих|код|ean|sku|№)/iu;

/** Шапка таблицы: строки шапки, первая строка данных и тексты над каждым столбцом. */
interface TableHeader {
  /** Индекс первой строки данных: строки до неё не правятся. */
  dataStart: number;
  /** Для столбца: все названия в шапке над ним (с учётом объединения ячеек). */
  titles: string[][];
  /** Для столбца: названия, стоящие в его собственных ячейках (без унаследованных). */
  ownTitles: string[][];
  /** Названия самой нижней строки шапки: подписи столбцов в отчёте. */
  labels: string[];
  /** Все непустые названия шапки (для вопроса о неизвестном столбце). */
  all: string[];
}

/** Ячейка похожа на данные: число либо цена со знаком валюты без «от» и тиража. */
function isDataCell(text: string): boolean {
  if (BARE_NUMBER.test(text)) return true;
  const parsed = parsePriceCell(text);
  return (
    parsed.kind === 'ok' &&
    parsed.currency !== undefined &&
    parsed.qualifier === undefined &&
    parsed.minQuantity === undefined
  );
}

/** Тираж в шапке: «от 100 шт.». */
const TIRAGE_HEADER = /^от\s*\d/iu;
/** Сколько ячеек в строке заполнено. */
const filledOf = (row: readonly string[]): number =>
  row.filter((cell) => cell.trim() !== '').length;

/**
 * Первая строка данных. Если в первой строке уже есть заголовок цены (две и больше заполненных
 * ячеек) - шапка однострочная, данные со второй строки, как раньше. Иначе шапка - строки до
 * первой строки ПОСЛЕ последней строки с заголовком цены или тиража, где в ценовом столбце
 * стоит число; не нашли - однострочная шапка.
 */
function dataStartOf(table: readonly (readonly string[])[], width: number): number {
  const rows = table.map((row) => row.map((cell) => String(cell).trim()));
  const first = rows[0] ?? [];
  if (filledOf(first) >= MIN_HEADER_CELLS && first.some((cell) => PRICE_HEADER.test(cell))) {
    return 1;
  }
  let last = -1;
  for (let index = 0; index < Math.min(rows.length, MAX_HEADER_SCAN_ROWS); index += 1) {
    const row = rows[index] ?? [];
    const dataCells = row.filter((cell) => isDataCell(cell)).length;
    if (last >= 0 && dataCells >= MIN_HEADER_CELLS) break;
    const titled = row.some((cell) => PRICE_HEADER.test(cell) || TIRAGE_HEADER.test(cell));
    if (filledOf(row) >= MIN_HEADER_CELLS && dataCells === 0 && titled) last = index;
  }
  if (last < 1) return 1;
  const priced = priceColumnsOf(buildHeader(rows, width, last + 1), width, undefined, new Set());
  for (let index = last + 1; index < rows.length; index += 1) {
    const row = rows[index] ?? [];
    if ([...priced].some((col) => isDataCell(row[col] ?? ''))) return index;
  }
  return 1;
}

/** Шапка таблицы: см. dataStartOf. */
function headerOf(table: readonly (readonly string[])[], width: number): TableHeader {
  return buildHeader(table, width, dataStartOf(table, width));
}

/** Собрать шапку из строк до `dataStart`. */
function buildHeader(
  table: readonly (readonly string[])[],
  width: number,
  dataStart: number,
): TableHeader {
  let rows = table.slice(0, dataStart).map((row) => row.map((cell) => String(cell).trim()));
  if (dataStart > 1) {
    // Одиночные ячейки (адрес, реквизиты, заголовок) шапкой столбцов не считаем
    const real = rows.filter((row) => filledOf(row) >= MIN_HEADER_CELLS);
    rows = real.length > 0 ? real : rows.slice(-1);
  }
  const titles: string[][] = Array.from({ length: width }, () => []);
  const ownTitles: string[][] = Array.from({ length: width }, () => []);
  const labels: string[] = Array.from({ length: width }, () => '');
  const all: string[] = [];
  rows.forEach((row, rowIndex) => {
    // Пустая ячейка справа наследует название слева (объединённая ячейка)
    let inherited = '';
    for (let col = 0; col < width; col += 1) {
      const own = row[col] ?? '';
      if (own !== '') {
        inherited = own;
        ownTitles[col]?.push(own);
        all.push(own);
      }
      const text = own === '' ? inherited : own;
      if (text !== '') {
        titles[col]?.push(text);
        if (rowIndex === rows.length - 1 || own !== '') labels[col] = text;
      }
    }
  });
  return { dataStart, titles, ownTitles, labels, all };
}

/** Столбцы таблицы, в которых правятся цены. */
function priceColumnsOf(
  header: TableHeader,
  width: number,
  wanted: ReadonlySet<string> | undefined,
  resolved: Set<string>,
): Set<number> {
  const found = new Set<number>();
  for (let index = 0; index < width; index += 1) {
    const titles = (header.titles[index] ?? []).map((text) => normalizeHeader(text));
    if (wanted !== undefined) {
      // Названные столбцы: совпадение с любой строкой шапки; одинаковые названия - все
      const own = (header.ownTitles[index] ?? []).map((text) => normalizeHeader(text));
      // Столбец совсем без подписи в многострочной шапке название соседа не получает: так
      // «РРЦ с НДС» захватывала «цену за штуку» правее (жалоба 21.12)
      const untitled = header.dataStart > 1 && own.length === 0;
      const hits = (untitled ? [] : titles).filter((title) => wanted.has(title));
      if (hits.length > 0) found.add(index);
      for (const hit of hits) resolved.add(hit);
      continue;
    }
    const own = (header.ownTitles[index] ?? []).map((text) => normalizeHeader(text));
    // «Размер/Цена», «Код, цена»: слово цены в том же заголовке снимает исключение
    if (own.some((title) => NOT_PRICE_HEADER.test(title) && !PRICE_HEADER.test(title))) continue;
    if (titles.some((title) => PRICE_HEADER.test(title))) found.add(index);
  }
  return found;
}

/** Множитель из ввода: наценка либо процент; без обоих - копия без изменения цен. */
function factorOf(input: CopyInput): number {
  if (input.multiplier !== undefined && input.percent !== undefined) {
    throw new DomainError('invalid_input', 'Передайте либо multiplier, либо percent, не оба.');
  }
  if (input.multiplier !== undefined) return input.multiplier;
  return input.percent === undefined ? 1 : 1 + input.percent / PERCENT;
}

/** Файл правится на месте с фото и оформлением, копия вместо него не нужна. */
function inPlace(extension: string, requested: boolean): boolean {
  return extension === XLS_EXTENSION || (requested && extension === XLSX_EXTENSION);
}

/** Ключ операции: один и тот же запрос на одном файле отправляется один раз. */
function copyKey(input: CopyInput): string {
  return `prices-source-copy:${stableHash(input).slice(0, KEY_HASH_CHARS)}`;
}

const emptyOutput = (message: string, status: CopyOutput['status']): CopyOutput => ({
  status,
  delivered: false,
  sheets: 0,
  rows: 0,
  changed: 0,
  skippedCount: 0,
  skipped: [],
  changedColumns: [],
  message,
});

/**
 * Собрать xlsx-копию прайса (все таблицы файла - листы), поменять цены кодом и отправить файл
 * сотруднику. Исходный файл не меняется.
 */
export const createPriceFileCopy = defineTool<CopyInput, CopyOutput, PricesDeps>({
  name: 'createPriceFileCopy',
  readsFile: true,
  sideEffect: true,
  description:
    'Собрать XLSX-КОПИЮ прайса из файла сотрудника (docx, doc, pdf с текстовым слоем, pptx, ' +
    'csv; xlsx и xls правит updatePriceSheet) и отправить её сотруднику: каждая таблица ' +
    'файла - отдельный лист, цены ' +
    'меняет КОД, а не вы. Используйте вместо createFile и runDataScript, когда сотрудник ' +
    'согласился на xlsx-копию с новыми ценами (' +
    'наценка, «умножь на 2,074», «плюс 10%») или ' +
    'просто попросил прайс в xlsx: большую таблицу через ваш ответ не передать, она не ' +
    'поместится. path - идентификатор файла (listIntakeFiles или fileRef). Наценка: ' +
    'multiplier (2.074 - цена x 2,074) ИЛИ percent (+107.4 - то же самое); без обоих цены не ' +
    'меняются. Цены текстом («140р», «190 р.», «800 рублей», «1 200,50 руб.») меняются в ' +
    'записи исходной ячейки; «от 100», диапазоны и тиражи не меняются и приходят в skipped. ' +
    'Если сотрудник назвал столбцы цен, передайте priceColumns точно как в шапке; иначе ' +
    'правятся ячейки со знаком валюты и столбцы с «цена», «опт», «розн», «руб» в шапке: ' +
    'назовите сотруднику changedColumns из ответа. decimals (0-4) - знаков после запятой; ' +
    'без него как в ячейке. Картинки и оформление в копию не переносятся (только таблицы): ' +
    'скажите об этом сотруднику. status=unknown_column - спросите сотрудника одним вопросом ' +
    'со списком столбцов из message. status=too_large - таблица не помещается в xlsx, ' +
    'передайте причину из message. status=use_price_sheet - вызовите updatePriceSheet. ' +
    'withoutPictures=true - только если сотрудник согласился на таблицу без фото. Сообщите ' +
    'сотруднику числа и message дословно.',
  inputSchema: z.object({
    path: z.string().min(1),
    multiplier: z.number().positive().max(MAX_MULTIPLIER).optional(),
    percent: z.number().gt(-MAX_DECREASE_PERCENT).max(MAX_INCREASE_PERCENT).optional(),
    priceColumns: z.array(z.string().min(1)).max(MAX_PRICE_COLUMNS).optional(),
    decimals: z.number().int().min(0).max(SCALE_MAX_DECIMALS).optional(),
    withoutPictures: z.boolean().optional(),
  }),
  outputSchema: z.object({
    status: z.enum(STATUSES),
    delivered: z.boolean(),
    fileName: z.string().optional(),
    sheets: z.number().int(),
    rows: z.number().int(),
    changed: z.number().int(),
    skippedCount: z.number().int(),
    skipped: z.array(skippedSchema),
    changedColumns: z.array(z.string()),
    message: z.string(),
  }),
  idempotencyKey: copyKey,
  // Ключ «на ход» (тред и реплика): повтор хода (ретрай, возобновление) не шлёт файл дважды,
  // а та же просьба в новой реплике - новая отправка. Без хода ключ жил в общем хранилище весь
  // срок хранения: тот же файл с той же просьбой (присланный заново, те же байты - тот же путь)
  // молча получал из кэша «отправлено» без файла.
  idempotencyPredecessor: async (_input, _deps, threadId, turnNumber) =>
    turnPredecessor(threadId, turnNumber),
  async execute(input, deps, context) {
    const factor = factorOf(input);
    const requested = input.multiplier !== undefined || input.percent !== undefined;
    const exporter = requirePort(deps.tableExporter, 'выгрузка таблиц');
    const source = await openPriceSource(deps, input.path, context);
    if (input.withoutPictures !== true && inPlace(extensionOf(source.name), requested)) {
      return emptyOutput(
        'Файл не отправлен: копия потеряла бы фото и оформление. Сам файл (xlsx и xls) правит ' +
          'updatePriceSheet: source и target - столбец цены ("*" - все столбцы цен), ' +
          'steps - действие словами сотрудника («+N%», «*N»); xls без расчёта он просто ' +
          'переведёт в xlsx. Вызови его.',
        'use_price_sheet',
      );
    }
    const parsed = await parseSource(deps.parser, source, deps.turnScope);
    const tables = parsed.tables.filter((table) => table.length > 0);
    if (parsed.needsOcr || tables.length === 0) {
      return emptyOutput(
        'В файле нет таблиц с текстом (скан, фото или текст без таблиц): копию собрать нельзя.',
        'nothing_to_copy',
      );
    }
    const wanted =
      input.priceColumns === undefined
        ? undefined
        : new Set(input.priceColumns.map((title) => normalizeHeader(title)));
    const resolvedNames = new Set<string>();
    const names = new Set<string>();
    const changedColumns = new Set<string>();
    const skipped: Array<{ place: string; reason: string }> = [];
    let changed = 0;
    let skippedCount = 0;
    let rowsTotal = 0;
    const sheets: TableSheet[] = [];
    const allHeaders: string[] = [];
    parsed.tables.forEach((table, tableIndex) => {
      if (table.length === 0) return;
      const width = Math.max(...table.map((row) => row.length));
      const header = headerOf(table.map((row) => row.map((cell) => String(cell))), width);
      // Названия столбцов листа - первая строка, как раньше; подписи в отчёте - из шапки
      const columns = columnNames(table[0]?.map((cell) => String(cell)) ?? [], width);
      const labels = columnNames(header.labels, width);
      allHeaders.push(...header.all);
      const priced = priceColumnsOf(header, width, wanted, resolvedNames);
      const title = parsed.tableNames?.[tableIndex] ?? `Таблица ${sheets.length + 1}`;
      const sheetName = sheetNameOf(title, names);
      const rows: TableCell[][] = [];
      table.slice(1).forEach((row, rowIndex) => {
        const cells: TableCell[] = [];
        for (let col = 0; col < width; col += 1) {
          const raw = String(row[col] ?? '');
          // Строки шапки (реквизиты, названия столбцов, тиражи) переносятся как есть
          if (!requested || rowIndex + 1 < header.dataStart) {
            // Страховка от молчания: число или цена в ценовом столбце строки шапки не правится,
            // но попадает в skipped, чтобы сотрудник узнал о пропуске
            if (requested && priced.has(col) && isDataCell(raw.trim())) {
              skippedCount += 1;
              if (skipped.length < MAX_SKIPPED_LISTED) {
                skipped.push({
                  place: `лист «${sheetName}», строка ${rowIndex + 2}, ${labels[col] ?? col + 1}`,
                  reason: 'строка отнесена к шапке таблицы',
                });
              }
            }
            cells.push(raw);
            continue;
          }
          // Сотрудник назвал столбцы - остальные не трогаем, даже если в них знак валюты
          if (wanted !== undefined && !priced.has(col)) {
            cells.push(raw);
            continue;
          }
          const outcome = scalePriceText(raw, {
            factor,
            decimals: input.decimals,
            // Названные сотрудником столбцы правятся и без знака валюты; без названия - только
            // столбцы с «ценой» в шапке и ячейки со знаком валюты.
            allowBare: priced.has(col),
          });
          if (outcome.kind === 'scaled') {
            changed += 1;
            changedColumns.add(labels[col] ?? `Столбец ${col + 1}`);
            cells.push(outcome.cell);
          } else {
            if (outcome.kind === 'skipped') {
              skippedCount += 1;
              if (skipped.length < MAX_SKIPPED_LISTED) {
                skipped.push({
                  place: `лист «${sheetName}», строка ${rowIndex + 2}, ${labels[col] ?? col + 1}`,
                  reason: outcome.reason,
                });
              }
            }
            cells.push(raw);
          }
        }
        rows.push(cells);
      });
      rowsTotal += rows.length;
      sheets.push({ name: sheetName, columns, rows });
    });
    if (wanted !== undefined) {
      const unknown = [...wanted].filter((title) => !resolvedNames.has(title));
      if (unknown.length > 0) {
        const listed = [...new Set(allHeaders)].slice(0, MAX_HEADERS_LISTED).join('; ');
        return emptyOutput(
          `Столбцы цен не найдены в шапке файла: ${unknown.join('; ')}. Столбцы шапки: ` +
            `${listed}. Спросите сотрудника, в каких столбцах менять цены; не выдумывайте.`,
          'unknown_column',
        );
      }
    }
    try {
      validateTableSheets(sheets, COPY_FORMAT);
    } catch (error) {
      if (!(error instanceof DomainError)) throw error;
      return emptyOutput(
        `Таблица слишком велика для xlsx-копии (${error.message}). Файл не отправлен: ` +
          'предложите сотруднику файл полегче или правку по частям.',
        'too_large',
      );
    }
    if (requested && changed === 0) {
      return {
        ...emptyOutput(
          'Ни одна цена не изменена, файл не отправлен: цен в ожидаемом виде не найдено. ' +
            'Уточните у сотрудника столбцы цен и передайте priceColumns.',
          'nothing_to_copy',
        ),
        skippedCount,
        skipped,
      };
    }
    const fileStem = `${stemOf(source.name)}${COPY_SUFFIX}`;
    const file = await exporter.export(sheets, COPY_FORMAT, fileStem);
    const requesterThread =
      deps.state === undefined ? null : await chatThreadOf(deps.state, context);
    try {
      await deps.chat.sendFile(
        requesterThread ?? context.threadId,
        { name: file.fileName, mimeType: file.mimeType, content: file.bytes },
        `${copyKey(input)}:${turnPredecessor(context.threadId, context.turnNumber)}:file`,
      );
    } catch (error) {
      const reason = error instanceof Error ? error.message : 'неизвестная причина';
      throw new DomainError(
        'external_failure',
        `Файл не доставлен: ${reason}. Сообщи сотруднику причину; файл не доставлен.`,
        { retryable: true },
      );
    }
    return {
      status: 'sent',
      delivered: true,
      fileName: file.fileName,
      sheets: sheets.length,
      rows: rowsTotal,
      changed,
      skippedCount,
      skipped,
      changedColumns: [...changedColumns],
      message:
        `Копия отправлена: листов ${sheets.length}, строк ${rowsTotal}, изменено цен ${changed}` +
        `${skippedCount > 0 ? `, не изменено (см. skipped): ${skippedCount}` : ''}. ` +
        'Исходный файл не менялся, картинки и оформление в копию не переносились.',
    };
  },
});
