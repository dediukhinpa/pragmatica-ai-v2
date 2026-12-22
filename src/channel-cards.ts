import { pricesOfCard } from './agents/order-calc/named-suppliers';
import type { OrderCalcDeps } from './agents/order-calc/deps';
import { candidateOfCard } from './agents/order-calc/search-sources';
import { rateSupplierCards } from './agents/order-calc/supplier-rating';
import { codeOf } from './agents/order-calc/web-enrichment';
import { isMarketplaceSite } from './kit/domain/marketplace-sites';
import {
  normalizeSupplierName,
  ownSiteDomain,
  type SourceResult,
  type SupplierCandidate,
} from './kit/domain/shortlist';
import type { SupplierCard } from './kit/domain/supplier-card';
import { isPortalHost } from './kit/domain/supplier-registry';
import { needsNameClarification } from './agents/order-calc/suspicious-file-card';

/**
 * Строка Telegram-канала и карточка базы. Поиск по базе берёт карточки по товару, и поставщик
 * из канала, чья карточка под товар не подошла, оставался без сайта, контактов и сроков. Здесь
 * карточка ищется по самому поставщику: по названию и по домену сайта из поста. При сомнении
 * (два кандидата, короткое общее название, чужой сайт) строка канала остаётся отдельной.
 */

/** Название короче этого (без пробелов) слишком общее, чтобы склеивать по нему одному. */
export const CHANNEL_NAME_MIN_CHARS = 4;
/** Страница обхода базы поставщиков. */
const SCAN_PAGE = 500;
/** Адрес сайта в тексте поста: со схемой или без; домен почты после «@» не берётся. */
const SITE_IN_TEXT = new RegExp(
  String.raw`(?<![@\p{L}\p{N}._-])(?:https?://)?(?:www\.)?` +
    String.raw`((?:[\p{L}\p{N}-]+\.)+\p{L}{2,})(?![\p{L}\p{N}@])`,
  'giu',
);
/** Ссылки на мессенджеры и соцсети - не сайт поставщика. */
const SOCIAL_HOSTS: ReadonlySet<string> = new Set([
  't.me', 'telegram.me', 'telegram.org', 'wa.me', 'whatsapp.com', 'vk.com', 'vk.me', 'ok.ru',
  'instagram.com', 'facebook.com', 'youtube.com', 'youtu.be', 'max.ru',
]);

/** Название без формы, кавычек, знаков и пробелов: «Арт Лайн» и «АртЛайн» - одно. */
function compactName(name: string): string {
  return normalizeSupplierName(name).replaceAll(' ', '');
}

/** Домен сайта компании без `www`; мессенджер, маркетплейс, портал и мусор - `undefined`. */
function ownDomain(raw: string | undefined): string | undefined {
  if (raw === undefined || raw.trim() === '') return undefined;
  let host: string;
  try {
    host = new URL(/^https?:\/\//iu.test(raw) ? raw : `https://${raw}`).hostname;
  } catch {
    return undefined;
  }
  const domain = host.toLowerCase().replace(/^www\./u, '');
  if (SOCIAL_HOSTS.has(domain) || isMarketplaceSite(domain) || isPortalHost(domain)) {
    return undefined;
  }
  return domain;
}

function domainsIn(text: string): Set<string> {
  const found = new Set<string>();
  for (const match of text.matchAll(SITE_IN_TEXT)) {
    const domain = ownDomain(match[1]);
    if (domain !== undefined) found.add(domain);
  }
  return found;
}

/** Имя домена без зоны: по нему ищется карточка, названная как сайт («artline.example»). */
function labelOf(domain: string): string {
  return compactName(domain.split('.')[0] ?? '');
}

/** Что известно о поставщике из поста канала. */
export interface ChannelFound {
  candidate: SupplierCandidate;
  /** Исходный текст поста: из него берутся только домены сайтов. */
  text: string;
}

interface Wanted {
  name: string;
  domains: Set<string>;
  labels: Set<string>;
}

/**
 * Единственная карточка поставщика поста. Домен поста, совпавший с сайтом карточки, главнее
 * названия; название и домен указали на разные карточки, одно название у нескольких или у
 * карточки другой сайт, чем в посте, - сомнение, карточки нет.
 */
function chosenCard(wanted: Wanted, cards: readonly SupplierCard[]): SupplierCard | undefined {
  const byName =
    wanted.name.length < CHANNEL_NAME_MIN_CHARS
      ? []
      : cards.filter((card) => compactName(card.name) === wanted.name);
  const siteOf = (card: SupplierCard): string | undefined => ownDomain(card.website);
  const byDomain = cards.filter((card) => {
    const domain = siteOf(card);
    const own = compactName(card.name);
    return (
      domain !== undefined &&
      wanted.domains.has(domain) &&
      (own === wanted.name || wanted.labels.has(own))
    );
  });
  if (byDomain.length > 0) {
    const both = byDomain.filter((card) => byName.includes(card));
    if (both.length === 1) return both[0];
    return byName.length === 0 && byDomain.length === 1 ? byDomain[0] : undefined;
  }
  const [only] = byName;
  if (byName.length !== 1 || only === undefined) return undefined;
  const site = siteOf(only);
  return wanted.domains.size > 0 && site !== undefined ? undefined : only;
}

/** Карточки, чьё название совпадает с названием или доменом любого из постов. */
async function cardsNamed(
  deps: Pick<OrderCalcDeps, 'suppliers'>,
  names: ReadonlySet<string>,
): Promise<SupplierCard[]> {
  const ids: string[] = [];
  let after: string | null = null;
  for (;;) {
    const page = await deps.suppliers.listPage(after, SCAN_PAGE);
    for (const supplier of page) {
      if (names.has(compactName(supplier.name))) ids.push(supplier.id);
    }
    const last = page[page.length - 1];
    if (last === undefined) break;
    after = last.id;
  }
  const cards = ids.length === 0 ? [] : await deps.suppliers.getCards(ids);
  return cards.filter((card) => !needsNameClarification(card));
}

/**
 * Кандидаты канала с карточкой базы: получают её `supplierId` и название, поэтому слияние даёт
 * одну строку. Сведения поста не меняются. Сбой базы - кандидаты как были.
 */
export async function linkChannelCards(
  deps: Pick<OrderCalcDeps, 'suppliers' | 'log'>,
  found: readonly ChannelFound[],
): Promise<SupplierCandidate[]> {
  const wanted = found.map(({ candidate, text }): Wanted => {
    const domains = domainsIn(text);
    return {
      name: compactName(candidate.name),
      domains,
      labels: new Set([...domains].map(labelOf).filter((label) => label !== '')),
    };
  });
  const names = new Set(wanted.flatMap((item) => [item.name, ...item.labels]));
  names.delete('');
  const candidates = found.map((item) => item.candidate);
  if (names.size === 0) return candidates;
  try {
    const cards = await cardsNamed(deps, names);
    let linked = 0;
    const result = candidates.map((candidate, index) => {
      const item = wanted[index];
      const card = item === undefined ? undefined : chosenCard(item, cards);
      if (card === undefined) return candidate;
      linked += 1;
      return { ...candidate, supplierId: card.id, name: card.name };
    });
    // Только счётчики: названия в журнал не попадают.
    deps.log?.('channel_cards', { candidates: candidates.length, linked });
    return result;
  } catch (error) {
    deps.log?.('channel_cards_failed', { code: codeOf(error) });
    return candidates;
  }
}

/** Идентификаторы карточек у кандидатов успешных результатов этого источника. */
function idsOf(results: readonly SourceResult[], source: SourceResult['source']): Set<string> {
  return new Set(
    results
      .filter((result) => result.source === source && result.status === 'ok')
      .flatMap((result) => result.candidates.flatMap((item) => item.supplierId ?? [])),
  );
}

/**
 * Кандидаты из карточек, найденных по каналу, которых поиск по базе не вернул: сайт, контакты,
 * срок, город и цены прайса, как у остальных строк базы. Сбой - пусто, строка остаётся из поста.
 */
export async function channelCardCandidates(
  deps: OrderCalcDeps,
  results: readonly SourceResult[],
  positions: readonly string[],
): Promise<SupplierCandidate[]> {
  const inBase = idsOf(results, 'knowledge');
  const ids = [...idsOf(results, 'telegram')].filter((id) => !inBase.has(id));
  if (ids.length === 0) return [];
  try {
    const cards = (await deps.suppliers.getCards(ids)).filter(
      (card) => !needsNameClarification(card),
    );
    const ratings = await rateSupplierCards(deps, cards);
    return await Promise.all(
      cards.map(async (card) => {
        const { prices, articles } = await pricesOfCard(deps, card.id, positions);
        const rating = ratings.get(card.id) ?? { value: null };
        const now = deps.clock.now();
        return candidateOfCard(card, 0, rating, prices, undefined, now, articles);
      }),
    );
  } catch (error) {
    deps.log?.('channel_cards_failed', { code: codeOf(error) });
    return [];
  }
}

/** Добавить к результатам карточки строк канала, которые в них есть (раньше самих строк). */
export function withChannelCards(
  results: readonly SourceResult[],
  cards: readonly SupplierCandidate[],
): SourceResult[] {
  const channel = idsOf(results, 'telegram');
  const inBase = idsOf(results, 'knowledge');
  const own = cards.filter(
    (card) => channel.has(card.supplierId ?? '') && !inBase.has(card.supplierId ?? ''),
  );
  if (own.length === 0) return [...results];
  return [{ source: 'knowledge', status: 'ok', candidates: own }, ...results];
}

/** Карточки базы по сайту веб-находок и домены сайтов, записанные у нескольких карточек. */
export interface WebSiteCards {
  /** Кандидаты из карточек, которых поиск по базе не вернул (для слияния по домену). */
  cards: SupplierCandidate[];
  /** Домены веб-находок, у которых в базе больше одной карточки: по ним не сливать. */
  sharedDomains: Set<string>;
  /** Домен -> id единственной карточки с этим сайтом (в том числе уже найденной поиском). */
  owners: Map<string, string>;
}

/** Нет веб-находок или сбой базы: ничего не добавляется, слияние идёт по кандидатам. */
const NO_WEB_SITE_CARDS = (): WebSiteCards => ({
  cards: [],
  sharedDomains: new Set(),
  owners: new Map(),
});

/** Домены сайтов у веб-находок без карточки: по ним ищется карточка базы. */
export function webSiteDomains(results: readonly SourceResult[]): Set<string> {
  return new Set(
    results
      .filter((result) => result.source === 'web' && result.status === 'ok')
      .flatMap((result) => result.candidates)
      .filter((candidate) => candidate.supplierId === undefined)
      .flatMap((candidate) => ownSiteDomain(candidate.reference) ?? []),
  );
}

/** Идентификаторы карточек у любых кандидатов успешных результатов. */
function idsInResults(results: readonly SourceResult[]): Set<string> {
  return new Set(
    results
      .filter((result) => result.status === 'ok')
      .flatMap((result) => result.candidates.flatMap((item) => item.supplierId ?? [])),
  );
}

/**
 * Карточки базы по домену сайта веб-находок. Находка на сайте поставщика из базы - та же
 * компания, но поиск по базе выдаёт карточки по товару и нужной карточки в результатах может
 * не быть (по товару в ней ничего нет). Один обход базы без обращений в интернет: карточка с
 * тем же доменом сайта становится кандидатом базы, и слияние (`mergeCandidates`) присоединяет
 * к ней находку. Домен у нескольких карточек возвращается в `sharedDomains` и не сливается;
 * порталы, площадки, соцсети и файлообменники доменом владельца не считаются. Карточки в базе
 * не меняются; сбой - пусто.
 */
export async function webSiteCards(
  deps: OrderCalcDeps,
  results: readonly SourceResult[],
  positions: readonly string[],
): Promise<WebSiteCards> {
  const wanted = webSiteDomains(results);
  if (wanted.size === 0) return NO_WEB_SITE_CARDS();
  try {
    const byDomain = new Map<string, SupplierCard[]>();
    for (let after: string | null = null; ; ) {
      const page: { id: string }[] = await deps.suppliers.listPage(after, SCAN_PAGE);
      const last = page[page.length - 1];
      if (last === undefined) break;
      for (const card of await deps.suppliers.getCards(page.map((item) => item.id))) {
        const domain = ownSiteDomain(card.website, true);
        if (domain === undefined || !wanted.has(domain)) continue;
        // Помеченная карточка не присоединяет к себе находку и не прячет её.
        if (needsNameClarification(card)) continue;
        byDomain.set(domain, [...(byDomain.get(domain) ?? []), card]);
      }
      after = last.id;
    }
    const known = idsInResults(results);
    const sharedDomains = new Set<string>();
    const owners = new Map<string, string>();
    const missing: SupplierCard[] = [];
    for (const [domain, cards] of byDomain) {
      const [only] = cards;
      if (cards.length > 1 || only === undefined) {
        sharedDomains.add(domain);
        continue;
      }
      owners.set(domain, only.id);
      if (!known.has(only.id)) missing.push(only);
    }
    if (missing.length === 0) return { cards: [], sharedDomains, owners };
    const ratings = await rateSupplierCards(deps, missing);
    const now = deps.clock.now();
    const candidates = await Promise.all(
      missing.map(async (card) => {
        const { prices, articles } = await pricesOfCard(deps, card.id, positions);
        const rating = ratings.get(card.id) ?? { value: null };
        return candidateOfCard(card, 0, rating, prices, undefined, now, articles);
      }),
    );
    // Только счётчики: названия и адреса в журнал не попадают.
    deps.log?.('web_site_cards', { domains: wanted.size, added: candidates.length });
    return { cards: candidates, sharedDomains, owners };
  } catch (error) {
    deps.log?.('web_site_cards_failed', { code: codeOf(error) });
    return NO_WEB_SITE_CARDS();
  }
}

/** Карточки по сайту веб-находок - отдельным результатом базы, раньше остальных. */
export function withWebSiteCards(
  results: readonly SourceResult[],
  found: WebSiteCards,
): SourceResult[] {
  if (found.cards.length === 0) return [...results];
  return [{ source: 'knowledge', status: 'ok', candidates: found.cards }, ...results];
}
