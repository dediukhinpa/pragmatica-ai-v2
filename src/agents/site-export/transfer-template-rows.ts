import { createHash } from 'node:crypto';
import { z } from 'zod';
import { DomainError } from '@business-ai/core';
import type {
  ParsedDocument,
  TemplateCellEdit,
  TemplateHeader,
  ToolContext,
} from '@business-ai/core';
import { defineTool } from '@business-ai/core';
import { assertEmployeeChatTurn } from '@business-ai/core';
import { readChatFileBytes } from '../order-calc/chat-file-bytes';
import { parseSource } from '../prices/parse-cache';
import { openPriceSource, type PriceSource } from '../prices/price-sources';
import { hiddenTableWarnings } from '../prices/sheet-tables';
import { parsePrice } from '../prices/table-rows';
import type { SiteExportDeps } from './deps';
import { FILL_CELLS_PER_ITEM_MAX, runFill, type FillItem } from './fill-template-rows';
import { isServiceRow, splitItemName } from './cell-text';
import { findHeader, lookupColumn, normalizeText, textColumnKinds } from './template-columns';
import {
  forgetRowItems,
  markFillAttempt,
  readTransferAttempt,
  writeTransferAttempt,
  type TransferAttempt,
} from './photo-rows';
import { computeSiteCost, pickPriceRange } from './site-price';
import { loadWorkbook, requireWorkbook, saveWorkbook } from './template-store';

/**
 * Перенос строк прайса (файл в чате или на диске) в шаблон сайта кодом, без прохода данных через
 * модель (срочное исправление 193). Модель называет файл, таблицу и сопоставление колонок;
 * строки читает и пишет код. Ответ - сводка и несколько строк для проверки: все строки в
 * контекст не возвращаются, поэтому предел ответа платформы не зависит от размера прайса.
 */

/** Строк источника за один вызов; остальные - следующим вызовом с firstRow из ответа. */
export const TRANSFER_ROWS_MAX = 10_000;
/** Позиций в одной записи книги внутри вызова: порции модель не видит. */
export const TRANSFER_CHUNK_ITEMS = 1_000;
/** Столбцов сопоставления: не больше ячеек одной позиции записи. */
export const TRANSFER_MAPPING_MAX = FILL_CELLS_PER_ITEM_MAX;
/**
 * Допустимая доля строк, которые не удалось перенести, в процентах. Выше - итог «перенос
 * неполный»: сотруднику называются цифры и причины, а не «готово».
 */
export const NOT_TRANSFERRED_MAX_PERCENT = 10;
/** Строк для проверки в ответе. */
export const TRANSFER_SAMPLE_ROWS = 5;
/** Не перенесённых строк в ответе подробно; остальные сведены по причинам. */
export const TRANSFER_FAILED_LISTED = 10;
/** Сколько заголовков столбцов источника показываем, когда названного нет. */
const HEADERS_LISTED_MAX = 30;
/** Предупреждений в ответе; остальные считаются. */
const WARNINGS_LISTED_MAX = 20;
/** Знаков значения в строке проверки. */
const SAMPLE_VALUE_MAX_CHARS = 80;
/** Знаков хэша содержимого файла чата для ключа кэша разбора. */
const CONTENT_HASH_CHARS = 32;
/** Ячеек цены, не разобранных как число, показываем примерами. */
const TRANSFER_PROBLEMS_LISTED = 5;
/** Копеек в рубле: цена с коэффициентом округляется до копейки. */
const KOPECKS = 100;
const PERCENT = 100;
const PERCENT_DIGITS = 10;

const columnRefSchema = z.union([z.string().min(1), z.number().int().min(0)]);

const mappingSchema = z.object({
  /**
   * Столбец источника: заголовок (точно или начало/часть, если подходит один) либо номер
   * столбца с 0 (первый столбец - 0).
   */
  from: columnRefSchema,
  /** Колонка шаблона: название из шапки или буква (как в fillTemplateRows). */
  to: z.string().min(1),
  /**
   * Коэффициент цены: значение столбца умножается на него и пишется числом (1 - число как есть).
   * Только для столбцов с ценой: «по запросу», диапазон и текст в ячейке не переносятся.
   * Не задан - значение пишется текстом, как в источнике (артикул, название).
   */
  multiplier: z.number().positive().finite().optional(),
});

/** Не больше колонок с одинаковыми значениями за вызов. */
const TRANSFER_CONSTANTS_MAX = 30;
/** Колонка стоимости для «по цене»: по заголовку шаблона. */
const COST_HEADER = /стоимост/iu;
const constantSchema = z.object({
  /** Колонка шаблона: заголовок или буква. */
  column: z.string().min(1),
  value: z.union([z.string().min(1), z.number().finite()]),
});

const inputSchema = z.object({
  workbookId: z.string().min(1),
  /** Имя файла в чате сотрудника (как в списке чата). Не нужно, если файл один или задан path. */
  file: z.string().min(1).optional(),
  /** Номер файла в списке чата (с 1), если по имени не выбрать. */
  fileIndex: z.number().int().min(1).optional(),
  /** Файл диска или присланный сотрудником: путь/идентификатор, как его отдали инструменты. */
  path: z.string().min(1).optional(),
  /** Номер таблицы в файле (лист) с 0. */
  tableIndex: z.number().int().min(0).default(0),
  /** Строк шапки в таблице источника. */
  headerRows: z.number().int().min(0).default(1),
  /**
   * Строка шаблона, с которой писать позиции подряд. Не задан - с первой свободной. Нужен для
   * повторного переноса с исправленным mapping: тот же startRow и overwrite=true исправляют
   * уже записанные строки, а не добавляют новые (startRow даёт targetRows прошлого ответа).
   */
  startRow: z.number().int().min(1).optional(),
  /** Первая строка источника для переноса (с 1, как в таблице); по умолчанию - после шапки. */
  firstRow: z.number().int().min(1).optional(),
  /** Последняя строка источника для переноса; по умолчанию - до конца таблицы. */
  lastRow: z.number().int().min(1).optional(),
  mapping: z.array(mappingSchema).min(1).max(TRANSFER_MAPPING_MAX),
  /**
   * Одинаковые значения для ВСЕХ переносимых строк (поставщик, упаковка, направления, вид
   * набора, тираж): колонка шаблона и значение, пишутся тем же вызовом, что и mapping. Значение
   * берётся из просьбы сотрудника, файла или прежних правил, не выдумывается. Колонка из
   * mapping здесь не нужна.
   */
  constantValues: z.array(constantSchema).max(TRANSFER_CONSTANTS_MAX).optional(),
  /**
   * Колонку «по цене» код ставит сам для каждой строки по её стоимости (колонка «Стоимость» из
   * mapping) и списку значений файла, функцией computeSitePrice. Нет подходящего интервала -
   * ячейка пуста и одна строка в предупреждении.
   */
  priceRangeByCost: z.boolean().default(false),
  /**
   * Цена поставщика уже с НДС: обязательно при priceRangeByCost, если в mapping нет колонки
   * «Стоимость» (стоимость строки считается кодом из цены поставщика).
   */
  priceIncludesVat: z.boolean().optional(),
  /**
   * Заменить непустые значения в шаблоне. По умолчанию нет: заполненные ячейки не трогаются.
   * Повторный перенос с исправленным сопоставлением разрешён и идёт с overwrite=true.
   */
  overwrite: z.boolean().default(false),
  /** Сотрудник ЯВНО просил заполнить нежёлтую колонку: тогда нужна цитата в requestQuote. */
  requestedByEmployee: z.boolean().default(false),
  requestQuote: z.string().optional(),
  /**
   * Сотрудник сам просил начать с середины прайса (firstRow пропускает строки с данными):
   * нужна цитата в startQuote. Отдельный признак: requestedByEmployee открывает запись в
   * нежёлтые колонки и перезапись, а пропуск строк их открывать не должен.
   */
  startRequestedByEmployee: z.boolean().default(false),
  startQuote: z.string().optional(),
  /**
   * Сотрудник сам просил закончить на `lastRow`, хотя ниже есть строки с данными: нужна цитата в
   * endQuote. Без этого ответ «не закончен» с nextRow: «все 200 строк» - оценка сотрудника, а
   * не граница (жалоба 4: в файле 214, перенесено 200).
   */
  endRequestedByEmployee: z.boolean().default(false),
  endQuote: z.string().optional(),
  /** Ставить менеджера и дату корректировки автоматически (по умолчанию да). */
  stampManager: z.boolean().default(true),
});
type Input = z.infer<typeof inputSchema>;

const failedSchema = z.object({
  /** Номер строки источника (с 1, как в таблице). */
  sourceRow: z.number().int(),
  reason: z.string(),
  message: z.string(),
});

const outputSchema = z.object({
  /**
   * ok - перенесено в пределах нормы; incomplete - не перенесено больше допустимой доли или
   * файл прочитан не целиком (в итоге назови цифры, не пиши «готово»); refused - ничего не
   * записано, причина в message.
   */
  status: z.enum(['ok', 'incomplete', 'refused']),
  message: z.string().optional(),
  workbookId: z.string().optional(),
  revision: z.number().int().optional(),
  source: z
    .object({
      name: z.string(),
      tableIndex: z.number().int(),
      tableName: z.string().optional(),
      /** Строк данных в таблице после шапки. */
      dataRows: z.number().int(),
      /** Первая и последняя строки источника, взятые в этом вызове. */
      firstRow: z.number().int(),
      lastRow: z.number().int(),
    })
    .optional(),
  /** Какой столбец источника в какую колонку шаблона пошёл. */
  mapping: z.array(z.object({ from: z.string(), to: z.string() })).optional(),
  /** Непустых строк источника в диапазоне (пустые и без значений не считаются). */
  rowsRead: z.number().int().optional(),
  rowsTransferred: z.number().int().optional(),
  rowsNotTransferred: z.number().int().optional(),
  /** Строки диапазона без значений в сопоставленных столбцах: не позиции, не ошибка. */
  emptyRows: z.number().int().optional(),
  /** Доля не перенесённых строк, %. */
  notTransferredPercent: z.number().optional(),
  cellsWritten: z.number().int().optional(),
  /** Не перенесённые строки: первые, остальные - в notTransferredByReason. */
  notTransferred: z.array(failedSchema).optional(),
  notTransferredByReason: z
    .array(z.object({ reason: z.string(), count: z.number().int() }))
    .optional(),
  /** Пропуски по ячейкам: причина и число (строка могла быть перенесена частично). */
  skippedByReason: z.array(z.object({ reason: z.string(), count: z.number().int() })).optional(),
  /** Несколько перенесённых строк: сверь с источником перед итогом. */
  sample: z
    .array(
      z.object({
        sourceRow: z.number().int(),
        row: z.number().int().nullable(),
        values: z.array(z.object({ column: z.string(), value: z.string() })),
      }),
    )
    .optional(),
  /** Строки шаблона, в которые легли позиции этого вызова (для повторного переноса). */
  targetRows: z.object({ first: z.number().int(), last: z.number().int() }).optional(),
  /** Ячейки, которые не удалось разобрать как цену и пропущены: причина, число, примеры. */
  cellProblems: z
    .object({
      count: z.number().int(),
      examples: z.array(z.object({ sourceRow: z.number().int(), column: z.string(), value: z.string() })),
    })
    .optional(),
  /** Перенос продолжается с этой строки источника (диапазон больше предела вызова). */
  nextRow: z.number().int().optional(),
  nextFreeRow: z.number().int().optional(),
  warnings: z.array(z.string()),
});
type Output = z.infer<typeof outputSchema>;

/** Отказ: ничего не записано, причина для сотрудника. */
function refused(message: string, warnings: string[] = []): Output {
  return { status: 'refused', message, warnings };
}

/** Источник из файла чата: байты читаются при разборе, ключ кэша - от содержимого. */
function chatSource(name: string, bytes: Uint8Array): PriceSource {
  const hash = createHash('sha256').update(bytes).digest('hex').slice(0, CONTENT_HASH_CHARS);
  return {
    path: `chat:${name}`,
    name,
    hash,
    kind: 'intake',
    read: () => Promise.resolve(bytes),
    meta: { source: 'intake', fileName: name, notes: [] },
  };
}

/**
 * Начала слов заголовка столбца с ценой (общий расширяемый список, регистр не важен, слово
 * ищется с начала: «наценка», «оценка», «процент» ценой не считаются). Столбец, из которого цена
 * умножается и пишется в шаблон, должен называться так: «Срок годности» или «Сумма» ценой не
 * считаются.
 */
export const PRICE_HEADER_WORDS: readonly string[] = [
  'цен', 'стоим', 'price', 'прайс', 'cost', 'опт', 'розн', 'ррц', 'мрц', 'тариф', 'ставк',
  'закуп', 'дилер', 'отпуск', 'базов', 'usd', 'eur', 'рубл',
];
/** Слова-сокращения цены, которые целым словом: «руб», «руб.», «₽» (но не «рубрика»). */
const PRICE_WHOLE_WORDS: readonly string[] = ['руб', 'rub'];
/** Начала слов заголовка, по которым столбец - не цена за единицу, если нет слов цены. */
const NOT_PRICE_WORDS: readonly string[] = [
  'сумм', 'итог', 'всего', 'срок', 'кол', 'масс', 'вес', 'артикул', 'штрих', 'нетто', 'брутто',
  'годност', 'годен', 'остат', 'наличи', 'упак', 'кратност', 'объ[её]м', 'мин\\.? ?заказ', 'заказ',
  'страна', 'qty', 'quantity', 'weight', 'shelf', 'total', 'amount', 'sku',
];
/** Слова заголовка цены, перекрывающие «не цена» («Цена, руб. (сумма)»). */
const STRONG_PRICE_WORDS: readonly string[] = ['цен', 'стоим', 'price', 'ррц', 'мрц', 'тариф'];
const WORD_START = '(?<![\\p{L}\\p{N}])';
const startsWord = (words: readonly string[]): RegExp =>
  new RegExp(`${WORD_START}(?:${words.join('|')})`, 'u');
const PRICE_START = startsWord(PRICE_HEADER_WORDS);
const STRONG_START = startsWord(STRONG_PRICE_WORDS);
const NOT_PRICE_START = startsWord(NOT_PRICE_WORDS);
const PRICE_WHOLE = new RegExp(
  `${WORD_START}(?:${PRICE_WHOLE_WORDS.join('|')})(?![\\p{L}])|₽`,
  'u',
);

/**
 * Заголовок ЯВНО не цена: слово количества, срока, суммы, массы, артикула и т.п. без слов цены.
 * Только по такому заголовку перенос отказывает; неясный заголовок даёт предупреждение.
 */
export function isClearlyNotPrice(header: string): boolean {
  const text = header.toLowerCase().trim();
  if (STRONG_START.test(text)) return false;
  return NOT_PRICE_START.test(text) || /^шт\.?$/.test(text);
}

/** Заголовок похож на цену; пустой заголовок решает вызывающий (нет шапки - нет оценки). */
export function looksLikePriceHeader(header: string): boolean {
  const text = header.toLowerCase();
  if (STRONG_START.test(text)) return true;
  if (NOT_PRICE_START.test(text)) return false;
  return PRICE_START.test(text) || PRICE_WHOLE.test(text);
}

/** Число в весе: с пробелом или nbsp в разряде тысяч и десятичной запятой или точкой. */
const WEIGHT_NUMBER = '(?:\\d{1,3}(?:[\\s\\u00a0]\\d{3})+|\\d+)(?:[.,]\\d+)?';
/** Вес или объём в ячейке: число (или «250/500», «250-300») с необязательной единицей. */
const WEIGHT_VALUE = new RegExp(
  `^${WEIGHT_NUMBER}(?:\\s*[-\u2013/]\\s*${WEIGHT_NUMBER})?` +
    '(?:\\s*(?:г|гр|кг|g|kg|мл|ml|л|l|шт)\\.?)?$',
  'iu',
);

export function isWeightText(text: string): boolean {
  return WEIGHT_VALUE.test(text.trim());
}
/** Колонка шаблона «вес» или «объём». */
const WEIGHT_TARGET = /(?<![\p{L}\p{N}])(?:вес|объ[её]м)(?![\p{L}])/iu;
/** Букв в латинском алфавите и код буквы A (имена столбцов источника). */
const LETTERS_COUNT = 26;
const LETTER_A = 65;
/** Артикул из одних нулей - служебная строка. */
const ZERO_SKU = /^0+(?:[.,]0+)?$/;
/** Номеров строк и артикулов в сообщении о пропущенных строках. */
const SKIPPED_ROWS_SHOWN = 10;

const HAS_QUOTES = /[«»"“”„]/u;
/** Сколько строк без кавычек и цены называется поимённо. */
const PLAIN_ROWS_SHOWN = 5;
/** Знаков названия в предупреждении о строке без кавычек и цены. */
const PLAIN_NAME_SHOWN = 60;

type SourceResult = { source: PriceSource; note?: string } | { refusal: Output };

/** Открыть файл-источник: диск или присланный сотрудником (общий открыватель прайсов) либо чат. */
async function openSource(
  input: Input,
  deps: SiteExportDeps,
  context: ToolContext,
): Promise<SourceResult> {
  if (input.path !== undefined) {
    if (deps.priceSources === undefined) {
      return { refusal: refused('Чтение файлов диска для переноса не подключено.') };
    }
    if (input.path.startsWith('mail:')) {
      return {
        refusal: refused(
          'Вложение письма для переноса не берётся: попроси сотрудника прислать файл в чат.',
        ),
      };
    }
    return { source: await openPriceSource(deps.priceSources, input.path, context) };
  }
  const file = await readChatFileBytes(deps, context, {
    name: input.file,
    index: input.fileIndex,
    // Прайс, присланный повторно под тем же именем: берётся новейший, сотруднику - предупреждение.
    newestOfSameName: true,
  });
  switch (file.status) {
    case 'ok':
      return {
        source: chatSource(file.name, file.bytes),
        ...(file.sameNameFiles === undefined
          ? {}
          : {
              note:
                `Файлов с именем ${file.name} в чате: ${file.sameNameFiles}, ` +
                'взят последний присланный.',
            }),
      };
    case 'not_configured':
      return { refusal: refused('Чтение файлов чата не подключено.') };
    case 'not_found':
      return {
        refusal: refused(
          file.available.length === 0
            ? 'В чате нет файлов: попроси сотрудника прислать прайс.'
            : `В чате нет такого файла. Есть: ${file.available.join('; ')}.`,
        ),
      };
    case 'ambiguous':
      return {
        refusal: refused(
          `В чате несколько подходящих файлов: ${file.candidates.join('; ')}. Назови file или ` +
            'fileIndex.',
        ),
      };
    case 'failed':
      return { refusal: refused(`Файл ${file.name} не прочитан: ${file.message}`) };
  }
}

/** Заголовок столбца источника: непустые ячейки строк шапки через пробел. */
/** Текст ячейки шапки для сравнения: регистр, пробелы и пунктуация не важны. */
function normalizedHeaderCell(text: string): string {
  return text
    .toLowerCase()
    .replace(/ё/gu, 'е')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

/** Слова шапки прайса: ячейка, начинающаяся с такого слова, не названием товара. */
const HEADER_WORD =
  /^(?:номенклатура|наименование|название|артикул|цена|ррц|стоимость|остаток|марка|вместе)(?: |$)/u;
/** Слишком длинная ячейка заголовком не считается (название товара, начатое тем же словом). */
const HEADER_CELL_MAX_WORDS = 5;

function headerWordLike(normal: string): boolean {
  return (
    normal !== '' &&
    normal.split(' ').length <= HEADER_CELL_MAX_WORDS &&
    HEADER_WORD.test(normal)
  );
}

function headerTextOf(table: readonly (readonly string[])[], headerRows: number, col: number): string {
  const parts: string[] = [];
  for (let row = 0; row < headerRows; row += 1) {
    const text = (table[row]?.[col] ?? '').replace(/\s+/g, ' ').trim();
    if (text !== '' && !parts.includes(text)) parts.push(text);
  }
  return parts.join(' ');
}

/** Заголовок столбца из ближайшей к данным непустой строки шапки (нижняя строка главнее). */
function nearestHeaderText(
  table: readonly (readonly string[])[],
  headerRows: number,
  col: number,
): string {
  for (let row = Math.min(headerRows, table.length) - 1; row >= 0; row -= 1) {
    const text = (table[row]?.[col] ?? '').replace(/\s+/g, ' ').trim();
    if (text !== '') return text;
  }
  return '';
}

/** Буква столбца источника по номеру с нуля: 0 - A, 26 - AA. */
function columnLetter(col: number): string {
  let letter = '';
  for (let n = col + 1; n > 0; n = Math.floor((n - 1) / LETTERS_COUNT)) {
    letter = String.fromCharCode(LETTER_A + ((n - 1) % LETTERS_COUNT)) + letter;
  }
  return letter;
}

/** Ширина таблицы: самая длинная строка (строки разбора бывают разной длины). */
function tableWidth(table: readonly (readonly string[])[]): number {
  return table.reduce((width, row) => Math.max(width, row.length), 0);
}

type ColumnResolution = { col: number; label: string } | { problem: string };

/** Столбец источника по заголовку или номеру; неоднозначное и отсутствующее - отказ с вариантами. */
function resolveSourceColumn(
  ref: string | number,
  headers: readonly string[],
): ColumnResolution {
  const listing = headers
    .slice(0, HEADERS_LISTED_MAX)
    .map((text, col) => `${col}: ${text === '' ? '(без заголовка)' : text}`)
    .join('; ');
  const tail = headers.length > HEADERS_LISTED_MAX ? '; ...' : '';
  if (typeof ref === 'number') {
    if (ref >= headers.length) {
      return { problem: `Столбца ${ref} нет в таблице (столбцов ${headers.length}).` };
    }
    return { col: ref, label: headers[ref] === '' ? `столбец ${ref}` : (headers[ref] ?? '') };
  }
  const wanted = normalizeText(ref);
  const norm = headers.map((text) => normalizeText(text));
  const pick = (matches: number[]): ColumnResolution | null => {
    if (matches.length === 0) return null;
    const [first] = matches;
    if (matches.length === 1 && first !== undefined) return { col: first, label: headers[first] ?? '' };
    return {
      problem:
        `Столбец «${ref}» подходит нескольким заголовкам источника: ` +
        `${matches.map((col) => `${col}: ${headers[col] ?? ''}`).join('; ')}. Назови номер столбца.`,
    };
  };
  const indexes = norm.map((_, col) => col);
  return (
    pick(indexes.filter((col) => norm[col] === wanted)) ??
    pick(indexes.filter((col) => wanted !== '' && (norm[col] ?? '').startsWith(wanted))) ??
    pick(indexes.filter((col) => wanted !== '' && (norm[col] ?? '').includes(wanted))) ?? {
      problem: `Столбца «${ref}» нет в таблице. Заголовки: ${listing}${tail}.`,
    }
  );
}

/** Значение ячейки источника для записи; пусто - null. */
function cellText(raw: string | undefined): string | null {
  const text = (raw ?? '').replace(/\u00a0/g, ' ').trim();
  return text === '' ? null : text;
}

/** Цена с коэффициентом, округлённая до копейки. */
function scaled(price: number, multiplier: number): number {
  return Math.round(price * multiplier * KOPECKS) / KOPECKS;
}

function shortValue(value: string): string {
  return value.length > SAMPLE_VALUE_MAX_CHARS ? `${value.slice(0, SAMPLE_VALUE_MAX_CHARS)}...` : value;
}

function countBy(reasons: readonly string[]): Array<{ reason: string; count: number }> {
  const counts = new Map<string, number>();
  for (const reason of reasons) counts.set(reason, (counts.get(reason) ?? 0) + 1);
  return [...counts.entries()]
    .sort(([, a], [, b]) => b - a)
    .map(([reason, count]) => ({ reason, count }));
}

/** Номеров служебных строк в предупреждении. */
const SERVICE_ROWS_SHOWN = 20;

const IMAGE_NAME = /\.(jpe?g|png|gif|webp|heic|bmp|tiff?)$/i;

/**
 * Форматы, которые переносом не берутся: честный отказ вместо угаданных строк. Старый xls и pdf
 * разбираются ненадёжно (границы таблиц, объединённые ячейки), фото прайса - только распознаванием.
 */
function formatRefusal(name: string): string | null {
  if (/\.xls$/i.test(name)) {
    return 'Старый формат .xls для переноса не берётся: попроси сотрудника пересохранить прайс ' +
      'в xlsx и прислать снова.';
  }
  if (/\.pdf$/i.test(name)) {
    return 'PDF для переноса не берётся (границы таблиц и строк в PDF ненадёжны): попроси ' +
      'прайс в xlsx или csv.';
  }
  if (IMAGE_NAME.test(name)) {
    return 'Фото прайса для переноса не берётся: попроси прайс файлом xlsx или csv.';
  }
  return null;
}

/** Ссылка записанной ячейки «лист!H12» -> буква и строка. */
function parseWrittenRef(ref: string): { sheet: string; letter: string; row: number } | null {
  const at = ref.lastIndexOf('!');
  const match = /^([A-Z]+)(\d+)$/.exec(ref.slice(at + 1));
  if (at < 0 || match === null) return null;
  return { sheet: ref.slice(0, at), letter: match[1] ?? '', row: Number(match[2]) };
}

/** Добавить пройденный диапазон источника к учёту, склеивая пересекающиеся и смежные. */
export function mergeCoverage(
  current: ReadonlyArray<{ source: string; first: number; last: number }>,
  source: string,
  first: number,
  last: number,
): Array<{ source: string; first: number; last: number }> {
  const others = current.filter((entry) => entry.source !== source);
  if (last < first) return [...current];
  const mine = current
    .filter((entry) => entry.source === source)
    .concat({ source, first, last })
    .sort((a, b) => a.first - b.first);
  const merged: Array<{ source: string; first: number; last: number }> = [];
  for (const entry of mine) {
    const tail = merged[merged.length - 1];
    if (tail !== undefined && entry.first <= tail.last + 1) tail.last = Math.max(tail.last, entry.last);
    else merged.push({ ...entry });
  }
  return [...others, ...merged];
}

/**
 * Очистить строки прошлой попытки, которых новая не записала: только ячейки из метки записанного.
 * Не удалось (книга изменилась) - ничего не трогаем и предупреждаем.
 */
async function clearStaleRows(
  deps: SiteExportDeps,
  context: ToolContext,
  workbookId: string,
  sheet: string,
  stale: readonly number[],
  // Метки, бывшие до этого вызова: их ячейки (дозаполнение прошлых ходов) не очищаются.
  keepMarks: ReadonlySet<string> = new Set(),
): Promise<string> {
  const loaded = await loadWorkbook(deps, workbookId);
  const rows = new Set(stale);
  const edits: Array<TemplateCellEdit & { letter: string }> = [];
  const dropped = new Set<string>();
  for (const ref of loaded.record.written) {
    const parsed = parseWrittenRef(ref);
    if (parsed === null || parsed.sheet !== sheet || !rows.has(parsed.row)) continue;
    if (keepMarks.has(ref)) continue;
    edits.push({ sheet: parsed.sheet, row: parsed.row, letter: parsed.letter, value: '' });
    dropped.add(ref);
  }
  const label = `${Math.min(...stale)}-${Math.max(...stale)}`;
  const labelled = new Set(edits.map((edit) => edit.row));
  const unlabelled = stale.filter((row) => !labelled.has(row));
  const unlabelledNote =
    unlabelled.length === 0
      ? ''
      : ` Нет метки записанного, не очищено (проверь): строки ${unlabelled.join(', ')}.`;
  if (edits.length === 0) {
    return `Строки прошлой попытки (${label}) не очищены: записанных ячеек в них не найдено.` +
      ' Проверь их.';
  }
  try {
    const cleared = await requireWorkbook(deps).writeCells({
      bytes: loaded.bytes,
      edits,
      signal: context.signal,
    });
    await saveWorkbook(
      deps,
      workbookId,
      {
        ...loaded.record,
        bytes: cleared.bytes,
        revision: loaded.record.revision + 1,
        written: loaded.record.written.filter((ref) => !dropped.has(ref)),
      },
      loaded.record.revision,
      context.threadId,
    );
    await forgetRowItems(deps, workbookId, stale);
  } catch (error) {
    if (error instanceof DomainError) {
      return `Строки прошлой попытки (${label}) не очищены: ${error.message}${unlabelledNote}`;
    }
    throw error;
  }
  return (
    `Строки прошлой попытки заменены: очищены лишние строки ${label} ` +
    `(${edits.length} ячеек).${unlabelledNote}`
  );
}

export const transferTemplateRows = defineTool<Input, Output, SiteExportDeps>({
  name: 'transferTemplateRows',
  description:
    'ОСНОВНОЙ способ заполнить шаблон данными из файла или прайса: все позиции одним вызовом, ' +
    'без вопросов («заполни шаблон из прайса» = ВСЕ строки; спрашивать, загружать ли ' +
    'остальные, запрещено). Перенести строки прайса из файла (xlsx, csv, docx; файл чата по ' +
    'file/fileIndex или path) ' +
    'в рабочую книгу workbookId КОДОМ, без передачи данных через тебя. Ты задаёшь только ' +
    'таблицу (tableIndex, headerRows) и mapping [{from: заголовок или номер столбца источника, ' +
    'to: колонка шаблона}]; строки читает и пишет код по тем же правилам, что fillTemplateRows ' +
    '(жёлтые колонки, списки, защита, чужие ячейки не затираются: overwrite=false). Используй ' +
    'ВМЕСТО fillTemplateRows, когда данные уже лежат в файле, особенно от 50 строк. Не ' +
    'подтверждай сопоставление у сотрудника: спрашивай только когда нет колонки названия или ' +
    'цены либо подходят несколько равных столбцов. Цену переноси с mapping.multiplier ' +
    '(коэффициент ×k, 1 - как есть; результат числом); артикул и название - без multiplier. ' +
    'Одинаковые для всех строк значения (поставщик, упаковка, направления, вид набора, тираж) ' +
    'передавай ЗДЕСЬ в constantValues [{column, value}], а не порциями через fillTemplateRows: ' +
    'значения бери из просьбы сотрудника, файла или прежних правил, не выдумывай. Колонку «по ' +
    'цене» ставит код: priceRangeByCost=true; берётся «Стоимость» строки из mapping, иначе ' +
    'считается из цены поставщика, и тогда нужен priceIncludesVat (определи сам по файлу). ' +
    'Файлы xls, pdf и фото прайса не берутся: код ответит отказом. Ответ - сводка: rowsRead, rowsTransferred, ' +
    'rowsNotTransferred с причинами, sample (несколько строк для сверки с источником), nextRow ' +
    `(диапазон длиннее ${TRANSFER_ROWS_MAX} строк - сразу повтори с firstRow=nextRow, ничего не ` +
    'спрашивая у сотрудника; так же при lastRow, за которым остались строки с данными: «все 200 ' +
    'строк» от сотрудника - оценка, lastRow по ней не ставь). status ' +
    `incomplete (не перенесено больше ${NOT_TRANSFERRED_MAX_PERCENT}% строк или файл прочитан ` +
    'не целиком): в итоге назови цифры и причины, «готово» не пиши. Исправленное сопоставление - ' +
    'повторный вызов с тем же startRow (targetRows.first прошлого ответа) и overwrite=true. ' +
    'Перечисли в итоге, какие столбцы куда пошли.',
  inputSchema,
  outputSchema,
  async execute(input, deps, context) {
    assertEmployeeChatTurn(context);
    const workbook = requireWorkbook(deps);
    const warnings: string[] = [];

    // 1. Колонки шаблона: до чтения файла, чтобы ошибка названия не стоила разбора.
    const loaded = await loadWorkbook(deps, input.workbookId);
    // Попытка заполнить книгу отмечается до разбора файла: отказ тоже попытка (см. отправку).
    await markFillAttempt(deps, input.workbookId, context.turnNumber);
    const structure = await workbook.inspect({
      bytes: loaded.bytes,
      headerRow: loaded.record.headerRow,
      signal: context.signal,
    });
    const targets: TemplateHeader[] = [];
    for (const entry of input.mapping) {
      const found = lookupColumn(structure.headers, entry.to);
      if (found.status === 'ok') {
        targets.push(found.header);
        continue;
      }
      return refused(
        found.status === 'ambiguous'
          ? `Колонка шаблона «${entry.to}» подходит нескольким: ${found.candidates.join('; ')}. ` +
              'Назови точнее.'
          : `Колонки шаблона «${entry.to}» нет в шапке. Возьми названия из readTemplateStructure.`,
      );
    }
    if (new Set(targets.map((header) => header.letter)).size !== targets.length) {
      return refused('Две записи mapping ведут в одну колонку шаблона: сопоставление неоднозначно.');
    }
    // НДС нужен только когда стоимость считается кодом из цены поставщика, то есть колонки
    // «Стоимость» в mapping нет.
    const hasCostMapped = input.mapping.some(
      (entry, index) =>
        entry.multiplier !== undefined && COST_HEADER.test(targets[index]?.text ?? ''),
    );
    if (input.priceRangeByCost && !hasCostMapped && input.priceIncludesVat === undefined) {
      return refused(
        'priceRangeByCost без колонки «Стоимость» в mapping требует priceIncludesVat (цена ' +
          'поставщика с НДС или без): определи по файлу и материалу, как для computeSitePrice. ' +
          'Ничего не записано.',
      );
    }
    // Колонки одинаковых значений: те же правила поиска колонки, что у mapping.
    const constants: Array<{ header: TemplateHeader; value: string | number }> = [];
    for (const entry of input.constantValues ?? []) {
      const found = lookupColumn(structure.headers, entry.column);
      if (found.status !== 'ok') {
        return refused(
          found.status === 'ambiguous'
            ? `Колонка шаблона «${entry.column}» (constantValues) подходит нескольким: ` +
                `${found.candidates.join('; ')}. Назови точнее.`
            : `Колонки шаблона «${entry.column}» (constantValues) нет в шапке.`,
        );
      }
      const letter = found.header.letter;
      if (
        targets.some((header) => header.letter === letter) ||
        constants.some((item) => item.header.letter === letter)
      ) {
        return refused(
          `Колонка «${entry.column}» уже в mapping или constantValues: значение задано дважды.`,
        );
      }
      constants.push({ header: found.header, value: entry.value });
    }

    // 2. Источник и его таблица (общий открыватель и разбор с кэшем из агента прайсов).
    const opened = await openSource(input, deps, context);
    if ('refusal' in opened) return opened.refusal;
    const { source } = opened;
    if (opened.note !== undefined) warnings.push(opened.note);
    const unsupported = formatRefusal(source.name);
    if (unsupported !== null) return refused(unsupported);
    if (deps.parser === undefined) return refused('Разбор файлов не подключён.');
    let parsed: ParsedDocument;
    try {
      parsed = await parseSource(deps.parser, source, deps.priceSources?.turnScope);
    } catch (error) {
      // Формат, который парсер не читает, - отказ с его текстом; сбои и отмена идут выше.
      if (error instanceof DomainError && error.code === 'invalid_input') {
        return refused(`Файл ${source.name} не разобран: ${error.message}`);
      }
      throw error;
    }
    if (parsed.needsOcr) {
      return refused(
        'В файле нет текстового слоя (скан или фото): перенос невозможен, попроси прайс в ' +
          'xlsx или csv.',
      );
    }
    warnings.push(...parsed.warnings, ...hiddenTableWarnings(parsed, input.tableIndex));
    const table = parsed.tables[input.tableIndex];
    if (table === undefined) {
      return refused(
        `В файле нет таблицы ${input.tableIndex} (всего ${parsed.tables.length}).`,
        warnings,
      );
    }

    // 3. Столбцы источника.
    const width = tableWidth(table);
    const headers = Array.from({ length: width }, (_, col) =>
      headerTextOf(table, input.headerRows, col),
    );
    const columns: Array<{
      col: number;
      label: string;
      target: TemplateHeader;
      multiplier: number | undefined;
    }> = [];
    for (const [position, entry] of input.mapping.entries()) {
      const resolved = resolveSourceColumn(entry.from, headers);
      const target = targets[position];
      if ('problem' in resolved) return refused(resolved.problem, warnings);
      if (target === undefined) continue;
      columns.push({ ...resolved, target, multiplier: input.mapping[position]?.multiplier });
    }
    if (new Set(columns.map((item) => item.col)).size !== columns.length) {
      warnings.push('Один столбец источника идёт в несколько колонок шаблона.');
    }
    // 4. Строки: диапазон, пустые не считаем, значения собирает код.
    const dataRows = Math.max(0, table.length - input.headerRows);
    const firstRow = Math.max(input.firstRow ?? input.headerRows + 1, input.headerRows + 1);
    const lastWanted = Math.min(input.lastRow ?? table.length, table.length);
    const lastRow = Math.min(lastWanted, firstRow + TRANSFER_ROWS_MAX - 1);
    const nextRow = lastRow < lastWanted ? lastRow + 1 : undefined;
    // Повторный перенос из того же источника в том же ходе заменяет прошлую попытку, а не
    // добавляет строки: без firstRow (продолжение диапазона) и с тем же началом.
    const nameLetter = findHeader(structure.headers, 'name')?.letter;
    const sourceKey = `${source.name}:${source.hash}:${input.tableIndex}`;
    const prev = await readTransferAttempt(deps, input.workbookId);
    const sameTurn =
      prev !== null && prev.turnNumber === context.turnNumber && prev.source === sourceKey;
    const prevFirst =
      prev === null || prev.rows.length === 0 ? undefined : (prev.startRow ?? Math.min(...prev.rows));
    const isRetry =
      sameTurn &&
      input.firstRow === undefined &&
      prevFirst !== undefined &&
      (input.startRow === undefined || input.startRow === prevFirst);
    const startRow = isRetry ? prevFirst : input.startRow;
    // Строка книги привязана к строке источника (срочная 71): уже перенесённая в этом ходе строка
    // источника пишется в ТУ ЖЕ строку книги при любых headerRows и firstRow. Решает не текст
    // ячеек (сервис отдаёт строки книги не целиком), а пары прошлых попыток.
    const boundRows = new Map<number, number>(
      sameTurn && !isRetry && prev !== null ? prev.pairs : [],
    );
    // Новые строки при привязанных и явном startRow: следующая свободная от startRow, мимо
    // привязанных строк и уже выданных в этом вызове (ordinal тут затёр бы чужую строку).
    const takenRows = new Set<number>(boundRows.values());
    // Не раньше строки после последней привязанной: ниже могут лежать примеры шаблона и чужие
    // строки (стенд partial_then_rest: startRow=12 вёл на строки-примеры 12-14).
    let freeCursor = Math.max(
      startRow ?? 0,
      boundRows.size === 0 ? 0 : Math.max(...boundRows.values()) + 1,
    );
    const nextUnboundRow = (): number => {
      while (takenRows.has(freeCursor)) freeCursor += 1;
      takenRows.add(freeCursor);
      return freeCursor;
    };
    // Перезапись чужих и ручных ячеек при повторе не включается: свои ячейки (метка записанного)
    // перезаписываются и так, всё остальное требует явного overwrite от сотрудника.
    const overwrite = input.overwrite;
    const attemptNumber = sameTurn && prev !== null ? prev.attempt + 1 : 1;
    const nameColumn = columns.find(
      (item) => item.multiplier === undefined && item.target.letter === nameLetter,
    );
    const priceColumns = columns.filter((item) => item.multiplier !== undefined);
    const skuLetter = findHeader(structure.headers, 'sku')?.letter;
    const skuColumn = columns.find((item) => item.target.letter === skuLetter);
    // Строка похожа на данные: название и число в столбце цены (в шапке и в пропущенных строках).
    const dataLike = (rowNumber: number): boolean => {
      if (nameColumn === undefined || priceColumns.length === 0) return false;
      const row = table[rowNumber - 1] ?? [];
      const name = cellText(row[nameColumn.col]);
      // Строка нумерации столбцов шапки («1 2 3») без букв в названии - не данные.
      if (name === null || !/\p{L}/u.test(name)) return false;
      return priceColumns.some((item) => {
        const text = cellText(row[item.col]);
        return text !== null && parsePrice(text) !== null;
      });
    };
    const describeRows = (rows: readonly number[]): string =>
      rows
        .slice(0, SKIPPED_ROWS_SHOWN)
        .map((rowNumber) => {
          const sku = skuColumn === undefined ? null : cellText((table[rowNumber - 1] ?? [])[skuColumn.col]);
          return sku === null ? `${rowNumber}` : `${rowNumber} (артикул ${sku})`;
        })
        .join(', ') + (rows.length > SKIPPED_ROWS_SHOWN ? ' и др.' : '');
    const headRows = Array.from({ length: Math.min(input.headerRows, table.length) }, (_, i) => i + 1)
      .filter(dataLike);
    if (headRows.length > 0) {
      return refused(
        `headerRows=${input.headerRows} захватывает строки с данными (строки источника ` +
          `${describeRows(headRows)}): они стали бы шапкой и не перенеслись. Укажи headerRows ` +
          'без этих строк. Ничего не записано.',
        warnings,
      );
    }
    // Цена: отказ только при явно не ценовом заголовке (количество, срок, сумма, масса, артикул);
    // неясный, пустой или повторённый объединённой ячейкой заголовок - предупреждение, запись идёт.
    // Заголовок столбца - склейка всех непустых строк шапки («Цена» над «с НДС», «Опт» над «Цена»).
    const headerList = (): string =>
      headers.map((text, col) => `${col}: ${text.replace(/\s+/g, ' ').trim()}`).join('; ');
    const unconfirmed: string[] = [];
    for (const item of columns) {
      if (item.multiplier === undefined && !looksLikePriceHeader(item.target.text)) continue;
      const head = (headers[item.col] ?? '').replace(/\s+/g, ' ').trim();
      // Нижняя (ближайшая к данным) строка главнее: «Цены на 01.12» над «Срок годности» - не цена.
      const near = nearestHeaderText(table, input.headerRows, item.col);
      const notPrice = near !== '' && isClearlyNotPrice(near) ? near : head;
      if (notPrice === head && looksLikePriceHeader(head)) continue;
      if (notPrice !== '' && isClearlyNotPrice(notPrice)) {
        return refused(
          `Столбец ${item.col} «${notPrice}» не цена (заголовок про количество, срок, сумму, массу ` +
            `или артикул): в «${item.target.text}» ничего не записано. Укажи столбец с ценой ` +
            `из списка заголовков: ${headerList()}.`,
          warnings,
        );
      }
      unconfirmed.push(columnLetter(item.col));
    }
    if (unconfirmed.length > 0) {
      warnings.push(
        `Заголовок цены не подтверждён: столбец ${unconfirmed.join(', ')} (headerRows=` +
          `${input.headerRows}); проверь, что это цена за единицу.`,
      );
    }

    // Пройденные раньше строки этого источника (в любом ходе): переносчик их уже видел, в том
    // числе осознанно пропустил (служебные, дубли, нулевой артикул), поэтому отказа они не дают.
    const covered = (prev?.coverage ?? []).filter((entry) => entry.source === sourceKey);
    const wasPassed = (rowNumber: number): boolean =>
      covered.some((entry) => rowNumber >= entry.first && rowNumber <= entry.last);
    const isDeliberateSkip = (rowNumber: number): boolean => {
      const row = table[rowNumber - 1] ?? [];
      const filled = columns
        .map((item) => cellText(row[item.col]))
        .filter((value): value is string => value !== null);
      const sku = skuColumn === undefined ? null : cellText(row[skuColumn.col]);
      return isServiceRow(filled) || (sku !== null && ZERO_SKU.test(sku));
    };
    const hasNameText = (rowNumber: number): boolean =>
      nameColumn !== undefined && cellText((table[rowNumber - 1] ?? [])[nameColumn.col]) !== null;
    const skippedBefore = Array.from(
      { length: Math.max(0, firstRow - input.headerRows - 1) },
      (_, i) => input.headerRows + 1 + i,
    ).filter(
      (rowNumber) => dataLike(rowNumber) && !wasPassed(rowNumber) && !isDeliberateSkip(rowNumber),
    );
    if (skippedBefore.length > 0) {
      const quote = (input.startQuote ?? '').trim();
      if (!(input.startRequestedByEmployee && quote !== '')) {
        return refused(
          `firstRow=${firstRow} пропускает строки с данными (строки источника ` +
            `${describeRows(skippedBefore)}), которые код ещё не обрабатывал. Укажи firstRow ` +
            'без пропуска или перенеси их отдельно; если сотрудник сам просил начать с этой ' +
            'строки, передай startRequestedByEmployee=true и цитату в startQuote. Ничего не записано.',
          warnings,
        );
      }
      warnings.push(
        `Строки источника ${skippedBefore[0]}-${skippedBefore[skippedBefore.length - 1]} ` +
          `(с данными ${skippedBefore.length}) не переносились: по просьбе сотрудника перенос ` +
          `начат со строки ${firstRow}.`,
      );
    }
    // Обрыв `lastRow` посреди прайса (жалоба 4: «все 200 строк», в файле 214): строки с данными
    // ниже него не остаются молча - ответ «не закончен» с продолжением, как у длинного диапазона.
    // Порционный перенос (lastRow, затем firstRow) этим не ломается: продолжение и так нужно.
    let cutAt: number | undefined;
    const cutQuote = (input.endQuote ?? '').trim();
    if (
      input.lastRow !== undefined &&
      lastWanted < table.length &&
      !(input.endRequestedByEmployee && cutQuote !== '')
    ) {
      cutAt = Array.from({ length: table.length - lastWanted }, (_, i) => lastWanted + 1 + i).find(
        (rowNumber) =>
          (dataLike(rowNumber) || hasNameText(rowNumber)) &&
          !wasPassed(rowNumber) &&
          !isDeliberateSkip(rowNumber),
      );
    }
    // Строки шапки среди данных (жалоба: headerRows=1 при шапке в 4 строки, одна строка шапки
    // ушла в шаблон как товар): в начале диапазона строка с текстом заголовка в столбце названия,
    // артикула или цены и без числа в столбце цены - шапка, а не товар.
    const headerLikeTexts = (rowNumber: number): boolean => {
      const row = table[rowNumber - 1] ?? [];
      const watched = columns
        .filter(
          (item) =>
            item.multiplier !== undefined ||
            item.target.letter === nameLetter ||
            item.target.letter === skuLetter,
        )
        .map((item) => ({ item, text: cellText(row[item.col]) }));
      const looksHeader = (item: { col: number }, text: string): boolean => {
        const normal = normalizedHeaderCell(text);
        const own = normalizedHeaderCell(headers[item.col] ?? '');
        return headerWordLike(normal) || (normal !== '' && normal === own);
      };
      // Заголовок с числом («РРЦ 2026», «Цена с 01.12») числом цены не считается.
      const hasPrice = watched.some(
        ({ item, text }) =>
          item.multiplier !== undefined &&
          text !== null &&
          parsePrice(text) !== null &&
          !looksHeader(item, text),
      );
      if (hasPrice) return false;
      return watched.some(({ item, text }) => text !== null && looksHeader(item, text));
    };
    const headerRowsInData: number[] = [];
    // Только если до диапазона в источнике не было строк с данными: у продолжения (firstRow
    // в глубине прайса) шапки быть не может, товар «Марка...» без цены не должен пропасть.
    let leadingRows = !Array.from(
      { length: Math.max(0, firstRow - input.headerRows - 1) },
      (_, i) => input.headerRows + 1 + i,
    ).some(dataLike);
    const items: FillItem[] = [];
    const sourceRows: number[] = [];
    // Строки, где ни одна ячейка не разобрана как цена: в запись не идут, считаются не перенесёнными.
    const unparsed: Array<{ sourceRow: number; reason: string; message: string }> = [];
    const problems: Array<{ sourceRow: number; column: string; value: string }> = [];
    let problemCount = 0;
    let emptyRows = 0;
    let ordinal = 0;
    // Название позиции - часть ячейки до нумерованного состава (вместе с весом); состав идёт в
    // «Описание», если колонка есть и не сопоставлена вручную, иначе о нём предупреждение (.65).
    const descriptionHeader = structure.headers.find(
      (header) => textColumnKinds(structure.headers).kinds.get(header.letter) === 'description',
    );
    const descriptionMapped = columns.some(
      (item) => item.target.letter === descriptionHeader?.letter,
    );
    // Служебные строки прайса (итоги, нули) в шаблон не идут; номера - в предупреждение.
    const serviceRows: number[] = [];
    // Строки с названием без кавычек и без цены: фото каталога им не выдаётся (нет текста в
    // кавычках), цены нет - переносятся как есть, номера идут в предупреждение.
    const plainRows: Array<{ row: number; name: string }> = [];
    const hasPriceColumn = columns.some((item) => item.multiplier !== undefined);
    let lostComposition = 0;
    let weightBad = 0;
    for (let rowNumber = firstRow; rowNumber <= lastRow; rowNumber += 1) {
      const row = table[rowNumber - 1] ?? [];
      const cells: FillItem['cells'] = [];
      let present = 0;
      const filledValues = columns
        .map((item) => cellText(row[item.col]))
        .filter((value): value is string => value !== null);
      if (isServiceRow(filledValues)) {
        serviceRows.push(rowNumber);
        continue;
      }
      if (leadingRows && filledValues.length > 0) {
        if (headerLikeTexts(rowNumber)) {
          headerRowsInData.push(rowNumber);
          continue;
        }
        leadingRows = false;
      }
      let nameText: string | undefined;
      let priced = false;
      // Непонятые цены строки учитываются, только если строка не окажется служебной.
      const rowProblems: Array<{ sourceRow: number; column: string; value: string }> = [];
      for (const item of columns) {
        const text = cellText(row[item.col]);
        if (text === null) continue;
        present += 1;
        const multiplier = item.multiplier;
        if (multiplier !== undefined && parsePrice(text) !== null) priced = true;
        if (multiplier === undefined && item.target.letter === nameLetter) {
          const { name, rest } = splitItemName(text);
          nameText = name;
          cells.push({ column: item.target.text, value: name });
          if (rest !== '' && descriptionHeader !== undefined && !descriptionMapped) {
            cells.push({ column: descriptionHeader.text, value: rest });
          } else if (rest !== '') {
            lostComposition += 1;
          }
          continue;
        }
        if (multiplier === undefined && WEIGHT_TARGET.test(item.target.text) && !isWeightText(text)) {
          weightBad += 1;
          continue;
        }
        if (multiplier === undefined) {
          cells.push({ column: item.target.text, value: text });
          continue;
        }
        const price = parsePrice(text);
        if (price === null) {
          rowProblems.push({
            sourceRow: rowNumber,
            column: item.target.text,
            value: shortValue(text),
          });
          continue;
        }
        cells.push({ column: item.target.text, value: scaled(price, multiplier) });
      }
      if (present === 0) {
        emptyRows += 1;
        continue;
      }
      // Колонка названия сопоставлена, а название пусто, либо артикул из нулей: служебная строка.
      const zeroSku = skuColumn !== undefined && ZERO_SKU.test(cellText(row[skuColumn.col]) ?? '-');
      if ((nameColumn !== undefined && nameText === undefined) || zeroSku) {
        serviceRows.push(rowNumber);
        continue;
      }
      for (const problem of rowProblems) {
        problemCount += 1;
        if (problems.length < TRANSFER_PROBLEMS_LISTED) problems.push(problem);
      }
      if (hasPriceColumn && !priced && nameText !== undefined && !HAS_QUOTES.test(nameText)) {
        plainRows.push({ row: rowNumber, name: nameText });
      }
      if (cells.length === 0) {
        unparsed.push({
          sourceRow: rowNumber,
          reason: 'not_a_price',
          message: 'Значение цены не число (по запросу, диапазон или текст): строка не перенесена.',
        });
        continue;
      }
      items.push({
        ...(boundRows.has(rowNumber)
          ? { row: boundRows.get(rowNumber) as number }
          : startRow !== undefined
            ? { row: boundRows.size === 0 ? startRow + ordinal : nextUnboundRow() }
            : {}),
        cells,
      });
      sourceRows.push(rowNumber);
      ordinal += 1;
    }
    if (headerRowsInData.length > 0) {
      warnings.push(
        `Строки шапки не перенесены как товары: ${describeRows(headerRowsInData)} (headerRows=` +
          `${input.headerRows} меньше, чем строк в шапке файла).`,
      );
    }
    if (serviceRows.length > 0) {
      warnings.push(
        `Служебные строки не перенесены (итоги, пустое название или нулевой артикул): ` +
          `${serviceRows.length} ` +
          `(строки прайса ${serviceRows.slice(0, SERVICE_ROWS_SHOWN).join(', ')}` +
          `${serviceRows.length > SERVICE_ROWS_SHOWN ? ' и др.' : ''}).`,
      );
    }
    for (const entry of plainRows.slice(0, PLAIN_ROWS_SHOWN)) {
      const shown = entry.name.length > PLAIN_NAME_SHOWN
        ? `${entry.name.slice(0, PLAIN_NAME_SHOWN)}...`
        : entry.name;
      warnings.push(
        `Строка ${entry.row} «${shown}»: название без кавычек и без цены, перенесена как есть.`,
      );
    }
    if (plainRows.length > PLAIN_ROWS_SHOWN) {
      warnings.push(
        `Ещё строк с названием без кавычек и без цены: ${plainRows.length - PLAIN_ROWS_SHOWN}.`,
      );
    }
    if (weightBad > 0) {
      warnings.push(
        `Значение веса или объёма не число (состав или текст) в ${weightBad} ячейках: не записано.`,
      );
    }
    if (lostComposition > 0) {
      warnings.push(
        `Состав из названия не перенесён (нет свободной колонки «Описание»): ${lostComposition}.`,
      );
    }
    const sourceInfo = {
      name: source.name,
      tableIndex: input.tableIndex,
      ...(parsed.tableNames?.[input.tableIndex] === undefined
        ? {}
        : { tableName: parsed.tableNames[input.tableIndex] }),
      dataRows,
      firstRow,
      lastRow,
    };
    const mappingInfo = columns.map((item) => ({
      from: `${item.col}: ${item.label}`,
      to: item.multiplier === undefined ? item.target.text : `${item.target.text} (×${item.multiplier})`,
    }));
    if (items.length === 0) {
      return {
        ...refused(
          unparsed.length > 0
            ? `Ни одна цена не распознана как число (${unparsed.length} строк): проверь столбец цены.`
            : 'В выбранных строках нет значений в сопоставленных столбцах: проверь tableIndex, ' +
                'headerRows, диапазон и mapping.',
          warnings,
        ),
        source: sourceInfo,
        mapping: mappingInfo,
      };
    }

    // Одинаковые значения и «по цене» добавляются ячейками к каждой позиции: запись и проверки
    // (списки, защита, чужие ячейки без overwrite) делает то же ядро, одним вызовом.
    for (const item of items) {
      for (const constant of constants) {
        item.cells.push({ column: constant.header.text, value: constant.value });
      }
    }
    if (input.priceRangeByCost) {
      const rangeHeader = findHeader(structure.headers, 'price_range');
      const priced = columns.filter((item) => item.multiplier !== undefined);
      const costHeader = priced.find((item) => COST_HEADER.test(item.target.text))?.target;
      // Без колонки «Стоимость» берётся цена поставщика: первая сопоставленная ценовая колонка.
      const supplierHeader = costHeader === undefined ? priced[0]?.target : undefined;
      const labels = rangeHeader?.allowedValues ?? [];
      if (rangeHeader === undefined || labels.length === 0) {
        warnings.push('Колонка «по цене» со списком значений не найдена: диапазон не проставлен.');
      } else {
        const numberAt = (item: FillItem, header: TemplateHeader | undefined): number | null => {
          const value = item.cells.find((cell) => cell.column === header?.text)?.value;
          return typeof value === 'number' ? value : null;
        };
        let noCost = 0;
        let noInterval = 0;
        for (const item of items) {
          let cost = numberAt(item, costHeader);
          if (cost === null && costHeader === undefined) {
            const supplier = numberAt(item, supplierHeader);
            const withVat = input.priceIncludesVat === true;
            cost = supplier === null ? null : computeSiteCost(supplier, withVat);
          }
          if (cost === null) {
            noCost += 1;
            continue;
          }
          const choice = pickPriceRange(cost, labels);
          if (choice.status === 'ok') {
            item.cells.push({ column: rangeHeader.text, value: choice.value });
          } else {
            noInterval += 1;
          }
        }
        if (noCost > 0) {
          warnings.push(`По цене не заполнено: нет стоимости для ${noCost} строк.`);
        }
        if (noInterval > 0) {
          warnings.push(
            `По цене не заполнено: стоимость не попала в интервалы списка (${noInterval} строк).`,
          );
        }
      }
    }

    // 5. Запись общим ядром fillTemplateRows порциями ВНУТРИ кода: правила шаблона едины, а
    // продолжать за порциями модель не должна и сотрудника про «остальные» не спрашивает.
    const itemsWithWrites = new Set<number>();
    const firstSkip = new Map<number, { reason: string; message: string }>();
    const nameBlocked = new Set<number>();
    const writtenBefore = new Set((await loadWorkbook(deps, input.workbookId)).record.written);
    const rowOfItem: Array<number | null> = [];
    const cellReasons = new Map<string, number>();
    const notInListColumns = new Map<string, number>();
    let cellsWritten = 0;
    let revision: number | undefined;
    let nextFreeRow: number | undefined;
    let stoppedAt: number | undefined;
    for (let start = 0; start < items.length; start += TRANSFER_CHUNK_ITEMS) {
      let result: Awaited<ReturnType<typeof runFill>>;
      try {
        result = await runFill(
          {
            workbookId: input.workbookId,
            items: items.slice(start, start + TRANSFER_CHUNK_ITEMS),
            requestedByEmployee: input.requestedByEmployee,
            requestQuote: input.requestQuote,
            confirmedByEmployee: false,
            overwrite,
            stampManager: input.stampManager,
          },
          deps,
          context,
        );
      } catch (error) {
        // Первая порция - ошибка наружу (ничего не записано); позже - честная остановка: что
        // записано, то записано, продолжение с места остановки.
        if (start === 0 || !(error instanceof DomainError)) throw error;
        stoppedAt = start;
        warnings.push(`Перенос остановлен на строке источника ${sourceRows[start] ?? 0}: ${error.message}`);
        break;
      }
      const { output, detail } = result;
      // Значение вне списка колонки даёт предупреждение на каждую строку: сводим до одного на
      // колонку (число строк в тексте).
      for (const warning of output.warnings) {
        const listed = /^Строка \d+, «(.+?)»: «(.+?)» нет в списке файла/u.exec(warning);
        if (listed?.[1] === undefined) warnings.push(warning);
        else notInListColumns.set(listed[1], (notInListColumns.get(listed[1]) ?? 0) + 1);
      }
      for (const skip of detail.skips) {
        if (skip.reason === 'not_in_list') {
          notInListColumns.set(skip.column, (notInListColumns.get(skip.column) ?? 0) + 1);
        }
      }
      for (const index of detail.itemsWithWrites) itemsWithWrites.add(start + index);
      for (const skip of detail.skips) {
        const global = start + skip.itemIndex;
        // Название не записано, потому что строка книги занята: позиция не перенесена, даже
        // если в ту же строку попали другие ячейки (вес, цена).
        if (skip.reason === 'cell_not_empty' && skip.column === nameColumn?.target.text) {
          nameBlocked.add(global);
          firstSkip.set(global, { reason: skip.reason, message: skip.message });
        }
        if (!firstSkip.has(global)) {
          firstSkip.set(global, { reason: skip.reason, message: skip.message });
        }
      }
      output.rows.forEach((entry, index) => {
        rowOfItem[start + index] = entry.row;
      });
      for (const entry of output.skippedByReason) {
        cellReasons.set(entry.reason, (cellReasons.get(entry.reason) ?? 0) + entry.count);
      }
      cellsWritten += output.written;
      revision = output.revision;
      nextFreeRow = output.nextFreeRow ?? nextFreeRow;
    }
    for (const [column, count] of notInListColumns) {
      warnings.push(
        `Колонка «${column}»: значение нет в списке файла (строк ${count}); не записано или ` +
          'записано как назвал сотрудник, сайт может не принять.',
      );
    }
    const skippedByReason = [...cellReasons.entries()]
      .sort(([, a], [, b]) => b - a)
      .map(([reason, count]) => ({ reason, count }));
    const stoppedRow = stoppedAt === undefined ? undefined : sourceRows[stoppedAt];
    // Учёт попытки и очистка строк прошлой попытки: только строки шаблона, которым соответствуют
    // перечитанные повтором строки источника (по парам), только при завершённой замене и только
    // ячейки, записанные самим агентом (метка записанного). Чужие и ручные правки, а также строки
    // продолжения (их повтор не перечитывал) не трогаем. Сбой очистки не теряет запись попытки.
    // Позиции с занятой строкой книги: не перенесены, их ячейки в чужой строке очищаются (только
    // записанные агентом), строка не попадает в учёт попытки.
    if (nameBlocked.size > 0) {
      const ownRows = new Set<number>([
        ...(sameTurn && prev !== null ? prev.rows : []),
        ...boundRows.values(),
        ...rowOfItem.flatMap((row, index) =>
          row === null || row === undefined || nameBlocked.has(index) ? [] : [row],
        ),
      ]);
      const blockedRows = [
        ...new Set(
          [...nameBlocked].flatMap((index) => {
            const row = rowOfItem[index];
            return row === null || row === undefined || ownRows.has(row) ? [] : [row];
          }),
        ),
      ];
      for (const index of nameBlocked) {
        itemsWithWrites.delete(index);
        rowOfItem[index] = null;
      }
      if (blockedRows.length > 0) {
        try {
          warnings.push(
            await clearStaleRows(
              deps,
              context,
              input.workbookId,
              structure.sheet,
              blockedRows,
              writtenBefore,
            ),
          );
        } catch {
          warnings.push(`Строки книги ${blockedRows.join(', ')} заняты: проверь их ячейки.`);
        }
      }
      warnings.push(
        `Не перенесено позиций: ${nameBlocked.size} (строка книги занята, название не записано); ` +
          'они в списке не перенесённых с причиной.',
      );
    }
    const wroteRows = rowOfItem.flatMap((row) => (row === null || row === undefined ? [] : [row]));
    const newPairs: Array<[number, number]> = [];
    for (const index of [...itemsWithWrites].sort((a, b) => a - b)) {
      const sourceRow = sourceRows[index];
      const row = rowOfItem[index];
      if (sourceRow !== undefined && row !== null && row !== undefined) {
        newPairs.push([sourceRow, row]);
      }
    }
    // Позиция, уже записанная в строку книги (дубль), остаётся привязанной к ней: иначе повтор
    // стирал пары и следующий вызов с другим firstRow дописывал те же позиции вторым разом.
    for (const [index, skip] of firstSkip) {
      const sourceRow = sourceRows[index];
      const row = rowOfItem[index];
      if (skip.reason !== 'already_written' || itemsWithWrites.has(index)) continue;
      if (sourceRow !== undefined && row !== null && row !== undefined) {
        newPairs.push([sourceRow, row]);
      }
    }
    // Пройденный диапазон источника: до строки остановки, иначе весь прочитанный.
    const passedLast = stoppedRow === undefined ? lastRow : stoppedRow - 1;
    const wasRead = (sourceRow: number): boolean => sourceRow >= firstRow && sourceRow <= passedLast;
    // Повтор вызова с начала диапазона (хоть с другим headerRows) заменяет весь его прошлый
    // диапазон; повтор после продолжения (явный firstRow) заменяет только перечитанные строки.
    // Продолжение (вызов с явным firstRow) повтором сверху целиком не заменяется.
    // Только при повторе с начала: при частичном повторе (явный firstRow) заменяются лишь
    // перечитанные строки, остальные прежние строки книги остаются.
    const sameCall = isRetry && prev?.lastCall !== undefined && prev.lastCall.explicit !== true;
    const isReplaced = (sourceRow: number): boolean =>
      wasRead(sourceRow) ||
      (sameCall && prev?.lastCall !== undefined && sourceRow <= prev.lastCall.last &&
        sourceRow >= prev.lastCall.first);
    const prevPairs = sameTurn && prev !== null ? prev.pairs : [];
    // Явный firstRow, пересёкшийся с уже перенесёнными строками, - тоже повтор этих строк.
    const rebound = sourceRows.some((sourceRow) => boundRows.has(sourceRow));
    const reconcile = isRetry || rebound;
    let dropPairs = new Set<number>();
    if (reconcile && prev !== null && wroteRows.length > 0 && stoppedAt === undefined) {
      const keep = new Set(wroteRows);
      if (prev.pairs.length === 0) {
        warnings.push(
          'Строки прошлой попытки не очищены: нельзя сопоставить их со строками источника; ' +
            'проверь лишние строки в книге.',
        );
      } else {
        // Строку, чей источник перечитан, но ничего не записал (ячейки не определились,
        // конфликт значений), не чистим: замены нет, данные пропали бы.
        const unwritten = new Set<number>();
        for (const [index, skip] of firstSkip) {
          const sourceRow = sourceRows[index];
          if (sourceRow !== undefined && !itemsWithWrites.has(index) &&
              skip.reason !== 'already_written') {
            unwritten.add(sourceRow);
          }
        }
        const stale = prev.pairs.filter(
          ([src, row]) => isReplaced(src) && !keep.has(row) && !unwritten.has(src),
        );
        dropPairs = new Set(stale.map(([, row]) => row));
        if (stale.length > 0) {
          const staleRows = stale.map(([, row]) => row);
          try {
            warnings.push(
              await clearStaleRows(deps, context, input.workbookId, structure.sheet, staleRows),
            );
          } catch (error) {
            warnings.push(
              `Строки прошлой попытки (${staleRows.join(', ')}) не очищены: ${
                error instanceof Error ? error.message : 'сбой записи'
              }; проверь их.`,
            );
          }
        }
      }
    }
    const newRows = new Set(newPairs.map(([, row]) => row));
    const pairs = [
      // Пара прежней строки уходит, только если строка очищена или перезаписана новой позицией:
      // иначе (ничего не записано, ячейки не определились) связь строки с источником теряется и
      // следующий вызов с другим firstRow дописывает те же позиции вторым разом.
      ...prevPairs.filter(([, row]) => !dropPairs.has(row) && !newRows.has(row)),
      ...newPairs,
    ].sort((a, b) => a[1] - b[1]);
    // Прошлые строки остаются в учёте, если замена не завершена или новая попытка ничего не записала.
    const keepPrev =
      sameTurn && prev !== null && (!isRetry || wroteRows.length === 0 || stoppedAt !== undefined);
    const attemptRows = new Set([
      ...pairs.map(([, row]) => row),
      ...wroteRows,
      ...(prev !== null && sameTurn && prev.pairs.length === 0 ? prev.rows : []),
      ...(keepPrev && prev !== null ? prev.rows.filter((row) => !dropPairs.has(row)) : []),
    ]);
    // Строки, в которые ничего не записалось, пройденными не считаются.
    const attempted = items.length === 0 || itemsWithWrites.size > 0;
    const coverage = attempted
      ? mergeCoverage(prev?.coverage ?? [], sourceKey, firstRow, passedLast)
      : (prev?.coverage ?? []);
    const attempt: TransferAttempt = {
      turnNumber: context.turnNumber,
      source: sourceKey,
      attempt: attemptNumber,
      rows: [...attemptRows].sort((a, b) => a - b),
      sourceRows: [...new Set(pairs.map(([src]) => src))].sort((a, b) => a - b),
      pairs,
      ...(attempted
        ? { lastCall: { first: firstRow, last: passedLast, explicit: input.firstRow !== undefined } }
        : prev?.lastCall === undefined ? {} : { lastCall: prev.lastCall }),
      startRow: keepPrev
        ? (prev.startRow ?? (prev.rows.length === 0 ? undefined : Math.min(...prev.rows)))
        : (startRow ?? rowOfItem[0] ?? (wroteRows.length === 0 ? undefined : Math.min(...wroteRows))),
      coverage,
    };
    await writeTransferAttempt(deps, input.workbookId, attempt);

    // 6. Сводка: что перенесено, что нет и почему, несколько строк для проверки.
    const failedIndexes = items.map((_, index) => index).filter((i) => !itemsWithWrites.has(i));
    const failed = [
      ...unparsed,
      ...failedIndexes.map((index) => ({
        sourceRow: sourceRows[index] ?? 0,
        ...(firstSkip.get(index) ??
          (stoppedAt !== undefined && index >= stoppedAt
            ? { reason: 'not_attempted', message: 'Перенос остановлен раньше этой строки.' }
            : { reason: 'not_written', message: 'Ячейки не записаны.' })),
      })),
    ].sort((a, b) => a.sourceRow - b.sourceRow);
    const rowsRead = items.length + unparsed.length;
    const transferred = itemsWithWrites.size;
    const percent =
      Math.round((failed.length / rowsRead) * PERCENT * PERCENT_DIGITS) / PERCENT_DIGITS;
    const sample = [...itemsWithWrites]
      .sort((a, b) => a - b)
      .slice(0, TRANSFER_SAMPLE_ROWS)
      .map((index) => ({
        sourceRow: sourceRows[index] ?? 0,
        row: rowOfItem[index] ?? null,
        values: (items[index]?.cells ?? []).map((cell) => ({
          column: cell.column,
          value: shortValue(String(cell.value ?? '')),
        })),
      }));
    const written = rowOfItem.flatMap((row) => (row === null || row === undefined ? [] : [row]));
    const targetRows =
      written.length === 0 ? undefined : { first: Math.min(...written), last: Math.max(...written) };
    if (problemCount > 0) {
      warnings.push(
        `Цена не разобрана в ${problemCount} ячейках (по запросу, диапазон, текст): ячейки пусты.`,
      );
    }
    // Остановка или недочитанный диапазон: продолжение с этой строки источника без вопросов.
    const continueFrom = stoppedRow ?? nextRow ?? cutAt;
    const incomplete =
      percent > NOT_TRANSFERRED_MAX_PERCENT || parsed.truncated || continueFrom !== undefined;
    if (parsed.truncated) {
      warnings.push('Файл прочитан не целиком (предел разбора): строки за ним не перенесены.');
    }
    const message = incomplete
      ? (continueFrom === undefined
          ? ''
          : `Перенос не закончен: продолжи сам вызовом с firstRow=${continueFrom}, сотрудника не спрашивай. `) +
        `Перенесено ${transferred} из ${rowsRead} строк источника, не перенесено ` +
        `${failed.length} (${percent}%).${parsed.truncated ? ' Файл прочитан не целиком.' : ''} ` +
        'Скажи сотруднику цифры и причины (notTransferredByReason); «готово» не пиши.'
      : undefined;
    const listed = warnings.slice(0, WARNINGS_LISTED_MAX);
    if (warnings.length > listed.length) {
      listed.push(`И ещё предупреждений: ${warnings.length - listed.length}.`);
    }
    deps.fileLog?.('site_template_transferred', {
      rows: rowsRead,
      transferred,
      notTransferred: failed.length,
      cells: cellsWritten,
      headerRows: input.headerRows,
      firstRow,
      lastRow,
      nameColumn: nameColumn?.target.letter ?? '',
      weightColumns: columns
        .filter((c) => WEIGHT_TARGET.test(c.target.text))
        .map((c) => c.target.letter)
        .join(','),
      priceColumns: priceColumns.map((c) => c.target.letter).join(','),
      skuColumn: skuColumn?.target.letter ?? '',
      attempt: attemptNumber,
      replaced: reconcile,
    });
    return {
      status: incomplete ? 'incomplete' : 'ok',
      ...(message === undefined ? {} : { message }),
      workbookId: input.workbookId,
      ...(revision === undefined ? {} : { revision }),
      source: sourceInfo,
      mapping: mappingInfo,
      rowsRead,
      rowsTransferred: transferred,
      rowsNotTransferred: failed.length,
      emptyRows,
      notTransferredPercent: percent,
      cellsWritten,
      notTransferred: failed.slice(0, TRANSFER_FAILED_LISTED),
      notTransferredByReason: countBy(failed.map((item) => item.reason)),
      skippedByReason,
      sample,
      ...(targetRows === undefined ? {} : { targetRows }),
      ...(problemCount === 0 ? {} : { cellProblems: { count: problemCount, examples: problems } }),
      ...(continueFrom === undefined ? {} : { nextRow: continueFrom }),
      ...(nextFreeRow === undefined ? {} : { nextFreeRow }),
      warnings: listed,
    };
  },
});
