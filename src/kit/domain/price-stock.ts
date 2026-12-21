import { z } from 'zod';
import { localDateKey } from '@business-ai/core';
import { DEFAULT_BUSINESS_TIMEZONE } from './monitoring';
import { parseNumberText } from './number-text';
import { monthOfWord, validPriceFileDate } from './price-file-date';

/**
 * Остаток, дата остатка и краткое описание строки прайса (список 01.12.2026, п.9; столбцы
 * миграции проекта 027). Решение владельца 8: остаток и его дата берутся из прайса, иначе
 * «нет данных». Отсюда правила чтения ячеек:
 *   * остаток - только записанное в файле число. «В наличии», «много», «под заказ», «>100» - не
 *     число: поле остаётся пустым, а не становится единицей, сотней или нулём. «0» - это
 *     остаток ноль, а не «нет данных»;
 *   * единицы у остатка в базе нет, поэтому берутся числа без единицы и штуки: «12 кор.» и
 *     «5 тыс.» без единицы прочитались бы как 12 и 5 штук;
 *   * дата остатка - только из столбца даты или заголовка столбца остатка. Дата прайса и день
 *     загрузки её не заменяют: старый остаток выглядел бы свежим.
 * Чистые функции: файлы и база здесь не читаются.
 */

/** Предел описания строки прайса, знаков (как CHECK миграции 027). */
export const PRICE_DESCRIPTION_MAX_CHARS = 1000;
/**
 * Наибольший остаток. Столбец базы вмещает больше, но число от миллиарда в столбце остатка - это
 * штрихкод, телефон или ИНН: показывать его количеством нельзя, а телефон и ИНН ещё и ПДн.
 */
export const MAX_STOCK_QUANTITY = 999_999_999.999;
/** Знаков после запятой у остатка (numeric(14, 3) миграции 027). */
const STOCK_FRACTION_DIGITS = 3;
const STOCK_ROUNDING = 10 ** STOCK_FRACTION_DIGITS;
/** Ячейка остатка длиннее - это пояснение, а не число; предел держит и время регулярок. */
const STOCK_CELL_MAX_CHARS = 64;
/** Ячейка даты длиннее - это текст, а не дата. */
const DATE_CELL_MAX_CHARS = 64;
/** Заголовок столбца длиннее дальше не просматривается. */
const HEADER_MAX_CHARS = 500;
/** Век для двузначного года: 26 -> 2026 (как у даты в названии прайса). */
const TWO_DIGIT_YEAR_BASE = 2000;
const YEAR_WIDTH = 4;
const DAY_MONTH_WIDTH = 2;

/** Поля остатка и описания строки прайса; нет поля - в файле нет данных. */
export interface PriceStockFields {
  /** Остаток в штуках либо в единице товара, как в файле; 0 - товара нет на складе. */
  stockQuantity?: number | undefined;
  /**
   * День, на который верен остаток (`YYYY-MM-DD`), только из файла. Нет - дата неизвестна:
   * заменять её датой цены (`PriceItem.date`) нельзя, та меняется при загрузке и правке цены.
   */
  stockDate?: string | undefined;
  /** Краткое описание товара из файла, свободный текст до `PRICE_DESCRIPTION_MAX_CHARS`. */
  description?: string | undefined;
}

const ISO_DAY = /^(\d{4})-(\d{2})-(\d{2})$/;

/** Существующий день в строгом виде `YYYY-MM-DD` (годы как у даты прайса, 2000-2099). */
export function isStockDay(text: string): boolean {
  const match = ISO_DAY.exec(text);
  return (
    match !== null &&
    validPriceFileDate(Number(match[1]), Number(match[2]), Number(match[3])) !== null
  );
}

/** Поля остатка и описания в схеме строки прайса; границы те же, что у столбцов базы. */
export const priceStockShape = {
  stockQuantity: z.number().min(0).max(MAX_STOCK_QUANTITY).optional(),
  stockDate: z.string().refine(isStockDay, { message: 'нужен день YYYY-MM-DD' }).optional(),
  description: z.string().min(1).max(PRICE_DESCRIPTION_MAX_CHARS).optional(),
};

/** Только поля остатка и описания строки; отсутствующие опускаются. */
export function pickStockFields(item: PriceStockFields): PriceStockFields {
  return {
    ...(item.stockQuantity === undefined ? {} : { stockQuantity: item.stockQuantity }),
    ...(item.stockDate === undefined ? {} : { stockDate: item.stockDate }),
    ...(item.description === undefined ? {} : { description: item.description }),
  };
}

/** Строка без полей остатка и описания. */
export function omitStockFields<T extends PriceStockFields>(
  item: T,
): Omit<T, keyof PriceStockFields> {
  const { stockQuantity: _quantity, stockDate: _date, description: _description, ...rest } = item;
  return rest;
}

/** Ячейка остатка: число, пустая ячейка или запись, из которой число взять нельзя. */
export type StockCell = { kind: 'ok'; value: number } | { kind: 'empty' } | { kind: 'unread' };

const SPACE_RUN = /\s+/gu;
/** Единица «штуки» после числа: единственная, которую можно отбросить без потери смысла. */
const PIECES_SUFFIX = /\s?(?:шт|штук[аи]?|ед|pcs?)\.?$/iu;
/** «00012» - код или артикул, а не количество; «0» и «0,5» сюда не попадают. */
const CODE_LIKE = /^0\d/;
/** «15.12» может быть днём поступления: двузначный месяц после точки не угадываем. */
const DAY_MONTH_LIKE = /^(?:0?[1-9]|[12]\d|3[01])\.(?:0[1-9]|1[0-2])$/;

/**
 * Остаток из ячейки файла. Число читает общий `parseNumberText`, поэтому неоднозначное «1,234»
 * не угадывается. Отрицательный остаток (перепродажа в учёте поставщика) - не количество на
 * складе и не ноль: «нет данных».
 */
export function parseStockCell(raw: string): StockCell {
  const text = raw.replace(SPACE_RUN, ' ').trim();
  if (text === '') return { kind: 'empty' };
  const unread: StockCell = { kind: 'unread' };
  if (text.length > STOCK_CELL_MAX_CHARS) return unread;
  const number = text.replace(PIECES_SUFFIX, '');
  if (CODE_LIKE.test(number) || DAY_MONTH_LIKE.test(number)) return unread;
  const parsed = parseNumberText(number);
  return parsed.kind === 'ok' ? stockOfNumber(parsed.value) : unread;
}

/** Остаток из готового числа (его отдаёт скрипт разбора): те же границы, что у ячейки. */
export function stockOfNumber(quantity: number): StockCell {
  if (!Number.isFinite(quantity) || quantity < 0) return { kind: 'unread' };
  const value = Math.round(quantity * STOCK_ROUNDING) / STOCK_ROUNDING;
  // Округление не должно превращать малый остаток в ноль, то есть в «товара нет».
  if (value > MAX_STOCK_QUANTITY || (value === 0 && quantity > 0)) return { kind: 'unread' };
  // «-0» тоже приходит сюда: в базе и в показе это обычный ноль.
  return { kind: 'ok', value: value === 0 ? 0 : value };
}

/** Число-множитель в заголовке: «Остаток, тыс. шт» - в столбце не штуки. */
const HEADER_MULTIPLIER = /(?<!\p{L})(?:тыс|млн|сотн|дюжин|thousand|dozen)/iu;
const HEADER_PIECES = /(?<!\p{L})(?:шт|штук\p{L}*|pcs)(?!\p{L})/iu;
/**
 * Другая единица в заголовке. Длинные слова ищутся в любом месте, сокращения - только сразу
 * после запятой или скобки и до конца записи: «Остаток, кг», но не «Остаток, г. Москва».
 */
const HEADER_OTHER_UNIT = new RegExp(
  '(?<!\\p{L})(?:упак|короб|пачк|пачек|ящик|палл?ет|рулон|boxes|packs)|' +
    '[,(/]\\s*(?:уп|кор|кг|гр?|тн?|л|пог\\.?\\s?м|м[23²³]?)\\.?\\s*(?:[),]|$)',
  'iu',
);

/**
 * Заголовок столбца остатка называет не штуки (тысячи, упаковки, килограммы): числа такого
 * столбца без единицы означали бы другое количество, поэтому они не берутся.
 */
export function hasOtherStockUnit(header: string): boolean {
  const text = header.slice(0, HEADER_MAX_CHARS).replace(SPACE_RUN, ' ').trim();
  if (HEADER_MULTIPLIER.test(text)) return true;
  return !HEADER_PIECES.test(text) && HEADER_OTHER_UNIT.test(text);
}

/**
 * Столбец не про остаток на складе: товар в пути, план поступления, минимальная партия. Число из
 * него - настоящее, но это другое количество.
 */
const NOT_STOCK_HEADER = new RegExp(
  '(?<!\\p{L})(?:в пути|ожида|поступлени|поставк|кратност|миним|мин\\.|тираж|норма)',
  'iu',
);

/** Заголовок столбца остатка называет другое количество (в пути, минимальная партия). */
export function isNotStockHeader(header: string): boolean {
  return NOT_STOCK_HEADER.test(header.slice(0, HEADER_MAX_CHARS).replace(SPACE_RUN, ' '));
}

/** Слова, которыми прайсы называют столбец остатка. */
const STOCK_HEADER =
  /(?<!\p{L})(?:остат|налич|склад|свободн|доступн|кол-во|количеств|stock|qty|quantity)/iu;

/**
 * Заголовок прямо называет остаток в штуках. Нужен скрипту разбора: столбцов он не указывает, и
 * только так видно, что число - остаток, а не номер строки, тираж или вес.
 */
export function isStockHeader(header: string): boolean {
  const text = header.slice(0, HEADER_MAX_CHARS);
  return STOCK_HEADER.test(text) && !isNotStockHeader(text) && !hasOtherStockUnit(text);
}

/** Даты других событий: день цены, прихода или производства - не день остатка. */
const NOT_STOCK_DATE_HEADER = new RegExp(
  '(?<!\\p{L})(?:цен|прайс|поступ|постав|прихо|ожида|отгруз|производ|изготов|годн|годен|срок)',
  'iu',
);

/** Заголовок столбца даты называет день другого события, а не остатка. */
export function isNotStockDateHeader(header: string): boolean {
  return NOT_STOCK_DATE_HEADER.test(header.slice(0, HEADER_MAX_CHARS).replace(SPACE_RUN, ' '));
}

/**
 * Полная дата в тексте: `2026-11-25`, `25.11.2026`, `25.11.26`, `25 ноября 2026`. Запись через
 * косую черту не берётся: «05/06/2026» - это и 5 июня, и 6 мая.
 */
const DATE_TEXT =
  '(?:(\\d{4})-(\\d{2})-(\\d{2})|(\\d{1,2})\\.(\\d{1,2})\\.(\\d{4}|\\d{2})' +
  '|(\\d{1,2})\\s(\\p{L}+)\\s(\\d{4}))';
/** Ячейка целиком - дата; допустимы время (так даты Excel отдаёт разбор файла) и «г.». */
const DATE_CELL = new RegExp(
  `^${DATE_TEXT}(?:[T ]\\d{1,2}:\\d{2}(?::\\d{2}(?:\\.\\d+)?)?)?(?:\\s?(?:г|года)\\.?)?$`,
  'iu',
);
const DATE_IN_TEXT = new RegExp(`(?<![\\d.])${DATE_TEXT}(?!\\d|\\.\\d)`, 'giu');

function dayText(year: number, month: number, day: number): string | undefined {
  if (validPriceFileDate(year, month, day) === null) return undefined;
  const pad = (value: number, width: number): string => String(value).padStart(width, '0');
  return [pad(year, YEAR_WIDTH), pad(month, DAY_MONTH_WIDTH), pad(day, DAY_MONTH_WIDTH)].join('-');
}

/** День из совпадения с `DATE_TEXT`; несуществующая дата (31.02, 01.01.0001) - `undefined`. */
function dayOfMatch(match: RegExpMatchArray): string | undefined {
  if (match[1] !== undefined) {
    return dayText(Number(match[1]), Number(match[2]), Number(match[3]));
  }
  if (match[4] !== undefined) {
    const year = Number(match[6]);
    const full = match[6]?.length === YEAR_WIDTH ? year : TWO_DIGIT_YEAR_BASE + year;
    return dayText(full, Number(match[5]), Number(match[4]));
  }
  const month = monthOfWord(match[8] ?? '');
  return month === null ? undefined : dayText(Number(match[9]), month, Number(match[7]));
}

/** Ячейка даты остатка: день, пустая ячейка или запись, которая не читается как дата. */
export type StockDateCell =
  | { kind: 'ok'; day: string }
  | { kind: 'empty' }
  | { kind: 'unread' };

/** Дата остатка из ячейки файла. Будущая дата здесь не отсеивается: это решает вызывающий. */
export function parseStockDate(raw: string): StockDateCell {
  const text = raw.replace(SPACE_RUN, ' ').trim();
  if (text === '') return { kind: 'empty' };
  if (text.length > DATE_CELL_MAX_CHARS) return { kind: 'unread' };
  const match = DATE_CELL.exec(text);
  const day = match === null ? undefined : dayOfMatch(match);
  return day === undefined ? { kind: 'unread' } : { kind: 'ok', day };
}

/**
 * Дата из заголовка столбца остатка («Остаток на 25.11.2026»). Ровно одна: из периода
 * «01.11.2026 - 25.11.2026» день не выбираем.
 */
export function stockDateInHeader(header: string): string | undefined {
  const text = header.slice(0, HEADER_MAX_CHARS).replace(SPACE_RUN, ' ');
  const days = [...text.matchAll(DATE_IN_TEXT)].map(dayOfMatch);
  return days.length === 1 ? days[0] : undefined;
}

/** Сегодняшний день (`YYYY-MM-DD`) по поясу бизнеса: остатка на завтра быть не может. */
export function stockToday(now: Date): string {
  return localDateKey(now, DEFAULT_BUSINESS_TIMEZONE);
}

/** Пробелы и управляющие знаки подряд: в jsonb знак U+0000 недопустим, он сорвал бы запись. */
// eslint-disable-next-line no-control-regex
const SPACE_OR_CONTROL_RUN = /[\s\u0000-\u001f\u007f]+/gu;
const HAS_LETTER_OR_DIGIT = /[\p{L}\p{N}]/u;
/** Половина суррогатной пары в конце среза: jsonb её не принимает. */
const CUT_SURROGATE = /[\uD800-\uDBFF]$/;

/** Описание для записи и признак, что его пришлось обрезать. */
export interface CleanDescription {
  text: string;
  trimmed: boolean;
}

/**
 * Описание из ячейки: одной строкой, не длиннее предела базы (лишнее отрезается, строка прайса
 * из-за описания не теряется). Пусто или одни знаки («-», «…») - описания нет.
 */
export function cleanPriceDescription(raw: string): CleanDescription | undefined {
  const text = raw.replace(SPACE_OR_CONTROL_RUN, ' ').trim();
  if (!HAS_LETTER_OR_DIGIT.test(text)) return undefined;
  if (text.length <= PRICE_DESCRIPTION_MAX_CHARS) return { text, trimmed: false };
  const cut = text.slice(0, PRICE_DESCRIPTION_MAX_CHARS).replace(CUT_SURROGATE, '').trimEnd();
  return { text: cut, trimmed: true };
}

/** Знак валюты в строке тиража; прочие валюты - трёхбуквенным кодом. */
const TIER_NOTE_RUB = '₽';

/** Тираж, не вошедший в `MAX_PRICE_TIERS`: порог и цена из файла. */
export interface ExtraTier {
  minQuantity: number;
  price: number;
}

/**
 * Тиражи сверх предела, записанные в описание позиции («3000 шт - 650 ₽; 5000 шт - 600 ₽»):
 * цена из файла не теряется молча (R35). Порог по сумме заказа («от 30000 ₽ - 650 ₽») пишется
 * словом «от», а не «шт».
 */
export function extraTiersNote(
  tiers: readonly ExtraTier[],
  currency: string,
  basis?: 'quantity' | 'order_sum',
): string {
  const mark = currency === 'RUB' ? TIER_NOTE_RUB : currency;
  return tiers
    .map((tier) =>
      basis === 'order_sum'
        ? `от ${tier.minQuantity} ${mark} - ${tier.price} ${mark}`
        : `${tier.minQuantity} шт - ${tier.price} ${mark}`,
    )
    .join('; ');
}

/**
 * Описание с припиской о тиражах сверх предела. Не помещается в предел базы - режется прежнее
 * описание, а не приписка: цена важнее.
 */
export function withExtraTiersNote(description: string, note: string): string {
  if (note === '') return description;
  const own = description.replace(SPACE_OR_CONTROL_RUN, ' ').trim();
  if (own === '') return note;
  const room = PRICE_DESCRIPTION_MAX_CHARS - note.length - TIERS_NOTE_SEPARATOR.length;
  const kept = room > 0 ? own.slice(0, room).replace(CUT_SURROGATE, '').trimEnd() : '';
  return kept === '' ? note : `${kept}${TIERS_NOTE_SEPARATOR}${note}`;
}

const TIERS_NOTE_SEPARATOR = '; ';

/** Что не удалось взять из файла: числа строк для предупреждений сотруднику. */
export interface StockReport {
  /** Остаток не числом («в наличии», «>100», другая единица): остаток не взят. */
  unread: number;
  /** Дата остатка не читается: остаток взят без даты. */
  dateUnread: number;
  /** Дата остатка в будущем: это план поступления, не взяты ни остаток, ни дата. */
  future: number;
  /** Одинаковые строки с разным остатком, датой или описанием: различие не взято. */
  conflicts: number;
  /** Описание длиннее предела: обрезано. */
  trimmed: number;
}

/** Пустой отчёт: счётчики растут по мере разбора строк. */
export function emptyStockReport(): StockReport {
  return { unread: 0, dateUnread: 0, future: 0, conflicts: 0, trimmed: 0 };
}

/** Прочитанные, но ещё не проверенные вместе значения одной строки. */
export interface StockReading {
  quantity: StockCell;
  date: StockDateCell;
  /** Описание как в файле; пусто - описания нет. */
  description: string;
}

/**
 * Поля строки из прочитанных значений. Негодное значение снимает только себя и попадает в
 * отчёт: цена строки от остатка и описания не зависит. Дата без остатка не берётся.
 */
export function stockFieldsOf(
  reading: StockReading,
  today: string,
  report: StockReport,
): PriceStockFields {
  const fields: PriceStockFields = {};
  const { quantity, date } = reading;
  if (quantity.kind === 'unread') report.unread += 1;
  if (quantity.kind === 'ok') {
    // Дни в виде YYYY-MM-DD сравниваются как строки.
    if (date.kind === 'ok' && date.day > today) {
      report.future += 1;
    } else {
      fields.stockQuantity = quantity.value;
      if (date.kind === 'ok') fields.stockDate = date.day;
      if (date.kind === 'unread') report.dateUnread += 1;
    }
  }
  const description = cleanPriceDescription(reading.description);
  if (description !== undefined) {
    fields.description = description.text;
    if (description.trimmed) report.trimmed += 1;
  }
  return fields;
}

/** Предупреждения по отчёту: сотрудник видит, у скольких строк и почему «нет данных». */
export function stockWarnings(report: StockReport): string[] {
  const lines: Array<[number, string]> = [
    [
      report.unread,
      'Остаток указан не числом («в наличии», «под заказ», «>100», другая единица), для этих ' +
        'строк остаток не записан',
    ],
    [report.future, 'Дата остатка в будущем (план поступления?), остаток и дата не записаны'],
    [report.dateUnread, 'Дата остатка не распознана, остаток записан без даты'],
    [
      report.conflicts,
      'У одинаковых строк разные остаток, его дата или описание, различие не записано',
    ],
    [report.trimmed, `Описание длиннее ${PRICE_DESCRIPTION_MAX_CHARS} знаков обрезано`],
  ];
  return lines.filter(([count]) => count > 0).map(([count, text]) => `${text}. Строк: ${count}.`);
}

/** Сколько позиций получили остаток, его дату и описание (сами описания модели не отдаются). */
export interface StockCounts {
  stock: number;
  stockDate: number;
  description: number;
}

/** Схема `StockCounts` для ответов инструментов. */
export const stockCountsSchema = z.object({
  stock: z.number().int(),
  stockDate: z.number().int(),
  description: z.number().int(),
});

/** Посчитать позиции с остатком, датой остатка и описанием. */
export function countStockFields(items: readonly PriceStockFields[]): StockCounts {
  const counts: StockCounts = { stock: 0, stockDate: 0, description: 0 };
  for (const item of items) {
    if (item.stockQuantity !== undefined) counts.stock += 1;
    if (item.stockDate !== undefined) counts.stockDate += 1;
    if (item.description !== undefined) counts.description += 1;
  }
  return counts;
}

/**
 * У двух полных дублей строки один остаток на одну дату. Иначе это, например, остатки двух
 * складов: складывать их или выбирать один нельзя, для такой строки остаток не берётся.
 */
export function sameStock(first: StockReading, second: StockReading): boolean {
  return (
    JSON.stringify([first.quantity, first.date]) === JSON.stringify([second.quantity, second.date])
  );
}

/** У двух полных дублей строки одно описание (без учёта пробелов). */
export function sameDescription(first: StockReading, second: StockReading): boolean {
  const clean = (reading: StockReading): string | undefined =>
    cleanPriceDescription(reading.description)?.text;
  return clean(first) === clean(second);
}
