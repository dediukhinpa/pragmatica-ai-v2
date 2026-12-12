import { z } from 'zod';

import {
  cityMentions,
  normPlace,
  phonePlace,
  placeIndex,
  placeTokens,
  regionMentions,
  regionShort,
  type CityData,
  type PlaceTarget,
  type PlaceToken,
  type RegionData,
} from './ru-places';

/**
 * Где фирма на самом деле (fix/candidate-region). На бою поиск «в Челябинске» показал шесть
 * фирм, из них в Челябинске - одна: регион только дописывался в запрос, а «Челябинск» в отзыве
 * клиента или в списке городов доставки принимался за город фирмы. Здесь присутствие фирмы
 * подтверждается только тем, что говорит о ней самой, и только из надёжных мест страницы:
 * - разметка фирмы schema.org (JSON-LD и microdata: `addressLocality`, `telephone`) - если
 *   читатель отдал разметку страницы;
 * - страница контактов сайта целиком (до предела), у остальных страниц - шапка и подвал:
 *   начало и конец текста (`ZONE_HEAD_CHARS`, `ZONE_TAIL_CHARS`; читатель платформы отдаёт
 *   текст одной строкой, меню уже вырезаны) или теги header/footer/address разметки.
 * В этих местах город - адрес фирмы, только если стоит адресом (индекс перед ним, улица/дом
 * после, подпись «Адрес», «Офис», «Склад» перед), а перед ним в том же отрезке нет слов о
 * доставке, дилерах, клиентах, отзывах, объектах. Телефон - фирмы, если подписан как телефон и
 * без признаков чужого перед ним. Сомнение - не подтверждение: отрезок со списком из трёх и
 * больше городов, город-тёзка без субъекта, общий код (495 - Москва или Подмосковье) фирму
 * местной не делают.
 *
 * Разбор линейный и с пределами: каждая зона обрезана, отрезки и окна фиксированной длины,
 * регулярные выражения без вложенных повторов; разметка просматривается `indexOf`.
 */

/** Адрес фирмы на сайте: город как написан и что о нём известно справочнику. */
export const placeAddressSchema = z.object({
  /** Город: название справочника или как написан на странице. */
  name: z.string(),
  /** Города справочника с этим названием: «Название|субъект» (тёзки - несколько). */
  cities: z.array(z.string()),
  /** Субъекты адреса: названные рядом или однозначные по городу. */
  regions: z.array(z.string()),
});
/** Телефон фирмы с местом по коду. */
export const placePhoneSchema = z.object({
  code: z.string(),
  regions: z.array(z.string()),
  /** «Название|субъект», если код города однозначен. */
  city: z.string().optional(),
});
/** Сведения о месте фирмы (хранятся у кандидата; решение - по цели просьбы). */
export const placeEvidenceSchema = z.object({
  addresses: z.array(placeAddressSchema),
  phones: z.array(placePhoneSchema),
});
export type PlaceAddress = z.infer<typeof placeAddressSchema>;
export type PlacePhone = z.infer<typeof placePhoneSchema>;
export type PlaceEvidence = z.infer<typeof placeEvidenceSchema>;

/** Страница для разбора места: адрес, текст читателя и, если есть, разметка. */
export interface PlacePage {
  url: string;
  text: string;
  html?: string | undefined;
}

/** Разных адресов и телефонов у кандидата не больше: остальное - на сайте. */
const ADDRESSES_MAX = 6;
const PHONES_MAX = 4;
/** Страниц кандидата в разборе не больше (главная, контакты и пара найденных). */
const PAGES_MAX = 8;
/**
 * Городов подряд через запятую или «и» столько и больше - перечень (доставка, дилеры,
 * география), а не адрес фирмы: два подряд бывают в адресе («г. Москва, г. Зеленоград»).
 */
const LIST_CITIES_MIN = 3;
/** Между городами перечня - только запятая, «и», «/» или тире. */
const LIST_GAP = /^[\s,/–—-]*(?:и\s+)?(?:г\.\s*)?$/u;
/** Окно перед городом, где ищутся подпись адреса и признаки чужого, знаков. */
const BEFORE_WINDOW = 60;
/** Окно после города, где ищется улица или дом, знаков. */
const AFTER_WINDOW = 60;
/** Окно перед городом для почтового индекса, знаков. */
const INDEX_WINDOW = 40;
/** Окно перед телефоном для подписи и признаков чужого, знаков. */
const PHONE_WINDOW = 40;
/**
 * Шапка и подвал в тексте читателя (одна строка): первые и последние знаки страницы. Шапка
 * сайта (логотип, телефон, город) - в первых ~1000 знаках, подвал (адрес, реквизиты) - в
 * последних ~1500; дальше - тексты страниц, где и стоят отзывы, доставка, дилеры.
 */
const ZONE_HEAD_CHARS = 1_200;
const ZONE_TAIL_CHARS = 1_500;
/** Страница контактов разбирается до этого предела (дальше - карта, формы, реквизиты банка). */
const CONTACTS_PAGE_MAX_CHARS = 6_000;
/** Разметки читается не больше (предел линейного просмотра). */
const HTML_SCAN_MAX_CHARS = 400_000;
/** Блок JSON-LD, тег header/footer/address: не длиннее (длиннее - обрезается). */
const MARKUP_BLOCK_MAX_CHARS = 8_000;
/** Блоков одного вида на странице не больше. */
const MARKUP_BLOCKS_MAX = 8;
/** Отрезок текста (часть между разделителями) не длиннее: дальше - новый отрезок. */
const SEGMENT_MAX_CHARS = 400;
/** Значение поля schema.org не длиннее. */
const SCHEMA_VALUE_MAX_CHARS = 120;

/** Почтовый индекс России: шесть цифр, первая 1-6. */
const POSTAL_INDEX = /(?<!\d)[1-6]\d{5}(?!\d)/u;
/** Улица, дом, офис после города: отрезок - адрес. */
const STREET = new RegExp(
  '(?:^|[\\s,.(])(?:ул\\.|улиц|пр-т|пр-кт|просп|пр\\.|пер\\.|переул|шоссе|ш\\.|наб\\.|' +
    'набережн|бульв|б-р|пл\\.|площад|мкр|микрорайон|тракт|проезд|тупик|кв-л|квартал|промзон|' +
    'промышленн|стр\\.|строени|д\\.\\s?\\d|дом\\s?\\d|корп|оф\\.\\s?\\d|офис\\s?\\d|пом\\.)',
  'iu',
);
/** Подпись места фирмы перед городом: «Адрес», «Мы находимся», «Офис», «Склад»... */
const ADDRESS_LABEL = new RegExp(
  '(?:адрес|находим|находит|расположен|офис|склад|производств|цех|шоу-?рум|самовывоз|' +
    'юридическ|фактическ|почтов|местонахожд|контакт|филиал|представительство|' +
    'фирменн\\p{L}{0,4} магазин|наш магазин)',
  'iu',
);
/**
 * Признаки того, что город или телефон - не фирмы: доставка, отгрузка, дилеры и партнёры,
 * клиенты и отзывы, объекты и проекты, перевозчики и пункты выдачи, выставки, вакансии,
 * сервисы сайта и платежей.
 */
const FOREIGN = new RegExp(
  '(?:доставк|доставл|доставим|отправ|отгруж|отгрузк|дилер|дистрибьют|партн[её]р|' +
    'представител(?!ьств)[ьияе]|где купить|купить в|отзыв|клиент|заказчик|покупател|' +
    'объект|проект|' +
    'реализов|выполнен|постав(?:ил|ля|ок|ки|ка|ке)(?!щик)|работаем (?:с|в|по)|' +
    'географи|по всей|по городам|регион|(?<!\\p{L})тк(?!\\p{L})|транспортн|сдэк|пэк|' +
    'деловые линии|пункт\\p{L}{0,3} выдачи|(?<!\\p{L})пвз(?!\\p{L})|постамат|терминал|' +
    'выставк|ярмарк|форум|конференц|семинар|мероприят|ваканс|сервисн\\p{L}{0,3} центр|' +
    'ремонт|новост|акци[яи]|студи|разработ|хостинг|банк|горяч\\p{L}{0,3} лини|' +
    'бухгалтер|кадр)',
  'iu',
);
/** Подпись телефона фирмы перед номером. */
const PHONE_LABEL =
  /(?:тел|звонит|звонк|позвонит|многоканальн|приёмн|приемн|отдел продаж|офис|контакт|справк)/iu;
/** Слова перед названием, после которых это улица или имя, а не город. */
const STREET_BEFORE = new Set([
  'ул', 'улица', 'улицы', 'пр', 'проспект', 'пр-т', 'пер', 'переулок', 'ш', 'шоссе', 'наб',
  'набережная', 'пл', 'площадь', 'бульвар', 'б-р', 'проезд', 'им', 'имени', 'мкр',
  'микрорайон', 'тракт', 'станция', 'ст', 'тц', 'трц', 'бц', 'жк',
]);
/** «г.», «город», «гор.» перед названием города. */
const CITY_MARKER = new Set(['г', 'гор', 'город', 'городе', 'города']);
/** Разделители отрезков: перевод строки, «;», «|», «•», «·» и конец предложения. */
const SEGMENT_BREAK = /[\n;|•·]+|(?<=\p{L}{4}[.!?])\s+/u;
/** Адрес страницы контактов. */
const CONTACTS_URL = /(?:kontakt|contact|контакт|svyaz|rekvizit|about|o-kompanii|o-nas)/iu;

/** Ключ города справочника: «Название|субъект». */
export function cityKey(city: CityData): string {
  return `${city.name}|${city.region.id}`;
}

/** Кандидат в город отрезка: слова, города справочника (или пусто) и как написан. */
interface CitySpot {
  from: number;
  to: number;
  cities: readonly CityData[];
  nominative: boolean;
  name: string;
  marked: boolean;
}

/** Города отрезка: справочник по формам и любое название с заглавной после «г.». */
function citySpots(tokens: readonly PlaceToken[]): CitySpot[] {
  const spots: CitySpot[] = [];
  const covered = new Set<number>();
  for (const mention of cityMentions(tokens)) {
    spots.push({
      from: mention.from,
      to: mention.to,
      cities: mention.cities.map((form) => form.city),
      nominative: mention.cities.some((form) => form.nominative),
      name: tokens
        .slice(mention.from, mention.to)
        .map((token) => token.raw)
        .join(' '),
      marked: CITY_MARKER.has(tokens[mention.from - 1]?.norm ?? ''),
    });
    for (let at = mention.from; at < mention.to; at += 1) covered.add(at);
  }
  for (const [at, token] of tokens.entries()) {
    if (covered.has(at) || !CITY_MARKER.has(tokens[at - 1]?.norm ?? '')) continue;
    if (!/^\p{Lu}/u.test(token.raw)) continue;
    const name = token.raw;
    spots.push({ from: at, to: at + 1, cities: [], nominative: true, name, marked: true });
  }
  return spots.sort((a, b) => a.from - b.from);
}

/** Города отрезка без перечней: подряд идущие через запятую от `LIST_CITIES_MIN` штук. */
function withoutLists(
  spots: readonly CitySpot[],
  tokens: readonly PlaceToken[],
  text: string,
): CitySpot[] {
  const out: CitySpot[] = [];
  let run: CitySpot[] = [];
  const flush = (): void => {
    if (run.length < LIST_CITIES_MIN) out.push(...run);
    run = [];
  };
  for (const spot of spots) {
    const previous = run[run.length - 1];
    const gapFrom = previous === undefined ? undefined : tokens[previous.to - 1]?.end;
    const gapTo = tokens[spot.from]?.start;
    const joined =
      gapFrom !== undefined && gapTo !== undefined && LIST_GAP.test(text.slice(gapFrom, gapTo));
    if (!joined) flush();
    run.push(spot);
  }
  flush();
  return out;
}

/** Город справочника стоит как город (а не слово, имя, улица). */
function acceptedSpot(spot: CitySpot, tokens: readonly PlaceToken[], text: string): boolean {
  const first = tokens[spot.from];
  if (first === undefined) return false;
  if (STREET_BEFORE.has(tokens[spot.from - 1]?.norm ?? '')) return false;
  if (spot.marked) return true;
  const before = text.slice(Math.max(0, first.start - INDEX_WINDOW), first.start);
  const indexed = POSTAL_INDEX.test(before);
  if (spot.cities.some((city) => city.needsMarker) && !indexed) return false;
  if (!/^\p{Lu}/u.test(first.raw)) return false;
  if (spot.nominative) return true;
  // Падежная форма без «г.»: только после подписи места («Мы находимся в Челябинске»).
  return ADDRESS_LABEL.test(text.slice(Math.max(0, first.start - BEFORE_WINDOW), first.start));
}

/** Город в отрезке стоит адресом: индекс перед ним, улица после или подпись места перед. */
function addressShaped(text: string, start: number, end: number): boolean {
  const before = text.slice(Math.max(0, start - BEFORE_WINDOW), start);
  const indexBefore = text.slice(Math.max(0, start - INDEX_WINDOW), start);
  const after = text.slice(end, end + AFTER_WINDOW);
  return POSTAL_INDEX.test(indexBefore) || STREET.test(after) || ADDRESS_LABEL.test(before);
}

/** Адрес из города: субъект - названный в отрезке или однозначный по городу. */
function addressOf(spot: CitySpot, named: readonly string[]): PlaceAddress {
  const cityRegions = [...new Set(spot.cities.map((city) => city.region.id))];
  const own = named.filter((id) => spot.cities.length === 0 || cityRegions.includes(id));
  const regions = own.length > 0 ? [...new Set(own)] : cityRegions.length === 1 ? cityRegions : [];
  return {
    // Город справочника - его названием («в Челябинске» - «Челябинск»), иной - как написан.
    name: spot.cities[0]?.name ?? spot.name,
    cities: spot.cities.map(cityKey),
    regions,
  };
}

/** Конец предложения в окне: точка после числа или слова от трёх букв («10. », «Ленина. »). */
const WINDOW_SENTENCE_END = /(?:\d|\p{L}{3})[.!?]\s/gu;

/**
 * Окно перед позицией для признаков чужого - от конца предыдущего предложения: «Наши дилеры
 * г. Челябинск, ул. Победы, 10. Адрес: г. Екатеринбург» - дилеры не относятся к Екатеринбургу.
 * «г. », «ул. » предложение не кончают.
 */
function foreignWindow(text: string, start: number): string {
  const window = text.slice(Math.max(0, start - BEFORE_WINDOW), start);
  let cut = 0;
  for (const match of window.matchAll(WINDOW_SENTENCE_END)) cut = match.index + match[0].length;
  // Текст читателя - одна строка без границ блоков: «Доставляем: ... Казань Адрес: г. Пермь».
  // Явная подпись «Адрес:» / «Мы находимся» начинает новую запись («Адрес доставки:» - нет).
  for (const match of window.matchAll(OWN_ADDRESS_HEAD)) cut = Math.max(cut, match.index);
  return window.slice(cut);
}

/** Начало записи об адресе фирмы: «Адрес:», «Наш адрес», «Юридический адрес:», «Мы находимся». */
const OWN_ADDRESS_HEAD = new RegExp(
  '(?:(?:наш|юридическ\\p{L}{0,3}|фактическ\\p{L}{0,3}|почтов\\p{L}{0,3})\\s)?адрес\\s?:' +
    '|мы находимся',
  'giu',
);

/** «Адрес офиса/склада/производства/филиала ...:» - подпись своего места фирмы. */
const OWN_PLACE_HEAD = new RegExp(
  'адрес\\p{L}{0,2}\\s+(?:офис|склад|производств|филиал|представительств|магазин|шоу-?рум|цех)' +
    '[^:.]{0,30}:',
  'iu',
);

/** Перед городом явная подпись своего адреса («Адрес:», «Мы находимся») или индекс. */
function ownAddressBefore(text: string, start: number, window: string): boolean {
  if (window.search(OWN_ADDRESS_HEAD) >= 0) return true;
  return POSTAL_INDEX.test(text.slice(Math.max(0, start - INDEX_WINDOW), start));
}

/** Адреса фирмы в одном отрезке зоны (`strict` - середина страницы, см. `textZones`). */
function segmentAddresses(text: string, heading: string, strict = false): PlaceAddress[] {
  const tokens = placeTokens(text);
  const spots = withoutLists(citySpots(tokens), tokens, text).filter((spot) =>
    acceptedSpot(spot, tokens, text),
  );
  if (spots.length === 0) return [];
  // Короткий отрезок перед этим - заголовок («Наши дилеры», «Доставка»): о чужом - не адрес.
  if (FOREIGN.test(heading)) return [];
  const named = regionMentions(tokens).flatMap((mention) => mention.regions.map((r) => r.id));
  const out: PlaceAddress[] = [];
  for (const spot of spots) {
    const first = tokens[spot.from];
    const last = tokens[spot.to - 1];
    if (first === undefined || last === undefined) continue;
    if (!addressShaped(text, first.start, last.end)) continue;
    // Признак чужого - перед городом в том же отрезке («Доставка в г. Челябинск, ул. ...»).
    const window = foreignWindow(text, first.start);
    // «Адрес офиса в регионе:» - подпись своего места: слова чужого в ней не считаются.
    if (FOREIGN.test(window) && window.search(OWN_PLACE_HEAD) < 0) continue;
    if (strict && !ownAddressBefore(text, first.start, window)) continue;
    out.push(addressOf(spot, named));
  }
  return out;
}

/** Заголовок отрезка: предыдущий отрезок, если короткий и без перечня и цифр. */
const HEADING_MAX_CHARS = 40;

/** Отрезки зоны текста: по разделителям, длинные - кусками. */
function segmentsOf(zone: string): string[] {
  return zone
    .split(SEGMENT_BREAK)
    .flatMap((part) => {
      const pieces: string[] = [];
      for (let at = 0; at < part.length; at += SEGMENT_MAX_CHARS) {
        pieces.push(part.slice(at, at + SEGMENT_MAX_CHARS));
      }
      return pieces;
    })
    .map((part) => part.trim())
    .filter((part) => part !== '');
}

/** Номер в тексте: с кодом страны или кодом города в скобках; длина ограничена. */
const PHONE_WITH_COUNTRY = /(?<![\d+])(?:\+\s?7|8)[\s\-.(]{0,3}\d[\d\s\-.()]{8,16}\d(?!\d)/gu;
const PHONE_WITH_AREA = /(?<![\d+])\(\d{3,5}\)[\s-]{0,2}\d{1,3}[\s-]?\d{2}[\s-]?\d{2}(?!\d)/gu;
const RU_NUMBER_DIGITS = 11;
const RU_NATIONAL_DIGITS = 10;

/** Номер в виде `+7XXXXXXXXXX`; не российский - нет. */
function normalizedPhone(raw: string): string | undefined {
  const digits = raw.replace(/\D/gu, '');
  if (digits.length === RU_NUMBER_DIGITS && /^[78]/u.test(digits)) return `+7${digits.slice(1)}`;
  if (digits.length === RU_NATIONAL_DIGITS && raw.trim().startsWith('(')) return `+7${digits}`;
  return undefined;
}

/** Телефоны фирмы в отрезке: с подписью телефона перед номером и без признаков чужого. */
function segmentPhones(text: string, heading: string): string[] {
  if (FOREIGN.test(heading)) return [];
  const out: string[] = [];
  for (const pattern of [PHONE_WITH_COUNTRY, PHONE_WITH_AREA]) {
    for (const match of text.matchAll(pattern)) {
      const before = text.slice(Math.max(0, match.index - PHONE_WINDOW), match.index);
      const foreign = FOREIGN.test(foreignWindow(text, match.index));
      if (foreign || !(PHONE_LABEL.test(before) || PHONE_LABEL.test(heading))) {
        continue;
      }
      const phone = normalizedPhone(match[0]);
      if (phone !== undefined) out.push(phone);
    }
  }
  return out;
}

/** Разбор зоны текста: адреса и телефоны отрезков. */
function zoneFacts(zone: TextZone): { addresses: PlaceAddress[]; phones: string[] } {
  const addresses: PlaceAddress[] = [];
  const phones: string[] = [];
  let heading = '';
  for (const segment of segmentsOf(zone.text)) {
    addresses.push(...segmentAddresses(segment, heading, zone.strict));
    // Телефон в середине страницы без адреса - не фирмы (чаще чужой: партнёры, отзывы).
    if (!zone.strict) phones.push(...segmentPhones(segment, heading));
    // Заголовок - короткий отрезок без перечня, цифр и точки в конце (это не предложение).
    const titleLike = !/[,\d]/u.test(segment) && !/[.!?]$/u.test(segment);
    heading = segment.length <= HEADING_MAX_CHARS && titleLike ? segment : '';
  }
  return { addresses, phones };
}

/** Содержимое блоков `<tag ...>...</tag>` разметки (поиск `indexOf`, с пределами). */
function markupBlocks(html: string, tag: string, opener = `<${tag}`): string[] {
  const lower = html.toLowerCase();
  const out: string[] = [];
  let cursor = 0;
  while (out.length < MARKUP_BLOCKS_MAX) {
    const open = lower.indexOf(opener, cursor);
    if (open < 0) break;
    const bodyStart = lower.indexOf('>', open);
    if (bodyStart < 0) break;
    const close = lower.indexOf(`</${tag}`, bodyStart);
    if (close < 0) break;
    out.push(html.slice(bodyStart + 1, Math.min(close, bodyStart + 1 + MARKUP_BLOCK_MAX_CHARS)));
    cursor = close + tag.length + 2;
  }
  return out;
}

/** Текст фрагмента разметки: теги - разделители строк, сущности - пробелы. */
function markupText(fragment: string): string {
  return fragment
    .replace(/<\/?(?:p|br|div|li|tr|h\d|address|span)\b[^>]{0,500}>/giu, '\n')
    .replace(/<[^>]{0,500}>/gu, ' ')
    .replace(/&nbsp;|&#160;/gu, ' ')
    .replace(/&[a-z#0-9]{1,10};/giu, ' ');
}

/** Поле schema.org: «"addressLocality": "Челябинск"» (JSON-LD) - значения по порядку. */
function jsonLdValues(json: string, field: string): string[] {
  const value = `([^"]{1,${SCHEMA_VALUE_MAX_CHARS}})`;
  const pattern = new RegExp(`"${field}"\\s{0,3}:\\s{0,3}"${value}"`, 'gu');
  return [...json.matchAll(pattern)].map((match) => match[1] ?? '');
}

/** Поле microdata: `itemprop="addressLocality" ...>Челябинск<` или `content="..."`. */
function microdataValues(html: string, field: string): string[] {
  const pattern = new RegExp(
    `itemprop\\s{0,3}=\\s{0,3}["']${field}["']([^>]{0,300})>([^<]{0,${SCHEMA_VALUE_MAX_CHARS}})`,
    'giu',
  );
  return [...html.matchAll(pattern)].map((match) => {
    const content = /content\s{0,3}=\s{0,3}["']([^"']{1,120})["']/iu.exec(match[1] ?? '')?.[1];
    return (content ?? match[2] ?? '').trim();
  });
}

/** Адрес из поля schema.org: город справочника или как записан. */
function schemaAddress(locality: string, region: string): PlaceAddress | undefined {
  const cleaned = locality.replace(/^(?:г\.?|город)\s*/iu, '').trim();
  if (cleaned === '') return undefined;
  const tokens = placeTokens(cleaned);
  const mention = cityMentions(tokens)[0];
  const named = regionMentions(placeTokens(region)).flatMap((item) =>
    item.regions.map((found) => found.id),
  );
  if (mention === undefined || mention.from !== 0) {
    return { name: cleaned, cities: [], regions: [...new Set(named)] };
  }
  const spot: CitySpot = {
    from: 0,
    to: mention.to,
    cities: mention.cities.map((form) => form.city),
    nominative: true,
    name: cleaned,
    marked: true,
  };
  return addressOf(spot, named);
}

/** Сведения из разметки страницы: schema.org и теги header/footer/address. */
function markupFacts(html: string): {
  addresses: PlaceAddress[];
  phones: string[];
  zones: string[];
} {
  const scan = html.slice(0, HTML_SCAN_MAX_CHARS);
  const json = markupBlocks(scan, 'script', '<script type="application/ld+json"').join('\n');
  const field = (name: string): string[] => [
    ...jsonLdValues(json, name),
    ...microdataValues(scan, name),
  ];
  const localities = field('addressLocality');
  const regions = field('addressRegion');
  const addresses = localities.flatMap((locality, at) => {
    const address = schemaAddress(locality, regions[at] ?? regions[0] ?? '');
    return address === undefined ? [] : [address];
  });
  const phones = field('telephone')
    .map((value) => normalizedPhone(value.startsWith('(') ? value : value.replace(/^\s*/u, '')))
    .filter((phone): phone is string => phone !== undefined);
  const zones = ['header', 'footer', 'address'].flatMap((tag) =>
    markupBlocks(scan, tag).map(markupText),
  );
  return { addresses, phones, zones };
}

/**
 * Текст читателя обрезан по пределу (12 000 знаков у платформы, с «…» в конце): его конец -
 * середина страницы, а не подвал. Такой текст длиннее этого порога и кончается «…».
 */
const TRUNCATED_TEXT_MIN_CHARS = 11_000;

/** Зона текста страницы; `strict` - середина: только адрес с явной подписью или индексом. */
interface TextZone {
  text: string;
  strict: boolean;
}

/**
 * Зоны текста страницы: контакты - целиком (до предела), иначе шапка и подвал, а середина -
 * строго: там отзывы и доставка, поэтому берётся только адрес под «Адрес:», «Мы находимся»
 * или с почтовым индексом (разбор e7aa359: адрес посреди главной терялся).
 */
function textZones(page: PlacePage): TextZone[] {
  const text = page.text;
  if (CONTACTS_URL.test(page.url)) {
    return [{ text: text.slice(0, CONTACTS_PAGE_MAX_CHARS), strict: false }];
  }
  if (text.length <= ZONE_HEAD_CHARS + ZONE_TAIL_CHARS) return [{ text, strict: false }];
  const head = { text: text.slice(0, ZONE_HEAD_CHARS), strict: false };
  const truncated = text.length >= TRUNCATED_TEXT_MIN_CHARS && text.endsWith('…');
  if (truncated) return [head, { text: text.slice(ZONE_HEAD_CHARS), strict: true }];
  return [
    head,
    { text: text.slice(ZONE_HEAD_CHARS, -ZONE_TAIL_CHARS), strict: true },
    { text: text.slice(-ZONE_TAIL_CHARS), strict: false },
  ];
}

/** Место телефонов фирмы по кодам: без места (мобильные, 8-800) - не берутся. */
function phonePlaces(numbers: Iterable<string>): PlacePhone[] {
  const out: PlacePhone[] = [];
  const codes = new Set<string>();
  for (const phone of numbers) {
    const place = phonePlace(phone);
    if (place === undefined || codes.has(place.code)) continue;
    codes.add(place.code);
    out.push({
      code: place.code,
      regions: place.regions.map((region) => region.id),
      ...(place.city === undefined ? {} : { city: cityKey(place.city) }),
    });
  }
  return out.slice(0, PHONES_MAX);
}

/**
 * Сведения о месте фирмы по её страницам: schema.org и header/footer/address из разметки
 * (если читатель её отдал), страница контактов, шапка и подвал текста.
 */
export function placeEvidence(pages: readonly PlacePage[]): PlaceEvidence {
  const addresses: PlaceAddress[] = [];
  const numbers = new Set<string>();
  const seen = new Set<string>();
  const addAddress = (address: PlaceAddress): void => {
    const key = `${normPlace(address.name)}|${address.regions.join(',')}`;
    if (seen.has(key)) return;
    seen.add(key);
    addresses.push(address);
  };
  for (const page of pages.slice(0, PAGES_MAX)) {
    const zones = textZones(page);
    if (page.html !== undefined) {
      const markup = markupFacts(page.html);
      markup.addresses.forEach(addAddress);
      for (const phone of markup.phones) numbers.add(phone);
      zones.push(...markup.zones.map((text) => ({ text, strict: false })));
    }
    for (const zone of zones) {
      const facts = zoneFacts(zone);
      facts.addresses.forEach(addAddress);
      for (const phone of facts.phones) numbers.add(phone);
    }
  }
  return { addresses: addresses.slice(0, ADDRESSES_MAX), phones: phonePlaces(numbers) };
}

/** Город фирмы для карточки: первый адрес (на сайте он обычно - главный). */
export function firmCity(evidence: PlaceEvidence): string | undefined {
  return evidence.addresses[0]?.name;
}

/** Решение о кандидате относительно места просьбы. */
export type PlaceStatus = 'local' | 'conflict' | 'region' | 'unknown' | 'other';

export interface PlaceVerdict {
  status: PlaceStatus;
  /** Пометка после названия в списке. */
  note: string;
  /** Значение поля «Город»: что найдено и откуда. */
  city: string;
  /** Предупреждение: противоречие адреса и телефона. */
  alert?: string | undefined;
}

/** Порядок показа: подтверждённые, затем противоречие и субъект, неизвестные, другие. */
export const PLACE_STATUS_ORDER: Readonly<Record<PlaceStatus, number>> = {
  local: 0,
  conflict: 1,
  region: 2,
  unknown: 3,
  other: 4,
};

function regionById(id: string): RegionData | undefined {
  return placeIndex().regions.get(id);
}

/** Субъекты для показа: «Челябинская обл.», общий код - «Москва или Московская обл.». */
function regionsText(ids: readonly string[]): string {
  return ids
    .map((id) => {
      const region = regionById(id);
      return region === undefined ? id : regionShort(region);
    })
    .join(' или ');
}

function cityName(key: string): string {
  return key.slice(0, key.indexOf('|'));
}

/** Телефон для показа: «с кодом 351 (Челябинская обл.)», «с кодом 3519 (Магнитогорск)». */
function phoneText(phone: PlacePhone): string {
  const where = phone.city === undefined ? regionsText(phone.regions) : cityName(phone.city);
  return `с кодом ${phone.code} (${where})`;
}

/**
 * Город адреса для показа. Субъект - только если он тот, о котором просили («Миасс
 * (Челябинская обл.)» при просьбе о Челябинске): иначе город говорит сам за себя.
 */
function addressText(address: PlaceAddress, zone: ReadonlySet<string>): string {
  const regions = address.regions.filter(
    (id) => zone.has(id) && regionById(id)?.kind !== 'federal',
  );
  return regions.length === 0 ? address.name : `${address.name} (${regionsText(regions)})`;
}

/** Адрес в месте просьбы. */
function addressMatches(address: PlaceAddress, target: PlaceTarget): boolean {
  if (target.cities.some((city) => address.cities.includes(cityKey(city)))) return true;
  return target.regions.some((region) => address.regions.includes(region.id));
}

/** Телефон точно в месте просьбы: код города или один субъект (если назван субъект). */
function phoneMatches(phone: PlacePhone, target: PlaceTarget): boolean {
  if (phone.city !== undefined && target.cities.some((city) => cityKey(city) === phone.city)) {
    return true;
  }
  const [only] = phone.regions;
  return phone.regions.length === 1 && target.regions.some((region) => region.id === only);
}

/** Субъекты места просьбы (назван город - его субъект). */
function targetZone(target: PlaceTarget): Set<string> {
  return new Set([
    ...target.regions.map((region) => region.id),
    ...target.cities.map((city) => city.region.id),
  ]);
}

/**
 * Решение по кандидату. Местный - адрес в месте просьбы или телефон с кодом именно этого
 * города (субъекта, если просили субъект) при отсутствии адреса в другом месте. Адрес в другом
 * месте при местном телефоне - противоречие, называется прямо. Только код субъекта при просьбе
 * о городе - «город не подтверждён» с кодом. Ни адреса, ни городского телефона - не подтверждён.
 */
export function placeVerdict(evidence: PlaceEvidence, target: PlaceTarget): PlaceVerdict {
  const zone = targetZone(target);
  const matched = evidence.addresses.filter((address) => addressMatches(address, target));
  // Город-тёзка без субъекта (Троицк, Кировск), один из тёзок - в месте просьбы: не «другой».
  const namesake = (address: PlaceAddress): boolean =>
    address.regions.length === 0 &&
    address.cities.some((key) => zone.has(key.slice(key.indexOf('|') + 1)));
  const unclear = evidence.addresses.filter(
    (address) => !addressMatches(address, target) && namesake(address),
  );
  const others = evidence.addresses.filter(
    (address) => !addressMatches(address, target) && !namesake(address),
  );
  const phoneHit = evidence.phones.find((phone) => phoneMatches(phone, target));
  const zonePhone = evidence.phones.find(
    (phone) => phone.regions.length === 1 && zone.has(phone.regions[0] ?? ''),
  );
  const otherPhone =
    zone.size === 0
      ? undefined
      : evidence.phones.find((phone) => phone.regions.every((id) => !zone.has(id)));
  const othersText = [...new Set(others.map((address) => addressText(address, zone)))].join(', ');
  const [firstMatch] = matched;
  if (firstMatch !== undefined) {
    const also = othersText === '' ? '' : `; ещё адрес: ${othersText}`;
    return {
      status: 'local',
      note: `${target.where}: адрес на сайте`,
      city: `${firstMatch.name} - адрес на сайте${also}`,
    };
  }
  if (phoneHit !== undefined && others.length === 0) {
    // Адрес-тёзка не мешает: телефон с кодом места просьбы его и уточняет.
    const address = unclear[0] === undefined ? 'адреса на сайте нет' : `адрес: ${unclear[0].name}`;
    return {
      status: 'local',
      note: `${target.where}: по коду телефона`,
      city: `телефон фирмы ${phoneText(phoneHit)}; ${address}`,
    };
  }
  const localPhone = phoneHit ?? zonePhone;
  if (others.length > 0 && localPhone !== undefined) {
    return {
      status: 'conflict',
      note: `противоречие: адрес - ${othersText}, телефон местный`,
      city: `адрес: ${othersText}; телефон фирмы ${phoneText(localPhone)}`,
      alert:
        `Адрес на сайте - ${othersText}, а телефон фирмы ${phoneText(localPhone)}: ` +
        'уточните, где фирма.',
    };
  }
  const [firstUnclear] = unclear;
  if (firstUnclear !== undefined && others.length === 0) {
    return {
      status: 'unknown',
      note: 'город не подтверждён',
      city:
        `${firstUnclear.name} - адрес на сайте, но городов с таким названием несколько, ` +
        'субъект не указан',
    };
  }
  if (others.length > 0) {
    return {
      status: 'other',
      note: `другой город: ${othersText}`,
      city: `${othersText} - адрес на сайте`,
    };
  }
  if (zonePhone !== undefined) {
    return {
      status: 'region',
      note: 'город не подтверждён',
      city:
        `не подтверждён: адреса на сайте нет, телефон фирмы ${phoneText(zonePhone)} ` +
        '- город по такому коду не определить',
    };
  }
  if (otherPhone !== undefined) {
    return {
      status: 'other',
      note: `другой регион по телефону: ${regionsText(otherPhone.regions)}`,
      city: `адреса на сайте нет; телефон фирмы ${phoneText(otherPhone)}`,
    };
  }
  return {
    status: 'unknown',
    note: 'город не подтверждён',
    city: 'не найден: на сайте нет адреса и городского телефона фирмы',
  };
}
