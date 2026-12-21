/**
 * «Обязательно в <город>» в шорт-листе (разбор order/2466): место - требование, а не только
 * приоритет. Поставщики, чьё место подтверждено городом или адресом карточки (или найденным
 * сайтом), идут первыми из всех источников; у остальных - честная пометка «другой город: X» или
 * «город не подтверждён». Справочник мест общий с поиском кандидатов (`ru-places`).
 */
import {
  accuracyKeyOf,
  capPrecisionKey,
  FIT_BANDS,
  fitBandOf,
  PRECISION_BANDS,
  precisionBandOf,
  SHORTLIST_TIERS,
  shortlistTierOf,
} from './kit/domain/shortlist-compare';
import {
  supplierKindGroupOf,
  type RequestSupplyKind,
  type RequestSupplyKindBasis,
} from './kit/domain/request-supply-kind';
import type { SupplierKind } from './kit/domain/supplier-card-full';
import { fileOriginRank, type ShortlistEntry } from './kit/domain/shortlist';
import {
  cityMentions,
  parsePlaceRequest,
  placeIndex,
  placeTokens,
  regionMentions,
  type CityData,
  type PlaceTarget,
  type PlaceToken,
  type RegionData,
} from './ru-places';

/** Требование места из заявки: цель проверки и как оно названо. */
export interface RequiredPlace {
  target: PlaceTarget;
}

/**
 * «обязательно / только / строго / исключительно / непременно / именно» + «в/во/из» + место до
 * знака препинания. Без предлога («только бумажный») это не место.
 */
const STRICT_PLACE = new RegExp(
  String.raw`(?<!\p{L})(?:обязательно|только|строго|исключительно|непременно|именно)\s+` +
    String.raw`(?:в|во|из)\s+([^,.;:!?\n()]{2,60})`,
  'giu',
);
/** Слова доставки перед требованием: «доставка обязательно в Москву» - про доставку. */
const DELIVERY_BEFORE = /(?<!\p{L})(?:доставк|достав|привез|отгруз|отправ|везти|довез)\p{L}*/iu;
/** Сколько знаков перед требованием смотреть на слова доставки (в пределах фразы). */
const DELIVERY_WINDOW = 40;
/** Конец фразы: слова доставки за ним к требованию не относятся. */
const CLAUSE_END = /[.;!?\n]/u;
/** Сколько первых слов после предлога относится к месту («Екатеринбурге или области»). */
const PLACE_WORDS_MAX = 4;

/** Текст перед требованием в той же фразе (не длиннее `DELIVERY_WINDOW`). */
function clauseBefore(text: string, at: number): string {
  const before = text.slice(Math.max(0, at - DELIVERY_WINDOW), at);
  const parts = before.split(CLAUSE_END);
  return parts[parts.length - 1] ?? '';
}

/**
 * Цель из слов после предлога. Город вне справочника принимается, только если написан с большой
 * буквы («только в Арамиле»): иначе «только в срок» стал бы городом «Срок».
 */
function targetOf(phrase: string): PlaceTarget | undefined {
  const words = phrase.trim().split(/\s+/u).slice(0, PLACE_WORDS_MAX);
  for (let count = words.length; count >= 1; count -= 1) {
    const part = words.slice(0, count).join(' ');
    const parsed = parsePlaceRequest(part);
    if (parsed.kind !== 'target') continue;
    return parsed.target;
  }
  return undefined;
}

/**
 * Требование места в текстах заявки (названия и требования позиций, поля формы, локация от
 * модели): первое «обязательно/только в X», не относящееся к доставке. Нет - `undefined`, и
 * шорт-лист собирается как раньше (локация - только приоритет).
 */
export function requiredPlaceOf(
  texts: readonly (string | undefined)[],
): RequiredPlace | undefined {
  for (const text of texts) {
    if (text === undefined || text.trim() === '') continue;
    for (const match of text.matchAll(STRICT_PLACE)) {
      if (DELIVERY_BEFORE.test(clauseBefore(text, match.index))) continue;
      const target = targetOf(match[1] ?? '');
      if (target !== undefined) return { target };
    }
  }
  return undefined;
}

/** Требование места из критериев позиций (город, названный сотрудником). */
function requiredFromCriteria(
  request: PlaceRequestSource | null | undefined,
): RequiredPlace | undefined {
  for (const item of request?.items ?? []) {
    const city = item.criteria?.city;
    if (city === undefined) continue;
    const parsed = parsePlaceRequest(city);
    if (parsed.kind === 'target') return { target: parsed.target };
  }
  return undefined;
}

/** Всё, что шорт-лист знает о месте поставщика. */
export interface EntryPlaceFacts {
  city?: string | undefined;
  address?: string | undefined;
  webEnrichment?: { city?: string | undefined } | undefined;
}

/** Итог проверки места поставщика по требованию. */
export type EntryPlaceStatus = 'local' | 'unknown' | 'other';

export interface EntryPlaceVerdict {
  status: EntryPlaceStatus;
  /** Пометка для строки шорт-листа; у подтверждённых нет. */
  note?: string | undefined;
}

/** Порядок групп: подтверждённые, без подтверждения, другой город. */
const STATUS_ORDER: Readonly<Record<EntryPlaceStatus, number>> = {
  local: 0,
  unknown: 1,
  other: 2,
};

/** Часть адреса с улицей: «ул. Тольятти», «Московский пр-т» - не место фирмы. */
const STREET_PART = new RegExp(
  String.raw`(?<!\p{L})(?:ул|улица|пр|пр-т|просп|проспект|пер|переулок|ш|шоссе|наб|` +
    String.raw`набережная|б-р|бульвар|пл|площадь|тракт|проезд|тупик|мкр|микрорайон)(?!\p{L})`,
  'iu',
);
/** Отметка города перед названием в адресе: «г.», «город», почтовый индекс. */
const CITY_MARKERS: ReadonlySet<string> = new Set(['г', 'гор', 'город']);
const POSTAL_INDEX = /(?<!\d)\d{6}(?!\d)/u;

/** Адрес без частей с улицами (части - через запятую). */
function withoutStreets(address: string): string {
  return address
    .split(',')
    .filter((part) => !STREET_PART.test(part))
    .join(', ');
}

/** Места, найденные в одном тексте: города и субъекты справочника. */
interface FoundPlaces {
  /** Каждое упоминание города - его возможные значения (одноимённые города - несколько). */
  cities: Array<readonly CityData[]>;
  regions: RegionData[];
}

/**
 * Города и субъекты в тексте. Город-слово («Мирный», «Орёл») засчитывается, только если поле -
 * одно это название, либо перед ним «г.», либо в тексте есть почтовый индекс.
 */
function placesIn(text: string, wholeField: boolean): FoundPlaces {
  const tokens: PlaceToken[] = placeTokens(text);
  const marked = POSTAL_INDEX.test(text);
  const cities: Array<readonly CityData[]> = [];
  const regionHits = regionMentions(tokens);
  const inRegion = new Set<number>();
  for (const hit of regionHits) for (let at = hit.from; at < hit.to; at += 1) inRegion.add(at);
  for (const mention of cityMentions(tokens)) {
    if (inRegion.has(mention.from)) continue;
    const before = tokens[mention.from - 1]?.norm ?? '';
    const only = wholeField && mention.from === 0 && mention.to === tokens.length;
    const plain = mention.cities.filter((form) => !form.city.needsMarker);
    const usable =
      only || marked || CITY_MARKERS.has(before)
        ? mention.cities.map((form) => form.city)
        : plain.map((form) => form.city);
    if (usable.length > 0) cities.push([...new Set(usable)]);
  }
  // Город федерального значения («Москва», «Санкт-Петербург») - город, а не только субъект.
  const regions: RegionData[] = [];
  for (const region of regionHits.flatMap((hit) => [...hit.regions])) {
    const city = region.kind === 'federal' ? federalCityOf(region) : undefined;
    if (city === undefined) regions.push(region);
    else cities.push([city]);
  }
  return { cities, regions };
}

/** Город федерального значения по его субъекту. */
function federalCityOf(region: RegionData): CityData | undefined {
  return placeIndex().cities.find((city) => city.region === region);
}

/**
 * Город в цели: тот же город, город субъекта цели или, при цели - городе федерального значения,
 * любой город этого субъекта («Зеленоград» - Москва).
 */
function cityInTarget(city: CityData, target: PlaceTarget): boolean {
  return (
    target.cities.some(
      (wanted) =>
        wanted.region === city.region &&
        (wanted.name === city.name || wanted.region.kind === 'federal'),
    ) || target.regions.includes(city.region)
  );
}

/** Как назвать место поставщика в пометке: первый город, иначе субъект. */
function placeName(found: FoundPlaces): string | undefined {
  const [first] = found.cities;
  if (first !== undefined && first.length === 1) return first[0]?.name;
  if (first !== undefined) return first[0]?.name;
  return found.regions[0]?.name;
}

/**
 * Проверка одного текста места: подтверждён (все значения города - в цели, либо субъект цели),
 * другой город (место узнано и не цель), одноимённый город или пусто - не решено (`undefined`).
 */
function verdictOfText(
  text: string,
  wholeField: boolean,
  target: PlaceTarget,
): EntryPlaceVerdict | undefined {
  const found = placesIn(text, wholeField);
  if (found.cities.length === 0 && found.regions.length === 0) return undefined;
  const localCity = found.cities.some((meanings) =>
    meanings.every((city) => cityInTarget(city, target)),
  );
  const localRegion =
    found.cities.length === 0 && found.regions.some((region) => target.regions.includes(region));
  if (localCity || localRegion) return { status: 'local' };
  const namesake = found.cities.some((meanings) =>
    meanings.some((city) => cityInTarget(city, target)),
  );
  if (namesake) {
    return { status: 'unknown', note: `город не подтверждён: ${placeName(found) ?? text}` };
  }
  // Субъект цели без города («Свердловская обл.») при цели-городе - город не подтверждён.
  const regionOfCity =
    found.cities.length === 0 &&
    found.regions.some((region) => target.cities.some((city) => city.region === region));
  if (regionOfCity) {
    return { status: 'unknown', note: `город не подтверждён: ${placeName(found) ?? text}` };
  }
  // Назван только субъект - это другое место, но не город: так и пишем.
  const kind = found.cities.length === 0 ? 'другой регион' : 'другой город';
  return { status: 'other', note: `${kind}: ${placeName(found) ?? text}` };
}

/**
 * Место поставщика по требованию. Источники: город карточки, город с сайта, адрес без улиц.
 * Подтверждение любого из них - «в месте»; иначе решает первый узнанный (город важнее адреса).
 * Ничего не узнано - «город не подтверждён» (с тем, что записано, если записано).
 */
export function entryPlaceVerdict(entry: EntryPlaceFacts, target: PlaceTarget): EntryPlaceVerdict {
  const sources: Array<{ text: string; whole: boolean }> = [];
  if (entry.city !== undefined && entry.city.trim() !== '') {
    sources.push({ text: entry.city, whole: true });
  }
  const webCity = entry.webEnrichment?.city;
  if (webCity !== undefined && webCity.trim() !== '') sources.push({ text: webCity, whole: true });
  if (entry.address !== undefined && entry.address.trim() !== '') {
    sources.push({ text: withoutStreets(entry.address), whole: false });
  }
  // Подтверждение из любого источника решает: склад или филиал в месте цели - фирма там есть
  // (основной адрес в другом городе его не отменяет). Иначе - первый узнанный источник.
  const verdicts = sources.map((source) => verdictOfText(source.text, source.whole, target));
  const local = verdicts.find((verdict) => verdict?.status === 'local');
  const decided = local ?? verdicts.find((verdict) => verdict !== undefined);
  if (decided !== undefined) return decided;
  const written = sources[0]?.text.trim();
  return {
    status: 'unknown',
    note: written === undefined ? 'город не подтверждён' : `город не подтверждён: ${written}`,
  };
}

/** Строка шорт-листа, которую можно отнести к локации. */
type PlaceEntry = EntryPlaceFacts & {
  locationGroup?: string | undefined;
  /** Признаки пригодности товара: город сортирует только внутри одной полосы пригодности. */
  accuracy?: number | undefined;
  accuracyGap?: number | undefined;
  definitionConfirmed?: boolean | undefined;
  goodsUnchecked?: boolean | undefined;
  /** Файл-раздел без известного поставщика (R18): после города, вида и источника. */
  fileOrigin?: ShortlistEntry['fileOrigin'] | undefined;
  kinds?: readonly SupplierKind[] | undefined;
  /** Ярус по цене и категории: у строк шорт-листа есть, у голых фактов места - нет. */
  sources?: ShortlistEntry['sources'] | undefined;
  prices?: ShortlistEntry['prices'] | undefined;
  webPrice?: ShortlistEntry['webPrice'] | undefined;
  webPrices?: ShortlistEntry['webPrices'] | undefined;
  categoryConfirmed?: true | undefined;
  cardGroup?: string | undefined;
};

/** Полоса пригодности товара строки; нет цен и источника (голые факты места) - «похожее». */
function goodsBandOf(entry: PlaceEntry): number {
  return entry.sources === undefined
    ? FIT_BANDS.similar
    : fitBandOf({ ...entry, sources: entry.sources });
}

/** Вид запроса и кто его решил: от этого зависит, что важнее - вид поставщика или город. */
export interface PlaceKindWish {
  kind: RequestSupplyKind;
  basis: RequestSupplyKindBasis;
}

/**
 * Полоса пригодности строки (меньше - выше): точность по критериям запроса, затем товар
 * (проверенный раньше непроверенного). Решение владельца: подходящий товар обязателен, город
 * сортирует среди подходящих - чужой товар из нужного города не стоит выше точного товара из
 * другого города.
 */
function placeBandOf(entry: PlaceEntry, wish?: PlaceKindWish | undefined): number[] {
  // D17: вид, названный сотрудником, входит в точность: заведомо другой вид не выше полосы 1.
  const key =
    kindSaidByEmployee(wish) && kindConflict(entry, wish) === 1
      ? capPrecisionKey(accuracyKeyOf(entry), PRECISION_BANDS.similar)
      : accuracyKeyOf(entry);
  return [key, goodsBandOf(entry), entry.goodsUnchecked === true ? 1 : 0];
}

/**
 * Подходит по предмету: товар подтверждён как тот же (полоса точного), а не найден по группе, по
 * прилагательному или случайному слову. Вид поставщика не в счёт: «склад» при просьбе найти
 * изготовителя снижает полосу точности (D17), но предмет у него тот же.
 */
function suitableBySubject(entry: PlaceEntry): boolean {
  if (entry.sources === undefined) return false;
  if (goodsBandOf(entry) === FIT_BANDS.weakSubject) return false;
  return precisionBandOf(entry) === PRECISION_BANDS.exact;
}

/** Сравнение полос пригодности по элементам. */
function compareBands(a: readonly number[], b: readonly number[]): number {
  for (const [index, value] of a.entries()) {
    const diff = value - (b[index] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

/** Вид решён словами сотрудника (слова заявки, форма), а не умолчанием или подсказкой модели. */
function kindSaidByEmployee(wish: PlaceKindWish | undefined): boolean {
  return wish !== undefined && (wish.basis === 'rule' || wish.basis === 'form');
}

/**
 * Конфликт по виду: 1 - вид поставщика указан и не тот (`other`). Пустой вид - «неизвестен», а не
 * конфликт: поставщик нужного товара из названного города с пустым видом не уходит ниже
 * чужегородних с заполненным.
 */
function kindConflict(entry: PlaceEntry, wish: PlaceKindWish | undefined): number {
  if (wish === undefined) return 0;
  const kinds = entry.kinds === undefined ? undefined : [...entry.kinds];
  return supplierKindGroupOf(kinds, wish.kind) === 'other' ? 1 : 0;
}

/** Строка без отнесения к локации: прежнее правило могло отнести одноимённый город. */
function withoutLocation<T extends PlaceEntry>(entry: T): T {
  const copy = { ...entry };
  delete copy.locationGroup;
  return copy;
}

/** Пометка строки, найденной по группе в нужном городе: предмет заявки не подтверждён. */
export const NOT_CONFIRMED_SUBJECT_NOTE = 'в городе, но товар заявки не подтверждён';

/** Строка шорт-листа с пометкой места. */
export type WithPlaceNote<T> = T & { placeNote?: string | undefined };

/**
 * Поставщики по требованию места: подтверждённые первыми (из любого источника), затем без
 * подтверждения, затем другого города; внутри групп порядок прежний. Подтверждённым ставится
 * `locationGroup` (метка «локация: X»), остальным - пометка `placeNote`.
 */
export function arrangeByRequiredPlace<T extends PlaceEntry>(
  entries: readonly T[],
  required: RequiredPlace,
  wish?: PlaceKindWish | undefined,
): Array<WithPlaceNote<T>> {
  const marked = entries.map((entry, index) => {
    const verdict = entryPlaceVerdict(entry, required.target);
    // R16: город «подтверждён» только для подходящих по предмету; карточка, найденная лишь по
    // товарной группе, в городе, но предмет не подтверждён - в счёт города не идёт.
    const withNote: WithPlaceNote<T> =
      verdict.status === 'local' && goodsBandOf(entry) !== FIT_BANDS.groupOnly
        ? { ...entry, locationGroup: entry.locationGroup ?? required.target.label }
        : {
            ...withoutLocation(entry),
            placeNote: verdict.status === 'local' ? NOT_CONFIRMED_SUBJECT_NOTE : verdict.note,
          };
    const conflict = kindConflict(entry, wish);
    return {
      entry: withNote,
      // R16: сначала подходящие по предмету из названного города, затем остальные; внутри групп -
      // прежняя полоса (D17, D30). Известное расхождение по названному критерию - последним.
      band: [
        precisionBandOf(entry) >= PRECISION_BANDS.conflict ? 1 : 0,
        verdict.status === 'local' && suitableBySubject(entry) ? 0 : 1,
        ...placeBandOf(entry, wish),
      ],
      // Вид решён словами сотрудника: сначала подошедшие и по виду, и по городу, затем вид,
      // затем город. Вид по умолчанию или от модели: город важнее вида.
      keys: kindSaidByEmployee(wish)
        ? [conflict, STATUS_ORDER[verdict.status], fileOriginRank(entry)]
        : [STATUS_ORDER[verdict.status], conflict, fileOriginRank(entry)],
      index,
    };
  });
  marked.sort(
    (a, b) => compareBands(a.band, b.band) || compareBands(a.keys, b.keys) || a.index - b.index,
  );
  return marked.map((item) => item.entry);
}

/** Сколько поставщиков подтверждено в месте (для ответа модели и строки над списком). */
export function confirmedCount(
  entries: readonly EntryPlaceFacts[],
  required: RequiredPlace,
): number {
  // Карточка, найденная лишь по товарной группе, предмета заявки не подтверждает: «в городе» она
  // не считается (приёмка .82, D2).
  return entries.filter(
    (entry) =>
      entryPlaceVerdict(entry, required.target).status === 'local' &&
      goodsBandOf(entry) !== FIT_BANDS.groupOnly,
  ).length;
}

/** Заявка для поиска требования места: названия и требования позиций. */
export interface PlaceRequestSource {
  items: ReadonlyArray<{
    name: string;
    requirements?: string | undefined;
    /** Город из слов сотрудника (критерии заявки): обязателен, решение владельца 18.12. */
    criteria?:
      | {
          city?: string | undefined;
          cityOnly?: true | undefined;
          madeToOrderOnly?: true | undefined;
        }
      | undefined;
  }>;
}

/** Локации шорт-листа и проверяемое место. */
export interface ShortlistPlace {
  /** Локации для приоритета (как прежде), с требованием из заявки, если модель не назвала. */
  locations: string[];
  /** Место, по которому строки помечаются и упорядочиваются; нет - как прежде. */
  required?: RequiredPlace | undefined;
}

/**
 * Место для шорт-листа: локация от модели, если справочник её узнаёт, иначе «обязательно/только
 * в X» из заявки (позиции, требования, поля формы). Требование из заявки без локации от модели
 * само становится локацией приоритета. Широкое («Урал») или неузнанное место - как прежде.
 */
export function shortlistPlaceOf(
  request: PlaceRequestSource | null | undefined,
  fields: Readonly<Record<string, string | undefined>> | undefined,
  location: string | undefined,
  parsedLocations: readonly string[],
): ShortlistPlace {
  const fromLocation = location === undefined ? undefined : parsePlaceRequest(location);
  if (fromLocation?.kind === 'target') {
    return { locations: [...parsedLocations], required: { target: fromLocation.target } };
  }
  const texts = [
    location,
    ...(request?.items ?? []).flatMap((item) => [item.name, item.requirements]),
    ...Object.values(fields ?? {}),
  ];
  // Жалоба 3 (18.12): «гравировка в Челябинске» без слова «только» - тоже требование: критерий
  // из запроса всегда в приоритете, подтверждённые в городе идут первыми, остальные с пометкой.
  const required = requiredPlaceOf(texts) ?? requiredFromCriteria(request);
  if (required === undefined) return { locations: [...parsedLocations] };
  const locations = parsedLocations.length > 0 ? [...parsedLocations] : [required.target.label];
  return { locations, required };
}

/**
 * Итоговый порядок показа: названные сотрудником (первые `namedCount`) остаются первыми, у
 * остальных при проверяемом месте - подтверждённые вперёд и пометки (`arrangeByRequiredPlace`).
 */
export function placeArranged<T extends PlaceEntry>(
  entries: readonly T[],
  namedCount: number,
  required: RequiredPlace | undefined,
  wish?: PlaceKindWish | undefined,
): Array<WithPlaceNote<T>> {
  if (required === undefined) return [...entries];
  return [
    ...entries.slice(0, namedCount),
    ...arrangeByRequiredPlace(entries.slice(namedCount), required, wish),
  ];
}

/** Итог проверки места для ответа модели: где, сколько подтверждено из показанных. */
export interface PlaceCheck {
  where: string;
  confirmed: number;
  shown: number;
  /** Готовая фраза для модели: сколько подтверждено и что остальных местными не называть. */
  note: string;
}

/** Поле ответа `placeCheck` или пусто, если место не проверялось. */
export function placeCheckOf(
  entries: readonly EntryPlaceFacts[],
  required: RequiredPlace | undefined,
): { placeCheck?: PlaceCheck } {
  if (required === undefined) return {};
  const confirmed = confirmedCount(entries, required);
  const { where } = required.target;
  const note =
    `Подтверждено ${where} по городу или адресу: ${confirmed} из ${entries.length}. ` +
    'Остальные помечены в списке («другой город» или «город не подтверждён»); местными их не ' +
    'называйте.';
  return { placeCheck: { where, confirmed, shown: entries.length, note } };
}

/** Отказ сотрудника от других регионов (критерий `cityOnly`) хотя бы у одной позиции заявки. */
export function cityOnlyOf(request: PlaceRequestSource | null | undefined): boolean {
  return (request?.items ?? []).some((item) => item.criteria?.cityOnly === true);
}

/** Строки пула по требуемому городу: подходящие по предмету и в городе, прочие по причине. */
export interface CitySplit<T> {
  /** Подтверждены в городе и подходят по предмету. */
  local: T[];
  /** Город узнан и он другой. */
  other: T[];
  /** Город не подтверждён (не указан, одноимённый) или в городе только по группе. */
  unknown: T[];
}

/**
 * Разбить пул по требуемому городу (R16, D17 ключ 2). Зовётся ДО сортировки и отсечения по
 * пределу списка: при отказе от других регионов в список идёт только `local`, остальные
 * считаются в строку «ещё N» (`otherPlacesLine`). Названные сотрудником поставщики в пул не
 * входят - их вызывающий не режет.
 */
export function splitByRequiredCity<T extends EntryPlaceFacts & PlaceEntry>(
  entries: readonly T[],
  required: RequiredPlace,
): CitySplit<T> {
  const split: CitySplit<T> = { local: [], other: [], unknown: [] };
  for (const entry of entries) {
    const verdict = entryPlaceVerdict(entry, required.target);
    if (verdict.status === 'local' && goodsBandOf(entry) !== FIT_BANDS.groupOnly) {
      split.local.push(entry);
    } else if (verdict.status === 'other') split.other.push(entry);
    else split.unknown.push(entry);
  }
  return split;
}

/**
 * Строка «ещё N» при отказе от других регионов; нет скрытых - `undefined`. Точная фраза
 * сотрудника для команды снятия: «покажи другие города».
 */
export function otherPlacesLine(hidden: { other: number; unknown: number }): string | undefined {
  const parts: string[] = [];
  if (hidden.other > 0) parts.push(`в других городах есть ещё ${hidden.other}`);
  if (hidden.unknown > 0) {
    parts.push(`ещё ${hidden.unknown} - город не подтверждён или товар не подтверждён`);
  }
  if (parts.length === 0) return undefined;
  return `${parts.join('; ')}, напишите «покажи другие города».`;
}

/** Первая строка ответа, когда в нужном городе подходящих нет. */
export function noPlaceMatchText(where: string, othersShown: boolean): string {
  const head = `${where.charAt(0).toUpperCase()}${where.slice(1)} подходящих не нашли`;
  return othersShown
    ? `${head}: ниже поставщики из других мест, город каждого указан в строке.`
    : `${head}.`;
}

/** Первая строка ответа: в нужном городе есть только похожее, точного товара нет. */
export function noExactPlaceText(where: string): string {
  const head = `${where.charAt(0).toUpperCase()}${where.slice(1)} подходящих не нашли`;
  return `${head}: ниже похожее, проверьте товар.`;
}

/** Строка, подтверждённая в городе (метка локации без пометки места). */
type NotedEntry = PlaceEntry & { placeNote?: string | undefined };

function localEntry(entry: NotedEntry): boolean {
  return entry.locationGroup !== undefined && entry.placeNote === undefined;
}

/**
 * Известно ли, что товар строки только похожий: есть цены без точного совпадения, цены лишь по
 * прилагательному или находка по товарной группе. Записи без данных о товаре (нет цен, категория
 * не подтверждена, группы нет) - неизвестно: бот не вправе называть их «похожими».
 */
function knownSimilar(entry: NotedEntry): boolean {
  if (entry.sources === undefined) return false;
  const tier = shortlistTierOf({ ...entry, sources: entry.sources });
  if (tier === SHORTLIST_TIERS.approximate || tier === SHORTLIST_TIERS.weakSubject) return true;
  return tier === SHORTLIST_TIERS.none && entry.cardGroup !== undefined;
}

/**
 * Что сказать первой строкой о городе: `none` - подтверждённых в городе нет, `similar` - есть, и
 * про все из них известно, что товар похожий, `exact` - иначе (точный товар есть или данных о
 * товаре нет: прежнее поведение, строки нет).
 */
export function placeVerdictLine(
  entries: readonly NotedEntry[],
): 'none' | 'similar' | 'exact' {
  const local = entries.filter(localEntry);
  if (local.length === 0) return 'none';
  return local.every(knownSimilar) ? 'similar' : 'exact';
}

/** Отказ сотрудника от готового складского (критерий `madeToOrderOnly`) хотя бы у одной позиции. */
export function madeToOrderOnlyOf(request: PlaceRequestSource | null | undefined): boolean {
  return (request?.items ?? []).some((item) => item.criteria?.madeToOrderOnly === true);
}

/** Результат разделения пула при отказе от готового: что остаётся и сколько убрано. */
export interface MadeToOrderSplit<T> {
  kept: T[];
  /** Известны только как складские или магазины: в список не идут. */
  removed: T[];
}

/**
 * Разделить пул при отказе от готового (R29, .82). Убираются поставщики, у которых вид указан и
 * среди видов нет изготовления и нанесения (только склад). Изготовители, нанесение и поставщики
 * с неизвестным видом остаются: неизвестный вид не доказывает, что товар готовый. Зовётся ДО
 * сортировки и отсечения по пределу списка; названные сотрудником поставщики в пул не входят.
 */
export function splitByMadeToOrder<T extends { kinds?: readonly SupplierKind[] | undefined }>(
  entries: readonly T[],
): MadeToOrderSplit<T> {
  const split: MadeToOrderSplit<T> = { kept: [], removed: [] };
  for (const entry of entries) {
    const kinds = entry.kinds ?? [];
    const onlyReady = kinds.length > 0 && !kinds.some((kind) => kind !== 'stock');
    (onlyReady ? split.removed : split.kept).push(entry);
  }
  return split;
}

/** Складской поставщик, который ещё и изготавливает: строки его прайса - готовые изделия. */
function sellsReadyToo(kinds: readonly SupplierKind[] | undefined): boolean {
  return (kinds ?? []).includes('stock') && (kinds ?? []).some((kind) => kind !== 'stock');
}

/**
 * R29, S6.4: при отказе от готового у поставщика «склад и изготовление» остаётся карточка, но не
 * строки прайса: цена готового изделия под отказ не показывается. Остальные поля не меняются.
 */
export function withoutReadyRows<T extends { prices?: unknown; articles?: unknown }>(
  candidate: T,
  kinds: readonly SupplierKind[] | undefined,
): T {
  if (!sellsReadyToo(kinds)) return candidate;
  if (candidate.prices === undefined && candidate.articles === undefined) return candidate;
  const copy = { ...candidate };
  delete copy.prices;
  delete copy.articles;
  return copy;
}

/** Основания, кроме строк прайса, по которым строка остаётся в списке при отказе от готового. */
interface ReadyGrounds {
  categoryConfirmed?: true | undefined;
  siteProof?: unknown;
  webPrice?: unknown;
  webPrices?: readonly unknown[] | undefined;
  sources?: readonly string[] | undefined;
}

/**
 * Поставщик «склад и изготовление» после снятия строк готового держался только на них (категория
 * карточки предмет не называет, сайт и цены интернета не нашли): его место - в «готовые не
 * показаны». Нет вида «склад» или есть иное основание - `false`.
 */
export function readyOnlyGrounds(
  entry: ReadyGrounds,
  kinds: readonly SupplierKind[] | undefined,
): boolean {
  if (!sellsReadyToo(kinds)) return false;
  return (
    entry.categoryConfirmed !== true &&
    entry.siteProof === undefined &&
    entry.webPrice === undefined &&
    (entry.webPrices ?? []).length === 0 &&
    !(entry.sources ?? []).includes('web')
  );
}

/** Строка о скрытых готовых; нечего скрывать - `undefined`. Команда снятия - слова сотрудника. */
export function madeToOrderLine(removed: number): string | undefined {
  if (removed <= 0) return undefined;
  return `Готовые складские товары (${removed}) не показаны, как вы просили; ` +
    'напишите «покажи и готовые», чтобы вернуть.';
}

/** Первая строка ответа, когда после отказа от готового не осталось никого. */
export const NO_MADE_TO_ORDER_TEXT =
  'Изготовителей под заказ по этой заявке в базе не нашли; готовые складские товары скрыты, ' +
  'как вы просили. Напишите «покажи и готовые», если они всё же подойдут.';
