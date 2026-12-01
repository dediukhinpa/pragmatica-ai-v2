import {
  MAX_LOCATION_CITY_LENGTH,
  sameLocation,
  type LocationKind,
  type SupplierLocation,
} from './kit/domain/supplier-card-extra';

/**
 * Адреса офисов, складов и производств со страницы сайта и сведения для перевозчиков: график,
 * въезд, погрузка (доработки 01.12.2026, п.3). Разбирает код, без модели: адреса в тексте для
 * модели вырезает очистка от ПДн, а выдуманный адрес отправил бы машину не туда.
 *
 * Значения копируются со страницы дословно. Вид места обязан быть подписан на странице
 * («Склад: ...»): адрес без подписи и юридический адрес фактическим местом не считаются. Адрес
 * чужого места («доставка до склада транспортной компании») не берётся. Текст приходит уже без
 * предложений о людях, поэтому имён и личных телефонов в значениях быть не может.
 */

/** Сколько мест берётся с сайта: больше одному поставщику обычно не нужно. */
export const SITE_LOCATIONS_MAX = 5;
/** Самое длинное значение (адрес, график, въезд, погрузка), знаков. */
export const SITE_LOCATION_VALUE_MAX_CHARS = 160;
/** Сколько знаков после подписи места относится к нему (если раньше нет следующей подписи). */
const SEGMENT_MAX_CHARS = 500;
/** Сколько знаков перед подписью проверяется на признаки чужого или юридического адреса. */
const LOOKBEHIND_CHARS = 40;
/** Короче этого значение ничего не сообщает. */
const VALUE_MIN_CHARS = 3;

/** Начало слова с основой вида места и то, что в подписи может стоять до двоеточия. */
const PLACE_LABEL = new RegExp(
  '(?<![\\p{L}«"“])(?:адрес\\p{L}*\\s+)?' +
    '(офис|склад|производств|цех|фабрик)(\\p{L}*)([^:\\n.;«"]{0,40}):\\s*',
  'giu',
);

/** Вид места по основе слова подписи. */
const KIND_BY_STEM: Readonly<Record<string, LocationKind>> = {
  офис: 'office',
  склад: 'warehouse',
  производств: 'production',
  цех: 'production',
  фабрик: 'production',
};

/** Подпись не про место поставщика: юридический адрес, чужой склад, наличие товара. */
const NOT_OWN_PLACE = new RegExp(
  'юридическ|почтов|транспортн|перевозчик|клиент|покупател|заказчик|партн[её]р|ваш|' +
    'до\\s*$|налич|остат',
  'iu',
);

/** Подписи сведений для перевозчиков. */
const DETAIL_KEYS = ['schedule', 'entry', 'loading'] as const;
type DetailKey = (typeof DETAIL_KEYS)[number];

/**
 * Подписи внутри описания места. `stop` - подписи, на которых значение кончается, а само
 * сведение не нужно (телефоны, почта, реквизиты, ссылки).
 */
const DETAIL_LABEL = new RegExp(
  '(?<![\\p{L}])(?:' +
    '(?<schedule>(?:график|режим|часы|время)(?:\\s+(?:работы|приёма|приема))?\\s*:)|' +
    '(?<entry>въезд\\p{L}*\\s*:?)|' +
    '(?<loading>(?:погрузк|отгрузк)\\p{L}*\\s*:?)|' +
    // «КПП» без цифр - проходная («въезд через КПП»), а не реквизит.
    '(?<stop>тел(?:ефон\\p{L}*)?\\s*[.:]|факс|почта\\s*:|e-?mail|' +
    '(?:инн|огрн|кпп)\\s*:?\\s*\\d|сайт\\s*:|' +
    'https?://|www\\.|юридическ|почтовый\\s+адрес))',
  'giu',
);

/** Город с явной подписью «г.» или «город»: без неё слово может быть чем угодно. */
const CITY = /(?<![\p{L}])(?:г\.|гор\.|город)\s*([А-ЯЁ][\p{L}-]+(?:\s[А-ЯЁ][\p{L}-]+)?)/u;

/** Улица, проезд, шоссе и подобное: признак адреса, а не просто упоминания города. */
const STREET = new RegExp(
  '(?<![\\p{L}])(?:ул|улица|пр-т|пр-кт|проспект|пер|переулок|ш|шоссе|наб|набережная|б-р|' +
    'бульвар|проезд|пл|площадь|мкр|микрорайон|тракт|промзона|территория)(?![\\p{L}])',
  'iu',
);

/** Знаки по краям значения, которые к нему не относятся. */
const EDGE_PUNCTUATION = /^[\s,;:.–—-]+|[\s,;:.–—-]+$/gu;

/** Значение без лишних пробелов и знаков по краям; слишком короткое или длинное не берётся. */
function cleanValue(raw: string): string | undefined {
  const value = raw.replace(/\s+/gu, ' ').replace(EDGE_PUNCTUATION, '').trim();
  return value.length >= VALUE_MIN_CHARS && value.length <= SITE_LOCATION_VALUE_MAX_CHARS
    ? value
    : undefined;
}

/** Вид сведения, с подписи которого начинается совпадение. */
function detailKeyOf(match: RegExpMatchArray): DetailKey | undefined {
  return DETAIL_KEYS.find((key) => match.groups?.[key] !== undefined);
}

/** Одно место: текст после подписи до следующей подписи места. */
function parseSegment(kind: LocationKind, segment: string): SupplierLocation | null {
  const labels = [...segment.matchAll(DETAIL_LABEL)];
  const firstLabel = labels[0]?.index ?? segment.length;
  // Адрес стоит сразу после подписи и не переходит в следующее предложение.
  const head = cleanValue(segment.slice(0, firstLabel).split('\n')[0] ?? '');
  if (head === undefined) return null;
  const city = CITY.exec(head)?.[1];
  const address = STREET.test(head) && /\d/u.test(head) ? head : undefined;
  if (address === undefined && city === undefined) return null;
  const location: SupplierLocation = {
    kind,
    ...(city === undefined || city.length > MAX_LOCATION_CITY_LENGTH ? {} : { city }),
    ...(address === undefined ? {} : { address }),
  };
  labels.forEach((label, index) => {
    const key = detailKeyOf(label);
    // Первое значение каждого вида: повтор подписи чаще относится уже к другому месту.
    if (key === undefined || location[key] !== undefined) return;
    const start = (label.index ?? 0) + label[0].length;
    const end = labels[index + 1]?.index ?? segment.length;
    const value = cleanValue(segment.slice(start, end).split('\n')[0] ?? '');
    if (value !== undefined) location[key] = value;
  });
  return location;
}

/**
 * Места поставщика по тексту страниц (предложения разделены переводом строки, предложения о
 * людях уже выброшены). Нет подписанного места - пустой список.
 */
export function parseSiteLocations(text: string): SupplierLocation[] {
  const labels = [...text.matchAll(PLACE_LABEL)];
  const result: SupplierLocation[] = [];
  labels.forEach((label, index) => {
    if (result.length >= SITE_LOCATIONS_MAX) return;
    const at = label.index ?? 0;
    const before = text.slice(Math.max(0, at - LOOKBEHIND_CHARS), at).split(/[\n.;]/u).at(-1) ?? '';
    const kind = KIND_BY_STEM[(label[1] ?? '').toLowerCase()];
    if (kind === undefined || NOT_OWN_PLACE.test(before) || NOT_OWN_PLACE.test(label[3] ?? '')) {
      return;
    }
    const start = at + label[0].length;
    const end = Math.min(labels[index + 1]?.index ?? text.length, start + SEGMENT_MAX_CHARS);
    const location = parseSegment(kind, text.slice(start, end));
    if (location !== null && !result.some((known) => sameLocation(known, location))) {
      result.push(location);
    }
  });
  return result;
}
