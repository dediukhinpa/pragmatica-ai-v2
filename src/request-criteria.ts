import { parsePlaceRequest } from './ru-places';

/**
 * Критерии поиска из слов сотрудника (жалобы 1, 2, 3, решение владельца 18.12: «если сотрудник
 * пишет критерии поиска в запросе, то их надо всегда приоритизировать»): цвет, объём, бюджет
 * «до N ₽», город. Извлекает код из текста сотрудника, а не модель: модель теряла «синий» и
 * бюджет (заявка «ежедневник» без признаков). Критерий хранится в позиции заявки структурно и
 * потом решает отбор строк прайса: нашёлся другой цвет или объём - строка «похожий товар»,
 * признак не назван - ниже подтверждённых, цена выше бюджета - строка не берётся.
 */

/** Критерии одной позиции заявки. */
export interface RequestCriteria {
  /** Цвета в канонической форме («чёрный»). */
  colors?: string[] | undefined;
  /** Объёмы в миллилитрах. */
  volumesMl?: number[] | undefined;
  /** Бюджет: цена за единицу не выше, в рублях. */
  maxPrice?: number | undefined;
  /** Город, как он назван в справочнике («Челябинск»). */
  city?: string | undefined;
}

/** Основа слова цвета (с начала слова) и каноническое название. */
const COLOR_STEMS: ReadonlyArray<readonly [string, string]> = [
  ['черн', 'чёрный'],
  ['бел', 'белый'],
  ['красн', 'красный'],
  ['син', 'синий'],
  ['голуб', 'голубой'],
  ['зелен', 'зелёный'],
  ['желт', 'жёлтый'],
  ['оранж', 'оранжевый'],
  ['фиолет', 'фиолетовый'],
  ['розов', 'розовый'],
  ['сер', 'серый'],
  ['коричнев', 'коричневый'],
  ['беж', 'бежевый'],
  ['золот', 'золотой'],
  ['серебр', 'серебряный'],
  ['бордов', 'бордовый'],
  ['бирюз', 'бирюзовый'],
  ['салатов', 'салатовый'],
];
/** Прилагательное: окончание после основы цвета (отсекает «серия», «белок», «синтетика»). */
const ADJECTIVE_END =
  /(?:[ыиао]й|[ая]я|[оеу]е|[ыи]е|ого|его|ом|ем|ую|юю|ых|их|ыми|ими)$/u;
/** Самое короткое слово цвета (основа «сер» + окончание). */
const COLOR_WORD_MIN = 4;

/** Слова текста: нижний регистр, «ё» как «е». */
function wordsOf(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/ё/gu, 'е')
    .split(/[^\p{L}\p{N}]+/u)
    .filter((word) => word !== '');
}

/** Цвета, названные в тексте (канонические названия без повторов). */
export function colorsIn(text: string): string[] {
  const found = new Set<string>();
  for (const word of wordsOf(text)) {
    if (word.length < COLOR_WORD_MIN || !ADJECTIVE_END.test(word)) continue;
    const hit = COLOR_STEMS.find(([stem]) => word.startsWith(stem));
    if (hit !== undefined) found.add(hit[1]);
  }
  return [...found];
}

/** Число и единица объёма: «0,7 л», «700 мл», «0.5 литра». */
const VOLUME = /(\d+(?:[.,]\d+)?)\s*(мл|миллилитр\p{L}*|л(?![\p{L}\d])|литр\p{L}*)/giu;
const ML_IN_LITER = 1000;

/** Объёмы в тексте, мл (без повторов). */
export function volumesMlIn(text: string): number[] {
  const found = new Set<number>();
  for (const match of text.toLowerCase().matchAll(VOLUME)) {
    const amount = Number((match[1] ?? '').replace(',', '.'));
    if (!Number.isFinite(amount) || amount <= 0) continue;
    const liters = !(match[2] ?? '').startsWith('м');
    found.add(Math.round(liters ? amount * ML_IN_LITER : amount));
  }
  return [...found];
}

/**
 * Бюджет: «не дороже 550 руб», «до 1 200 ₽/шт», «не более 300р». Число без единицы денег
 * («до 5 дней», «до 100 шт») бюджетом не считается.
 */
const BUDGET = new RegExp(
  String.raw`(?<!\p{L})(?:не\s+дороже|дешевле|не\s+выше|не\s+более|не\s+больше|до|максимум)` +
    String.raw`\s*(\d[\d\s]{0,12}(?:[.,]\d+)?)\s*(?:₽|р(?![\p{L}])|руб\p{L}*)`,
  'giu',
);

/** Бюджет за единицу, ₽ (первое упоминание); нет - `undefined`. */
export function maxPriceIn(text: string): number | undefined {
  for (const match of text.matchAll(BUDGET)) {
    const value = Number((match[1] ?? '').replace(/\s+/gu, '').replace(',', '.'));
    if (Number.isFinite(value) && value > 0) return value;
  }
  return undefined;
}

/** Сколько слов после предлога смотрим на город. */
const CITY_WORDS_MAX = 3;
const CITY_AFTER_PREPOSITION = /(?<!\p{L})(?:в|во|для)\s+([\p{L}-]+(?:\s+[\p{L}-]+){0,2})/giu;

/** Город из справочника после «в/во/для»; нет - `undefined`. */
export function cityIn(text: string): string | undefined {
  for (const match of text.matchAll(CITY_AFTER_PREPOSITION)) {
    const words = (match[1] ?? '').split(/\s+/u).slice(0, CITY_WORDS_MAX);
    for (let count = words.length; count >= 1; count -= 1) {
      const parsed = parsePlaceRequest(words.slice(0, count).join(' '));
      if (parsed.kind === 'target' && parsed.target.cities.length > 0) return parsed.target.label;
    }
  }
  return undefined;
}

/** Критерии из текста сотрудника; ничего не названо - `undefined`. */
export function extractRequestCriteria(text: string): RequestCriteria | undefined {
  const colors = colorsIn(text);
  const volumesMl = volumesMlIn(text);
  const maxPrice = maxPriceIn(text);
  const city = cityIn(text);
  const criteria: RequestCriteria = {
    ...(colors.length === 0 ? {} : { colors }),
    ...(volumesMl.length === 0 ? {} : { volumesMl }),
    ...(maxPrice === undefined ? {} : { maxPrice }),
    ...(city === undefined ? {} : { city }),
  };
  return Object.keys(criteria).length === 0 ? undefined : criteria;
}

/** Допуск сравнения объёма: 0,7 л и 700 мл - один объём, 650 мл - другой. */
const VOLUME_TOLERANCE = 0.02;

/** Итог сверки строки прайса с критериями. */
export type CriteriaFit = 'confirmed' | 'unknown' | 'conflict';

export interface RowCriteriaVerdict {
  fit: CriteriaFit;
  /** Строка дороже бюджета: не берётся. */
  overBudget: boolean;
  /** Пометка для строки: что не совпало или не названо. */
  note?: string | undefined;
}

/** Место в порядке: подтверждённые раньше неизвестных, неизвестные раньше конфликтующих. */
export const CRITERIA_FIT_RANK: Readonly<Record<CriteriaFit, number>> = {
  confirmed: 0,
  unknown: 1,
  conflict: 2,
};

/** Валюты, в которых бюджет сравнивается с ценой строки. */
const BUDGET_CURRENCIES: ReadonlySet<string> = new Set(['RUB', 'RUR']);

/**
 * Сверить строку прайса (название, артикул, цена) с критериями позиции. Цвет и объём - по
 * названию строки: назван другой - конфликт, не назван - неизвестно, назван нужный -
 * подтверждено. Бюджет - по цене строки в рублях. Без критериев - подтверждено.
 */
export function rowCriteriaVerdict(
  criteria: RequestCriteria | undefined,
  row: { productName: string; sku?: string | undefined; price: number; currency: string },
): RowCriteriaVerdict {
  if (criteria === undefined) return { fit: 'confirmed', overBudget: false };
  const text = `${row.productName} ${row.sku ?? ''}`;
  const conflicts: string[] = [];
  const unknowns: string[] = [];
  if (criteria.colors !== undefined) {
    const own = colorsIn(text);
    if (own.length === 0) unknowns.push('цвет не указан');
    else if (!own.some((color) => criteria.colors?.includes(color) === true)) {
      conflicts.push('другой цвет');
    }
  }
  if (criteria.volumesMl !== undefined) {
    const own = volumesMlIn(text);
    const wanted = criteria.volumesMl;
    if (own.length === 0) unknowns.push('объём не указан');
    else if (
      !own.some((value) =>
        wanted.some((target) => Math.abs(value - target) <= target * VOLUME_TOLERANCE),
      )
    ) {
      conflicts.push('другой объём');
    }
  }
  const overBudget =
    criteria.maxPrice !== undefined &&
    BUDGET_CURRENCIES.has(row.currency.trim().toUpperCase()) &&
    row.price > criteria.maxPrice;
  if (conflicts.length > 0) return { fit: 'conflict', overBudget, note: conflicts.join(', ') };
  if (unknowns.length > 0) {
    return { fit: 'unknown', overBudget, note: `${unknowns.join(', ')}, уточните` };
  }
  return { fit: 'confirmed', overBudget };
}
