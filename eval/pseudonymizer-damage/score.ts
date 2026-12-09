import { type ReplacedSpan } from './align';

/*
 * Счёт порчи по классам полей (patch-145). Текст, который уходит в модель, собран из полей
 * разного смысла: товарные (позиция, требования, названия строк прайса), названия организаций,
 * люди и контакты, свободный текст (письма, реплики), инструкции (системный промпт). Замена
 * засчитывается полю, если пересекает его вхождение в тексте. В счёт идут только числа; слова -
 * отдельными строками подробностей, и только товарные слова и названия организаций.
 */

/** Класс поля по смыслу. */
export type FieldClass = 'product' | 'org' | 'contact' | 'free' | 'instructions';

/** Все классы в порядке вывода. */
export const FIELD_CLASSES: readonly FieldClass[] = [
  'product',
  'org',
  'contact',
  'free',
  'instructions',
];

/** Поле, значение которого входит в текст запроса. */
export interface FieldRef {
  cls: FieldClass;
  value: string;
}

/** Текст, как он уходит на маскирование, и поля внутри него. */
export interface MeasuredText {
  text: string;
  fields: FieldRef[];
}

/** Строка подробностей: слово под меткой и сколько раз (только товарные и организации). */
export interface DetailRow {
  cls: 'product' | 'org' | 'free-dict';
  word: string;
  count: number;
}

/** Счёт одного треда по одному варианту маршрута. */
export interface ThreadScore {
  texts: number;
  chars: number;
  /** Текстов, у которых исходник и результат не сопоставились (не посчитаны). */
  unaligned: number;
  replacements: number;
  byType: Record<string, number>;
  product: {
    fields: number;
    damagedFields: number;
    replacements: number;
    /** Доля товарных полей хотя бы с одной заменой. */
    damagedShare: number;
    /** Замен на 100 товарных полей. */
    per100: number;
  };
  org: { fields: number; damagedFields: number; replacements: number };
  contact: {
    fields: number;
    /** Поля, все буквы и цифры которых под метками. */
    masked: number;
    /** Поля, где хоть что-то осталось открытым (утечка). */
    leaked: number;
    /** Поля без единой метки. */
    open: number;
  };
  free: { fields: number; replacements: number; dictionaryHits: number };
  instructions: { texts: number; replacements: number };
  /** Поля, значение которых в тексте не нашлось (построитель его изменил). */
  fieldsNotFound: number;
  /** Слов под метками, похожих на ФИО: в подробности не пишутся, только число. */
  hiddenWords: number;
}

/** Знаков после запятой у долей. */
const SHARE_DIGITS = 3;
/** Поле на 100: множитель. */
const PER_HUNDRED = 100;
/** Слово из букв (кириллица, латиница) с дефисами. */
const WORD = /[A-Za-zА-Яа-яЁё]+(?:-[A-Za-zА-Яа-яЁё]+)*/g;
/** Буква или цифра: по ним считается, закрыто ли поле контакта целиком. */
const ALNUM = /[\p{L}\p{N}]/u;
/** Короче - не слово товара (предлоги, союзы, единицы). */
const MIN_DETAIL_WORD = 3;
/** Длиннее этого основа слова словаря обрезается на {@link STEM_CUT} знака (падежи). */
const STEM_KEEP_MIN = 5;
const STEM_CUT = 2;
/** Название организации-предпринимателя: это ФИО, в подробности не идёт. */
const SOLE_TRADER = /^\s*(?:ИП|индивидуальный\s+предприниматель)(?![А-Яа-яЁё])/i;

/** Пустой счёт. */
export function emptyScore(): ThreadScore {
  return {
    texts: 0,
    chars: 0,
    unaligned: 0,
    replacements: 0,
    byType: {},
    product: { fields: 0, damagedFields: 0, replacements: 0, damagedShare: 0, per100: 0 },
    org: { fields: 0, damagedFields: 0, replacements: 0 },
    contact: { fields: 0, masked: 0, leaked: 0, open: 0 },
    free: { fields: 0, replacements: 0, dictionaryHits: 0 },
    instructions: { texts: 0, replacements: 0 },
    fieldsNotFound: 0,
    hiddenWords: 0,
  };
}

/** Основа слова для словаря товаров: нижний регистр, «ё» -> «е», без падежного хвоста. */
export function stemOf(word: string): string {
  const low = word.toLowerCase().replaceAll('ё', 'е');
  return low.length > STEM_KEEP_MIN ? low.slice(0, low.length - STEM_CUT) : low;
}

/** Словарь товаров по названиям строк прайсов: основы слов не короче {@link MIN_DETAIL_WORD}. */
export function productDictionary(names: Iterable<string>): Set<string> {
  const stems = new Set<string>();
  for (const name of names) {
    for (const match of name.matchAll(WORD)) {
      if (match[0].length >= MIN_DETAIL_WORD) stems.add(stemOf(match[0]));
    }
  }
  return stems;
}

/** Позиции значения в тексте: как есть и в виде строки JSON (кавычки и переводы экранированы). */
export function occurrences(text: string, value: string): Array<[number, number]> {
  const forms = new Set([value, JSON.stringify(value).slice(1, -1)]);
  const found: Array<[number, number]> = [];
  for (const form of forms) {
    if (form === '') continue;
    let from = 0;
    for (;;) {
      const at = text.indexOf(form, from);
      if (at < 0) break;
      found.push([at, at + form.length]);
      from = at + form.length;
    }
  }
  return found;
}

/** Пересекаются ли полуинтервалы. */
function overlaps(a: [number, number], span: ReplacedSpan): boolean {
  return span.start < a[1] && a[0] < span.end;
}

/** Все ли буквы и цифры отрезка под метками. */
function fullyCovered(text: string, range: [number, number], spans: ReplacedSpan[]): boolean {
  for (let i = range[0]; i < range[1]; i += 1) {
    if (!ALNUM.test(text.charAt(i))) continue;
    if (!spans.some((span) => span.start <= i && i < span.end)) return false;
  }
  return true;
}

/** Настройки счёта одного текста. */
export interface ScoreOptions {
  /** Словарь товаров (основы): замены слов из него в свободном тексте - кандидаты порчи. */
  dictionary: ReadonlySet<string>;
  /** Похоже ли слово на ФИО: такие слова в подробности не пишутся. */
  personLike: (word: string) => boolean;
}

/** Слова фрагмента под меткой в подробности: только буквенные и не похожие на ФИО. */
function detailWords(
  fragment: string,
  cls: DetailRow['cls'],
  options: ScoreOptions,
  score: ThreadScore,
  details: Map<string, DetailRow>,
): void {
  for (const match of fragment.matchAll(WORD)) {
    const word = match[0];
    if (word.length < MIN_DETAIL_WORD) continue;
    if (cls === 'free-dict' && !options.dictionary.has(stemOf(word))) continue;
    if (options.personLike(word)) {
      score.hiddenWords += 1;
      continue;
    }
    const key = `${cls}\t${word.toLowerCase()}`;
    const row = details.get(key) ?? { cls, word: word.toLowerCase(), count: 0 };
    row.count += 1;
    details.set(key, row);
  }
}

/**
 * Добавить к счёту один текст: его поля и заменённые фрагменты. `spans === undefined` - текст
 * не сопоставился (сервис вернул не то), он считается в `unaligned`, но не в замены.
 */
export function addText(
  score: ThreadScore,
  details: Map<string, DetailRow>,
  item: MeasuredText,
  spans: ReplacedSpan[] | undefined,
  options: ScoreOptions,
): void {
  score.texts += 1;
  score.chars += item.text.length;
  if (spans === undefined) {
    score.unaligned += 1;
    return;
  }
  score.replacements += spans.length;
  for (const span of spans) score.byType[span.type] = (score.byType[span.type] ?? 0) + 1;
  for (const field of item.fields) {
    const ranges = occurrences(item.text, field.value);
    if (ranges.length === 0) {
      score.fieldsNotFound += 1;
      continue;
    }
    const hits = spans.filter((span) => ranges.some((range) => overlaps(range, span)));
    addField(score, details, item.text, field, ranges, hits, options);
  }
}

/** Счёт одного поля по его классу. */
function addField(
  score: ThreadScore,
  details: Map<string, DetailRow>,
  text: string,
  field: FieldRef,
  ranges: Array<[number, number]>,
  hits: ReplacedSpan[],
  options: ScoreOptions,
): void {
  const fragments = hits.map((span) => text.slice(span.start, span.end));
  switch (field.cls) {
    case 'product':
      score.product.fields += 1;
      score.product.replacements += hits.length;
      if (hits.length > 0) score.product.damagedFields += 1;
      for (const fragment of fragments) {
        detailWords(fragment, 'product', options, score, details);
      }
      return;
    case 'org':
      score.org.fields += 1;
      score.org.replacements += hits.length;
      if (hits.length > 0) score.org.damagedFields += 1;
      // Предприниматель назван по ФИО: слова его названия - только числом.
      if (SOLE_TRADER.test(field.value)) {
        score.hiddenWords += fragments.length;
        return;
      }
      for (const fragment of fragments) detailWords(fragment, 'org', options, score, details);
      return;
    case 'contact': {
      score.contact.fields += 1;
      if (hits.length === 0) score.contact.open += 1;
      const covered = ranges.every((range) => fullyCovered(text, range, hits));
      if (covered) score.contact.masked += 1;
      else score.contact.leaked += 1;
      return;
    }
    case 'free':
      score.free.fields += 1;
      score.free.replacements += hits.length;
      for (const fragment of fragments) {
        // Замена со словом из словаря товаров - кандидат порчи (не обязательно порча: слово
        // словаря бывает и фамилией).
        if (dictionaryWordIn(fragment, options)) score.free.dictionaryHits += 1;
        detailWords(fragment, 'free-dict', options, score, details);
      }
      return;
    case 'instructions':
      score.instructions.texts += 1;
      score.instructions.replacements += hits.length;
      return;
  }
}

/** Есть ли во фрагменте слово словаря товаров. */
function dictionaryWordIn(fragment: string, options: ScoreOptions): boolean {
  for (const match of fragment.matchAll(WORD)) {
    if (match[0].length >= MIN_DETAIL_WORD && options.dictionary.has(stemOf(match[0]))) {
      return true;
    }
  }
  return false;
}

/** Довести доли после всех текстов. */
export function finishScore(score: ThreadScore): ThreadScore {
  const fields = score.product.fields;
  const share = fields === 0 ? 0 : score.product.damagedFields / fields;
  const per100 = fields === 0 ? 0 : (score.product.replacements * PER_HUNDRED) / fields;
  score.product.damagedShare = Number(share.toFixed(SHARE_DIGITS));
  score.product.per100 = Number(per100.toFixed(SHARE_DIGITS));
  return score;
}
