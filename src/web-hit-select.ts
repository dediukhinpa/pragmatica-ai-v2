import { registrableDomain } from '@business-ai/core';
import type { WebFound } from './agents/order-calc/web-enrichment';

/**
 * Отбор хитов веб-выдачи до сводки (.84, F22, пакет E). Плановые запросы теперь отдают до 100
 * хитов (F20), и среди них много повторов одного сайта. Здесь, после отсева площадок и до
 * группировки по сайтам, с каждого домена остаётся не больше двух страниц: лучшая «товарная»
 * (в заголовке или фрагменте есть признаки заявки или цена) и лучший «каталог» (раздел сайта).
 * Так страница точного товара, лежащая в выдаче ниже каталога, доходит до сводки вместе с ним.
 */

/** Предел входа сводки: хитов после отсева по доменам (порядок - по месту в выдаче). */
export const WEB_SUMMARY_MAX_HITS = 150;
/** Сколько хитов с одного домена идёт в сводку: товарная страница и каталог. */
export const WEB_HITS_PER_DOMAIN_MAX = 2;
/**
 * До скольки хитов выдача считается прежней (до F20: не больше 6 запросов по 10 хитов): такая
 * выдача проходит без дедупа по домену, как раньше.
 */
export const WEB_SELECT_LEGACY_MAX_HITS = 60;

/** Части адреса, по которым страница считается разделом (каталогом), а не товаром. */
const CATALOG_PATH = new RegExp(
  '/(?:catalog|catalogue|katalog|category|categories|collection|collections|section|razdel)' +
    '(?:/|$)',
  'iu',
);
/** Слова признаков, которые ничего не говорят о товаре («чёрный цвет», «под заказ»). */
const TRAIT_STOP_WORDS: ReadonlySet<string> = new Set(['цвет', 'под', 'заказ', 'для', 'мл']);
/** Слово короче этого не признак. */
const TRAIT_WORD_MIN_CHARS = 3;
/** Длина основы слова признака: «чёрный» и «чёрная» сходятся по «черн». */
const TRAIT_STEM_CHARS = 4;
/** Длина основы слова города: «Екатеринбург» и «Екатеринбурге» сходятся по «екатер». */
const CITY_STEM_CHARS = 6;
/** Миллилитров в литре: «700 мл» ищется и как «0,7 л». */
const ML_PER_LITER = 1000;
/** Вес цены в оценке «товарности» относительно совпавшего признака (1). */
const PRICE_WEIGHT = 0.5;
/** Цена в тексте: число и знак рубля. */
const PRICE_PATTERN = /\d[\d\s]*(?:[.,]\d+)?\s?(?:₽|руб|р\.)/iu;

/** Текст для сравнения: без регистра, «ё» как «е». */
function flat(text: string): string {
  return text.toLowerCase().replaceAll('ё', 'е');
}

/** Признак заявки -> проверки по тексту хита: основы слов и числа (объём ещё и в литрах). */
function traitMatchers(trait: string): RegExp[] {
  const matchers: RegExp[] = [];
  for (const word of flat(trait).split(/[^\p{L}\p{N}]+/u)) {
    if (word.length < TRAIT_WORD_MIN_CHARS || TRAIT_STOP_WORDS.has(word)) continue;
    if (/^\d+$/u.test(word)) {
      matchers.push(new RegExp(`(?<![\\d,.])${word}(?!\\d)`, 'u'));
      const liters = Number(word) / ML_PER_LITER;
      if (/\bмл\b/u.test(flat(trait)) && liters < 10) {
        const text = String(liters).replace('.', '[.,]');
        matchers.push(new RegExp(`(?<![\\d,.])${text}\\s?л(?![\\p{L}])`, 'u'));
      }
      continue;
    }
    matchers.push(new RegExp(`(?<![\\p{L}])${word.slice(0, TRAIT_STEM_CHARS)}`, 'u'));
  }
  return matchers;
}

/**
 * Город заявки -> проверка хита: все слова названия по основе (как у признаков) встречаются в
 * заголовке, фрагменте или адресе. Города нет - `undefined`.
 */
function cityMatcher(city: string | undefined): ((found: WebFound) => boolean) | undefined {
  const stems = flat(city ?? '')
    .split(/[^\p{L}\p{N}]+/u)
    .filter((word) => word.length >= TRAIT_WORD_MIN_CHARS)
    .map((word) => new RegExp(`(?<![\\p{L}])${word.slice(0, CITY_STEM_CHARS)}`, 'u'));
  if (stems.length === 0) return undefined;
  return ({ hit }) => {
    const text = flat(`${hit.title} ${hit.snippet} ${hit.url}`);
    return stems.every((regex) => regex.test(text));
  };
}

/** «Товарность» хита: число совпавших признаков заявки плюс цена; 0 - признаков нет. */
function productScore(found: WebFound, matchers: readonly (readonly RegExp[])[]): number {
  const text = flat(`${found.hit.title} ${found.hit.snippet}`);
  const matched = matchers.filter((group) => group.some((regex) => regex.test(text))).length;
  return matched + (PRICE_PATTERN.test(text) ? PRICE_WEIGHT : 0);
}

/** Страница - раздел сайта (каталог, категория), судя по адресу. */
function isCatalogPage(found: WebFound): boolean {
  try {
    const url = new URL(found.hit.url);
    return CATALOG_PATH.test(url.pathname);
  } catch {
    return false;
  }
}

/** Лучший по месту в выдаче (оценка выше, при равенстве - раньше пришёл). */
function bestByRank(list: readonly WebFound[]): WebFound | undefined {
  return list.reduce<WebFound | undefined>(
    (best, item) =>
      best === undefined || item.candidate.score > best.candidate.score ? item : best,
    undefined,
  );
}

/** Хиты одного домена -> не больше двух: лучший товарный и лучший каталог. */
function pickFromDomain(
  hits: readonly WebFound[],
  matchers: readonly (readonly RegExp[])[],
): WebFound[] {
  const catalogs = hits.filter(isCatalogPage);
  const scored = hits
    .filter((item) => !catalogs.includes(item))
    .map((item) => ({ item, score: productScore(item, matchers) }))
    .filter(({ score }) => score > 0);
  const product = scored.reduce<{ item: WebFound; score: number } | undefined>(
    (best, entry) =>
      best === undefined ||
      entry.score > best.score ||
      (entry.score === best.score && entry.item.candidate.score > best.item.candidate.score)
        ? entry
        : best,
    undefined,
  )?.item;
  const catalog = bestByRank(catalogs);
  const picked = [product, catalog].filter((item): item is WebFound => item !== undefined);
  if (picked.length === 0) {
    const first = bestByRank(hits);
    return first === undefined ? [] : [first];
  }
  // Нет товарной страницы: вторым идёт лучшая из остальных, чтобы сводка видела не один адрес.
  if (product === undefined) {
    const rest = bestByRank(hits.filter((item) => !picked.includes(item)));
    if (rest !== undefined) picked.push(rest);
  }
  return picked.slice(0, WEB_HITS_PER_DOMAIN_MAX);
}

/**
 * Отбор хитов до сводки: дедуп адресов, не больше двух хитов с домена (товарный и каталог),
 * порядок по лучшей позиции в выдаче, предел `WEB_SUMMARY_MAX_HITS`. Выдача не больше
 * `WEB_SELECT_LEGACY_MAX_HITS` хитов проходит как есть (прежнее поведение).
 *
 * @param found Хиты плановых запросов после отсева площадок; `candidate.score` - место в выдаче.
 * @param traits Признаки заявки (`planItemOf(...).traits`): цвет, объём, требования.
 * @param city Город заявки: при отсечении по пределу хиты с городом в заголовке, фрагменте или
 *   адресе идут раньше прочих; порядок внутри группы прежний. Нет города - поведение прежнее.
 */
export function selectWebHits(
  found: readonly WebFound[],
  traits: readonly string[],
  city?: string,
): WebFound[] {
  if (found.length <= WEB_SELECT_LEGACY_MAX_HITS) return [...found];
  const matchers = traits.map(traitMatchers).filter((group) => group.length > 0);
  // Один адрес из разных запросов - один хит, с лучшим местом.
  const byUrl = new Map<string, WebFound>();
  for (const item of found) {
    const key = item.hit.url.trim().toLowerCase().replace(/\/+$/u, '');
    const prev = byUrl.get(key);
    if (prev === undefined || item.candidate.score > prev.candidate.score) byUrl.set(key, item);
  }
  const byDomain = new Map<string, WebFound[]>();
  for (const item of byUrl.values()) {
    const domain = registrableDomain(item.hit.url);
    byDomain.set(domain, [...(byDomain.get(domain) ?? []), item]);
  }
  const selected = [...byDomain.values()].flatMap((hits) => pickFromDomain(hits, matchers));
  // Array.sort устойчив: при равной оценке сохраняется порядок прихода.
  const ranked = selected.sort((a, b) => b.candidate.score - a.candidate.score);
  const mentionsCity = cityMatcher(city);
  if (mentionsCity === undefined || ranked.length <= WEB_SUMMARY_MAX_HITS) {
    return ranked.slice(0, WEB_SUMMARY_MAX_HITS);
  }
  // Предел режет по группам: сначала хиты с городом, потом прочие. Порядок выдачи сводке
  // остаётся прежним (по оценке): меняется только состав того, что прошло предел.
  const kept = new Set<WebFound>([
    ...ranked.filter(mentionsCity),
    ...ranked.filter((item) => !mentionsCity(item)),
  ].slice(0, WEB_SUMMARY_MAX_HITS));
  return ranked.filter((item) => kept.has(item));
}
