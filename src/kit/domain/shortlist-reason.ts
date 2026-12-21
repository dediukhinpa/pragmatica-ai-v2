import { pluralRu, type PluralForms } from '@business-ai/core';
import { priceDateNotes, worstSourceState } from './latest-price';
import { formatPrice, formatPriceAmount, type MarketPriceSample } from './market-price';
import {
  SHORTLIST_CODE_REASON_MAX_CHARS,
  isCardWebMarked,
  shownPricesOf,
  VERDICT_RANK_CONTRADICTS,
  VERDICT_RANK_SAME_UNSURE,
  VERDICT_RANK_SIMILAR,
  VERDICT_RANK_UNKNOWN,
  verdictRankOf,
  webFieldsOfEntry,
  webPricesOf,
  type ShortlistEntry,
  type ShortlistVerdict,
} from './shortlist';
import { webDetailsOfKind } from './shortlist-web-details';
import { WEB_FILL_NOTE } from './supplier-card';
import { withWebNote } from './supplier-enrichment';
import { withTelegramNote } from './telegram-source';

/**
 * «Почему в списке» - чем поставщик интересен под запрос: что совпало, цены, свежесть прайса,
 * изготовление или нанесение, срок и отличие от других в списке, в одном-двух предложениях.
 * Факты берутся только из полей строки; чего нет, не упоминается (решение владельца, patch-188).
 * Здесь же факты для модели (`shortlistReasonFacts`) и запасной текст кода: он идёт в показ,
 * когда модель не подключена, не ответила или её фраза не подтвердилась.
 *
 * Про контакты строка не пишет (решение владельца 28.10), со средней ценой не сравнивает
 * (решение владельца 01.12.2026, п.6), оценок в ней нет. Части из интернета и из канала
 * помечены.
 */

/** После «по»: «по 1 позиции», «по 2 позициям», «по 5 позициям». */
const BY_POSITION_FORMS: PluralForms = ['позиции', 'позициям', 'позициям'];
const ARTICLE_FORMS: PluralForms = ['артикул', 'артикула', 'артикулов'];
const DASH = ' — ';
const RANGE_DASH = '–';
/** Знак рубля; прочие валюты - кодом, как в прайсе. */
const RUBLE_SIGN = '₽';
/** Цитата или срок длиннее этого в причину не переписываются. */
const LEAD_MAX_CHARS = 60;
/** Сравнение с другими имеет смысл от двух поставщиков. */
const PEERS_MIN = 2;

/** Откуда цена: прайс базы, страница сайта, Telegram-канал. */
type PriceOrigin = 'base' | 'web' | 'telegram';

interface PricedSample {
  sample: MarketPriceSample;
  origin: PriceOrigin;
}

/** Ключ позиции заявки у цены; без позиции все цены - одна позиция. */
function positionKey(sample: MarketPriceSample): string {
  return sample.item?.trim().toLowerCase() ?? '';
}

/** Тот же товар: не аналог и не найдено по части слов. */
function isExact(sample: MarketPriceSample): boolean {
  return sample.similar !== true && sample.approximate !== true;
}

/** Все цены строки с источником: прайс базы (канал - по пометке цены) и страница сайта. */
function pricedSamples(entry: ShortlistEntry): PricedSample[] {
  return shownPricesOf(entry)
    .filter((item) => item.main)
    .map(({ price, origin }): PricedSample => ({ sample: price, origin }));
}

/** Цена есть, но модель товар не сверяла (нет вердикта) или не смогла определить (F27). */
export const REASON_PRICE_UNCHECKED = 'есть цена, товар не сверен';

/** Соответствие заявке: тот же товар и похожий - по числу позиций. */
function coverageText(
  samples: readonly PricedSample[],
  singlePosition: boolean,
  verdict?: ShortlistVerdict['verdict'] | undefined,
): string {
  // F27: «тот же товар» говорит только вердикт модели `same`; без вердикта (и при `unknown`)
  // цена есть, а товар не сверен; `similar` - только «похожий», даже если цена не помечена.
  if (verdict !== 'same' && verdict !== 'similar') return REASON_PRICE_UNCHECKED;
  const exact = new Set(
    verdict === 'similar'
      ? []
      : samples.filter((item) => isExact(item.sample)).map((item) => positionKey(item.sample)),
  );
  const similar = new Set(
    samples.map((item) => positionKey(item.sample)).filter((key) => !exact.has(key)),
  );
  const by = (count: number): string => `по ${count} ${pluralRu(count, BY_POSITION_FORMS)}`;
  if (exact.size === 0) {
    const head = 'есть похожий (не тот же) товар';
    return singlePosition ? head : `${head} ${by(similar.size)}`;
  }
  const head = singlePosition
    ? 'есть тот же товар, что в заявке'
    : `есть тот же товар ${by(exact.size)}`;
  return similar.size === 0 ? head : `${head}, похожий${DASH}${by(similar.size)}`;
}

const sign = (currency: string): string =>
  currency.trim().toUpperCase() === 'RUB' ? RUBLE_SIGN : currency;

/** Ключ сопоставимости цен: валюта, единица и пометка НДС. */
const priceKey = (sample: MarketPriceSample): string =>
  JSON.stringify([sample.currency.toUpperCase(), sample.unit ?? '', sample.vat ?? '']);

/**
 * Цены, о которых говорит строка: тот же товар раньше похожего, и только цены той стороны (сайт
 * или база), чья цена главная - первая в порядке `shownPricesOf`.
 */
function shownSamples(samples: readonly PricedSample[]): PricedSample[] {
  const exact = samples.filter((item) => isExact(item.sample));
  const matched = exact.length > 0 ? exact : [...samples];
  const [lead] = matched;
  if (lead === undefined) return [];
  return matched.filter((item) => (item.origin === 'web') === (lead.origin === 'web'));
}

/** Цена или диапазон; разные валюты, единицы, НДС и «от» одним диапазоном не называются. */
function rangeText(samples: readonly PricedSample[]): string | undefined {
  const [first] = samples;
  if (first === undefined) return undefined;
  const comparable = samples.every(
    (item) =>
      item.sample.qualifier === undefined && priceKey(item.sample) === priceKey(first.sample),
  );
  if (!comparable) return undefined;
  const amounts = samples.map((item) => item.sample.amount);
  const min = Math.min(...amounts);
  const max = Math.max(...amounts);
  const last = formatPrice({ ...first.sample, amount: max, currency: sign(first.sample.currency) });
  return min === max ? last : `${formatPriceAmount(min)}${RANGE_DASH}${last}`;
}

/** Точные артикулы строки: их число называется вместе с ценой. */
function articlesText(
  articles: readonly MarketPriceSample[],
  range: string | undefined,
): string | undefined {
  const count = articles.filter(isExact).length;
  if (count === 0) return range === undefined ? undefined : `цена ${range}`;
  const named = `${count} ${pluralRu(count, ARTICLE_FORMS)}`;
  return range === undefined ? named : `${named} по цене ${range}`;
}

/** Свежая дата прайса среди названных цен (у страницы сайта даты прайса нет). */
function freshest(samples: readonly PricedSample[]): MarketPriceSample | undefined {
  return samples
    .map((item) => item.sample)
    .filter((sample) => sample.priceDate !== undefined)
    .sort((a, b) => (b.priceDate ?? '').localeCompare(a.priceDate ?? ''))[0];
}

/** Пометка цен прайса, когда подбирают изготовителей на заказ (как у артикулов). */
export const REASON_READY_GOODS_NOTE = 'готовое изделие из прайса';

/** Причина в строке поставщика, чьи товары модель не проверила (`goodsUnchecked`). */
export const UNCHECKED_GOODS_TEXT = 'найден в прайсах базы, товары не проверены';

/** Где поставщик найден, когда цен нет. Что цен нет, не пишется. */
function foundText(entry: ShortlistEntry): string {
  if (entry.namedByManager === true) return 'добавлен по вашему указанию';
  // .83: причина говорит словами и цитатой вердикта модели, а не флагами правил (категория,
  // группа, «товары не проверены»): откуда взят кандидат + что модель нашла в его данных.
  const found = quoteOfVerdict(entry);
  if (entry.sources.includes('knowledge')) {
    // Цены в прайсах нет, но поставщик найден: честно просим уточнить цену.
    const note = entry.priceNote ?? 'цены нет - уточните цену';
    return `найден в базе${found}, ${note}`;
  }
  if (entry.sources.includes('telegram')) return withTelegramNote(`найден в канале${found}`);
  return withWebNote(`найден поиском${found}`);
}

/** Цитата вердикта модели из данных кандидата: «, в данных: «...»». Нет цитаты - пусто. */
function quoteOfVerdict(entry: ShortlistEntry): string {
  const verdict = entry.verdict;
  if (verdict === undefined || verdict.verdict === 'unknown' || verdict.verdict === 'foreign') {
    return '';
  }
  const quote = verdict.quote?.trim() ?? '';
  return quote === '' ? '' : `, в данных: «${quote.slice(0, LEAD_MAX_CHARS)}»`;
}

/** Главный факт: совпадение, цены и дата прайса либо где найден. */
function mainFact(
  entry: ShortlistEntry,
  singlePosition: boolean,
  contractSelection: boolean,
): string {
  const samples = pricedSamples(entry);
  if (samples.length === 0) return foundText(entry);
  const shown = shownSamples(samples);
  const [first] = shown;
  // Диапазон - только по одной позиции: цены разных товаров не складываются.
  // Есть артикулы тех же товаров - диапазон по ним, иначе по ценам строки. Артикулы - цены базы
  // (канала): когда главная цена сайта, они не берутся, чтобы сумма, число артикулов и пометка
  // источника шли из одного набора `shownPricesOf`.
  const webLeads = first?.origin === 'web';
  const goods = webLeads
    ? []
    : (entry.articles ?? [])
        .filter(isExact)
        .map((sample): PricedSample => ({ sample, origin: first?.origin ?? 'base' }));
  const ranged = goods.length > 0 ? goods : shown;
  const onePosition = new Set(ranged.map((item) => positionKey(item.sample))).size === 1;
  const range = onePosition ? rangeText(ranged) : undefined;
  const latest = freshest(shown);
  const details = [
    articlesText(webLeads ? [] : (entry.articles ?? []), range),
    ...priceDateNotes(
      latest?.priceDate,
      latest?.priceStale === true,
      // Пометка «файла нет на диске» - по показанным ценам главного источника: когда ведёт
      // сайт, в `shown` только цены сайта и пометки прайса в причине нет.
      worstSourceState(shown.map((item) => item.sample.sourceState)),
    ),
  ].filter((part): part is string => part !== undefined);
  const coverage = coverageText(samples, singlePosition, entry.verdict?.verdict);
  const priced = details.length === 0 ? coverage : `${coverage}: ${details.join(', ')}`;
  // Цена из прайса - не цена изготовления на заказ.
  const ready = contractSelection && first?.origin === 'base';
  const text = ready ? `${priced} (${REASON_READY_GOODS_NOTE})` : priced;
  if (first?.origin === 'web') return withWebNote(text);
  return first?.origin === 'telegram' ? withTelegramNote(text) : text;
}

/** Срок: из карточки или строки либо дословно с сайта, с пометкой источника. */
function leadFact(entry: ShortlistEntry): string | undefined {
  if (entry.leadTime !== undefined) {
    if (entry.leadTime.length > LEAD_MAX_CHARS) return undefined;
    const text = `срок поставки ${entry.leadTime}`;
    if (webFieldsOfEntry(entry).includes('leadTime')) return withWebNote(text);
    if (entry.telegramFields?.includes('leadTime') === true) return withTelegramNote(text);
    return isCardWebMarked(entry, 'leadTime') ? `${text} (${WEB_FILL_NOTE})` : text;
  }
  const [detail] = webDetailsOfKind(entry.webDetails, 'leadTime');
  if (detail === undefined) return undefined;
  const quoted =
    detail.quote.length > LEAD_MAX_CHARS
      ? 'на сайте указан срок'
      : `на сайте указан срок «${detail.quote}»`;
  return withWebNote(quoted);
}

const offers = (entry: ShortlistEntry, kind: 'contract' | 'branding'): boolean =>
  entry.kinds?.includes(kind) === true &&
  entry.offerings?.some((offering) => offering.kind === kind) === true;

/** Есть ли товар в остатке по прайсу. */
const inStock = (entry: ShortlistEntry): boolean =>
  (entry.articles ?? []).some((item) => isExact(item) && (item.stockQuantity ?? 0) > 0);

/** Отличие от остальных: только когда остальных есть с чем сравнить. */
interface Peers {
  cheapest?: ShortlistEntry | undefined;
  newest?: ShortlistEntry | undefined;
  onlyContract?: ShortlistEntry | undefined;
  onlyBranding?: ShortlistEntry | undefined;
}

/** Единственная строка с лучшим значением; равенство или одна строка - сравнивать не с чем. */
function strictBest<T extends number | string>(
  rows: ReadonlyArray<{ entry: ShortlistEntry; value: T }>,
  better: (a: T, b: T) => boolean,
): ShortlistEntry | undefined {
  if (rows.length < PEERS_MIN) return undefined;
  return rows.find((row) => rows.every((other) => other === row || better(row.value, other.value)))
    ?.entry;
}

/**
 * Самая низкая цена называется, только если у всех строк с тем же товаром цены сопоставимы:
 * своя база, одна валюта, единица и НДС, без «от». Иначе «самая низкая» могла бы быть неправдой.
 */
function cheapestOf(entries: readonly ShortlistEntry[]): ShortlistEntry | undefined {
  const rows = entries.flatMap((entry) => {
    const exact = pricedSamples(entry).filter((item) => isExact(item.sample));
    return exact.length === 0 ? [] : [{ entry, exact }];
  });
  const all = rows.flatMap((row) => row.exact);
  const [first] = all;
  if (first === undefined) return undefined;
  const comparable = all.every(
    (item) =>
      item.origin === 'base' &&
      item.sample.qualifier === undefined &&
      positionKey(item.sample) === positionKey(first.sample) &&
      priceKey(item.sample) === priceKey(first.sample),
  );
  if (!comparable) return undefined;
  const values = rows.map((row) => ({
    entry: row.entry,
    value: Math.min(...row.exact.map((item) => item.sample.amount)),
  }));
  return strictBest(values, (a, b) => a < b);
}

/** Самый свежий прайс - только когда дата есть у всех строк с ценами своей базы. */
function newestOf(entries: readonly ShortlistEntry[]): ShortlistEntry | undefined {
  const priced = entries.filter((entry) => pricedSamples(entry).length > 0);
  const dated = priced.flatMap((entry) => {
    const latest = freshest(shownSamples(pricedSamples(entry)));
    const date = latest?.priceDate;
    return date === undefined ? [] : [{ entry, value: date.slice(0, 'YYYY-MM-DD'.length) }];
  });
  const best = dated.length === priced.length ? strictBest(dated, (a, b) => a > b) : undefined;
  // «Самый свежий» не говорится о прайсе, который в той же строке назван старше года.
  const latest = best === undefined ? undefined : freshest(shownSamples(pricedSamples(best)));
  return latest?.priceStale === true ? undefined : best;
}

function peersOf(entries: readonly ShortlistEntry[], contractSelection: boolean): Peers {
  if (entries.length < PEERS_MIN) return {};
  const only = (kind: 'contract' | 'branding'): ShortlistEntry | undefined => {
    const found = entries.filter((entry) => offers(entry, kind));
    return found.length === 1 ? found[0] : undefined;
  };
  return {
    // Цены готовых изделий для подбора на заказ не сравниваются.
    cheapest: contractSelection ? undefined : cheapestOf(entries),
    newest: newestOf(entries),
    onlyContract: only('contract'),
    onlyBranding: only('branding'),
  };
}

/** Товар найден на сайте самого поставщика (D22): причина и ссылка. */
function siteProofFact(entry: ShortlistEntry): string | undefined {
  if (entry.siteProof !== 'exact' && entry.siteProof !== 'similar') return undefined;
  // D30: точный товар без цены остаётся в списке и говорит об этом прямо.
  const noPrice = (entry.prices ?? []).length === 0 && webPricesOf(entry).length === 0;
  const text =
    entry.siteProof === 'exact'
      ? `товар есть на сайте поставщика${noPrice ? ', цена на сайте не указана' : ''}`
      : 'на сайте поставщика есть похожий товар';
  return entry.website === undefined ? text : `${text} (${entry.website})`;
}

/** R14: сайт главного склада прочитан, нужного товара на нём нет - факт строки. */
export const REASON_SITE_PRODUCT_MISSING = 'точного товара на сайте поставщика не нашли';

/** Подпись полосы точности (D17): место строки в списке объяснено её же причиной (R33). */
export const REASON_CRITERIA_DIFFER = 'по части критериев заявки расходится';
// Цену это не оспаривает: речь о критериях заявки, которых в строке прайса нет.
export const REASON_CRITERIA_UNCHECKED = 'часть критериев заявки в прайсе не указана';
/** Слова владельца (E9): для `unknown` и сбоя оценки. */
export const REASON_VERDICT_UNKNOWN = 'модель не смогла определить, тот ли это товар';

/**
 * Поставщик с критериями запроса, но не в первой полосе точности: причина называет, почему он
 * ниже. Без оценки по критериям (критериев в запросе нет) подписи нет.
 */
function bandFact(entry: ShortlistEntry): string | undefined {
  const rank = verdictRankOf(entry);
  const differs = entry.verdict?.differs?.trim();
  if (rank === VERDICT_RANK_UNKNOWN) return REASON_VERDICT_UNKNOWN;
  if (rank === VERDICT_RANK_SAME_UNSURE) return REASON_CRITERIA_UNCHECKED;
  if (rank === VERDICT_RANK_SIMILAR) {
    return `похожий товар: ${differs === undefined || differs === '' ? 'отличие не названо' : differs}`;
  }
  if (rank === VERDICT_RANK_CONTRADICTS) {
    return differs === undefined || differs === ''
      ? REASON_CRITERIA_DIFFER
      : `${REASON_CRITERIA_DIFFER}: ${differs}`;
  }
  return undefined;
}

/** Факты строки: первый - главный (совпадение), дальше - что ещё интересно под запрос. */
function factsOf(
  entry: ShortlistEntry,
  singlePosition: boolean,
  peers: Peers,
  contractSelection = false,
): string[] {
  const alone = (other: ShortlistEntry | undefined): string =>
    other === entry ? ' (в этом списке только он)' : '';
  const contract = offers(entry, 'contract')
    ? `может изготовить под заказ${alone(peers.onlyContract)}`
    : undefined;
  // Технология не названа - о «нужной» говорить нечего.
  const technology = entry.technologyMissing === true ? '' : ' нужной технологией';
  const branding = offers(entry, 'branding')
    ? `может нанести логотип${technology}${alone(peers.onlyBranding)}`
    : undefined;
  return [
    mainFact(entry, singlePosition, contractSelection),
    siteProofFact(entry),
    entry.siteProductMissing === true ? REASON_SITE_PRODUCT_MISSING : undefined,
    bandFact(entry),
    peers.cheapest === entry ? 'самая низкая цена среди этих поставщиков' : undefined,
    peers.newest === entry ? 'самый свежий прайс среди этих поставщиков' : undefined,
    contract,
    branding,
    inStock(entry) ? 'есть остаток по прайсу' : undefined,
    leadFact(entry),
  ].filter((fact): fact is string => fact !== undefined);
}

const capitalized = (text: string): string => `${text.charAt(0).toUpperCase()}${text.slice(1)}`;

/** Одно-два предложения из фактов: главное, затем остальное. */
function reasonOf(facts: readonly string[]): string {
  const [main = '', ...rest] = facts;
  const sentences = [main, rest.join(', ')].filter((part) => part !== '');
  return sentences
    .map((part) => `${capitalized(part)}.`)
    .join(' ')
    .slice(0, SHORTLIST_CODE_REASON_MAX_CHARS);
}

/**
 * Строка «Почему в списке» для одной строки шорт-листа без сравнения с другими.
 * `singlePosition` - в заявке одна позиция (тогда без «по N позициям»).
 */
export function shortlistReasonText(entry: ShortlistEntry, singlePosition: boolean): string {
  return reasonOf(factsOf(entry, singlePosition, {}));
}

/** Позиций заявки, по которым у строк есть цены (для «тот же товар, что в заявке»). */
function positionsOf(entries: readonly ShortlistEntry[]): number {
  const keys = new Set<string>();
  for (const entry of entries) {
    for (const priced of pricedSamples(entry)) keys.add(positionKey(priced.sample));
  }
  return keys.size;
}

/**
 * Факты «Почему в списке» по строкам одной выдачи, в порядке строк: с отличиями от остальных.
 * `positionCount` - позиций в заявке; не известно - по ценам всех строк.
 */
export function shortlistReasonFacts(
  entries: readonly ShortlistEntry[],
  positionCount?: number | undefined,
  contractSelection = false,
): string[][] {
  const single = (positionCount ?? positionsOf(entries)) <= 1;
  const peers = peersOf(entries, contractSelection);
  return entries.map((entry) => factsOf(entry, single, peers, contractSelection));
}

/**
 * Строки шорт-листа с причиной «Почему в списке» (`reason`), собранной кодом по итоговым
 * данным: вызывается после обогащения из интернета, на каждой выдаче и странице «ещё».
 */
export function withShortlistReasons(
  entries: readonly ShortlistEntry[],
  positionCount?: number | undefined,
  contractSelection = false,
): ShortlistEntry[] {
  const facts = shortlistReasonFacts(entries, positionCount, contractSelection);
  return entries.map((entry, index) => ({ ...entry, reason: reasonOf(facts[index] ?? []) }));
}
