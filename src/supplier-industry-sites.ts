import {
  WEB_FETCH_RATE_LIMITED,
  externalQueryProblem,
  hostOfUrl,
  isForeignHost,
  isWebSearchLimited,
  normalizeSiteHost,
  registrableDomain,
  runAuditedWebUrlRead,
  siteScopedQueryProblem,
} from '@business-ai/core';
import { runTurnWebSearch } from './web-search-turn';
import type { ToolContext, WebPage, WebSearchHit } from '@business-ai/core';
import type { IndustrySitesSettings, OrderCalcDeps } from './agents/order-calc/deps';
import { codeOf } from './agents/order-calc/web-enrichment';
import { isMarketplaceSite } from './kit/domain/marketplace-sites';
import { isPortalHost } from './kit/domain/supplier-registry';
import { SENTENCE_BREAK } from './page-sentences';

/**
 * Отраслевые сайты как второй источник сведений о поставщике (доработки 01.12.2026, п.4):
 * система выбирает их сама из выдачи по названию поставщика, плюс список Прагматики.
 *
 * - Расход ограничивает код: платных поисков и страниц не больше заданного на поставщика и на
 *   вызов инструмента, счётчик списывается ДО обращения. Поиски и чтения идут через общие
 *   обёртки: лимит сотрудника, аудит, а у читателя - защита от внутренних адресов, предел
 *   размера и времени. Адреса из списка и из выдачи для них такие же недоверенные.
 * - Маркетплейсы, справочники, порталы, зарубежные сайты и сайт самого поставщика не читаются.
 * - Чтобы не смешать компании с похожими названиями, на странице должен быть ИНН или домен
 *   именно этого поставщика, а берутся только предложения с точным названием рядом с ними.
 *   Страница без такой привязки не используется, даже если название совпало.
 */

/** Пределы расхода по умолчанию (настройки `WEB_INDUSTRY_*`). */
export const INDUSTRY_SEARCHES_PER_SUPPLIER = 2;
export const INDUSTRY_SEARCHES_PER_CALL = 10;
export const INDUSTRY_PAGES_PER_SUPPLIER = 2;
/** Потолки настроек: опечатка в значении не должна снять ограничение расхода. */
export const INDUSTRY_SEARCHES_PER_SUPPLIER_LIMIT = 5;
export const INDUSTRY_SEARCHES_PER_CALL_LIMIT = 20;
export const INDUSTRY_PAGES_PER_SUPPLIER_LIMIT = 3;

/** Сколько результатов просим у одного поиска. */
const INDUSTRY_HITS_LIMIT = 10;
/** Сколько знаков вокруг ИНН или домена поставщика считаются сведениями о нём. */
const ANCHOR_WINDOW_CHARS = 1_000;
/** Сколько знаков о поставщике берётся с одной страницы. */
const FRAGMENTS_MAX_CHARS = 3_000;
/** Названия короче совпадают слишком с чем угодно, по ним отраслевые сайты не ищутся. */
const NAME_MIN_LETTERS = 4;

/** Слова перед названием, которые не делают его названием другой компании. */
const NAME_PREFIX_WORDS: ReadonlySet<string> = new Set([
  'ооо', 'ао', 'оао', 'зао', 'пао', 'компания', 'компании', 'фирма', 'фирмы',
  'производитель', 'поставщик',
]);
/** Слова после названия, с которыми это уже другая компания («Ёлка-Опт Плюс»). */
const NAME_SUFFIX_WORD =
  /^[»"”\s]*(?:плюс|групп|group|трейд|трейдинг|сервис|центр|юг|север)(?![\p{L}])/iu;

/** Поставщик, о котором ищутся сведения. */
export interface IndustryTarget {
  name: string;
  /** Название подтверждено страницей; по названию из домена отраслевые сайты не ищутся. */
  nameConfirmed: boolean;
  inn?: string | undefined;
  /** Регистрируемый домен сайта поставщика; пусто - сайта нет, привязка только по ИНН. */
  domain: string;
  /** Запрос сотрудника: уточняет выдачу. */
  query: string;
}

/** Остаток платных поисков на вызов инструмента; общий для всех поставщиков вызова. */
export interface IndustryBudget {
  searchesLeft: number;
}

/** Разобранный список отраслевых сайтов из настройки. */
export interface IndustryDomains {
  domains: string[];
  /** Сколько записей отброшено (не адрес сайта, маркетплейс, справочник, портал). */
  rejected: number;
}

/**
 * Список сайтов из настройки: только домены обычных сайтов. Маркетплейсы, справочники и
 * порталы не берутся даже из списка, адреса с портом, логином и IP отсекает `normalizeSiteHost`.
 */
export function parseIndustryDomains(raw: readonly string[]): IndustryDomains {
  const domains: string[] = [];
  let rejected = 0;
  for (const value of raw) {
    const host = normalizeSiteHost(value);
    const domain = host === null ? '' : registrableDomain(host);
    if (host === null || domain === '' || isMarketplaceSite(host) || isPortalHost(host)) {
      rejected += 1;
    } else if (!domains.includes(domain)) {
      domains.push(domain);
    }
  }
  return { domains, rejected };
}

/** Слово названия как шаблон («е» и «ё» не различаются); в слове только буквы и цифры. */
function wordPattern(word: string): string {
  return word.replace(/[еёЕЁ]/gu, '[её]');
}

/**
 * Название без формы и кавычек, целиком. Общая `supplierSearchName` здесь не подходит: она
 * убирает хвосты имён файлов («опт», «каталог»), и «Ёлка-Опт» совпала бы с любой «Ёлкой».
 */
function coreName(name: string): string {
  return name
    .replace(/(?<![\p{L}])(?:ООО|ОАО|ЗАО|ПАО|АО)(?![\p{L}])/gu, ' ')
    .replace(/[«»"“”„]/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
}

/** Название поставщика для сравнения: слова подряд через любой короткий разделитель. */
export function namePattern(name: string): RegExp | null {
  const words = coreName(name).match(/[\p{L}\p{N}]+/gu);
  if (words === null || words.join('').length < NAME_MIN_LETTERS) return null;
  const body = words.map(wordPattern).join('[^\\p{L}\\p{N}]{1,3}');
  return new RegExp(`(?<![\\p{L}\\p{N}-])${body}(?![\\p{L}\\p{N}-])`, 'giu');
}

/** В предложении названа именно эта компания, а не компания с более длинным названием. */
function namesSupplier(sentence: string, pattern: RegExp): boolean {
  for (const match of sentence.matchAll(pattern)) {
    const before = sentence.slice(0, match.index);
    const after = sentence.slice(match.index + match[0].length);
    const longerAfter = /^ [\p{Lu}\p{N}]/u.test(after) || NAME_SUFFIX_WORD.test(after);
    // Кавычка сразу перед названием закрывает вопрос: название начинается здесь.
    const word = /[«"“]\s*$/u.test(before) ? undefined : /([\p{L}\p{N}-]+)\s*$/u.exec(before)?.[1];
    const longerBefore =
      word !== undefined &&
      /^[\p{Lu}\p{N}]/u.test(word) &&
      !NAME_PREFIX_WORDS.has(word.toLowerCase());
    if (!longerAfter && !longerBefore) return true;
  }
  return false;
}

/** На странице названа именно эта компания: так подтверждается название кандидата. */
export function mentionsCompany(text: string, name: string): boolean {
  const pattern = namePattern(name);
  if (pattern === null) return false;
  return text.split(SENTENCE_BREAK).some((sentence) => namesSupplier(sentence, pattern));
}

/** Места текста, где назван ИНН или домен сайта поставщика. */
function anchorPositions(text: string, target: IndustryTarget): number[] {
  // В домене из `registrableDomain` только буквы, цифры, точки и дефисы.
  const domain = target.domain.replaceAll('.', '\\.');
  const patterns = [
    // Домен целиком: `my-elka.test` и `elka.test.example` доменом `elka.test` не считаются.
    // Пустой домен совпал бы с любым местом страницы, поэтому он привязкой не служит.
    ...(domain === ''
      ? []
      : [
          new RegExp(
            `(?<![\\p{L}\\p{N}.-])(?:www\\.)?${domain}` +
              '(?![\\p{L}\\p{N}-]|\\.[\\p{L}\\p{N}])',
            'giu',
          ),
        ]),
    ...(target.inn === undefined ? [] : [new RegExp(`(?<!\\d)${target.inn}(?!\\d)`, 'gu')]),
  ];
  return patterns.flatMap((pattern) => [...text.matchAll(pattern)].map((match) => match.index));
}

/** Места текста с ИНН другой компании: за ними начинаются сведения не о нашем поставщике. */
function foreignInnPositions(text: string, inn: string | undefined): number[] {
  return [...text.matchAll(/ИНН[\s:№]*(\d{10}(?:\d{2})?)(?!\d)/giu)]
    .filter((match) => match[1] !== inn)
    .map((match) => match.index);
}

/**
 * Сведения именно об этом поставщике: предложения с его точным названием рядом с его ИНН или
 * доменом и не дальше ИНН другой компании. Пусто - страница к поставщику не привязана.
 */
export function fragmentsAbout(text: string, target: IndustryTarget): string {
  const pattern = namePattern(target.name);
  if (pattern === null) return '';
  const anchors = anchorPositions(text, target);
  if (anchors.length === 0) return '';
  const foreign = foreignInnPositions(text, target.inn);
  const windows = anchors.map((anchor) => ({
    start: Math.max(anchor - ANCHOR_WINDOW_CHARS, ...foreign.filter((at) => at < anchor)),
    end: Math.min(anchor + ANCHOR_WINDOW_CHARS, ...foreign.filter((at) => at > anchor)),
  }));
  const kept: string[] = [];
  let from = 0;
  for (const sentence of text.split(SENTENCE_BREAK)) {
    const start = text.indexOf(sentence, from);
    const end = start + sentence.length;
    from = end;
    // Предложение целиком внутри окна: обрезанное начало могло бы нести «не» или чужое имя.
    const inside = windows.some((window) => start >= window.start && end <= window.end);
    if (inside && namesSupplier(sentence, pattern) && !kept.includes(sentence.trim())) {
      kept.push(sentence.trim());
    }
  }
  return kept.join('\n').slice(0, FRAGMENTS_MAX_CHARS);
}

/** Один поиск: текст и домен, если поиск идёт по сайту из списка. */
interface IndustryQuery {
  text: string;
  domain?: string | undefined;
}

/** Запросы по поставщику в порядке важности: общий, затем сайты из списка. */
function queriesFor(target: IndustryTarget, settings: IndustrySitesSettings): IndustryQuery[] {
  const name = coreName(target.name);
  if (!target.nameConfirmed || namePattern(target.name) === null) return [];
  const general = `${name} ${target.query}`;
  const listed = settings.domains
    .filter((domain) => domain !== target.domain)
    .map((domain) => ({ text: `site:${domain} ${name}`, domain }));
  return [
    ...(externalQueryProblem(general) === null ? [{ text: general }] : []),
    ...listed.filter((item) => siteScopedQueryProblem(item.text, item.domain) === null),
  ].slice(0, settings.searchesPerSupplier);
}

/** Страницу можно читать как отраслевую: обычный сайт, но не сайт самого поставщика. */
function isUsableHit(hit: WebSearchHit, target: IndustryTarget, query: IndustryQuery): boolean {
  const host = hostOfUrl(hit.url);
  if (host === '' || !/^https?:\/\//iu.test(hit.url)) return false;
  if (isMarketplaceSite(host) || isPortalHost(host)) return false;
  const domain = registrableDomain(host);
  if (domain === '' || domain === target.domain) return false;
  // Сайт из списка Прагматики выбран намеренно, зона для него не важна.
  return query.domain === undefined ? !isForeignHost(host) : domain === query.domain;
}

/** Адреса для чтения: сначала сайты из списка, по одной странице с сайта. */
function urlsToRead(hits: readonly WebSearchHit[], settings: IndustrySitesSettings): string[] {
  const listed = (hit: WebSearchHit): boolean =>
    settings.domains.includes(registrableDomain(hit.url));
  const ordered = [...hits.filter(listed), ...hits.filter((hit) => !listed(hit))];
  const byDomain = new Map<string, string>();
  for (const hit of ordered) {
    const domain = registrableDomain(hit.url);
    if (!byDomain.has(domain)) byDomain.set(domain, hit.url);
  }
  return [...byDomain.values()].slice(0, settings.pagesPerSupplier);
}

/** Чем настроены поиски и кому сообщить, что часть из них не состоялась. */
export interface IndustryReadOptions {
  /** Пределы и список сайтов; по умолчанию - настройки сводки (`deps.industrySites`). */
  settings?: IndustrySitesSettings | undefined;
  /** Поиск или чтение не состоялись из-за лимита: сведения проверены не до конца. */
  onLimited?: (() => void) | undefined;
}

/** Платные поиски по поставщику в пределах остатка вызова. */
async function searchHits(
  deps: OrderCalcDeps,
  context: ToolContext,
  target: IndustryTarget,
  queries: readonly IndustryQuery[],
  budget: IndustryBudget,
  onLimited: () => void,
): Promise<WebSearchHit[]> {
  const found: WebSearchHit[] = [];
  for (const query of queries) {
    if (budget.searchesLeft <= 0) {
      onLimited();
      break;
    }
    // Списывается до await: параллельные поставщики не превысят предел вызова.
    budget.searchesLeft -= 1;
    try {
      const { hits } = await runTurnWebSearch(deps, context, query.text, {
        limit: INDUSTRY_HITS_LIMIT,
        ...(query.domain === undefined ? {} : { siteDomain: query.domain }),
      });
      found.push(...hits.filter((hit) => isUsableHit(hit, target, query)));
    } catch (error) {
      if (context.signal?.aborted === true) throw error;
      // Лимит сотрудника исчерпан: остальным поставщикам вызова поиски тоже не достанутся.
      if (isWebSearchLimited(error)) {
        budget.searchesLeft = 0;
        onLimited();
      }
      deps.log?.('industry_sites_search_failed', { code: codeOf(error) });
    }
  }
  return found;
}

/**
 * Страницы отраслевых сайтов с текстом только об этом поставщике. Пусто, если источник
 * выключен, название не подтверждено, предел исчерпан или ни одна страница не привязана к
 * поставщику. Сбой поиска или чтения пополнению базы не мешает.
 */
export async function readIndustryPages(
  deps: OrderCalcDeps,
  context: ToolContext,
  target: IndustryTarget,
  budget: IndustryBudget,
  options: IndustryReadOptions = {},
): Promise<Array<Pick<WebPage, 'url' | 'text'>>> {
  const settings = options.settings ?? deps.industrySites;
  const onLimited = options.onLimited ?? (() => undefined);
  if (settings === undefined || deps.webPageReader?.readUrl === undefined) return [];
  const queries = queriesFor(target, settings);
  const hits = await searchHits(deps, context, target, queries, budget, onLimited);
  const urls = urlsToRead(hits, settings);
  const result: Array<Pick<WebPage, 'url' | 'text'>> = [];
  for (const url of urls) {
    try {
      const outcome = await runAuditedWebUrlRead(deps, context, url);
      if (outcome.failureCode === WEB_FETCH_RATE_LIMITED) {
        onLimited();
        break;
      }
      const page = outcome.status === 'ok' ? outcome.pages[0] : undefined;
      // Переадресация на другой сайт: выбирали не его, текст не берём.
      if (page === undefined || registrableDomain(page.url) !== registrableDomain(url)) continue;
      const text = fragmentsAbout(page.text, target);
      if (text !== '') result.push({ url: page.url, text });
    } catch (error) {
      if (context.signal?.aborted === true) throw error;
      deps.log?.('industry_sites_read_failed', { code: codeOf(error) });
    }
  }
  if (queries.length > 0) {
    // Только числа: без названий, адресов и текстов.
    deps.log?.('industry_sites', { found: hits.length, read: urls.length, bound: result.length });
  }
  return result;
}
