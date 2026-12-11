import { registrableDomain, runAuditedWebUrlRead, WEB_FETCH_RATE_LIMITED } from '@business-ai/core';
import type { ToolContext, WebPage, WebPageReadHost } from '@business-ai/core';
import { leadFindingsOf, pickLeadFindings, type LeadFinding } from './lead-time-extract';
import { SENTENCE_BREAK } from './page-sentences';
import { htmlAnchors, htmlToLines } from './site-page-text';
import { homeVerdict } from './kit/domain/site-stub-page';

/**
 * Чтение срока с сайта поставщика (177). Схема сводки и чтение платформы берут главную и
 * страницы каталога: страницы «Доставка», «Оплата и доставка», «Производство», «Вопрос-ответ»
 * туда почти не попадают, а платформа отдаёт текст одной строкой без заголовка и описания
 * страницы. Здесь код сам читает главную полной версии сайта (не мобильной), берёт ссылки
 * меню и подвала по подписи и адресу (не угадывая `/delivery`) и карточку товара из выдачи,
 * и ищет срок по строкам разметки (`lead-time-extract.ts`).
 *
 * - robots.txt соблюдается: запрещённое для всех роботов (или для нашего) не читается.
 * - 403, 429, таймаут, цикл редиректов, уход на чужой домен и заглушка с кодом 200 - «не
 *   удалось прочитать», а не «срока нет». Домен истёк или продаётся - отдельный исход.
 * - Чтения бесплатные (прямой читатель), лимит хода не тратят: служебные, как проверка сайта
 *   (`site-check.ts`) и схема сводки; аудит остаётся. Предел времени - у вызывающего (сигнал).
 */

/** Сколько страниц разделов (кроме главной и карточки) читается у одного сайта. */
export const LEAD_INFO_PAGES_MAX = 4;
/** Сколько карточек товара (адрес из выдачи, ссылка артикула) читается. */
export const LEAD_CARD_PAGES_MAX = 1;
/** Ссылка с меньшей оценкой - не раздел об условиях заказа. */
export const LEAD_LINK_SCORE_MIN = 5;
/** Наш читатель в robots.txt (подстрока имени, которое шлёт платформа). */
export const LEAD_ROBOTS_AGENT = 'agentplatformpagereader';

/**
 * Подписи и адреса разделов, где пишут срок, с весом. Подпись - основы слов меню и подвала;
 * адрес - транслит и английские имена тех же разделов. Вес: «доставка» и «сроки» - почти
 * всегда срок; «оплата», «опт», «условия», «как заказать», «вопрос-ответ» - часто вместе с
 * доставкой; «покупателям», «информация» - иногда.
 */
export const LEAD_LINK_WORDS: ReadonlyArray<readonly [RegExp, number]> = [
  [/(?<!\p{L})(?:доставк|сроки|срок\s+изготовл|срок\s+поставк)/iu, 10],
  [/(?<!\p{L})(?:производств|изготовлени)/iu, 8],
  [/(?<!\p{L})(?:услови|как\s+заказать|порядок\s+работ|как\s+мы\s+работаем|этапы\s+работ)/iu, 7],
  [/(?<!\p{L})(?:оплат|опт(?!\p{L}{3})|оптов|вопрос|faq|частые\s+вопрос)/iu, 6],
  [/(?<!\p{L})(?:покупател|клиент|информаци|сотрудничеств|дилер)/iu, 3],
];
export const LEAD_LINK_PATHS: ReadonlyArray<readonly [RegExp, number]> = [
  [/dostav|delivery|shipping|sroki/iu, 10],
  [/proizvod|production|manufactur|izgotov/iu, 8],
  [/uslovi|terms|conditions|kak-?zakaz|how-?to-?order|poryadok|order-?info/iu, 7],
  [/oplat|payment|(?<![a-z])opt(?:om|ovy\w*)?(?![a-z])|wholesale|faq|vopros|question/iu, 6],
  [/pokupat|buyers?|client|klient|(?<![a-z])info(?![a-z])|partner|dealer|diler/iu, 3],
];
/** Не разделы условий: новости, блог, отзывы, вакансии, политика, корзина, вход, поиск. */
export const LEAD_LINK_SKIP = new RegExp(
  [
    'news', 'novost', 'blog', 'stat[iy]', 'article', 'otzyv', 'review', 'vakans', 'vacanc',
    'career', 'privacy', 'politik', 'personal', 'oferta', 'offer', 'cart', 'basket', 'korzin',
    'login',
    'auth', 'regist', 'search', 'poisk', 'compare', 'sravn',
    '\\.(?:pdf|docx?|xlsx?|jpe?g|png|zip|rar)$',
  ].join('|'),
  'iu',
);
/** Подписи тех же разделов: новости, отзывы, политика - не читаются. */
const LEAD_LINK_SKIP_TEXT = new RegExp(
  '(?<!\\p{L})(?:новост|блог|стать|отзыв|ваканс|политик|персональн|оферт|корзин|войти|вход|' +
    'регистрац)',
  'iu',
);
/** Поддомен мобильной версии: полная версия сайта беднее не бывает, мобильная - бывает. */
const MOBILE_PREFIX = /^(?:m|mobile|pda|wap|touch)\./iu;
/** Коды сбоя чтения: сайт есть, но текста не отдал (защита, таймаут, перенаправление). */
const UNREAD_CODES: ReadonlySet<string> = new Set([
  'http_error',
  'timeout',
  'too_many_redirects',
  'redirect_off_site',
  'unsupported_content_type',
  'no_content',
]);

/** Исход чтения срока. */
export type LeadSiteStatus =
  /** Сайт прочитан (срок найден или нет). */
  | 'read'
  /** Сайт не отдал текст: защита, 403/429, таймаут, заглушка. */
  | 'unread'
  /** Домен не продлён или продаётся. */
  | 'parked'
  /** Не открылся вовсе (домена нет, соединения нет) - это скажет проверка сайта. */
  | 'broken'
  /** robots.txt запрещает чтение главной. */
  | 'robots'
  /** Лимит чтений хода или конец времени: не проверено. */
  | 'limited';

/** Срок с адресом страницы. */
export interface LeadOnPage {
  finding: LeadFinding;
  url: string;
}

export interface LeadSiteResult {
  status: LeadSiteStatus;
  /** Отобранные сроки (не больше `limit`). */
  found: LeadOnPage[];
  /** Сколько страниц прочитано (для журнала). */
  pages: number;
}

/** Что читать. */
export interface LeadSiteInput {
  /** Хост сайта поставщика. */
  host: string;
  /** Адреса карточек товара на этом сайте (выдача, ссылка артикула). */
  cardUrls: readonly string[];
  /** Сколько сроков вернуть. */
  limit: number;
}

/** Хост полной версии: без мобильного поддомена. */
export function fullSiteHost(host: string): string {
  const lower = host.toLowerCase();
  return MOBILE_PREFIX.test(lower) && lower.split('.').length > 2
    ? lower.replace(MOBILE_PREFIX, '')
    : lower;
}

/** Оценка ссылки как раздела с условиями заказа: по подписи и адресу. */
export function leadLinkScore(text: string, url: URL): number {
  const path = decodeURIComponentSafe(`${url.pathname}${url.search}`);
  if (LEAD_LINK_SKIP.test(path) || LEAD_LINK_SKIP_TEXT.test(text)) return 0;
  const best = (pairs: ReadonlyArray<readonly [RegExp, number]>, value: string): number =>
    pairs.reduce(
      (max, [pattern, weight]) => (pattern.test(value) ? Math.max(max, weight) : max),
      0,
    );
  // Подпись и адрес говорят об одном: берётся большая оценка, а не сумма.
  return Math.max(best(LEAD_LINK_WORDS, text), best(LEAD_LINK_PATHS, path));
}

function decodeURIComponentSafe(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

/**
 * Ссылки главной на разделы об условиях заказа (меню, подвал, текст): тот же сайт, по оценке
 * подписи и адреса, без повторов; мобильные адреса приводятся к полной версии.
 */
export function leadLinks(html: string, base: string, max = LEAD_INFO_PAGES_MAX): string[] {
  const domain = registrableDomain(base);
  const scored = new Map<string, number>();
  for (const anchor of htmlAnchors(html)) {
    let url: URL;
    try {
      url = new URL(anchor.href, base);
    } catch {
      continue;
    }
    if (url.protocol !== 'https:' && url.protocol !== 'http:') continue;
    if (domain === '' || registrableDomain(url.hostname) !== domain) continue;
    url.hash = '';
    url.hostname = fullSiteHost(url.hostname);
    if (url.pathname === '/' && url.search === '') continue;
    const score = leadLinkScore(anchor.text, url);
    if (score < LEAD_LINK_SCORE_MIN) continue;
    scored.set(url.href, Math.max(scored.get(url.href) ?? 0, score));
  }
  return [...scored.entries()]
    .map(([url, score], order) => ({ url, score, order }))
    .sort((a, b) => b.score - a.score || a.order - b.order)
    .slice(0, max)
    .map(({ url }) => url);
}

/** Правило robots.txt. */
interface RobotsRule {
  allow: boolean;
  pattern: string;
}

/**
 * Правила robots.txt для нашего читателя: группа с его именем, иначе группа «*». Пусто -
 * ограничений нет.
 */
export function robotsRules(text: string, agent = LEAD_ROBOTS_AGENT): RobotsRule[] {
  const groups: Array<{ agents: string[]; rules: RobotsRule[] }> = [];
  let current: { agents: string[]; rules: RobotsRule[] } | undefined;
  for (const raw of text.split(/\r?\n/u)) {
    const line = raw.replace(/#.*$/u, '').trim();
    const match = /^([A-Za-z-]+)\s*:\s*(.*)$/u.exec(line);
    if (match === null) continue;
    const key = (match[1] ?? '').toLowerCase();
    const value = (match[2] ?? '').trim();
    if (key === 'user-agent') {
      if (current === undefined || current.rules.length > 0) {
        current = { agents: [], rules: [] };
        groups.push(current);
      }
      current.agents.push(value.toLowerCase());
    } else if ((key === 'disallow' || key === 'allow') && current !== undefined) {
      // Пустой Disallow - разрешено всё: правила нет.
      if (value !== '') current.rules.push({ allow: key === 'allow', pattern: value });
    }
  }
  const own = groups.filter((group) =>
    group.agents.some((name) => name !== '*' && agent.includes(name)),
  );
  const chosen = own.length > 0 ? own : groups.filter((group) => group.agents.includes('*'));
  return chosen.flatMap((group) => group.rules);
}

/** Шаблон robots.txt («*» - любые знаки, «$» - конец) как выражение. */
function robotsPattern(pattern: string): RegExp {
  const anchored = pattern.endsWith('$');
  const body = (anchored ? pattern.slice(0, -1) : pattern)
    .split('*')
    .map((part) => part.replace(/[.+?^${}()|[\]\\]/gu, '\\$&'))
    .join('.*');
  return new RegExp(`^${body}${anchored ? '$' : ''}`, 'u');
}

/** Можно ли читать путь: самое длинное совпавшее правило решает, при равенстве - Allow. */
export function robotsAllows(rules: readonly RobotsRule[], pathAndQuery: string): boolean {
  let best: RobotsRule | undefined;
  for (const rule of rules) {
    if (!robotsPattern(rule.pattern).test(pathAndQuery)) continue;
    const longer = best === undefined || rule.pattern.length > best.pattern.length;
    const tieAllow =
      best !== undefined && rule.pattern.length === best.pattern.length && rule.allow;
    if (longer || tieAllow) best = rule;
  }
  return best?.allow ?? true;
}

/** Описание страницы (`meta name="description"`): значение в двойных или одинарных кавычках. */
const META_DESCRIPTION = new RegExp(
  '<meta\\b(?=[^>]{0,500}\\bname\\s*=\\s*["\']description["\'])[^>]{0,2000}?' +
    '\\bcontent\\s*=\\s*(?:"([^"]{0,500})"|\'([^\']{0,500})\')',
  'iu',
);

/** Строки страницы для разбора срока: заголовок и описание страницы, затем видимый текст. */
export function leadLinesOf(page: Pick<WebPage, 'text' | 'title' | 'html'>): string[] {
  if (page.html === undefined) {
    return [page.title ?? '', ...page.text.split(SENTENCE_BREAK)].filter((line) => line !== '');
  }
  const title = /<title\b[^>]*>([^<]{0,300})<\/title>/iu.exec(page.html)?.[1] ?? '';
  const meta = META_DESCRIPTION.exec(page.html);
  const description = meta?.[1] ?? meta?.[2] ?? '';
  const lines = htmlToLines(page.html).map((line) => line.text);
  return [decodeBasic(title), decodeBasic(description), ...lines].filter((line) => line !== '');
}

/** Сущности в заголовке и описании (в видимом тексте их раскрывает `htmlToLines`). */
function decodeBasic(text: string): string {
  return text
    .replace(/&nbsp;/giu, ' ')
    .replace(/&quot;/giu, '"')
    .replace(/&laquo;/giu, '«')
    .replace(/&raquo;/giu, '»')
    .replace(/&ndash;/giu, '–')
    .replace(/&mdash;/giu, '—')
    .replace(/&amp;/giu, '&')
    .trim();
}

/** Исход одного чтения: страница или причина. */
type PageRead =
  | { page: WebPage }
  | { failure: 'unread' | 'broken' | 'limited' };

/** Чтение одной страницы через общую обёртку (аудит), без траты лимита хода. */
async function readOne(
  host: WebPageReadHost,
  context: ToolContext,
  url: string,
): Promise<PageRead> {
  const outcome = await runAuditedWebUrlRead(host, context, url, { charge: false });
  const [page] = outcome.pages;
  if (outcome.status === 'ok' && page !== undefined) return { page };
  const code = outcome.failureCode ?? '';
  if (code === WEB_FETCH_RATE_LIMITED || code === 'aborted') return { failure: 'limited' };
  return { failure: UNREAD_CODES.has(code) ? 'unread' : 'broken' };
}

/** Главная: полная версия, затем как записано; https, затем http. */
async function readHome(
  host: WebPageReadHost,
  context: ToolContext,
  siteHost: string,
): Promise<PageRead & { base?: string }> {
  const hosts = [...new Set([fullSiteHost(siteHost), siteHost.toLowerCase()])];
  let last: PageRead = { failure: 'broken' };
  for (const name of hosts) {
    for (const scheme of ['https', 'http']) {
      const base = `${scheme}://${name}/`;
      const read = await readOne(host, context, base);
      if ('page' in read) return { ...read, base };
      // «Не удалось прочитать» и предел важнее «не открылся»: сайт есть.
      if (last.failure === 'broken' || read.failure !== 'broken') last = read;
      if (read.failure === 'limited' || context.signal?.aborted === true) return last;
      // Сайт ответил, но не отдал текст: http его не исправит.
      if (read.failure === 'unread') break;
    }
  }
  return last;
}

/** robots.txt сайта; не прочитался - ограничений нет. */
async function readRobots(
  host: WebPageReadHost,
  context: ToolContext,
  base: string,
): Promise<RobotsRule[]> {
  const read = await readOne(host, context, new URL('/robots.txt', base).href);
  return 'page' in read ? robotsRules(read.page.text) : [];
}

/**
 * Срок с сайта поставщика: robots.txt, главная полной версии, до `LEAD_INFO_PAGES_MAX` разделов
 * по ссылкам главной и до `LEAD_CARD_PAGES_MAX` карточек. Чтение останавливается, когда найден
 * срок не о доставке (изготовление, отгрузка, общий). Отмена хода пробрасывается.
 */
export async function readLeadTimeSite(
  host: WebPageReadHost,
  context: ToolContext,
  input: LeadSiteInput,
): Promise<LeadSiteResult> {
  // robots.txt - до главной: запрет касается и её.
  const rules = await readRobots(host, context, `https://${fullSiteHost(input.host)}/`);
  const allowed = (url: string): boolean => {
    const parsed = new URL(url);
    return robotsAllows(rules, `${parsed.pathname}${parsed.search}`);
  };
  if (!allowed(`https://${fullSiteHost(input.host)}/`)) {
    return { status: 'robots', found: [], pages: 0 };
  }
  const home = await readHome(host, context, input.host);
  if (!('page' in home)) return { status: home.failure, found: [], pages: 0 };
  const base = home.base ?? `https://${fullSiteHost(input.host)}/`;
  const homeLines = leadLinesOf(home.page);
  const homeFound = leadFindingsOf(homeLines);
  const verdict = homeVerdict(home.page.text, home.page.title ?? '');
  if (verdict === 'parked') return { status: 'parked', found: [], pages: 1 };
  if (verdict === 'stub' && homeFound.length === 0) {
    return { status: 'unread', found: [], pages: 1 };
  }
  // Главная - витрина («изготовление от 1 дня!», «отправим КП за час»): её срок не повод
  // бросать разделы, а при выборе он идёт после сроков из разделов того же вида.
  const homeLeads: LeadOnPage[] = homeFound.map((finding) => ({ finding, url: home.page.url }));
  const found: LeadOnPage[] = [];
  const domain = registrableDomain(base);
  const cards = input.cardUrls
    .filter((url) => registrableDomain(url) === domain)
    .map((url) => {
      const parsed = new URL(url);
      parsed.hostname = fullSiteHost(parsed.hostname);
      parsed.hash = '';
      return parsed.href;
    })
    .filter((url) => new URL(url).pathname !== '/')
    .slice(0, LEAD_CARD_PAGES_MAX);
  const links = home.page.html === undefined ? [] : leadLinks(home.page.html, base);
  const queue = [...new Set([...links, ...cards])].filter(
    (url) => url !== home.page.url && allowed(url),
  );
  let pages = 1;
  let limited = false;
  for (const url of queue) {
    if (enough(found)) break;
    if (context.signal?.aborted === true) {
      limited = true;
      break;
    }
    const read = await readOne(host, context, url);
    if (!('page' in read)) {
      if (read.failure === 'limited') {
        limited = true;
        break;
      }
      continue;
    }
    pages += 1;
    // Перенаправление на чужой сайт читатель не пропускает; страница - этого сайта.
    for (const finding of leadFindingsOf(leadLinesOf(read.page))) {
      found.push({ finding, url: read.page.url });
    }
  }
  found.push(...homeLeads);
  const picked = pickLeadFindings(
    found.map((item) => item.finding),
    input.limit,
  ).flatMap((finding) => found.filter((item) => item.finding === finding).slice(0, 1));
  return { status: limited && picked.length === 0 ? 'limited' : 'read', found: picked, pages };
}

/** В разделе сайта найден срок не о доставке: дальше читать незачем (главная не в счёт). */
function enough(found: readonly LeadOnPage[]): boolean {
  return found.some((item) => !item.finding.negotiable && item.finding.stage !== 'delivery');
}
