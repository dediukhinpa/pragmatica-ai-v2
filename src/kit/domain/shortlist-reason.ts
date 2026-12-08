import { pluralRu, type PluralForms } from '@business-ai/core';
import type { MarketPriceSample } from './market-price';
import { SHORTLIST_CODE_REASON_MAX_CHARS, type ShortlistEntry } from './shortlist';
import { webDetailsOfKind } from './shortlist-web-details';
import { withWebNote } from './supplier-enrichment';
import { withTelegramNote } from './telegram-source';

/**
 * «Почему в списке» - строка, которую собирает КОД по данным строки шорт-листа после поиска и
 * обогащения из интернета (замечания заказчика 26.11.2026). Модель ранжирования задаёт только
 * порядок; её фраза в показ больше не идёт: оценки без чисел («цена умеренная») клиенту
 * непонятны, а писалась она до обогащения и противоречила найденному («нет контактов» рядом с
 * контактами из интернета). Про контакты строка не пишет: пометки «нет контактов» в шорт-листе
 * нет по решению владельца 28.10, контакты видны в своём поле.
 *
 * Критерий - соответствие заявке: по скольким позициям у поставщика тот же товар (точная
 * цена), по скольким - только похожий (аналог или цена по части слов позиции). Со средней
 * ценой строка не сравнивает: средней в шорт-листе нет (решение владельца 01.12.2026, п.6).
 * Цен нет совсем - где найден: в базе, поиском в интернете или в канале по товару заявки.
 * Дальше - что подошло по виду поставщика (артикулы, контрактная продукция, технология) и
 * какие показанные сведения есть, а каких нет (п.9, 01.12.2026). Оценок в строке нет.
 * Части из интернета и из канала помечены каждая отдельно, а не вся строка.
 */

/** После «по»: «по 1 позиции», «по 2 позициям», «по 5 позициям». */
const BY_POSITION_FORMS: PluralForms = ['позиции', 'позициям', 'позициям'];
const PART_SEPARATOR = '; ';
const DASH = ' — ';

/** Откуда цена: прайс базы, страница сайта, Telegram-канал. */
type PriceOrigin = 'base' | 'web' | 'telegram';

interface PricedSample {
  sample: MarketPriceSample;
  origin: PriceOrigin;
}

/** Часть строки причины и её источник (для пометки). */
interface ReasonPart {
  text: string;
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
  const base = (entry.prices ?? []).map(
    (sample): PricedSample => ({
      sample,
      origin: sample.fromTelegram === true ? 'telegram' : 'base',
    }),
  );
  const pages = entry.webPrices ?? (entry.webPrice === undefined ? [] : [entry.webPrice]);
  const web = pages.map((sample): PricedSample => ({ sample, origin: 'web' }));
  return [...base, ...web];
}

/** Соответствие заявке: тот же товар и похожий - по числу позиций. */
function coverageText(samples: readonly PricedSample[], singlePosition: boolean): string {
  const exact = new Set(
    samples.filter((item) => isExact(item.sample)).map((item) => positionKey(item.sample)),
  );
  const similar = new Set(
    samples.map((item) => positionKey(item.sample)).filter((key) => !exact.has(key)),
  );
  const by = (count: number): string => `по ${count} ${pluralRu(count, BY_POSITION_FORMS)}`;
  if (exact.size === 0) {
    return singlePosition ? 'только похожий товар' : `только похожий товар ${by(similar.size)}`;
  }
  const head = singlePosition ? 'тот же товар, что в заявке' : `тот же товар ${by(exact.size)}`;
  return similar.size === 0 ? head : `${head}, похожий${DASH}${by(similar.size)}`;
}

/** Причина в строке поставщика, чьи товары модель не проверила (`goodsUnchecked`). */
export const UNCHECKED_GOODS_TEXT = 'найден в прайсах базы, товары не проверены';

/**
 * Строка без цен: где поставщик найден. Совпадение по товару заявки без цены - карточка или
 * прайс базы по названию позиции, страница из поиска в интернете, пост в канале. Названного
 * сотрудником поставщика поиск мог и не найти: он в списке, потому что его назвали.
 */
function foundWithoutPrices(entry: ShortlistEntry): ReasonPart {
  if (entry.namedByManager === true) {
    return { text: 'добавлен по вашему указанию, цен по заявке нет', origin: 'base' };
  }
  if (entry.goodsUnchecked === true) {
    // Проверка строк прайса моделью не удалась (patch-142): строк не показываем, говорим
    // прямо; в строке шорт-листа та же пометка - в заголовке и вместо артикулов.
    return { text: UNCHECKED_GOODS_TEXT, origin: 'base' };
  }
  if (entry.sources.includes('knowledge')) {
    // По товарной группе («персонализация» - «гравировка») слов позиции в карточке нет:
    // строка называет группу и совпавшие слова словаря, чтобы было видно, почему он здесь.
    return entry.cardGroup === undefined
      ? { text: 'найден в базе по товару заявки, цен в прайсах нет', origin: 'base' }
      : {
          text: `найден в базе по товарной группе ${entry.cardGroup}, цен в прайсах нет`,
          origin: 'base',
        };
  }
  if (entry.sources.includes('telegram')) {
    return { text: 'найден в канале по товару заявки, цен нет', origin: 'telegram' };
  }
  return { text: 'найден поиском по товару заявки, цен на странице нет', origin: 'web' };
}

/** Источник всех цен строки: если он один и внешний, совпадение тоже из него. */
function commonOrigin(samples: readonly PricedSample[]): PriceOrigin {
  const origins = new Set(samples.map((item) => item.origin));
  const [only] = origins;
  return origins.size === 1 && only !== undefined ? only : 'base';
}

/** Что подошло по видам поставщика; вида нет - ничего не добавляется. */
function kindParts(entry: ShortlistEntry): string[] {
  const kinds = entry.kinds ?? [];
  const offers = (kind: 'contract' | 'branding'): boolean =>
    entry.offerings?.some((offering) => offering.kind === kind) === true;
  const parts: string[] = [];
  // Товары не проверены: о строках прайса сказала первая часть, «не найдено» было бы неправдой.
  if (kinds.includes('stock') && entry.goodsUnchecked !== true) {
    const articles = entry.articles ?? [];
    const exact = articles.filter(isExact).length;
    if (exact > 0) parts.push(`подходящих артикулов: ${exact}`);
    else if (articles.length > 0) parts.push(`похожих артикулов: ${articles.length}`);
    else parts.push('подходящих артикулов в прайсе не найдено');
  }
  if (kinds.includes('contract')) {
    parts.push(
      offers('contract')
        ? 'есть контрактная продукция по запросу'
        : 'контрактной продукции по запросу в карточке нет',
    );
  }
  if (kinds.includes('branding')) {
    // Технология не названа - в строке основные технологии поставщика (п.9, patch-142).
    if (entry.technologyMissing === true) {
      parts.push(
        offers('branding')
          ? 'технология нанесения в заявке не названа, показаны основные технологии'
          : 'технология нанесения в заявке не названа, технологий в карточке нет',
      );
    } else if (offers('branding')) parts.push('есть нужная технология нанесения');
    else parts.push('нужной технологии нанесения в карточке нет');
  }
  return parts;
}

/** Срок найден на сайте: в показе он стоит цитатой с источником и датой. */
function foundLeadTime(entry: ShortlistEntry): boolean {
  return webDetailsOfKind(entry.webDetails, 'leadTime').length > 0;
}

/** Есть ли у строки рабочий сайт (не открывшийся при проверке не считается). */
function hasSite(entry: ShortlistEntry): boolean {
  if (entry.references.some((reference) => /^https?:\/\//u.test(reference))) return true;
  if (entry.siteCheck !== undefined) return entry.siteCheck.status !== 'broken';
  return entry.website !== undefined || entry.webEnrichment?.site !== undefined;
}

/**
 * Какие показанные сведения есть и каких нет. О ценах говорит первая часть строки, а контактов
 * здесь нет по решению владельца 28.10: они видны в своём поле.
 */
function elementParts(entry: ShortlistEntry): string[] {
  const elements: ReadonlyArray<readonly [name: string, present: boolean]> = [
    ['срок', entry.leadTime !== undefined || foundLeadTime(entry)],
    ['сайт', hasSite(entry)],
  ];
  const names = (present: boolean): string =>
    elements
      .filter(([, has]) => has === present)
      .map(([name]) => name)
      .join(', ');
  const present = names(true);
  const missing = names(false);
  return [
    ...(present === '' ? [] : [`есть ${present}`]),
    ...(missing === '' ? [] : [`нет данных: ${missing}`]),
  ];
}

function noted(part: ReasonPart): string {
  if (part.origin === 'web') return withWebNote(part.text);
  return part.origin === 'telegram' ? withTelegramNote(part.text) : part.text;
}

/**
 * Строка «Почему в списке» для одной строки шорт-листа. `singlePosition` - в заявке одна
 * позиция (тогда без «по N позициям»).
 */
export function shortlistReasonText(entry: ShortlistEntry, singlePosition: boolean): string {
  const samples = pricedSamples(entry);
  const parts: ReasonPart[] = [
    samples.length > 0
      ? { text: coverageText(samples, singlePosition), origin: commonOrigin(samples) }
      : foundWithoutPrices(entry),
    ...[...kindParts(entry), ...elementParts(entry)].map(
      (text): ReasonPart => ({ text, origin: 'base' }),
    ),
  ];
  return parts.map(noted).join(PART_SEPARATOR).slice(0, SHORTLIST_CODE_REASON_MAX_CHARS);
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
 * Строки шорт-листа с причиной «Почему в списке» (`reason`), посчитанной кодом по итоговым
 * данным: вызывается после обогащения из интернета, на каждой выдаче и странице «ещё».
 * `positionCount` - позиций в заявке; не известно - по ценам всех строк.
 */
export function withShortlistReasons(
  entries: readonly ShortlistEntry[],
  positionCount?: number | undefined,
): ShortlistEntry[] {
  const single = (positionCount ?? positionsOf(entries)) <= 1;
  return entries.map((entry) => ({ ...entry, reason: shortlistReasonText(entry, single) }));
}
