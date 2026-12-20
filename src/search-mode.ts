/**
 * Режим поиска из слов сотрудника (.82, R5/R6/R16): «ищи через интернет», «другие регионы не
 * нужны», «а мне нужно в Екатеринбурге». Решает код по грамматике реплики, а не модель: модель
 * на бою переспрашивала и откладывала заявку «Новой задачей». Слов товаров, городов и сайтов
 * здесь нет: город берётся из справочника мест, интернет и база - из общих слов источника.
 *
 * Два режима, оба снимаются обратной просьбой:
 * - `cityOnly`: отказ от других регионов; снимает «покажи другие города», «по всей России»;
 * - `webOnly`: искать только в интернете; снимает просьба искать в базе или в базе и интернете.
 * Просто названный город («найди ... в Екатеринбурге») режим города НЕ включает.
 */
import { parsePlaceRequest } from './ru-places';

/** Что делает реплика с режимом: включает, снимает или не трогает (`undefined`). */
export type ModeChange = 'set' | 'release' | undefined;

/** Режимы поиска, названные в реплике. */
export interface SearchMode {
  cityOnly?: ModeChange;
  /** Город, названный рядом со словом «только/именно» (запасной, если справочник по «в» не нашёл). */
  exclusiveCity?: string | undefined;
  webOnly?: ModeChange;
}

/** Нормализация: регистр, «ё», знаки препинания - пробелы. */
function normalized(text: string): string {
  return text
    .normalize('NFKC')
    .toLowerCase()
    .replaceAll('ё', 'е')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

/** «Другие регионы»: «из других регионов», «иные города», «остальные области». */
const OTHER_PLACES =
  /(?<!\p{L})(?:друг\p{L}*|ины\p{L}*|проч\p{L}*|остальн\p{L}*|чуж\p{L}*)\s+(?:регион\p{L}*|город\p{L}*|област\p{L}*|мест\p{L}*|точк\p{L}*)/u;
/** Отказ рядом: «не нужны», «не надо», «не предлагай», «не показывай», «не интересно». */
const REFUSAL =
  /(?<!\p{L})(?:не\s+(?:нужн\p{L}*|над\p{L}*|интересн\p{L}*|подход\p{L}*|хочу|хотим|предлагай\p{L}*|показывай\p{L}*|давай\p{L}*|ищи\p{L}*|смотри\p{L}*|добавляй\p{L}*|включай\p{L}*|годятся)|без|кроме|исключ\p{L}*|убер\p{L}*|убра\p{L}*)(?!\p{L})/u;
/** Противопоставление: «а мне нужно», «мне нужны именно», «только». */
const CONTRAST = /(?<!\p{L})(?:а|но)\s+(?:мне|нам|нужн\p{L}*|надо)|(?<!\p{L})(?:именно|только|исключительно|строго|лишь)(?!\p{L})/u;
/** Просьба показать остальное: «покажи другие города», «расширь поиск», «и в других». */
const WIDEN =
  /(?<!\p{L})(?:покаж\p{L}*|дай\p{L}*|добав\p{L}*|включ\p{L}*|расшир\p{L}*|смотри\p{L}*|ищи\p{L}*|поищ\p{L}*|пришли\p{L}*|выведи\p{L}*|нужн\p{L}*)(?!\p{L})/u;
/** Снятие города без «других»: «по всей России», «в любом городе», «не только в X». */
const ANYWHERE =
  /(?<!\p{L})(?:по\s+всей\s+(?:россии|стране)|(?:в|из|по)\s+любом\s+(?:город\p{L}*|регион\p{L}*|област\p{L}*)|из\s+любого\s+(?:города|региона)|везде|не\s+только\s+(?:в|из|по))(?!\p{L})/u;
/** Слово исключительности перед городом: «только в Казани», «именно из Омска». */
const EXCLUSIVE_CITY =
  /(?<!\p{L})(?:только|именно|исключительно|строго|лишь)\s+(?:(?:в|во|из|по|для|около)\s+)?([\p{L}-]+(?:\s+[\p{L}-]+){0,2})/iu;
/** Сколько слов города допустимо за словом исключительности. */
const CITY_WORDS_MAX = 3;

/** Слова интернета как источника. */
const WEB_WORD = /^(?:интернет\p{L}*|инете|сет[иь]|онлайн|веб|web|яндекс\p{L}*|гугл\p{L}*|google)$/u;
/** После «интернет» идёт вид магазина, а не источник: «интернет-магазины». */
const WEB_SHOP_TAIL = /^(?:магазин\p{L}*|торговл\p{L}*|продаж\p{L}*|площадк\p{L}*)$/u;
/** Связка «и интернет тоже»: интернет - добавка, а не единственный источник. */
const ALSO_WORD = /(?<!\p{L})(?:тоже|также|плюс|вместе|помимо|кроме)(?!\p{L})/u;
/** База как источник: «из базы», «по нашей базе», «в битриксе». */
const BASE_SOURCE =
  /(?<!\p{L})(?:из|по|в|только|через)\s+(?:нашей\s+|нашу\s+|общей\s+)?(?:баз[аыуеой](?!\p{L})|битрикс\p{L}*|bitrix\p{L}*|crm|црм)/u;

/** Интернет назван источником поиска (не «без интернета», не «интернет-магазин»). */
function webNamed(norm: string): boolean {
  const words = norm.split(' ');
  return words.some(
    (word, index) =>
      WEB_WORD.test(word) &&
      words[index - 1] !== 'без' &&
      words[index - 1] !== 'не' &&
      !WEB_SHOP_TAIL.test(words[index + 1] ?? ''),
  );
}

/** Город, названный за словом исключительности; нет - `undefined`. */
function exclusiveCityIn(text: string): string | undefined {
  const match = EXCLUSIVE_CITY.exec(text.replaceAll('ё', 'е'));
  const words = (match?.[1] ?? '').split(/\s+/u).slice(0, CITY_WORDS_MAX);
  for (let count = words.length; count >= 1; count -= 1) {
    const parsed = parsePlaceRequest(words.slice(0, count).join(' '));
    if (parsed.kind === 'target' && parsed.target.cities.length > 0) return parsed.target.label;
  }
  return undefined;
}

/** Режим города: включить, снять или не трогать. `cityNamed` - в реплике назван город. */
function cityMode(text: string, norm: string, cityNamed: boolean): Pick<SearchMode, 'cityOnly' | 'exclusiveCity'> {
  const exclusiveCity = exclusiveCityIn(text);
  const named = cityNamed || exclusiveCity !== undefined;
  const withCity = exclusiveCity === undefined ? {} : { exclusiveCity };
  if (OTHER_PLACES.test(norm)) {
    // «Другие регионы не нужны» и «из других, а мне нужно в X» - отказ; «покажи другие» - снятие.
    if (REFUSAL.test(norm)) return { cityOnly: 'set', ...withCity };
    if (CONTRAST.test(norm) && named) return { cityOnly: 'set', ...withCity };
    if (WIDEN.test(norm) || /(?<!\p{L})(?:и|тоже|также)(?!\p{L})/u.test(norm)) {
      return { cityOnly: 'release' };
    }
    if (CONTRAST.test(norm)) return { cityOnly: 'set', ...withCity };
    return {};
  }
  if (ANYWHERE.test(norm)) return { cityOnly: 'release' };
  if (exclusiveCity !== undefined && !/(?<!\p{L})не\s+только/u.test(norm)) {
    return { cityOnly: 'set', ...withCity };
  }
  return {};
}

/** Режим интернета: только он, снять или не трогать. */
function webMode(norm: string): ModeChange {
  const web = webNamed(norm);
  const base = BASE_SOURCE.test(norm);
  if (web && !base && !ALSO_WORD.test(norm)) return 'set';
  // Просьба искать в базе или «в базе и в интернете»: «только интернет» больше не действует.
  if (base) return 'release';
  if (web && ALSO_WORD.test(norm)) return 'release';
  return undefined;
}

/**
 * Режимы поиска из реплики. `cityNamed` - справочник нашёл в реплике город (решает вызывающий:
 * так модуль не зависит от разбора критериев). Пустой результат - режимы не названы.
 */
export function searchModeOf(text: string, cityNamed: boolean): SearchMode {
  const norm = normalized(text);
  if (norm === '') return {};
  const city = cityMode(text, norm, cityNamed);
  const web = webMode(norm);
  return { ...city, ...(web === undefined ? {} : { webOnly: web }) };
}
