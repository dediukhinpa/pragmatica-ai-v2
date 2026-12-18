import type { RequestCriteria } from './kit/domain/models';
import { parsePlaceRequest } from './ru-places';

/**
 * Критерии поиска из слов сотрудника (жалобы 1, 2, 3, решение владельца 18.12: «если сотрудник
 * пишет критерии поиска в запросе, то их надо всегда приоритизировать»): цвет, объём, бюджет
 * «до N ₽», город. Извлекает код из текста сотрудника, а не модель: модель теряла «синий» и
 * бюджет (заявка «ежедневник» без признаков). Критерий хранится в позиции заявки структурно и
 * потом решает отбор строк прайса: нашёлся другой цвет или объём - строка «похожий товар»,
 * признак не назван - ниже подтверждённых, цена выше бюджета - строка не берётся.
 */

export type { RequestCriteria };

/**
 * Основа слова цвета и каноническое название. Слово - цвет, только если оно целиком состоит из
 * основы и окончания прилагательного: «серый» да, «серия», «серьёзный», «серебряный» (это
 * серебро), «синтетика», «белорусский», «чернила» - нет (ревью 18.12).
 */
const COLOR_STEMS: ReadonlyArray<readonly [string, string]> = [
  ['черн', 'чёрный'],
  ['бел', 'белый'],
  ['красн', 'красный'],
  ['син', 'синий'],
  ['голуб', 'голубой'],
  ['зелен', 'зелёный'],
  ['желт', 'жёлтый'],
  ['оранжев', 'оранжевый'],
  ['фиолетов', 'фиолетовый'],
  ['розов', 'розовый'],
  ['сер', 'серый'],
  ['коричнев', 'коричневый'],
  ['бежев', 'бежевый'],
  ['золот', 'золотой'],
  ['серебрян', 'серебряный'],
  ['серебрист', 'серебряный'],
  ['бордов', 'бордовый'],
  ['бирюзов', 'бирюзовый'],
  ['салатов', 'салатовый'],
];
/** Окончания прилагательного после основы цвета. */
const ADJECTIVE_ENDINGS: ReadonlySet<string> = new Set([
  'ый', 'ий', 'ой', 'ая', 'яя', 'ое', 'ее', 'ые', 'ие', 'ого', 'его', 'ому', 'ему', 'ым', 'им',
  'ом', 'ем', 'ых', 'их', 'ую', 'юю', 'ыми', 'ими',
]);
/** Бесформенные слова цвета целиком. */
const INDECLINABLE_COLORS: ReadonlyMap<string, string> = new Map([
  ['беж', 'бежевый'],
  ['хаки', 'хаки'],
]);
/** Организация: форма и следующие слова (цвет в названии фирмы - не критерий). */
const ORGANIZATION = /(?<!\p{L})(?:ооо|зао|пао|оао|ао|ип)\s+\p{L}+(?:\s+\p{L}+)?/giu;
/** Текст в кавычках: названия фирм и марок. */
const QUOTED = /[«"“„][^»"”“]*[»"”]/gu;

/** Слово - цвет целиком (основа и окончание); канонический цвет или `undefined`. */
function colorOfWord(word: string): string | undefined {
  const indeclinable = INDECLINABLE_COLORS.get(word);
  if (indeclinable !== undefined) return indeclinable;
  for (const [stem, color] of COLOR_STEMS) {
    if (word.startsWith(stem) && ADJECTIVE_ENDINGS.has(word.slice(stem.length))) return color;
  }
  return undefined;
}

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
  // «чёрно-белые» - два цвета: первая часть с «о» на конце приводится к прилагательному.
  const plain = text
    .replace(QUOTED, ' ')
    .replace(ORGANIZATION, ' ')
    .replace(/(?<!\p{L})(\p{L}+)о-(?=\p{L})/gu, '$1ый ');
  for (const word of wordsOf(plain)) {
    const color = colorOfWord(word);
    if (color !== undefined) found.add(color);
  }
  return [...found];
}

/** Число и единица объёма: «0,7 л», «700 мл», «0.5 литра». */
const VOLUME = /(\d+(?:[.,]\d+)?)\s*(мл|миллилитр\p{L}*|л(?![\p{L}\d])|литр\p{L}*)/giu;
const ML_IN_LITER = 1000;
/**
 * Больше стольких литров - это не объём тары: «96 л.» у блокнота - листы (ревью 18.12).
 * Миллилитры без предела: «700 мл» однозначно объём.
 */
const LITERS_MAX = 50;

/** Объёмы в тексте, мл (без повторов). */
export function volumesMlIn(text: string): number[] {
  const found = new Set<number>();
  for (const match of text.toLowerCase().matchAll(VOLUME)) {
    const amount = Number((match[1] ?? '').replace(',', '.'));
    if (!Number.isFinite(amount) || amount <= 0) continue;
    const liters = !(match[2] ?? '').startsWith('м');
    if (liters && amount > LITERS_MAX) continue;
    found.add(Math.round(liters ? amount * ML_IN_LITER : amount));
  }
  return [...found];
}

/**
 * Бюджет: «не дороже 550 руб», «до 1 200 ₽/шт», «не более 300р». Число без единицы денег
 * («до 5 дней», «до 100 шт») бюджетом не считается.
 */
const BUDGET = new RegExp(
  String.raw`(?<!\p{L})(?:не\s+дороже|дешевле|не\s+выше|не\s+более|не\s+больше|до|максимум|` +
    String.raw`бюджет|цена|стоимость)` +
    String.raw`[\s:=-]*(\d[\d\s]{0,12}(?:[.,]\d+)?)\s*` +
    // «р.д.» - рабочие дни, а не рубли: валюта названа явно, «р» не перед «.д».
    String.raw`(?:₽|руб\p{L}*|р(?![\p{L}])(?!\.\s*д))`,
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

/** Слова доставки перед городом в той же фразе. */
const DELIVERY_WORDS = /(?<!\p{L})(?:достав|привез|отгруз|отправ|довез|самовывоз|вывоз)\p{L}*/iu;
/** Слово доставки сразу после города (одно-два слова между допустимы). */
const DELIVERY_AFTER = new RegExp(
  `^\\s*(?:\\p{L}+\\s+)?${DELIVERY_WORDS.source}`,
  'iu',
);
/** Сколько знаков перед городом смотрим на слова доставки. */
const DELIVERY_WINDOW = 40;

/** Город из справочника после «в/во/для»; нет - `undefined`. */
export function cityIn(text: string): string | undefined {
  for (const match of text.matchAll(CITY_AFTER_PREPOSITION)) {
    // «доставить в Москву» - адрес доставки, а не место поставщика (ревью 18.12).
    const before = text.slice(Math.max(0, match.index - DELIVERY_WINDOW), match.index);
    if (DELIVERY_WORDS.test(before.split(/[.;!?\n]/u).at(-1) ?? '')) continue;
    // «в Москву доставить» - слово доставки сразу после города тоже делает его адресом.
    const tail = text.slice(match.index, match.index + DELIVERY_WINDOW);
    const clause = tail.split(/[.;!?\n]/u)[0] ?? '';
    if (DELIVERY_AFTER.test(clause.replace(/^\S+\s+\S+/u, ''))) continue;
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
