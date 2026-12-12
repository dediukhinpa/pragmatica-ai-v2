import {
  BROAD_PLACES,
  RU_CITY_ROWS,
  RU_REGIONS,
  SHARED_CODES,
  type RegionData,
} from './ru-places-data';

/**
 * Места России в тексте (fix/candidate-region): падежи и формы названий городов и субъектов,
 * город и субъект по телефонному коду, разбор места в просьбе сотрудника («в Челябинске»,
 * «челябинские», «по Челябинской области», «Пермский край», «Татарстан»). Данные - в
 * `ru-places-data.ts`; что считать присутствием фирмы - `supplier-place.ts`.
 *
 * Падежи строятся правилами по окончанию (объединение форм всех родов и типов склонения):
 * лишняя форма безвредна, пока совпадает только с названием своего же города, а неправильные
 * падежи (Орёл - Орла, Елец - Ельца) лежат в данных явно.
 */

export type { RegionData } from './ru-places-data';

/** Город справочника. */
export interface CityData {
  /** Название в именительном падеже, как пишется. */
  name: string;
  region: RegionData;
  /** Коды города (4-5 знаков), однозначные. */
  codes: readonly string[];
  /** Основа прилагательного («челябинск» для «челябинские»). */
  adjective?: string | undefined;
  /** На сайте - только после «г.» или индекса (совпадает с обычным словом или именем). */
  needsMarker: boolean;
  /** Не склоняется (Сочи, Тольятти). */
  indeclinable: boolean;
}

/** Нормализация для сравнения: регистр, «ё», дефисы и пробелы. */
export function normPlace(text: string): string {
  return text
    .toLowerCase()
    .replaceAll('ё', 'е')
    .replace(/[‐-―]/gu, '-')
    .replace(/\s+/gu, ' ')
    .trim();
}

/** Окончания прилагательного: все роды, числа и падежи. */
const ADJ_ENDINGS = [
  'ий', 'ый', 'ой', 'ая', 'яя', 'ое', 'ее', 'ие', 'ые', 'ого', 'его', 'ому', 'ему', 'им', 'ым',
  'ом', 'ем', 'ую', 'юю', 'ей', 'их', 'ых', 'ими', 'ыми',
] as const;

/** Окончания прилагательного в именительном падеже (названия так и записаны). */
const NOMINATIVE_ADJ_ENDINGS = ['ий', 'ый', 'ой', 'ая', 'яя', 'ое', 'ее', 'ие', 'ые'] as const;

/** Окончание прилагательного у названия в именительном падеже: «ий», «ая», «ые». */
function adjectiveEnding(word: string): string | undefined {
  return NOMINATIVE_ADJ_ENDINGS.find(
    (ending) => word.length > ending.length + 2 && word.endsWith(ending),
  );
}

/** Формы прилагательного по основе. */
function adjectiveForms(stem: string): string[] {
  return ADJ_ENDINGS.map((ending) => stem + ending);
}

/** Падежные формы одного слова существительного или прилагательного (нормализованного). */
export function wordForms(word: string): string[] {
  const forms = new Set([word]);
  const add = (base: string, endings: readonly string[]): void => {
    for (const ending of endings) forms.add(base + ending);
  };
  const last = word.slice(-1);
  const base = word.slice(0, -1);
  const adjEnding = /(?:ий|ый|ой|ая|яя|ое|ее|ие|ые)$/u.exec(word)?.[0];
  if (adjEnding !== undefined && word.length > 4) {
    for (const form of adjectiveForms(word.slice(0, -2))) forms.add(form);
  } else if (last === 'ь') {
    add(base, ['и', 'ью', 'я', 'ю', 'ем', 'е']);
  } else if (last === 'й') {
    add(base, ['я', 'ю', 'ем', 'е']);
  } else if (last === 'а') {
    add(base, ['ы', 'и', 'е', 'у', 'ой', 'ою', 'ей']);
  } else if (last === 'я') {
    add(base, ['и', 'е', 'ю', 'ей']);
  } else if (last === 'ы' || last === 'и') {
    add(base, ['ах', 'ях', 'ам', 'ям', 'ами', 'ями']);
  } else if (last === 'о') {
    add(base, ['а', 'у', 'ом', 'е']);
  } else if (/[бвгджзклмнпрстфхцчшщ]$/u.test(word)) {
    add(word, ['а', 'у', 'ом', 'ем', 'е']);
    // Беглая «е»: Череповец - Череповца.
    if (word.endsWith('ец')) add(`${word.slice(0, -2)}ц`, ['а', 'у', 'ом', 'ем', 'е']);
  }
  return [...forms];
}

/** Все сочетания форм слов (по одной форме на слово). */
function product(parts: readonly (readonly string[])[], joiner: string): string[] {
  let out: string[] = [''];
  for (const options of parts) {
    out = out.flatMap((head) => options.map((form) => (head === '' ? form : head + joiner + form)));
  }
  return out;
}

/**
 * Формы составного названия. Через дефис: «Ростов-на-Дону» - склоняется первая часть,
 * «Петропавловск-Камчатский» - обе, «Йошкар-Ола», «Ханты-Мансийск» - последняя.
 */
function hyphenForms(word: string): string[] {
  const parts = word.split('-');
  if (parts.length === 1) return wordForms(word);
  if (parts.includes('на')) {
    const [head = '', ...rest] = parts;
    return wordForms(head).map((form) => [form, ...rest].join('-'));
  }
  const tail = parts[parts.length - 1] ?? '';
  const head = parts.slice(0, -1).join('-');
  // «Петропавловск-Камчатский»: склоняются обе части; «Ханты-Мансийск» - только последняя.
  if (adjectiveEnding(tail) !== undefined && parts.length === 2 && /[^аеиоуыэюя]$/u.test(head)) {
    return product(parts.map(wordForms), '-');
  }
  return wordForms(tail).map((form) => `${head}-${form}`);
}

/** Падежные формы названия (нормализованные). Несклоняемое - как есть. */
export function nameForms(name: string, indeclinable = false): string[] {
  const norm = normPlace(name);
  if (indeclinable) return [norm];
  return product(norm.split(' ').map(hyphenForms), ' ');
}

/** Разобрать строку справочника городов. */
function parseCityRow(row: string, regions: ReadonlyMap<string, RegionData>): {
  city: CityData;
  forms: string[];
  nominatives: readonly string[];
} {
  const [name = '', regionId = '', codes = '', adjective = '', flags = '', extra = ''] =
    row.split('|');
  const region = regions.get(regionId);
  if (region === undefined) throw new Error(`ru-places: нет субъекта ${regionId} у ${name}`);
  const norm = normPlace(name);
  const autoAdj = /(?:ск|цк)$/u.test(norm) && !norm.includes(' ') ? norm : undefined;
  const city: CityData = {
    name,
    region,
    codes: codes === '' ? [] : codes.split(','),
    adjective: adjective === '' ? autoAdj : adjective,
    needsMarker: flags.includes('g'),
    indeclinable: flags.includes('!'),
  };
  // Другие названия в именительном («питер», «петербург») склоняются: «в Питере».
  const extras = (extra === '' ? [] : extra.split(',').map(normPlace)).flatMap((word) =>
    DECLINABLE_EXTRA.test(word) ? wordForms(word) : [word],
  );
  const indeclinable = flags.includes('!');
  const initials = initialForms(norm, indeclinable);
  const forms = [...nameForms(name, indeclinable), ...extras, ...initials.forms];
  return { city, forms, nominatives: initials.nominatives };
}

/** Другое название, которое склоняется: одно слово на согласную или «ь», не сокращение. */
const DECLINABLE_EXTRA = /^[а-я]{4,}[бвгджзклмнпрстфхцчшщь]$/u;

/**
 * Сокращение первого слова до буквы: «Н. Новгород», «Н.Тагил», «С.-Петербург» - формы
 * «н новгород», «с-петербург». Без них «Н. Новгород» сводился к одному «Новгороду» (Великий).
 */
function initialForms(
  norm: string,
  indeclinable: boolean,
): { forms: string[]; nominatives: string[] } {
  const words = norm.split(' ');
  const forms: string[] = [];
  const nominatives: string[] = [];
  const [first = '', ...rest] = words;
  if (rest.length > 0 && first.length > 1 && !first.includes('-')) {
    const tails = indeclinable ? [rest.join(' ')] : product(rest.map(hyphenForms), ' ');
    for (const tail of tails) forms.push(`${first.charAt(0)} ${tail}`);
    nominatives.push(`${first.charAt(0)} ${rest.join(' ')}`);
  }
  const parts = first.split('-');
  if (rest.length === 0 && parts.length === 2 && !parts.includes('на') && parts[0] !== '') {
    const [head = '', tail = ''] = parts;
    const tails = indeclinable ? [tail] : wordForms(tail);
    for (const form of tails) forms.push(`${head.charAt(0)}-${form}`, `${head.charAt(0)} ${form}`);
    nominatives.push(`${head.charAt(0)}-${tail}`, `${head.charAt(0)} ${tail}`);
  }
  return { forms, nominatives };
}

/** Найденная форма города: город и признак именительного падежа. */
export interface CityForm {
  city: CityData;
  nominative: boolean;
}

/** Указатели справочника: строятся один раз. */
interface PlaceIndex {
  regions: ReadonlyMap<string, RegionData>;
  cities: readonly CityData[];
  /** Форма названия города (1-3 слова) -> города. */
  cityForms: ReadonlyMap<string, readonly CityForm[]>;
  /** Форма прилагательного города («челябинские») -> города. */
  cityAdjectives: ReadonlyMap<string, readonly CityData[]>;
  /** Форма прилагательного субъекта («челябинской») -> субъекты. */
  regionAdjectives: ReadonlyMap<string, readonly RegionData[]>;
  /** Другие названия субъекта во всех формах («татарстане», «подмосковье»). */
  regionNames: ReadonlyMap<string, readonly RegionData[]>;
  /** Сокращения субъектов (только просьба): «мо», «хмао». */
  regionAbbr: ReadonlyMap<string, RegionData>;
  /** Код -> город (4-5 знаков). */
  cityCodes: ReadonlyMap<string, CityData>;
  /** Код АВС -> субъекты (общий код - несколько). */
  regionCodes: ReadonlyMap<string, readonly RegionData[]>;
  /** Наибольшее число слов в форме названия. */
  maxWords: number;
}

function push<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  const list = map.get(key);
  if (list === undefined) map.set(key, [value]);
  else if (!list.includes(value)) list.push(value);
}

/** Прилагательное в названии субъекта: «Челябинская область» - «челябинск». */
function regionAdjectiveStem(region: RegionData): string | undefined {
  const words = normPlace(region.name).replace(/[()]/gu, ' ').split(/\s+/u);
  for (const word of words) {
    if (word === 'республика' || word === 'автономный' || word === 'автономная') continue;
    const ending = adjectiveEnding(word);
    if (ending !== undefined) return word.slice(0, -ending.length);
  }
  return undefined;
}

/** Название субъекта без слова вида: «Республика Татарстан» - «Татарстан». */
function regionBareName(region: RegionData): string | undefined {
  if (region.kind === 'federal') return region.name;
  if (region.kind !== 'republic') return undefined;
  const bare = region.name.replace(/Республика/u, '').replace(/\(.*\)/u, '').trim();
  return adjectiveEnding(normPlace(bare).split(/[\s-]/u)[0] ?? '') === undefined
    ? bare
    : undefined;
}

/** Несклоняемые названия субъектов. */
const INDECLINABLE_REGIONS: ReadonlySet<string> = new Set(['коми', 'марий эл']);

let cachedIndex: PlaceIndex | undefined;

/** Указатели справочника (строятся при первом обращении). */
export function placeIndex(): PlaceIndex {
  if (cachedIndex !== undefined) return cachedIndex;
  const regions = new Map(RU_REGIONS.map((region) => [region.id, region]));
  const cityForms = new Map<string, CityForm[]>();
  const cityAdjectives = new Map<string, CityData[]>();
  const regionAdjectives = new Map<string, RegionData[]>();
  const regionNames = new Map<string, RegionData[]>();
  const regionAbbr = new Map<string, RegionData>();
  const cityCodes = new Map<string, CityData>();
  const regionCodes = new Map<string, RegionData[]>();
  const cities: CityData[] = [];
  let maxWords = 1;
  for (const row of RU_CITY_ROWS) {
    const { city, forms, nominatives } = parseCityRow(row, regions);
    cities.push(city);
    const nominative = normPlace(city.name);
    for (const form of forms) {
      const known = cityForms.get(form)?.find((item) => item.city === city);
      if (known !== undefined) continue;
      const isNominative = form === nominative || nominatives.includes(form);
      push(cityForms, form, { city, nominative: isNominative });
      maxWords = Math.max(maxWords, form.split(' ').length);
    }
    if (city.adjective !== undefined) {
      for (const form of adjectiveForms(city.adjective)) push(cityAdjectives, form, city);
    }
    for (const code of city.codes) cityCodes.set(code, city);
  }
  for (const region of RU_REGIONS) {
    const stem = regionAdjectiveStem(region);
    if (stem !== undefined) {
      for (const form of adjectiveForms(stem)) push(regionAdjectives, form, region);
    }
    const names = [region.name, regionBareName(region), ...(region.aliases ?? [])];
    for (const name of names) {
      if (name === undefined) continue;
      const indeclinable = INDECLINABLE_REGIONS.has(normPlace(name));
      for (const form of nameForms(name.replace(/\(.*\)/u, '').trim(), indeclinable)) {
        push(regionNames, form, region);
        maxWords = Math.max(maxWords, form.split(' ').length);
      }
    }
    for (const abbr of region.abbr ?? []) regionAbbr.set(abbr, region);
    for (const code of region.codes) push(regionCodes, code, region);
  }
  // «в Крыму» - особая форма.
  const krym = regions.get('krym');
  if (krym !== undefined) push(regionNames, 'крыму', krym);
  for (const [code, ids] of Object.entries(SHARED_CODES)) {
    for (const id of ids) {
      const region = regions.get(id);
      if (region !== undefined) push(regionCodes, code, region);
    }
  }
  cachedIndex = {
    regions,
    cities,
    cityForms,
    cityAdjectives,
    regionAdjectives,
    regionNames,
    regionAbbr,
    cityCodes,
    regionCodes,
    maxWords,
  };
  return cachedIndex;
}

/** Город федерального значения как город справочника. */
function federalCity(region: RegionData): CityData | undefined {
  return placeIndex().cities.find((city) => city.name === region.name);
}

/** Длина российского номера без кода страны. */
const NATIONAL_DIGITS = 10;
/** Длины кодов городов в справочнике: длинный код проверяется первым. */
const CITY_CODE_LENGTHS = [5, 4, 3] as const;
const AREA_CODE_DIGITS = 3;

/** Что телефон говорит о месте. */
export interface PhonePlace {
  /** Код, по которому узнано место (3-5 знаков). */
  code: string;
  /** Субъекты кода: один - субъект известен, два - код общий. */
  regions: readonly RegionData[];
  /** Город, если код города однозначен (или субъект - город федерального значения). */
  city?: CityData | undefined;
}

/**
 * Место по нормализованному номеру `+7XXXXXXXXXX`. Без места: мобильные (9xx), 8-800 и прочие
 * негеографические (8xx без субъекта), Казахстан (+7 7xx), неизвестный код.
 */
export function phonePlace(normalized: string): PhonePlace | undefined {
  const digits = normalized.replace(/\D/gu, '');
  if (digits.length !== NATIONAL_DIGITS + 1 || !/^[78]/u.test(digits)) return undefined;
  const national = digits.slice(1);
  if (/^[79]/u.test(national)) return undefined;
  const index = placeIndex();
  for (const length of CITY_CODE_LENGTHS) {
    const city = index.cityCodes.get(national.slice(0, length));
    if (city !== undefined) {
      return { code: national.slice(0, length), regions: [city.region], city };
    }
  }
  const area = national.slice(0, AREA_CODE_DIGITS);
  const regions = index.regionCodes.get(area);
  if (regions === undefined || regions.length === 0) return undefined;
  const [only] = regions;
  const federal = regions.length === 1 && only?.kind === 'federal' ? only : undefined;
  const city = federal === undefined ? undefined : federalCity(federal);
  return { code: area, regions, ...(city === undefined ? {} : { city }) };
}

/** Слово текста с положением. */
export interface PlaceToken {
  /** Нормализованное слово. */
  norm: string;
  /** Как написано. */
  raw: string;
  start: number;
  end: number;
  /** Одна заглавная буква с точкой («Н.»): сокращение первого слова названия. */
  initial: boolean;
}

const WORD = /[\p{L}][\p{L}-]*[\p{L}]|[\p{L}]/gu;

/** Одна заглавная буква. */
const INITIAL_LETTER = /^\p{Lu}$/u;

/** Слова текста с положением (дефисные слова - одним словом). */
export function placeTokens(text: string): PlaceToken[] {
  return [...text.matchAll(WORD)].map((match) => ({
    norm: normPlace(match[0]),
    raw: match[0],
    start: match.index,
    end: match.index + match[0].length,
    initial: INITIAL_LETTER.test(match[0]) && text.charAt(match.index + 1) === '.',
  }));
}

/** Упоминание города в тексте: слова с `from` по `to` (не включая). */
export interface CityMention {
  cities: readonly CityForm[];
  from: number;
  to: number;
}

/** Самые длинные совпадения форм городов в словах (не пересекаются). */
export function cityMentions(tokens: readonly PlaceToken[]): CityMention[] {
  const index = placeIndex();
  const out: CityMention[] = [];
  for (let at = 0; at < tokens.length; ) {
    let found: CityMention | undefined;
    for (let words = Math.min(index.maxWords, tokens.length - at); words >= 1; words -= 1) {
      const key = tokens
        .slice(at, at + words)
        .map((token) => token.norm)
        .join(' ');
      const cities = index.cityForms.get(key);
      if (cities !== undefined) {
        found = { cities, from: at, to: at + words };
        break;
      }
    }
    // «Н. Новгород», а такого сокращения в справочнике нет: не угадываем другой город.
    const abbreviated = found !== undefined && tokens[at - 1]?.initial === true;
    if (found === undefined || abbreviated) {
      at += 1;
    } else {
      out.push(found);
      at = found.to;
    }
  }
  return out;
}

/** Слова вида субъекта: «область», «обл», «край», «республика», «АО», «округ». */
const REGION_NOUN = /^(?:обл|област\p{L}*|кра[йяюе]|краем|республик\p{L}*|респ|ао|округ\p{L}*)$/u;
/** «автономный», «автономного»... перед «округ»/«область». */
const AUTONOMOUS = /^автономн\p{L}*$/u;

/** Упоминание субъекта в тексте. */
export interface RegionMention {
  regions: readonly RegionData[];
  from: number;
  to: number;
}

/**
 * Субъекты в словах: прилагательное с видом («Челябинской обл.», «Пермский край»,
 * «Республика Татарстан») и названия-синонимы («Татарстан», «Кубань», «Подмосковье»).
 * Прилагательное без вида («челябинские») субъектом не считается: это город.
 */
export function regionMentions(tokens: readonly PlaceToken[]): RegionMention[] {
  const index = placeIndex();
  const out: RegionMention[] = [];
  for (let at = 0; at < tokens.length; at += 1) {
    const token = tokens[at];
    if (token === undefined) continue;
    const adjective = index.regionAdjectives.get(token.norm);
    if (adjective !== undefined) {
      const next = tokens[at + 1]?.norm ?? '';
      const after = tokens[at + 2]?.norm ?? '';
      const before = tokens[at - 1]?.norm ?? '';
      const kind =
        REGION_NOUN.test(next) ||
        (AUTONOMOUS.test(next) && REGION_NOUN.test(after)) ||
        /^республик/u.test(before);
      if (kind) {
        out.push({ regions: adjective, from: at, to: at + 2 });
        continue;
      }
    }
    for (let words = Math.min(index.maxWords, tokens.length - at); words >= 1; words -= 1) {
      const key = tokens
        .slice(at, at + words)
        .map((item) => item.norm)
        .join(' ');
      const named = index.regionNames.get(key);
      if (named !== undefined) {
        out.push({ regions: named, from: at, to: at + words });
        at += words - 1;
        break;
      }
    }
  }
  return out;
}

/** Цель проверки: просьба сотрудника о месте. */
export interface PlaceTarget {
  /** Как место названо сотрудником для показа («Челябинск», «Челябинская область»). */
  label: string;
  /** Предложный падеж для строки над блоком: «в Челябинске», «в Пермском крае». */
  where: string;
  /** Города справочника (город назван). */
  cities: readonly CityData[];
  /** Субъекты (назван субъект или «город и область»). */
  regions: readonly RegionData[];
}

/** Итог разбора просьбы: цель, широкое место или ничего. */
export type PlaceRequest =
  | { kind: 'target'; target: PlaceTarget }
  | { kind: 'broad'; label: string }
  | { kind: 'none' };

/** «и область», «с областью», «и МО»: город вместе со своим субъектом. */
const WITH_REGION =
  /(?:^|\s)(?:и|с|плюс)\s+(?:обл\p{L}*|област\p{L}*|кра[йеюя]\p{L}*|регион\p{L}*)/u;
/** Предложный падеж слова названия: «Челябинск» - «Челябинске», «область» - «области». */
function prepositional(word: string): string {
  const ending = adjectiveEnding(word);
  if (ending !== undefined) {
    const stem = word.slice(0, -ending.length);
    // Мягкая основа: «Нижний» - «Нижнем», «Верхняя» - «Верхней».
    if (word.endsWith('ний')) return `${stem}ем`;
    if (word.endsWith('няя')) return `${stem}ей`;
    if (ending === 'ая' || ending === 'яя') return `${stem}ой`;
    if (ending === 'ые' || ending === 'ие') return `${stem}ых`;
    return `${stem}ом`;
  }
  const base = word.slice(0, -1);
  if (word === 'крым') return 'крыму';
  if (word.endsWith('ия')) return `${base}и`;
  if (word.endsWith('й')) return `${base}е`;
  // Мужской род на -ь: Ярославль, Ставрополь, Анадырь - «е»; женский (Пермь, Тверь) - «и».
  if (/(?:[^т]аль|[^а]ль|ырь)$/u.test(word)) return `${base}е`;
  if (word.endsWith('ь')) return `${base}и`;
  if (/[ая]$/u.test(word)) return `${base}е`;
  if (/[ыи]$/u.test(word)) return `${base}ах`;
  if (/[бвгджзклмнпрстфхцчшщ]$/u.test(word)) return `${word}е`;
  return word;
}

/** Предложный падеж названия по частям; дефисные - как в `hyphenForms`. */
function prepositionalName(name: string, indeclinable: boolean): string {
  if (indeclinable) return name;
  return name
    .split(' ')
    .map((word) => {
      const parts = word.split('-');
      const lower = parts.map((part) => normPlace(part));
      const cased = (value: string, like: string): string =>
        /^\p{Lu}/u.test(like) ? value.charAt(0).toUpperCase() + value.slice(1) : value;
      if (parts.length === 1) return cased(prepositional(lower[0] ?? ''), word);
      const at = lower.includes('на') ? 0 : parts.length - 1;
      const both =
        parts.length === 2 &&
        /[бвгджзклмнпрстфхцчшщ]$/u.test(lower[0] ?? '') &&
        adjectiveEnding(lower[1] ?? '') !== undefined;
      return parts
        .map((part, index) =>
          index === at || both ? cased(prepositional(lower[index] ?? ''), part) : part,
        )
        .join('-');
    })
    .join(' ');
}

/** «в Челябинске», «в Пермском крае», «в Татарстане»; несколько мест - списком. */
function whereOf(cities: readonly CityData[], regions: readonly RegionData[]): string {
  const names = [
    ...cities.map((city) => prepositionalName(city.name, city.indeclinable)),
    ...regions.map((region) => {
      const name = regionShortFull(region);
      return prepositionalName(name, INDECLINABLE_REGIONS.has(normPlace(name)));
    }),
  ];
  if (names.length === 1) return `в ${names[0] ?? ''}`;
  const labels = [
    ...cities.map((city) => city.name),
    ...regions.map((region) => region.name),
  ];
  return `в: ${labels.join(', ')}`;
}

/** Название субъекта для фразы «в ...»: республика - коротким именем («Татарстан»). */
function regionShortFull(region: RegionData): string {
  return region.kind === 'republic' ? (regionBareName(region) ?? region.name) : region.name;
}

/**
 * Место в просьбе сотрудника. Город - по форме названия («в Челябинске») или прилагательному без
 * слова вида («челябинские»); субъект - по прилагательному со словом вида («Челябинская
 * область», «по Пермскому краю») или названию («Татарстан», «Подмосковье»); «город и область» -
 * оба. Широкое место («Урал», «Сибирь») - без проверки. Не нашлось в справочнике - места нет
 * (не уверены - не проверяем и не помечаем).
 */
export function parsePlaceRequest(text: string): PlaceRequest {
  const norm = normPlace(text.replace(/[.,;:!?«»"()]/gu, ' '));
  if (norm === '') return { kind: 'none' };
  const bare = norm.replace(/^(?:на|в|во|по|из|с|со) /u, '');
  if (BROAD_PLACES.some((broad) => nameForms(broad).includes(bare))) {
    return { kind: 'broad', label: text.trim() };
  }
  const index = placeIndex();
  const tokens = placeTokens(norm);
  const regionHits = regionMentions(tokens);
  const used = new Set<number>();
  const regions: RegionData[] = [];
  const cities: CityData[] = [];
  for (const hit of regionHits) {
    for (let at = hit.from; at < hit.to; at += 1) used.add(at);
    // Город федерального значения - город, а не субъект.
    for (const region of hit.regions) {
      const city = region.kind === 'federal' ? federalCity(region) : undefined;
      if (city !== undefined && !cities.includes(city)) cities.push(city);
      else if (city === undefined && !regions.includes(region)) regions.push(region);
    }
  }
  const free = tokens.filter((_, at) => !used.has(at));
  for (const mention of cityMentions(free)) {
    for (const form of mention.cities) {
      if (!cities.includes(form.city)) cities.push(form.city);
    }
    // «волжские» - и город Волжский, и прилагательное Волжска: оба.
    const single = mention.to - mention.from === 1 ? free[mention.from]?.norm : undefined;
    for (const city of single === undefined ? [] : (index.cityAdjectives.get(single) ?? [])) {
      if (!cities.includes(city)) cities.push(city);
    }
    for (let at = mention.from; at < mention.to; at += 1) {
      const token = free[at];
      if (token !== undefined) used.add(tokens.indexOf(token));
    }
  }
  const rest = tokens.filter((_, at) => !used.has(at));
  for (const token of rest) {
    const abbr = index.regionAbbr.get(token.norm);
    if (abbr !== undefined) {
      const city = abbr.kind === 'federal' ? federalCity(abbr) : undefined;
      if (city !== undefined) {
        if (!cities.includes(city)) cities.push(city);
      } else if (!regions.includes(abbr)) regions.push(abbr);
      used.add(tokens.indexOf(token));
      continue;
    }
    const byCity = index.cityAdjectives.get(token.norm);
    const byRegion = index.regionAdjectives.get(token.norm);
    if (byCity !== undefined) {
      for (const city of byCity) if (!cities.includes(city)) cities.push(city);
      used.add(tokens.indexOf(token));
    } else if (byRegion !== undefined) {
      for (const region of byRegion) if (!regions.includes(region)) regions.push(region);
      used.add(tokens.indexOf(token));
    }
  }
  if (WITH_REGION.test(norm)) {
    for (const city of cities) {
      if (city.region.kind === 'federal' || regions.includes(city.region)) continue;
      regions.push(city.region);
    }
    // «Москва и область» - Московская область.
    if (cities.some((city) => city.region.id === 'moskva')) {
      const mo = index.regions.get('mo');
      if (mo !== undefined && !regions.includes(mo)) regions.push(mo);
    }
    if (cities.some((city) => city.region.id === 'spb')) {
      const lo = index.regions.get('lo');
      if (lo !== undefined && !regions.includes(lo)) regions.push(lo);
    }
  }
  // Город, чей субъект тоже назван, проверяется по субъекту («Челябинск и область»).
  const ownCities = cities.filter((city) => !regions.includes(city.region));
  // Ничего не узнано справочником - места нет: слово вне справочника («Питере», «Хлопка»,
  // «Китай») не проверяется и никого не понижает (разбор e7aa359).
  if (ownCities.length === 0 && regions.length === 0) return { kind: 'none' };
  const labels = [
    ...ownCities.map((city) => city.name),
    ...regions.map((region) => region.name),
  ];
  const label = labels.join(', ');
  const where = whereOf(ownCities, regions);
  return { kind: 'target', target: { label, where, cities: ownCities, regions } };
}

/** Короткое имя субъекта для пометок: «Челябинская обл.», «Пермский край», «Татарстан». */
export function regionShort(region: RegionData): string {
  if (region.kind === 'oblast') return region.name.replace(/ область$/u, ' обл.');
  if (region.kind === 'republic') return regionBareName(region) ?? region.name;
  return region.name;
}
