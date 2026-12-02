import type { MarketPriceSample } from './market-price';
import { normalizeUnit } from './units';

/**
 * Артикулы готовой продукции в строке шорт-листа (список 01.12.2026, п.9): несколько строк
 * прайса поставщика, подходящих заявке. Лежат отдельно от `prices`: там по позиции остаётся одна
 * лучшая цена, от неё зависят минимальная цена и порядок поставщиков, и лишние артикулы менять
 * их не должны. Чистые функции.
 */

/** Сколько артикулов хранится и показывается в Excel (умолчание П.9). */
export const SHORTLIST_ARTICLES_MAX = 10;
/** Сколько артикулов показывается в чате (умолчание П.9). */
export const SHORTLIST_ARTICLES_IN_CHAT = 3;
/**
 * Предел описания артикула. В прайсе оно до 1000 знаков: десять таких описаний у каждого из
 * десяти поставщиков раздули бы и состояние, и сообщение.
 */
export const ARTICLE_DESCRIPTION_MAX_CHARS = 300;

const URLS = /(?:https?:\/\/|www\.)\S+/giu;
/** Зоны адресов без «https://» и «www.»: портал делает ссылкой и такой адрес. */
const ZONES =
  'ru|рф|рус|su|com|net|org|info|biz|pro|me|io|by|kz|shop|store|online|site|link|xyz|test';
const BARE_DOMAINS = new RegExp(
  String.raw`(?<![\p{L}\d@.-])[\p{L}\d-]+(?:\.[\p{L}\d-]+)*\.(?:${ZONES})(?![\p{L}\d])\S*`,
  'giu',
);
const BB_TAGS = /\[\/?[a-z*][^\]]{0,200}\]/giu;
const HTML_TAGS = /<\/?[a-z][^>]{0,200}>/giu;
const MARKUP_CHARS = /[*`~|[\]<>]+/gu;

/**
 * Чужой текст (прайс, карточка) для показа в чате и Excel: без ссылок, тегов и знаков разметки,
 * одной строкой. Иначе описание из файла поставщика стало бы ссылкой или оформлением портала.
 */
export function plainForeignText(text: string): string {
  return text
    .replace(BB_TAGS, ' ')
    .replace(HTML_TAGS, ' ')
    .replace(URLS, ' ')
    .replace(BARE_DOMAINS, ' ')
    .replace(MARKUP_CHARS, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
}

/** Краткое описание артикула одной строкой; пустое - нет описания. */
export function articleDescription(text: string | undefined): string | undefined {
  const clean = (text ?? '').replace(/\s+/gu, ' ').trim();
  if (clean === '') return undefined;
  const chars = Array.from(clean);
  if (chars.length <= ARTICLE_DESCRIPTION_MAX_CHARS) return clean;
  return `${chars.slice(0, ARTICLE_DESCRIPTION_MAX_CHARS - 1).join('').trimEnd()}…`;
}

/** Один и тот же артикул: позиция заявки, номер, товар прайса, валюта и единица. Без цены. */
function articleKey(sample: MarketPriceSample): string {
  const unit = sample.unit === undefined ? '' : normalizeUnit(sample.unit);
  const parts = [sample.item ?? '', sample.sku ?? '', sample.offer ?? '', sample.currency, unit];
  return JSON.stringify(parts.map((part) => part.trim().toLowerCase()));
}

/** Сравнить строки по возрастанию (для устойчивого порядка). */
function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Выбрать артикулы поставщика. Повтор артикула (дубли карточек одной компании) - одна строка, из
 * более свежего прайса. Похожий товар (`similar`) остаётся, только если точного по этой позиции
 * нет. Внутри позиции - дешевле раньше в своей валюте; позиции чередуются, чтобы первая не
 * заняла все места.
 */
export function pickArticles(
  samples: readonly MarketPriceSample[],
  limit: number = SHORTLIST_ARTICLES_MAX,
): MarketPriceSample[] {
  const unique = new Map<string, MarketPriceSample>();
  for (const sample of samples) {
    const key = articleKey(sample);
    const known = unique.get(key);
    if (known === undefined || (sample.priceDate ?? '') > (known.priceDate ?? '')) {
      unique.set(key, sample);
    }
  }
  const byItem = new Map<string, MarketPriceSample[]>();
  for (const sample of unique.values()) {
    const item = (sample.item ?? '').trim().toLowerCase();
    byItem.set(item, [...(byItem.get(item) ?? []), sample]);
  }
  const queues = [...byItem.values()].map((list) => {
    const exact = list.filter((sample) => sample.similar !== true);
    return [...(exact.length > 0 ? exact : list)].sort(
      (a, b) =>
        compareText(a.currency, b.currency) ||
        a.amount - b.amount ||
        compareText(a.sku ?? '', b.sku ?? '') ||
        compareText(a.offer ?? '', b.offer ?? ''),
    );
  });
  const longest = Math.max(0, ...queues.map((queue) => queue.length));
  const picked: MarketPriceSample[] = [];
  for (let place = 0; place < longest; place += 1) {
    for (const queue of queues) {
      const sample = queue[place];
      if (sample !== undefined) picked.push(sample);
    }
  }
  return picked.slice(0, limit);
}
