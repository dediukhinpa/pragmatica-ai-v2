import { z } from 'zod';
import {
  SUPPLIER_ENRICH_CACHE_DAYS,
  hasEnrichmentData,
  supplierEnrichmentSchema,
  type SupplierEnrichment,
} from '../../kit/domain/supplier-enrichment';
import {
  enrichmentFromRegistry,
  mergeRegistryEnrichment,
  matchRegistry,
  parseRegistryPage,
  parseSupplierNameVerdict,
  parseSupplierSiteChoice,
  registryKindOfUrl,
  supplierSiteCandidates,
  supplierSiteFromHits,
} from '../../kit/domain/supplier-registry';
import { isDomainError, registrableDomain } from '@business-ai/core';
import { extractWebPageFactsByCode, parseWebPageFacts } from '../../kit/domain/web-candidate';
import { supplierSearchName } from '../../kit/domain/price-draft-name';
import { type ShortlistEntry } from '../../kit/domain/shortlist';
import {
  contactHasRole,
  type ContactRole,
  type SupplierCard,
} from '../../kit/domain/supplier-card';
import { cardPlace, cardSearchCity } from '../../kit/domain/supplier-card-extra';
import type { SupplierSiteChooser } from '../../kit/ports/web-candidate-model';
import type { WebPage, WebSearchHit } from '@business-ai/core';
import type { ToolContext } from '@business-ai/core';
import {
  externalQueryProblem,
  isWebSearchLimited,
  mapPool,
  readState,
  runAuditedWebUrlRead,
  stableHash,
  toStoredJson,
} from '@business-ai/core';
import { runTurnWebSearch } from '../../web-search-turn';
import {
  EXTERNAL_SUPPLIER_PREFIX,
  REGISTRY_PERSON_ROLES,
  industryDomainsOf,
  type ContactAutosaveEvidence,
  type ContactAutosaveSession,
  type OrderCalcDeps,
} from './deps';
import { codeOf, enrichmentQuery, withTimeout } from './web-enrichment';
import { labelledPageText, readCandidatePages } from './web-page-facts';
import { needsNameClarification } from './suspicious-file-card';

/**
 * Обогащение карточек поставщиков базы через интернет (этап 121, тема 4). Для показанного в
 * шорт-листе поставщика базы, у которого в карточке не хватает почты, телефона, города или
 * сайта: поиск (Яндекс) по названию, затем страницы реестров юрлиц (checko, rusprofile,
 * list-org), которые разбирает КОД по разметке, затем сайт поставщика (чтение страниц и
 * извлечение фактов существующим обогащением). Найденное показывается в шорт-листе с
 * пометкой «из интернета». Страницы реестров модели не отдаются, ФИО этот модуль не читает. В
 * карточку без ответа сотрудника ничего не пишется, кроме контактов при включённом
 * `contactAutosave`: ему передаются уже прочитанные страницы, проверки и запись - там. С ней же
 * ищутся и заполненные карточки шорт-листа без директора или владельцев (ответ владельца 02.12).
 */

/** Пространство кэша: ключ - поставщик, значение - результат с отметкой времени. */
export const SUPPLIER_ENRICH_NAMESPACE = 'order-calc:supplier-enrich';
/** Сколько страниц реестров читается на одного поставщика. */
export const REGISTRY_READS_PER_SUPPLIER = 2;
/** Сколько результатов поиска просим. */
const SEARCH_HITS_LIMIT = 10;
/** Знаков названия в поисковом запросе (весь запрос ограничен проверкой запроса). */
const QUERY_NAME_MAX_CHARS = 80;
/** Сколько названий товаров из прайса поставщика видит модель. */
const PRICE_PRODUCTS_MAX = 5;
/** Знаков названия товара, заголовка и фрагмента результата в запросе к модели. */
const PRODUCT_NAME_MAX_CHARS = 80;
const HIT_TITLE_MAX_CHARS = 150;
const HIT_SNIPPET_MAX_CHARS = 200;
/** Сколько результатов поиска (после отсева) показывается модели при выборе сайта. */
const SITE_CHOICE_HITS_MAX = 15;
/** Сколько результатов поиска `site:<домен> контакты` просим. */
const CONTACTS_HITS_LIMIT = 5;
/** Слово в запросе, смещающее выдачу к реестрам юрлиц. */
const QUERY_REQUISITES_WORD = 'реквизиты';
const MS_PER_DAY = 86_400_000;

/**
 * Настройки обогащения поставщиков (`WEB_ENRICH_SUPPLIERS_ENABLED`). Пределов на сборку и на
 * сутки нет (решение владельца 28.10: при пределе 5 шестой поставщик показа оставался без
 * данных); расход ограничивают лимиты поиска и чтений за ход и суточный предел Яндекса.
 */
export interface SupplierEnrichSettings {
  /** Одновременно обогащаемых поставщиков. */
  concurrency: number;
}

const cacheSchema = z.object({
  fetchedAt: z.string().min(1),
  fingerprint: z.string().min(1),
  /** `null` - старые записи «не нашли» (теперь не пишутся; при чтении - как найденного нет). */
  result: supplierEnrichmentSchema.nullable(),
  /**
   * Страницы этого поиска отданы записи контактов, и она не упала. Нет поля - поиск шёл без
   * записи (флаг выключен, у сотрудника нет права) или запись упала: ход с записью ищет заново.
   */
  contactsChecked: z.boolean().optional(),
});

/** Запись кэша, годная по сроку и отпечатку. */
interface CachedEnrichment {
  result: SupplierEnrichment | null;
  fetchedAt: string;
  contactsChecked: boolean;
}

/** Запись контактов для одного поставщика: сессия хода и страницы, которые ей отдать. */
interface AutosaveRun {
  session: ContactAutosaveSession;
  evidence: ContactAutosaveEvidence;
}

/** Итоговые счётчики сборки для журнала (без названий). */
interface EnrichStats {
  candidates: number;
  tried: number;
  cached: number;
  registryHit: number;
  siteHit: number;
  /** Сайт взят из обычной выдачи поиска (не с реестра и не из карточки). */
  searchSite: number;
  innMatched: number;
  /** Название карточки - не компания (категория товара): поиск не запускался. */
  notCompany: number;
  /** Модель выбрала сайт / ответила «сайта нет» / не ответила (сработало правило). */
  modelSite: number;
  modelNoSite: number;
  modelFailed: number;
  /** Поиск `site:<домен> контакты`: сколько выполнено и сколько дало телефон или почту. */
  contactsSearch: number;
  contactsFound: number;
  /** Заполненные карточки, которые искались только ради директора и владельцев. */
  people: number;
  /** Найденное было в кэше без записи контактов: один поиск к реестрам только ради неё. */
  recheck: number;
}

/** Каких сведений не хватает в карточке. */
interface Missing {
  email: boolean;
  phone: boolean;
  city: boolean;
  site: boolean;
}

function missingOf(card: SupplierCard): Missing {
  return {
    email: !card.contacts.some((contact) => contact.email !== undefined),
    phone: !card.contacts.some((contact) => contact.phone !== undefined),
    city: cardPlace(card).city === undefined,
    site: card.website === undefined,
  };
}

function anyMissing(missing: Missing): boolean {
  return missing.email || missing.phone || missing.city || missing.site;
}

/** Длина ИНН предпринимателя: руководителя и владельцев у ИП в реестре нет. */
const ENTREPRENEUR_INN_LENGTH = 12;

/** Роли из реестров, которых нет в карточке; у предпринимателя их в реестре нет вовсе. */
function missingRegistryRoles(card: SupplierCard): ContactRole[] {
  if (card.inn?.length === ENTREPRENEUR_INN_LENGTH) return [];
  return REGISTRY_PERSON_ROLES.filter(
    (role) => !card.contacts.some((contact) => contactHasRole(contact, role)),
  );
}

/** В карточке нет директора или владельцев, и реестр юрлиц может их дать. */
function lacksRegistryPeople(card: SupplierCard): boolean {
  return missingRegistryRoles(card).length > 0;
}

/**
 * Ждёт ли запись контактов со следующей страницы реестра директора или владельцев. Поля показа
 * (город, телефон, почта, сайт) часто полны уже на первой странице, а люди бывают только на
 * другой. Какие роли нашлись на прочитанных страницах, говорит сама запись: этот модуль ФИО не
 * читает. Не умеет сказать - роли считаются не найденными, и читаются все страницы в пределе.
 */
function needsMorePeople(card: SupplierCard, run: AutosaveRun | undefined): boolean {
  if (run === undefined) return false;
  const wanted = missingRegistryRoles(card);
  if (wanted.length === 0) return false;
  const found = run.session.registryRoles?.(card, run.evidence.registryPages) ?? [];
  return wanted.some((role) => !found.includes(role));
}

/** Оставить в найденном только то, чего в карточке нет (имеющееся не подменяется). */
function onlyMissing(found: SupplierEnrichment, card: SupplierCard): SupplierEnrichment | null {
  const missing = missingOf(card);
  const result: SupplierEnrichment = {
    match: found.match,
    ...(missing.city && found.city !== undefined ? { city: found.city } : {}),
    ...(missing.city && found.address !== undefined && card.address === undefined
      ? { address: found.address }
      : {}),
    ...(missing.phone && found.phone !== undefined ? { phone: found.phone } : {}),
    ...(missing.email && found.email !== undefined ? { email: found.email } : {}),
    ...(missing.site && found.site !== undefined ? { site: found.site } : {}),
    ...(card.ogrn === undefined && found.ogrn !== undefined ? { ogrn: found.ogrn } : {}),
    ...(card.inn === undefined && found.inn !== undefined ? { inn: found.inn } : {}),
  };
  return hasEnrichmentData(result) ? result : null;
}

/**
 * Версия правил поиска и сопоставления. Меняется вместе с правилами: иначе «не нашли», записанное
 * по старым правилам, держалось бы весь срок кэша (2: город в названии карточки; 3: сброс
 * промахов, записанных до отказа от их кэширования; 4: слияние страниц реестров одной
 * компании и разбор фактов без сверки со страницей, 28.10; 5: служебные слова и первые
 * слова названия, сайт из выдачи, 28.10; 6: сброс сайта yandex.ru в кэше и запасные адреса
 * страницы контактов, 28.10; 7: выбор сайта и проверка названия моделью, поиск контактов
 * `site:`, этап 125; 8: контакты со страницы кодом, обычные адреса контактов вместо «о
 * компании» и текст без меню, этап 126; 9: следующий адрес контактов, если на открывшемся
 * нет телефона и почты, и страницы по выбору модели из ссылок главной, 29.10).
 */
const ENRICH_RULES_VERSION = 9;

/**
 * Ключ кэша зависит от того, что искали: правка названия или ИНН в карточке сбрасывает кэш.
 * Список отраслевых сайтов входит в ключ, когда он есть: иначе сайт, найденный до появления
 * списка, показывался бы как сайт поставщика весь срок кэша.
 */
function fingerprintOf(deps: OrderCalcDeps, card: SupplierCard): string {
  const industry = industryDomainsOf(deps);
  return stableHash([
    ENRICH_RULES_VERSION,
    supplierSearchName(card.name),
    card.inn ?? null,
    cardSearchCity(card) ?? null,
    ...(industry.length === 0 ? [] : [[...industry].sort()]),
  ]);
}

async function loadCached(
  deps: OrderCalcDeps,
  card: SupplierCard,
): Promise<CachedEnrichment | null> {
  let cached: z.infer<typeof cacheSchema> | null;
  try {
    cached = await readState(deps.state, SUPPLIER_ENRICH_NAMESPACE, card.id, cacheSchema);
  } catch {
    // Повреждённый кэш - как будто его нет: платить за поиск лучше, чем ронять сборку.
    return null;
  }
  if (cached === null || cached.fingerprint !== fingerprintOf(deps, card)) return null;
  const age = deps.clock.now().getTime() - Date.parse(cached.fetchedAt);
  if (!Number.isFinite(age) || age < 0 || age >= SUPPLIER_ENRICH_CACHE_DAYS * MS_PER_DAY) {
    return null;
  }
  return {
    result: cached.result,
    fetchedAt: cached.fetchedAt,
    contactsChecked: cached.contactsChecked === true,
  };
}

/** `fetchedAt` - когда найдено: отметка записи контактов срок кэша не продлевает. */
async function saveCached(
  deps: OrderCalcDeps,
  card: SupplierCard,
  result: SupplierEnrichment | null,
  contactsChecked: boolean,
  fetchedAt: string = deps.clock.now().toISOString(),
): Promise<void> {
  const value = {
    fetchedAt,
    fingerprint: fingerprintOf(deps, card),
    result,
    ...(contactsChecked ? { contactsChecked: true } : {}),
  };
  // `done`: запись не «живое состояние», её уберёт обычная ретенция; срок кэша проверяется
  // по `fetchedAt`.
  await deps.state.put(SUPPLIER_ENRICH_NAMESPACE, card.id, toStoredJson(value), { done: true });
}

/** Запросы по поставщику: к реестрам (с «реквизиты») и к сайту компании (без него). */
interface SupplierQueries {
  query: string;
  siteQuery: string;
  piiAllowed: boolean;
}

/** Поисковый запрос: очищенное название (+ город, + ИНН, если поиск по ИНН разрешён). */
function searchQueryOf(deps: OrderCalcDeps, card: SupplierCard): SupplierQueries | null {
  const name = supplierSearchName(card.name).slice(0, QUERY_NAME_MAX_CHARS).trim();
  if (name === '') return null;
  const piiAllowed = deps.webSearchQueryPiiAllowed === true;
  const parts = [name];
  const city = cardSearchCity(card);
  if (city !== undefined) parts.push(city);
  if (piiAllowed && card.inn !== undefined) parts.push(card.inn);
  const siteQuery = [name, city].filter((part) => part !== undefined).join(' ');
  parts.push(QUERY_REQUISITES_WORD);
  const query = parts.join(' ');
  // Без разрешения на ПДн в запросе действует полная проверка: ФИО и номера не уходят.
  if (!piiAllowed && externalQueryProblem(query) !== null) return null;
  return { query, siteQuery, piiAllowed };
}

/** Убрать сайт, если это отраслевой сайт из списка: сайтом поставщика он не бывает. */
function withoutIndustrySite(deps: OrderCalcDeps, found: SupplierEnrichment): SupplierEnrichment {
  const { site, ...rest } = found;
  if (site === undefined) return found;
  return industryDomainsOf(deps).includes(registrableDomain(site)) ? rest : found;
}

/** Поля, при наличии которых чтение следующих страниц реестра не нужно. */
const REGISTRY_FULL_FIELDS = ['city', 'phone', 'email', 'site'] as const;

/** Предел адресов реестра, проверяемых по robots.txt за поставщика. */
const ROBOTS_CHECKS_PER_SUPPLIER = REGISTRY_READS_PER_SUPPLIER * 2;

/** Адреса реестров, которые robots.txt разрешает читать; нет проверки - все. */
async function robotsAllowed(
  deps: OrderCalcDeps,
  context: ToolContext,
  urls: readonly string[],
): Promise<string[]> {
  const robots = deps.registryRobots;
  if (robots === undefined) return [...urls];
  const allowed: string[] = [];
  for (const url of urls.slice(0, ROBOTS_CHECKS_PER_SUPPLIER)) {
    if (allowed.length >= REGISTRY_READS_PER_SUPPLIER) break;
    let ok = false;
    try {
      ok = await robots.allows(url, context.signal);
    } catch (error) {
      if (context.signal?.aborted === true) throw error;
    }
    if (ok) allowed.push(url);
    else deps.log?.('registry_robots_disallowed', {});
  }
  return allowed;
}

/**
 * Страницы реестра по результатам поиска: совпавшее с поставщиком или null. Читаются все
 * выбранные страницы, а не до первого совпадения: страницы одной компании сливаются (первым
 * в выдаче часто стоит rusprofile без контактов, полная страница checko - второй, 28.10).
 * Совпадение по ИНН важнее совпадения по названию.
 */
async function findInRegistries(
  deps: OrderCalcDeps,
  context: ToolContext,
  card: SupplierCard,
  urls: readonly string[],
  run: AutosaveRun | undefined,
): Promise<SupplierEnrichment | null> {
  let best: SupplierEnrichment | null = null;
  // Только страницы, разрешённые robots.txt реестра (patch-143, решение 22): запрещённые
  // в предел чтений не входят, читается следующая разрешённая.
  const allowed = await robotsAllowed(deps, context, urls);
  for (const url of allowed.slice(0, REGISTRY_READS_PER_SUPPLIER)) {
    // Без лимита хода (решение владельца 28.10): обогащается весь показ, расход - в аудите.
    const outcome = await runAuditedWebUrlRead(deps, context, url, { charge: false });
    const html = outcome.status === 'ok' ? outcome.pages[0]?.html : undefined;
    if (html === undefined) continue;
    const data = parseRegistryPage(html);
    if (data === null) continue;
    const match = matchRegistry({ name: supplierSearchName(card.name), inn: card.inn }, data);
    if (match === null) continue;
    run?.evidence.registryPages.push({ url: outcome.pages[0]?.url ?? url, html });
    const page = withoutIndustrySite(deps, enrichmentFromRegistry(match, data));
    if (best === null) {
      best = page;
    } else if (page.match === 'inn' && best.match !== 'inn') {
      best = mergeRegistryEnrichment(page, best) ?? page;
    } else {
      best = mergeRegistryEnrichment(best, page) ?? best;
    }
    // Всё нужное для показа уже есть - следующая страница ничего не добавит, если только
    // запись контактов не ждёт с неё директора или владельцев.
    const found = best;
    const fieldsDone = REGISTRY_FULL_FIELDS.every((field) => found[field] !== undefined);
    if (fieldsDone && !needsMorePeople(card, run)) break;
  }
  return best;
}

/** Сайт поставщика: тексты страниц -> извлечение фактов -> проверка кодом. */
export async function enrichFromSite(
  deps: OrderCalcDeps,
  context: ToolContext,
  card: Pick<SupplierCard, 'name'>,
  siteUrl: string,
  onPages?: (pages: readonly WebPage[]) => void,
): Promise<Partial<SupplierEnrichment>> {
  const enricher = deps.webEnricher;
  if (enricher === undefined) return {};
  const pages = await readCandidatePages(deps, context, siteUrl);
  if (pages.length === 0) return {};
  onPages?.(pages);
  const texts = pages.map(labelledPageText);
  try {
    const raw = await withTimeout(
      (signal) => enricher.extract({ name: card.name, url: siteUrl, texts }, { signal }),
      context.signal,
    );
    const facts = parseWebPageFacts(raw);
    return {
      ...(facts.city === undefined ? {} : { city: facts.city }),
      ...(facts.phone === undefined ? {} : { phone: facts.phone }),
      ...(facts.email === undefined ? {} : { email: facts.email }),
    };
  } catch (error) {
    if (context.signal?.aborted === true) throw error;
    deps.log?.('web_enrich_model_failed', { code: codeOf(error) });
    return {};
  }
}

/** Адрес сайта для чтения: http(s) и только хост; пусто, если не адрес. */
function siteUrlOf(raw: string | undefined): string | null {
  if (raw === undefined) return null;
  try {
    const url = new URL(/^https?:\/\//iu.test(raw) ? raw : `https://${raw}`);
    return url.hostname.includes('.') ? `${url.protocol}//${url.hostname}` : null;
  } catch {
    return null;
  }
}

/** Нужно ли читать сайт: реестр не закрыл город или контакты, которых нет в карточке. */
function needsSiteRead(found: SupplierEnrichment, card: SupplierCard): boolean {
  const missing = missingOf(card);
  return (
    (missing.city && found.city === undefined) ||
    (missing.phone && found.phone === undefined) ||
    (missing.email && found.email === undefined)
  );
}

/** Итог по одному поставщику. */
interface OneResult {
  found: SupplierEnrichment | null;
  registryHit: boolean;
  siteHit: boolean;
  searchSite: boolean;
  /** Название карточки - не компания: поиск не запускался, итог кэшируется. */
  notCompany: boolean;
}

/** Названия товаров из прайса поставщика (до пяти разных): по ним модель видит, чем он торгует. */
async function priceProductsOf(deps: OrderCalcDeps, card: SupplierCard): Promise<string[]> {
  try {
    const names = new Set<string>();
    for (const item of await deps.prices.listBySupplier(card.id)) {
      const name = item.productName.replace(/\s+/gu, ' ').trim().slice(0, PRODUCT_NAME_MAX_CHARS);
      if (name !== '') names.add(name);
      if (names.size >= PRICE_PRODUCTS_MAX) break;
    }
    return [...names];
  } catch {
    // Прайс - подсказка модели, не условие обогащения.
    return [];
  }
}

/** Вызов модели с общим таймаутом; сбой пишется в журнал кодом и даёт `undefined`. */
async function askChooser<T>(
  deps: OrderCalcDeps,
  context: ToolContext,
  call: (chooser: SupplierSiteChooser, signal: AbortSignal) => Promise<T>,
): Promise<T | undefined> {
  const chooser = deps.supplierSiteChooser;
  if (chooser === undefined) return undefined;
  try {
    return await withTimeout((signal) => call(chooser, signal), context.signal);
  } catch (error) {
    if (context.signal?.aborted === true) throw error;
    // Шлюз отказал (например, ФИО в названии ИП) или таймаут: дальше работает прежнее правило.
    deps.log?.('supplier_site_model_failed', { code: codeOf(error) });
    return undefined;
  }
}

/** Итог выбора сайта из выдачи. */
interface SiteChoice {
  url: string | null;
  /** Кто решил: модель выбрала / сказала «нет» / не ответила (правило) / модели нет. */
  by: 'model' | 'model_none' | 'rule';
  /** Модель была, но не ответила (сбой или неразобранный ответ). */
  modelFailed: boolean;
}

/**
 * Сайт компании из обычной выдачи, когда его не дали ни реестр, ни карточка. Без модели:
 * сначала правило по словам названия в выдаче запроса к реестрам, затем отдельный поиск без
 * «реквизиты» (оно смещает выдачу к реестрам, и сайт компании туда часто не попадает, 28.10).
 * С моделью (этап 125): второй поиск идёт всегда, модель видит оба списка (за вычетом
 * реестров, маркетплейсов и порталов) и выбирает адрес ИЗ списка либо «нет» - правило по
 * словам не находит «Peroni Honey» по названию «мед Перони». Сбой или неразобранный ответ -
 * прежнее правило.
 */
async function siteFromSearch(
  deps: OrderCalcDeps,
  context: ToolContext,
  card: SupplierCard,
  query: SupplierQueries,
  hits: readonly WebSearchHit[],
  products: readonly string[],
): Promise<SiteChoice> {
  const name = supplierSearchName(card.name);
  const withModel = deps.supplierSiteChooser !== undefined;
  const excluded = industryDomainsOf(deps);
  if (!withModel) {
    const first = supplierSiteFromHits(name, hits, excluded);
    if (first !== null) return { url: first, by: 'rule', modelFailed: false };
  }
  const search = await runTurnWebSearch(deps, context, query.siteQuery, {
    limit: SEARCH_HITS_LIMIT,
    charge: false,
    optional: true,
    ...(query.piiAllowed ? { piiAllowedInQuery: true } : {}),
  });
  const all = [...hits, ...search.hits];
  if (!withModel) {
    const url = supplierSiteFromHits(name, search.hits, excluded);
    return { url, by: 'rule', modelFailed: false };
  }
  const candidates = supplierSiteCandidates(all, excluded).slice(0, SITE_CHOICE_HITS_MAX);
  if (candidates.length === 0) return { url: null, by: 'model_none', modelFailed: false };
  const urls = candidates.map((hit) => hit.url);
  const answer = await askChooser(deps, context, (chooser, signal) =>
    chooser.chooseSite(
      {
        name: card.name,
        ...(cardSearchCity(card) === undefined ? {} : { city: cardSearchCity(card) }),
        products: [...products],
        hits: candidates.map((hit) => ({
          title: hit.title.slice(0, HIT_TITLE_MAX_CHARS),
          url: hit.url,
          snippet: hit.snippet.slice(0, HIT_SNIPPET_MAX_CHARS),
        })),
      },
      { signal },
    ),
  );
  const chosen = answer === undefined ? undefined : parseSupplierSiteChoice(answer, urls);
  if (chosen === undefined) {
    return { url: supplierSiteFromHits(name, all, excluded), by: 'rule', modelFailed: true };
  }
  return { url: chosen, by: chosen === null ? 'model_none' : 'model', modelFailed: false };
}

/** Телефон и почта со страниц одного сайта из выдачи `site:<домен> контакты`. */
async function contactsFromSearch(
  deps: OrderCalcDeps,
  context: ToolContext,
  siteUrl: string,
): Promise<Partial<SupplierEnrichment>> {
  const search = enrichmentQuery(siteUrl);
  if (search === null) return {};
  try {
    const outcome = await runTurnWebSearch(deps, context, search.query, {
      limit: CONTACTS_HITS_LIMIT,
      siteDomain: search.domain,
      charge: false,
      optional: true,
    });
    // Только страницы этого же сайта: чужой фрагмент даст чужой телефон.
    const texts = outcome.hits
      .filter((hit) => registrableDomain(hit.url) === search.domain)
      .flatMap((hit) => [hit.title, hit.snippet]);
    if (texts.length === 0) return {};
    const facts = parseWebPageFacts(extractWebPageFactsByCode(texts));
    return {
      ...(facts.phone === undefined ? {} : { phone: facts.phone }),
      ...(facts.email === undefined ? {} : { email: facts.email }),
    };
  } catch (error) {
    if (context.signal?.aborted === true) throw error;
    deps.log?.('supplier_contacts_search_failed', { code: codeOf(error) });
    return {};
  }
}

/** Поиск к реестрам юрлиц по поставщику: вся выдача и адреса страниц реестров в ней. */
async function searchRegistries(
  deps: OrderCalcDeps,
  context: ToolContext,
  query: SupplierQueries,
): Promise<{ hits: readonly WebSearchHit[]; registryUrls: string[] }> {
  // Поиски обогащения не тратят лимит хода и сотрудника (решение владельца 28.10); остаются
  // аудит и суточный предел самого Яндекса (YANDEX_SEARCH_DAILY_MAX).
  const search = await runTurnWebSearch(deps, context, query.query, {
    limit: SEARCH_HITS_LIMIT,
    charge: false,
    optional: true,
    ...(query.piiAllowed ? { piiAllowedInQuery: true } : {}),
  });
  const registryUrls = search.hits
    .filter((hit) => registryKindOfUrl(hit.url) !== null)
    .map((hit) => hit.url);
  return { hits: search.hits, registryUrls };
}

/**
 * Поиск только ради записи контактов (ответ владельца 02.12): найденное для показа уже в кэше,
 * но записи оно не отдавалось, а страниц кэш не хранит. Один поиск к реестрам, как у полного
 * обогащения, и чтение сайта из реестра или карточки по тому же правилу. Поиска сайта в выдаче и
 * `site:<домен> контакты` нет: сайт из выдачи запись не принимает (его не подтверждают ни
 * карточка, ни реестр), а фрагменты выдачи - не страницы. Извлечения фактов моделью тоже нет:
 * показ берётся из кэша.
 */
async function recheckForAutosave(
  deps: OrderCalcDeps,
  context: ToolContext,
  card: SupplierCard,
  query: SupplierQueries,
  run: AutosaveRun,
): Promise<void> {
  const { registryUrls } = await searchRegistries(deps, context, query);
  const registry = await findInRegistries(deps, context, card, registryUrls, run);
  const siteUrl = siteUrlOf(registry?.site ?? card.website);
  if (siteUrl === null || !needsSiteRead(registry ?? { match: 'site', site: siteUrl }, card)) {
    return;
  }
  const pages = await readCandidatePages(deps, context, siteUrl);
  run.evidence.sitePages.push(...pages.map(({ url, text }) => ({ url, text })));
}

async function enrichOne(
  deps: OrderCalcDeps,
  context: ToolContext,
  card: SupplierCard,
  query: SupplierQueries,
  stats: EnrichStats,
  run: AutosaveRun | undefined,
): Promise<OneResult> {
  // Без сайта и ИНН в карточке: сначала короткая проверка, что название - компания. «Вяленые
  // фрукты и орехи» - категория из имени файла прайса, поиск по ней приводит на мусор (28.10).
  // По ИНН реестр находит компанию независимо от названия, поэтому проверка там не нужна.
  let products: string[] = [];
  if (deps.supplierSiteChooser !== undefined && card.website === undefined) {
    products = await priceProductsOf(deps, card);
    if (card.inn === undefined) {
      const verdict = await askChooser(deps, context, (chooser, signal) =>
        chooser.checkName(
          {
            name: card.name,
            ...(cardSearchCity(card) === undefined ? {} : { city: cardSearchCity(card) }),
            products,
          },
          { signal },
        ),
      );
      if (verdict !== undefined && parseSupplierNameVerdict(verdict) === false) {
        stats.notCompany += 1;
        return {
          found: null,
          registryHit: false,
          siteHit: false,
          searchSite: false,
          notCompany: true,
        };
      }
    }
  }
  const search = await searchRegistries(deps, context, query);
  const registry = await findInRegistries(deps, context, card, search.registryUrls, run);
  let found: SupplierEnrichment | null = registry;
  // Сайт: найденный на реестре (после совпадения), указанный в карточке, иначе из выдачи.
  let siteUrl = siteUrlOf(registry?.site ?? card.website);
  let searchSite = false;
  // Не при совпадении по ИНН: такое найденное предлагается к записи в карточку, а сайт тёзки
  // туда попасть не должен. Сайт из выдачи - всегда совпадение по названию («проверьте»).
  if (siteUrl === null && registry?.match !== 'inn') {
    const choice = await siteFromSearch(deps, context, card, query, search.hits, products);
    if (choice.modelFailed) stats.modelFailed += 1;
    else if (choice.by === 'model') stats.modelSite += 1;
    else if (choice.by === 'model_none') stats.modelNoSite += 1;
    siteUrl = siteUrlOf(choice.url ?? undefined);
    if (siteUrl !== null) {
      searchSite = true;
      found = { ...(found ?? {}), match: 'name', site: siteUrl };
    }
  }
  let siteHit = false;
  if (siteUrl !== null) {
    const base: SupplierEnrichment = found ?? { match: 'site', site: siteUrl };
    if (needsSiteRead(base, card)) {
      const facts = await enrichFromSite(deps, context, card, siteUrl, (pages) =>
        run?.evidence.sitePages.push(...pages.map(({ url, text }) => ({ url, text }))),
      );
      siteHit = Object.keys(facts).length > 0;
      if (siteHit) {
        found = {
          ...base,
          ...(base.city === undefined && facts.city !== undefined ? { city: facts.city } : {}),
          ...(base.phone === undefined && facts.phone !== undefined ? { phone: facts.phone } : {}),
          ...(base.email === undefined && facts.email !== undefined ? { email: facts.email } : {}),
        };
      }
    }
    // Сайт известен, а телефона или почты (которых нет и в карточке) всё ещё нет: один поиск
    // `site:<домен> контакты`, как у веб-кандидатов; берутся фрагменты страниц этого сайта.
    const current: SupplierEnrichment = found ?? base;
    const missing = missingOf(card);
    const lackPhone = missing.phone && current.phone === undefined;
    const lackEmail = missing.email && current.email === undefined;
    if (lackPhone || lackEmail) {
      stats.contactsSearch += 1;
      const extra = await contactsFromSearch(deps, context, siteUrl);
      const phone = lackPhone ? extra.phone : undefined;
      const email = lackEmail ? extra.email : undefined;
      if (phone !== undefined || email !== undefined) {
        stats.contactsFound += 1;
        found = {
          ...current,
          ...(phone === undefined ? {} : { phone }),
          ...(email === undefined ? {} : { email }),
        };
      }
    }
  }
  return { found, registryHit: registry !== null, siteHit, searchSite, notCompany: false };
}

/**
 * Начать запись контактов; `null` - её нет или она в этом ходе запрещена. Сбой проверки права
 * равен отказу: обогащение идёт как обычно, в карточки ничего не пишется.
 */
async function startAutosave(
  deps: OrderCalcDeps,
  context: ToolContext,
): Promise<ContactAutosaveSession | null> {
  if (deps.contactAutosave === undefined) return null;
  try {
    return await deps.contactAutosave.start(context);
  } catch (error) {
    if (context.signal?.aborted === true) throw error;
    deps.log?.('contact_autosave_failed', { code: codeOf(error) });
    return null;
  }
}

/**
 * Записать контакты одного поставщика. Сбой записи не портит уже найденное обогащением.
 * `true` - страницы отданы записи или отдавать было нечего: искать ради неё снова не нужно.
 */
async function autosaveContacts(
  deps: OrderCalcDeps,
  context: ToolContext,
  run: AutosaveRun | undefined,
): Promise<boolean> {
  if (run === undefined) return false;
  const { evidence } = run;
  // Без страниц запись всё равно вызывается: основной источник директора - ЕГРЮЛ по ИНН
  // карточки (patch-143), ему страницы не нужны. Нечего писать - запись ничего не меняет.
  try {
    await run.session.save(evidence);
    return true;
  } catch (error) {
    if (context.signal?.aborted === true) throw error;
    deps.log?.('contact_autosave_failed', { code: codeOf(error) });
    return false;
  }
}

/**
 * Ход обогащения: вызывающий код видит найденное, даже если не дождался конца (вышло время
 * хода). `pending` - карточки, которые ещё не проверены; нет - до чтения карточек не дошли.
 */
export interface EnrichProgress {
  found: Map<string, SupplierEnrichment>;
  pending?: Set<string> | undefined;
}

/** Строки с найденным, в прежнем порядке. */
export function applyEnrichments(
  entries: readonly ShortlistEntry[],
  found: ReadonlyMap<string, SupplierEnrichment>,
): ShortlistEntry[] {
  return entries.map((entry) => {
    const enrichment = found.get(entry.supplierId);
    return enrichment === undefined ? entry : { ...entry, webEnrichment: enrichment };
  });
}

/**
 * Обогатить показанных поставщиков базы. Возвращает строки в прежнем порядке; сбой любого шага
 * строку не убирает. Найденное берётся из кэша на 30 дней, «не нашли» не кэшируется. В ходе с
 * записью контактов найденное, которое ей ещё не отдавалось, ищется один раз заново (один поиск к
 * реестрам), показ при этом остаётся из кэша.
 */
export async function enrichShownSuppliers(
  deps: OrderCalcDeps,
  context: ToolContext,
  entries: readonly ShortlistEntry[],
  progress: EnrichProgress = { found: new Map() },
): Promise<ShortlistEntry[]> {
  const settings = deps.supplierEnrich;
  // Без чтения страницы по адресу реестры не прочитать: обогащение выключено целиком.
  if (settings === undefined || deps.webPageReader?.readUrl === undefined) return [...entries];
  const baseIds = entries
    .filter(
      (entry) =>
        entry.sources.includes('knowledge') &&
        !entry.supplierId.startsWith(EXTERNAL_SUPPLIER_PREFIX),
    )
    .map((entry) => entry.supplierId);
  if (baseIds.length === 0) return [...entries];
  const cards = new Map<string, SupplierCard>();
  for (const card of await deps.suppliers.getCards(baseIds)) cards.set(card.id, card);

  const stats: EnrichStats = {
    candidates: 0,
    tried: 0,
    cached: 0,
    registryHit: 0,
    siteHit: 0,
    searchSite: 0,
    innMatched: 0,
    notCompany: 0,
    modelSite: 0,
    modelNoSite: 0,
    modelFailed: 0,
    contactsSearch: 0,
    contactsFound: 0,
    people: 0,
    recheck: 0,
  };
  const { found } = progress;
  const shown = baseIds
    .map((id) => cards.get(id))
    .filter((card): card is SupplierCard => card !== undefined)
    // Карточку с неуточнённым названием не дозаполняют: в списке её нет.
    .filter((card) => !needsNameClarification(card));
  const incomplete = shown.filter((card) => anyMissing(missingOf(card)));
  // Ответ владельца 02.12 (вопрос 2): у поставщика шорт-листа без директора или владельцев их
  // ищем, даже если остальное в карточке есть. Только при включённой и разрешённой в этом ходе
  // записи контактов (ниже): ФИО разбирает она, без неё поиск ничего бы не дал. Ищутся только
  // показанные карточки, прохода по всей базе нет. Расход - как у прочего обогащения (решение
  // 28.10): один поиск и до двух страниц реестров на поставщика, под суточным пределом Яндекса
  // и в аудите.
  const peopleOnly = shown.filter(
    (card) => !anyMissing(missingOf(card)) && lacksRegistryPeople(card),
  );
  stats.candidates = incomplete.length;
  // Непроверенными под списком помечаются только неполные: у остальных в шорт-листе
  // показывать нечего, и пометка была бы неправдой.
  const pending = new Set(incomplete.map((card) => card.id));
  progress.pending = pending;
  const wanted = incomplete.length + peopleOnly.length;
  const autosave = wanted === 0 ? null : await startAutosave(deps, context);
  // Запись в этом ходе запрещена - людей искать незачем. Заполненные идут последними: запас
  // времени хода общий, а почта, телефон, город и сайт видны сотруднику в самом списке.
  const targets = autosave === null ? incomplete : [...incomplete, ...peopleOnly];
  stats.people = targets.length - incomplete.length;
  let stopped = false;

  const checkCard = async (card: SupplierCard): Promise<void> => {
    const cached = await loadCached(deps, card);
    if (cached !== null) {
      // Показ из кэша не зависит от повторного поиска ниже: его сбой найденное не убирает.
      const rest = cached.result === null ? null : onlyMissing(cached.result, card);
      if (rest !== null) found.set(card.id, rest);
      // Найденное в кэше записи контактов не отдавалось (поиск шёл без неё): без повторного
      // поиска контакты, директор и владельцы ждали бы конца срока кэша (до 30 дней; ответ
      // владельца 02.12). Ход без записи кэш держит, как раньше: пока флаг выключен, лишних
      // поисков нет. «Не компания» (пустой результат) записи дать нечего.
      if (autosave === null || cached.contactsChecked || cached.result === null) {
        stats.cached += 1;
        return;
      }
    }
    if (stopped) return;
    const query = searchQueryOf(deps, card);
    if (query === null) return;
    const run: AutosaveRun | undefined =
      autosave === null
        ? undefined
        : {
            session: autosave,
            evidence: { supplierId: card.id, registryPages: [], sitePages: [] },
          };
    try {
      if (cached !== null && run !== undefined) {
        stats.recheck += 1;
        await recheckForAutosave(deps, context, card, query, run);
        // Срок кэша прежний: найденное для показа не обновлялось.
        if (await autosaveContacts(deps, context, run)) {
          await saveCached(deps, card, cached.result, true, cached.fetchedAt);
        }
        return;
      }
      stats.tried += 1;
      const one = await enrichOne(deps, context, card, query, stats, run);
      if (one.registryHit) stats.registryHit += 1;
      if (one.siteHit) stats.siteHit += 1;
      if (one.searchSite) stats.searchSite += 1;
      if (one.found?.match === 'inn') stats.innMatched += 1;
      // Кэшируются только находки. Промах не кэшируется: 28.10 отбитые лимитом чтения реестров
      // легли в кэш как «не нашли» на 30 дней, и карточки больше не искались. Цена повтора -
      // до двух поисков на поставщика за сборку.
      // Исключение - вердикт «не компания»: он не сбой, а ответ модели, повтор дал бы тот же
      // вызов на каждой сборке; null в кэше читается как «найденного нет».
      // Кэш пишется после записи контактов: его признак говорит, что страницы ей уже отданы.
      const checked = await autosaveContacts(deps, context, run);
      if (one.found !== null || one.notCompany) {
        await saveCached(deps, card, one.found, checked);
      }
      const rest = one.found === null ? null : onlyMissing(one.found, card);
      if (rest !== null) found.set(card.id, rest);
    } catch (error) {
      if (context.signal?.aborted === true) throw error;
      // Лимит поиска и «не настроено» - дальше не ходим; результат не кэшируется.
      if (
        isWebSearchLimited(error) ||
        (isDomainError(error) && error.code === 'not_configured')
      ) {
        stopped = true;
      }
      deps.log?.('supplier_enrich_failed', { code: codeOf(error) });
    }
  };
  await mapPool(targets, settings.concurrency, async (card) => {
    await checkCard(card);
    // Прерванная по времени карточка остаётся непроверенной: это не «ничего не нашли».
    if (context.signal?.aborted !== true) pending.delete(card.id);
  });

  if (stats.tried > 0 || stats.cached > 0 || stats.recheck > 0) {
    // Только числа: без названий поставщиков, адресов и найденных контактов.
    deps.log?.('supplier_enrich', { ...stats });
  }
  return applyEnrichments(entries, found);
}
