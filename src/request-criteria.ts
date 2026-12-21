import type { RequestCriteria } from './kit/domain/models';
import { parsePlaceRequest } from './ru-places';
import type { ReadingDirective } from './reading-directive';
import { hasRefusal, placeLabelOf, searchModeOf } from './search-mode';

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

/**
 * Голый бюджет уточнения: «до 800», «не дороже 900» без валюты. Применяется только к уточнению
 * заявки, у которой бюджет уже есть (решение 20.12): число без денег в обычном тексте бюджетом
 * не считается. Если после числа названа другая единица («до 100 шт», «до 5 дней», «до 20 см»,
 * «до 30%»), это не бюджет.
 */
const BARE_BUDGET = new RegExp(
  String.raw`(?<!\p{L})(?:не\s+дороже|дешевле|не\s+выше|не\s+более|не\s+больше|до|максимум)` +
    String.raw`[\s:=-]*(\d[\d\s]{0,12}(?:[.,]\d+)?)(?![\d%])(?!\s*%)(\s*[\p{L}/]*)`,
  'giu',
);
/** Слова, после которых число остаётся бюджетом: «до 800 за штуку», «до 800 на единицу». */
const BARE_BUDGET_TAIL = /^(?:за|на|\/)/u;

/** Голый бюджет в тексте уточнения; нет - `undefined`. */
export function bareBudgetIn(text: string): number | undefined {
  for (const match of text.matchAll(BARE_BUDGET)) {
    const value = Number((match[1] ?? '').replace(/\s+/gu, '').replace(',', '.'));
    const tail = (match[2] ?? '').trim();
    // После числа - конец, знак или «за/на»: иное слово - другая единица (шт, дней, мл, см).
    if (Number.isFinite(value) && value > 0 && (tail === '' || BARE_BUDGET_TAIL.test(tail))) {
      return value;
    }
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

/**
 * Критерии из текста сотрудника; ничего не названо - `undefined`. Режимы поиска (`cityOnly`,
 * `webOnly`) тоже здесь: включает слово сотрудника, снимает обратная просьба - тогда поле
 * стоит с `undefined`, и при наложении уточнения на заявку прежнее значение затирается.
 */
export function extractRequestCriteria(
  text: string,
  directive?: ReadingDirective,
): RequestCriteria | undefined {
  const colors = colorsIn(text);
  const volumesMl = volumesMlIn(text);
  // D19: после чтения реплики моделью город и бюджет берутся из проверенной пометки, а не из
  // слов («из Москвы не надо, нужен Екб»: Москва не становится нужной).
  if (directive?.inert === true) return undefined;
  const maxPrice = directive?.budget ?? maxPriceIn(text);
  const mode = searchModeOf(text, cityIn(text) !== undefined, directive);
  // Запасной путь: город рядом с отказом («из Москвы не надо») нужным не записывается.
  const cityByWords =
    directive?.fallback === true && hasRefusal(text) ? undefined : cityIn(text);
  const city =
    directive === undefined || directive.fallback === true
      ? (cityByWords ?? (mode.cityOnly === 'set' ? mode.exclusiveCity : undefined))
      : (placeLabelOf(directive.place) ?? namedCity(text, directive.excluded));
  const criteria: RequestCriteria = {
    ...(colors.length === 0 ? {} : { colors }),
    ...(volumesMl.length === 0 ? {} : { volumesMl }),
    ...(maxPrice === undefined ? {} : { maxPrice }),
    ...(city === undefined ? {} : { city }),
    // F15: снятие пишет `false` (не затирает до undefined): город остаётся, фильтр снят.
    ...(mode.cityOnly === undefined ? {} : { cityOnly: mode.cityOnly === 'set' }),
    ...(mode.webOnly === undefined ? {} : { webOnly: mode.webOnly === 'set' || undefined }),
    ...(mode.madeToOrderOnly === undefined
      ? {}
      : { madeToOrderOnly: mode.madeToOrderOnly === 'set' || undefined }),
  };
  return Object.keys(criteria).length === 0 ? undefined : criteria;
}

/** Город из слов реплики, если сотрудник его не исключил («из Москвы не надо»). */
function namedCity(text: string, excluded: readonly string[] | undefined): string | undefined {
  const found = cityIn(text);
  if (found === undefined) return undefined;
  const skip = (excluded ?? []).map((name) => placeLabelOf(name) ?? name.toLowerCase());
  return skip.some((name) => name.toLowerCase() === found.toLowerCase()) ? undefined : found;
}

/** Допуск сравнения объёма: 0,7 л и 700 мл - один объём, 650 мл - другой. */
const VOLUME_TOLERANCE = 0.02;

/** Голое число из трёх-четырёх цифр: «Santorini 700», но не «19383.30» и не «2690,5». */
const BARE_NUMBER = /(?<![\p{L}\d.,-])(\d{3,4})(?![\p{L}\d]|[.,]\d)/gu;
/** После числа стоит другая единица (штуки, размер, деньги): это не объём. */
const OTHER_UNIT_AFTER = /^\s*(?:шт|мм|см|гр?(?![\p{L}])|кг|₽|руб|р(?![\p{L}])|%|[xх×])/iu;

/**
 * Голое число в названии, равное нужному объёму в мл («Термокружка Santorini 700»): когда в
 * позиции назван объём, такое число у посуды и есть объём. Работает, только если в названии нет
 * объёма с единицей, а у числа нет другой единицы («700 шт»).
 */
export function bareVolumeIn(title: string, wanted: readonly number[]): number | undefined {
  if (volumesMlIn(title).length > 0) return undefined;
  for (const match of title.matchAll(BARE_NUMBER)) {
    const value = Number(match[1]);
    const rest = title.slice((match.index ?? 0) + match[0].length);
    if (OTHER_UNIT_AFTER.test(rest)) continue;
    if (wanted.some((target) => Math.abs(value - target) <= target * VOLUME_TOLERANCE)) {
      return value;
    }
  }
  return undefined;
}

/** Итог сверки строки прайса с критериями. */
export type CriteriaFit = 'confirmed' | 'unknown' | 'conflict';

export interface RowCriteriaVerdict {
  fit: CriteriaFit;
  /** Строка дороже бюджета даже по самой низкой ступени: не берётся. */
  overBudget: boolean;
  /** Пометка для строки: что не совпало или не названо. */
  note?: string | undefined;
  /** Насколько ближайший объём строки далёк от нужного (доля нужного); только при конфликте. */
  volumeGap?: number | undefined;
  /**
   * Обычная цена выше бюджета, а проходит только ступень тиража или суммы заказа: с какого
   * тиража/суммы цена укладывается («в бюджет от 100 шт»). Строка остаётся, но не точная.
   */
  budgetCondition?: string | undefined;
}

/** Место в порядке: подтверждённые раньше неизвестных, неизвестные раньше конфликтующих. */
export const CRITERIA_FIT_RANK: Readonly<Record<CriteriaFit, number>> = {
  confirmed: 0,
  unknown: 1,
  conflict: 2,
};

/** Валюты, в которых бюджет сравнивается с ценой строки. */
const BUDGET_CURRENCIES: ReadonlySet<string> = new Set(['RUB', 'RUR']);

/** Ступень цены строки: от какого тиража (штук) или суммы заказа (₽) действует цена. */
export interface CriteriaPriceTier {
  minQuantity: number;
  price: number;
}

/** Строка прайса для сверки с критериями. */
export interface CriteriaRow {
  productName: string;
  sku?: string | undefined;
  /** Обычная цена (минимального тиража). */
  price: number;
  currency: string;
  /** Ступени тиража или суммы заказа; бюджет проходит и по ним, но с пометкой условия. */
  tiers?: readonly CriteriaPriceTier[] | undefined;
  /** Основание порогов ступеней: `order_sum` - суммы заказа в рублях, иначе штуки. */
  tierBasis?: string | undefined;
  /**
   * Цена словами («от N», диапазон) или без ясной единицы: это нижняя граница, итог может быть
   * выше. Бюджет такая цена подтвердить не может: «не проверить»; нижняя граница выше бюджета -
   * «дороже бюджета».
   */
  qualified?: boolean | undefined;
}

/** Основание ступеней «сумма заказа» (то же значение, что у цены в шорт-листе). */
const ORDER_SUM_BASIS = 'order_sum';

/** Условие, с которого цена укладывается в бюджет: первая ступень не дороже бюджета. */
function budgetConditionOf(row: CriteriaRow, maxPrice: number): string | undefined {
  const tier = [...(row.tiers ?? [])]
    .sort((a, b) => a.minQuantity - b.minQuantity)
    .find((candidate) => candidate.price <= maxPrice);
  if (tier === undefined) return undefined;
  return row.tierBasis === ORDER_SUM_BASIS
    ? `в бюджет от заказа на ${tier.minQuantity} ₽`
    : `в бюджет от ${tier.minQuantity} шт`;
}

/** Ближайшее расхождение объёмов строки с нужными, доля нужного объёма; нет объёмов - ничего. */
function volumeGapOf(own: readonly number[], wanted: readonly number[]): number | undefined {
  const gaps = own.flatMap((value) => wanted.map((target) => Math.abs(value - target) / target));
  return gaps.length === 0 ? undefined : Math.min(...gaps);
}

/**
 * Сверить строку прайса (название, артикул, цена) с критериями позиции. Цвет и объём - по
 * названию строки: назван другой - конфликт, не назван - неизвестно, назван нужный -
 * подтверждено. Бюджет - по цене строки в рублях: дороже даже по низшей ступени - `overBudget`;
 * дороже по обычной цене, но проходит ступень - подтверждение снимается и ставится условие.
 * Без критериев - подтверждено.
 */
export function rowCriteriaVerdict(
  criteria: RequestCriteria | undefined,
  row: CriteriaRow,
): RowCriteriaVerdict {
  if (criteria === undefined) return { fit: 'confirmed', overBudget: false };
  const text = `${row.productName} ${row.sku ?? ''}`;
  const conflicts: string[] = [];
  const unknowns: string[] = [];
  let volumeGap: number | undefined;
  if (criteria.colors !== undefined) {
    const own = colorsIn(text);
    if (own.length === 0) unknowns.push('цвет не указан');
    else if (!own.some((color) => criteria.colors?.includes(color) === true)) {
      conflicts.push('другой цвет');
    }
  }
  if (criteria.volumesMl !== undefined) {
    const wanted = criteria.volumesMl;
    // D30: голое число, равное нужному объёму в мл, у названия без единиц - это объём.
    const bare = bareVolumeIn(text, wanted);
    const own = bare === undefined ? volumesMlIn(text) : [bare];
    if (own.length === 0) unknowns.push('объём не указан');
    else if (
      !own.some((value) =>
        wanted.some((target) => Math.abs(value - target) <= target * VOLUME_TOLERANCE),
      )
    ) {
      conflicts.push('другой объём');
      volumeGap = volumeGapOf(own, wanted);
    }
  }
  const inRubles = BUDGET_CURRENCIES.has(row.currency.trim().toUpperCase());
  const lowest = Math.min(row.price, ...(row.tiers ?? []).map((tier) => tier.price));
  const overBudget = criteria.maxPrice !== undefined && inRubles && lowest > criteria.maxPrice;
  const budgetCondition =
    criteria.maxPrice !== undefined && inRubles && row.price > criteria.maxPrice
      ? budgetConditionOf(row, criteria.maxPrice)
      : undefined;
  const extra = { ...(budgetCondition === undefined ? {} : { budgetCondition }) };
  if (conflicts.length > 0) {
    return { fit: 'conflict', overBudget, note: conflicts.join(', '), volumeGap, ...extra };
  }
  if (unknowns.length > 0) {
    return { fit: 'unknown', overBudget, note: `${unknowns.join(', ')}, уточните`, ...extra };
  }
  if (row.qualified === true && criteria.maxPrice !== undefined && inRubles && !overBudget) {
    // «От N» при бюджете: нижняя граница в бюджете, а итоговая цена может быть выше.
    return {
      fit: 'unknown',
      overBudget,
      note: `не проверить, цена от ${row.price}`,
      ...extra,
    };
  }
  if (budgetCondition !== undefined && !overBudget) {
    // Условная цена не делает строку точной: пометка - с какого тиража/суммы бюджет сходится.
    return { fit: 'unknown', overBudget, note: budgetCondition, ...extra };
  }
  return { fit: 'confirmed', overBudget };
}

/** Точность кандидата по критериям запроса: место и расхождение объёма при конфликте. */
export interface CandidateAccuracy {
  /** 0 - все критерии подтверждены; 1 - что-то неизвестно или условно; 2 - есть конфликт. */
  rank: number;
  /** Расхождение объёма (доля нужного), только при конфликте; меньше - ближе. */
  gap?: number | undefined;
}

/** Цена, найденная у кандидата (прайс базы, канал, страница сайта), для оценки точности. */
export interface AccuracySample {
  /** Товар, как он назван у источника. */
  offer?: string | undefined;
  amount: number;
  currency: string;
  tiers?: readonly CriteriaPriceTier[] | undefined;
  tierBasis?: string | undefined;
  /** Товар «похожий» или найден по части слов: не тот же. */
  inexact: boolean;
  /** Цена словами («от», диапазон): нижняя граница, не точная цена. */
  qualified: boolean;
}

/** Место точности «всё подтверждено», «что-то неизвестно», «конфликт». */
export const ACCURACY_RANKS = { exact: 0, unknown: 1, conflict: 2 } as const;

/**
 * Точность одной находки. «Точное» - только когда товар тот же и все названные критерии (цвет,
 * объём, бюджет) подтверждены её данными; неизвестный признак - не точное, конфликт ниже
 * неизвестного. Цена словами и сумма заказа при бюджете - неизвестно; бюджет не в рублях - тоже.
 */
export function sampleAccuracy(
  criteria: RequestCriteria | undefined,
  sample: AccuracySample,
): CandidateAccuracy {
  const verdict = rowCriteriaVerdict(criteria, {
    productName: sample.offer ?? '',
    price: sample.amount,
    currency: sample.currency,
    tiers: sample.tiers,
    tierBasis: sample.tierBasis,
    qualified: sample.qualified,
  });
  if (verdict.overBudget || verdict.fit === 'conflict') {
    return { rank: ACCURACY_RANKS.conflict, gap: verdict.volumeGap };
  }
  const budgeted = criteria?.maxPrice !== undefined;
  const budgetUnsure =
    budgeted &&
    (sample.qualified ||
      sample.tierBasis === ORDER_SUM_BASIS ||
      !BUDGET_CURRENCIES.has(sample.currency.trim().toUpperCase()));
  const unsure = sample.inexact || verdict.fit === 'unknown' || budgetUnsure;
  return { rank: unsure ? ACCURACY_RANKS.unknown : ACCURACY_RANKS.exact };
}

/** Лучшая из двух точностей: меньший ранг, при конфликте - меньшее расхождение объёма. */
export function betterAccuracy(a: CandidateAccuracy, b: CandidateAccuracy): CandidateAccuracy {
  if (a.rank !== b.rank) return a.rank < b.rank ? a : b;
  return (b.gap ?? Number.POSITIVE_INFINITY) < (a.gap ?? Number.POSITIVE_INFINITY) ? b : a;
}
