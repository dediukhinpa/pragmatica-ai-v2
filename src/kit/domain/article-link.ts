import { registrableDomain } from '@business-ai/core';
import { ARTICLE_LINK_MAX_CHARS } from './market-price';
import { isMarketplaceSite } from './marketplace-sites';
import { isPortalHost } from './supplier-registry';

/**
 * Ссылка на карточку артикула на сайте поставщика (поле инструкции, шорт-лист готовой продукции;
 * patch-145 п.7). Источники по порядку: адрес из строки прайса, затем страница, найденная
 * проверкой сайта поставщика; иначе ссылки нет. Здесь только чистые правила адреса:
 *
 * - годится лишь адрес http(s) на домене сайта из карточки, поддомены тоже. Другой домен,
 *   маркетплейс, агрегатор, реестр - нет: ссылка на чужую страницу выдавала бы чужой товар за
 *   артикул поставщика. Сайт карточки сам маркетплейс или реестр - ссылок нет вовсе;
 * - адрес с логином (`user@host`) отбрасывается: так прячут настоящий хост;
 * - метки отслеживания (`utm_*` и подобные) и якорь снимаются: на товар они не указывают, а
 *   метки рекламной кампании сотруднику не нужны и выдают источник перехода.
 */

/** Адрес в тексте: с протоколом или с «www.» (как их находит `plainForeignText`). */
const LINKS_IN_TEXT = /(?:https?:\/\/|www\.)[^\s<>"'«»]+/giu;
/** Знаки препинания, которыми текст заканчивает фразу сразу после адреса. */
const TRAILING_PUNCTUATION = /[.,;:!?)\]}]+$/u;
const ABSOLUTE = /^https?:\/\//iu;
const WWW_START = /^www\./iu;
const HTTP_PROTOCOLS: ReadonlySet<string> = new Set(['http:', 'https:']);
/** Метки отслеживания: рекламные системы и счётчики (Яндекс, Google, Facebook, Roistat). */
const TRACKING_PARAM = /^(?:utm_[a-z_]+|yclid|ysclid|gclid|fbclid|_openstat|roistat\w*)$/iu;
/** Сколько адресов строки прайса просматривается: дальше - список ссылок, а не ссылка товара. */
const LINKS_PER_TEXT = 5;

/** Хост сайта из карточки (адрес с протоколом или без); не сайт - пусто. */
function cardSiteHost(website: string | undefined): string {
  const first = (website ?? '').trim().split(/[\s,;]+/u)[0] ?? '';
  if (first === '') return '';
  try {
    const host = new URL(ABSOLUTE.test(first) ? first : `https://${first}`).hostname;
    return host.includes('.') ? host.toLowerCase() : '';
  } catch {
    return '';
  }
}

/**
 * Домен сайта поставщика из карточки, на котором допустимы ссылки на артикулы. Нет сайта, сайт -
 * маркетплейс, агрегатор или реестр - пусто: тогда ссылки на карточки артикулов не ставятся.
 */
export function articleSiteDomain(website: string | undefined): string {
  const host = cardSiteHost(website);
  if (host === '' || isMarketplaceSite(host) || isPortalHost(host)) return '';
  return registrableDomain(host);
}

/**
 * Адрес в виде ссылки без учёта сайта: http(s), без логина, без меток отслеживания и якоря, не
 * длиннее `ARTICLE_LINK_MAX_CHARS`. «www.» без протокола получает https. Иначе пусто.
 */
export function cleanArticleLink(raw: string): string | undefined {
  const text = raw.trim().replace(TRAILING_PUNCTUATION, '');
  const absolute = WWW_START.test(text) ? `https://${text}` : text;
  if (!ABSOLUTE.test(absolute)) return undefined;
  let url: URL;
  try {
    url = new URL(absolute);
  } catch {
    return undefined;
  }
  if (!HTTP_PROTOCOLS.has(url.protocol) || url.username !== '' || url.password !== '') {
    return undefined;
  }
  if (!url.hostname.includes('.')) return undefined;
  const tracking = [...url.searchParams.keys()].filter((key) => TRACKING_PARAM.test(key));
  for (const key of tracking) url.searchParams.delete(key);
  url.hash = '';
  // Квадратные скобки в адресе стали бы BB-кодом портала.
  const link = url.toString().replaceAll('[', '%5B').replaceAll(']', '%5D');
  return link.length > ARTICLE_LINK_MAX_CHARS ? undefined : link;
}

/** Ссылка на домене сайта из карточки (поддомены тоже), в чистом виде; иначе пусто. */
export function articleLinkOnSite(raw: string, website: string | undefined): string | undefined {
  const domain = articleSiteDomain(website);
  const link = domain === '' ? undefined : cleanArticleLink(raw);
  if (link === undefined) return undefined;
  const host = new URL(link).hostname;
  if (isMarketplaceSite(host) || isPortalHost(host)) return undefined;
  return registrableDomain(host) === domain ? link : undefined;
}

/**
 * Адрес из строки прайса (описание, название, артикул) до проверки сайта: первый годный адрес,
 * не маркетплейс и не реестр. Сайт карточки при чтении строки ещё неизвестен, поэтому домен
 * сверяет `articleLinkOnSite`, когда строка становится артикулом поставщика.
 */
export function linkInPriceRow(texts: ReadonlyArray<string | undefined>): string | undefined {
  for (const text of texts) {
    const found = (text ?? '').match(LINKS_IN_TEXT) ?? [];
    for (const raw of found.slice(0, LINKS_PER_TEXT)) {
      const link = cleanArticleLink(raw);
      if (link === undefined) continue;
      const host = new URL(link).hostname;
      if (!isMarketplaceSite(host) && !isPortalHost(host)) return link;
    }
  }
  return undefined;
}
