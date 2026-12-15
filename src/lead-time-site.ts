import { registrableDomain, runAuditedWebUrlRead, WEB_FETCH_RATE_LIMITED } from '@business-ai/core';
import type { ToolContext, WebPage, WebPageReadHost } from '@business-ai/core';
import {
  isUrgentLabel,
  leadFindingsOf,
  pickLeadFindings,
  type LeadFinding,
} from './lead-time-extract';
import { SENTENCE_BREAK } from './page-sentences';
import { htmlAnchors, htmlToLines } from './site-page-text';
import { homeVerdict } from './kit/domain/site-stub-page';
import { orderTermsOf, type OrderTerms } from './order-terms-extract';

/**
 * Чтение срока с сайта поставщика (177). Схема сводки и чтение платформы берут главную и
 * страницы каталога: страницы «Доставка», «Оплата и доставка», «Производство», «Вопрос-ответ»
 * туда почти не попадают, а платформа отдаёт текст одной строкой без заголовка и описания
 * страницы. Здесь код сам читает главную полной версии сайта (не мобильной), берёт ссылки
 * меню и подвала по подписи и адресу (не угадывая `/delivery`) и карточку товара из выдачи,
 * и ищет срок по строкам разметки (`lead-time-extract.ts`).
 *
 * - robots.txt соблюдается: запрещённое для всех роботов (или для нашего) не читается.
 * - Голый домен не открылся вовсе (не отказ и не таймаут) - пробуется «www» того же
 *   домена; адрес проверяет тот же читатель, что и любой другой.
 * - 403, 429, таймаут, цикл редиректов, уход на чужой домен и заглушка с кодом 200 - «не
 *   удалось прочитать», а не «срока нет». Домен истёк или продаётся - отдельный исход.
 * - Чтения бесплатные (прямой читатель), лимит хода не тратят: служебные, как проверка сайта
 *   (`site-check.ts`) и схема сводки; аудит остаётся. Предел времени - у вызывающего (сигнал).
 */

/** Сколько страниц разделов (кроме главной и карточки) читается у одного сайта. */
export const LEAD_INFO_PAGES_MAX = 6;
/** Сколько карточек товара (адрес из выдачи, ссылка артикула) читается. */
export const LEAD_CARD_PAGES_MAX = 1;
/** Ссылка с меньшей оценкой - не раздел об условиях заказа. */
export const LEAD_LINK_SCORE_MIN = 5;
/** Наш читатель в robots.txt (подстрока имени, которое шлёт платформа). */
export const LEAD_ROBOTS_AGENT = 'agentplatformpagereader';

/**
 * Подписи и адреса разделов, где пишут срок, с весом. Подпись - основы слов меню и подвала;
 * адрес - транслит и английские имена тех же разделов. Вес: «доставка» и «сроки» - почти
 * всегда срок; «опт» и «вопрос-ответ» - там прямо отвечают, за сколько выполнят заказ, они
 * наравне с «производством»; «условия», «как заказать», «оплата» - часто вместе с доставкой;
 * «покупателям», «информация» - иногда. «Производители» - не «производство».
 */
export const LEAD_LINK_WORDS: ReadonlyArray<readonly [RegExp, number]> = [
  [/(?<!\p{L})(?:доставк|сроки|срок\s+изготовл|срок\s+поставк)/iu, 10],
  [/(?<!\p{L})(?:производств|изготовлени)/iu, 8],
  [/(?<!\p{L})(?:услови|как\s+заказать|порядок\s+работ|как\s+мы\s+работаем|этапы\s+работ)/iu, 7],
  [/(?<!\p{L})(?:опт(?!\p{L}{3})|оптов|вопрос|faq|частые\s+вопрос)/iu, 8],
  [/(?<!\p{L})оплат/iu, 6],
  [/(?<!\p{L})(?:покупател|клиент|информаци|сотрудничеств|дилер)/iu, 3],
];
export const LEAD_LINK_PATHS: ReadonlyArray<readonly [RegExp, number]> = [
  [/dostav|delivery|shipping|sroki/iu, 10],
  [/proizvod(?!itel)|production|manufactur(?!er)|izgotov/iu, 8],
  [/uslovi|terms|conditions|kak-?zakaz|how-?to-?order|poryadok|order-?info/iu, 7],
  [/(?<![a-z])opt(?:om|ovy\w*)?(?![a-z])|wholesale|faq|vopros|question/iu, 8],
  [/oplat|payment/iu, 6],
  [/pokupat|buyers?|client|klient|(?<![a-z])info(?![a-z])|partner|dealer|diler/iu, 3],
];
/**
 * Страницы каталога: «оптом» и «производство» в их адресе - о товаре, а не об условиях
 * заказа. Читаются, только если после разделов осталось место.
 */
const LEAD_LINK_CATALOG = /\/(?:catalog\w*|katalog\w*|products?|produktsiya|tovary?|shop)\//iu;
/**
 * Не разделы условий: новости, блог, отзывы, рецепты, экскурсии, портфолио (сроки прошлых
 * работ), вакансии, политика, корзина, вход, поиск.
 */
export const LEAD_LINK_SKIP = new RegExp(
  [
    'news', 'novost', 'blog', 'stat[iy]', 'article', 'otzyv', 'review', 'vakans', 'vacanc',
    'career', 'recipe', 'rec[z]?ept', 'ekskurs', 'excursion', 'portfolio', 'portfel',
    'privacy', 'politik', 'personal', 'oferta', 'offer', 'cart', 'basket', 'korzin',
    'login',
    'auth', 'regist', 'search', 'poisk', 'compare', 'sravn',
    '\\.(?:pdf|docx?|xlsx?|jpe?g|png|zip|rar)$',
  ].join('|'),
  'iu',
);
/** Подписи тех же разделов: новости, отзывы, рецепты, портфолио, политика - не читаются. */
const LEAD_LINK_SKIP_TEXT = new RegExp(
  '(?<!\\p{L})(?:новост|блог|стать|отзыв|рецепт|экскурс|портфолио|кейс|ваканс|политик|' +
    'персональн|оферт|корзин|войти|вход|регистрац)',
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
  /** Условия заказа тех же страниц; лишних чтений ради них нет. */
  terms?: TermOnPage[] | undefined;
}

/** Условие заказа с адресом страницы. */
export interface TermOnPage {
  kind: keyof OrderTerms;
  quote: string;
  url: string;
}

/**
 * Условия заказа с прочитанных страниц: по одному на вид, разделы раньше главной и карточки.
 * Доставка и оплата - только из разделов условий: на витрине это пункты меню и баннеры.
 */
function termsOfPages(sections: readonly WebPage[], others: readonly WebPage[]): TermOnPage[] {
  const found = new Map<keyof OrderTerms, TermOnPage>();
  const take = (page: WebPage, kinds: ReadonlyArray<keyof OrderTerms>): void => {
    const terms = orderTermsOf(leadLinesOf(page));
    for (const kind of kinds) {
      const quote = terms[kind];
      if (quote !== undefined && !found.has(kind)) {
        found.set(kind, { kind, quote, url: page.url });
      }
    }
  };
  for (const page of sections) take(page, ['delivery', 'payment', 'minOrder']);
  for (const page of others) take(page, ['minOrder']);
  return [...found.values()];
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

/**
 * Имя сайта для чтения ссылки: полная версия; главная открыта под «www» - ссылки на голый домен
 * (он может не открываться) читаются под тем же именем.
 */
function siteNameOf(linkHost: string, base: string): string {
  const full = fullSiteHost(linkHost);
  const baseHost = new URL(base).hostname;
  return baseHost === `www.${full}` ? baseHost : full;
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
  const score = Math.max(best(LEAD_LINK_WORDS, text), best(LEAD_LINK_PATHS, path));
  return LEAD_LINK_CATALOG.test(path) ? Math.min(score, LEAD_LINK_SCORE_MIN) : score;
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
    url.hostname = siteNameOf(url.hostname, base);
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
  // Ссылка «Экспресс-доставка» - пункт меню, а не пометка срока под ней.
  const lines = htmlToLines(page.html)
    .filter((line) => !(line.link && isUrgentLabel(line.text)))
    .map((line) => line.text);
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

/**
 * Имена, под которыми пробуется главная: полная версия, «www» у голого домена (сайт без
 * адреса на самом домене), затем как записано.
 */
export function homeHosts(siteHost: string): string[] {
  const full = fullSiteHost(siteHost);
  // Голый домен: не поддомен и не IP-адрес.
  const bare = registrableDomain(full) === full && !/^[\d.]+$|:/u.test(full);
  return [...new Set([full, ...(bare ? [`www.${full}`] : []), siteHost.toLowerCase()])];
}

/** Главная прочитана: адрес, по которому открылась, и правила robots.txt этого имени. */
type HomeRead =
  | { page: WebPage; base: string; rules: RobotsRule[] }
  | { failure: 'unread' | 'broken' | 'limited' | 'robots' };

/**
 * Главная по именам `homeHosts`; https, затем http. У каждого имени сначала свой robots.txt:
 * запрет - конец, другие имена не пробуются. «www» - только если голый домен не открылся вовсе:
 * ответивший отказом (401, 403, 429) или таймаутом под другим именем не переспрашивается.
 */
async function readHome(
  host: WebPageReadHost,
  context: ToolContext,
  siteHost: string,
): Promise<HomeRead> {
  let last: 'unread' | 'broken' | 'limited' = 'broken';
  const www = `www.${fullSiteHost(siteHost)}`;
  for (const name of homeHosts(siteHost)) {
    if (name === www && name !== siteHost.toLowerCase() && last !== 'broken') continue;
    const rules = await readRobots(host, context, `https://${name}/`);
    if (!robotsAllows(rules, '/')) return { failure: 'robots' };
    for (const scheme of ['https', 'http']) {
      const base = `${scheme}://${name}/`;
      const read = await readOne(host, context, base);
      if ('page' in read) return { page: read.page, base, rules };
      // «Не удалось прочитать» и предел важнее «не открылся»: сайт есть. Время, кончившееся
      // на следующем имени, не отменяет уже полученный отказ сайта.
      const spent = read.failure === 'limited' && last === 'unread';
      if (!spent && (last === 'broken' || read.failure !== 'broken')) last = read.failure;
      if (read.failure === 'limited' || context.signal?.aborted === true) {
        return { failure: last };
      }
      // Сайт ответил, но не отдал текст: http его не исправит.
      if (read.failure === 'unread') break;
    }
  }
  return { failure: last };
}

/**
 * Текст robots.txt построчно для поиска страницы товара: читатель склеивает простой текст в одну
 * строку, исходное тело остаётся в `html`. Чтение сроков этим не пользуется (решение владельца).
 */
export function robotsText(page: Pick<WebPage, 'text' | 'html'>): string {
  return page.html ?? page.text;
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
 * срок изготовления или общий. Отмена хода пробрасывается.
 */
export async function readLeadTimeSite(
  host: WebPageReadHost,
  context: ToolContext,
  input: LeadSiteInput,
): Promise<LeadSiteResult> {
  const home = await readHome(host, context, input.host);
  if (!('page' in home)) return { status: home.failure, found: [], pages: 0 };
  const { base, rules } = home;
  const allowed = (url: string): boolean => {
    const parsed = new URL(url);
    return robotsAllows(rules, `${parsed.pathname}${parsed.search}`);
  };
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
      parsed.hostname = siteNameOf(parsed.hostname, base);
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
  const sections: WebPage[] = [];
  const others: WebPage[] = [home.page];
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
    (links.includes(url) ? sections : others).push(read.page);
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
  const status = limited && picked.length === 0 ? 'limited' : 'read';
  return { status, found: picked, pages, terms: termsOfPages(sections, others) };
}

/**
 * В разделе найден срок изготовления или общий: дальше читать незачем (главная не в счёт).
 * Одна отгрузка - не повод: срок изготовления часто на следующей странице очереди.
 */
function enough(found: readonly LeadOnPage[]): boolean {
  return found.some(
    ({ finding }) =>
      !finding.negotiable && (finding.stage === 'production' || finding.stage === 'supply'),
  );
}
