import { z } from 'zod';
import {
  companyNameFromDomain,
  hostOfUrl,
  isForeignHost,
  registrableDomain,
  requestMentionsImport,
} from '@business-ai/core';
import { isMarketplaceSite } from '../../kit/domain/marketplace-sites';
import { type PurchaseRequest } from '../../kit/domain/models';
import { titleSubjectOf } from '../../product-phrase';
import { selectWebHits } from '../../web-hit-select';
import { CANDIDATE_OFFER_TEXT_MAX_CHARS, type SupplierCandidate } from '../../kit/domain/shortlist';
import type {
  WebAggregateDomain,
  WebHitDigest,
  WebPlanItem,
} from '../../kit/ports/web-candidate-model';
import type { ToolContext } from '@business-ai/core';
import { externalQueryProblem, requirementsForModel } from '@business-ai/core';
import { industryDomainsOf, type OrderCalcDeps } from './deps';
import { loadCompleteness } from './state';
import { codeOf, planItemOf, withTimeout, type WebFound } from './web-enrichment';

/**
 * Выдача веба -> компании. Хиты поиска - это страницы, а сотрудник выбирает поставщиков, поэтому
 * код (1) отсеивает площадки и зарубежные домены, (2) склеивает хиты одного сайта в одного
 * кандидата со всеми ссылками, (3) одним вызовом модели отсеивает «не тот товар» и тару и
 * называет компанию. Модель тут только классифицирует и только через шлюз псевдонимизации;
 * сбой модели (ни одного вердикта) оставляет выдачу пустой с признаком `checkFailed`: сайты без
 * проверки не показываются (D20); без классификатора в сборке отбор делает только код.
 */

/** Типы сайта в ответе классификатора. */
export const WEB_HIT_TYPES = ['производитель', 'оптовик', 'магазин', 'тара', 'прочее'] as const;
type WebHitType = (typeof WEB_HIT_TYPES)[number];

/** Тип, который отсеивается всегда: банки и пакеты для товара - не поставщик самого товара. */
const DROPPED_TYPE: WebHitType = 'тара';

/** Вес типа в оценке: производитель и оптовик нужнее магазина (закупка партией). */
const TYPE_WEIGHT: Readonly<Record<WebHitType, number>> = {
  производитель: 1,
  оптовик: 0.9,
  магазин: 0.6,
  тара: 0,
  прочее: 0.4,
};
/** Доля места в выдаче и доля типа в итоговой оценке классифицированного кандидата. */
const RANK_SHARE = 0.5;
const TYPE_SHARE = 1 - RANK_SHARE;

/** Сколько доменов уходит на классификацию за вызов (лучшие по месту в выдаче). */
export const WEB_CLASSIFY_MAX_DOMAINS = 40;
/** Пределы текстов хита в запросе к модели (знаки): экономия токенов и меньше чужого текста. */
/** Сколько раз спрашиваем модель про сайты без вердикта (первый вызов и один повтор). */
const WEB_CLASSIFY_ATTEMPTS = 2;
const DIGEST_TITLE_MAX_CHARS = 120;
const DIGEST_SNIPPET_MAX_CHARS = 240;
/** Самое длинное название компании от модели (знаки). */
const COMPANY_NAME_MAX_CHARS = 80;
/** Многоточие в названии = обрезанный заголовок выдачи, такое название не показываем. */
const ELLIPSIS = /\.{2,}|…/;

const WHITESPACE_RUN = /\s+/g;
/** Контакты и ссылки в текстах страниц: в модель не уходят (контакты строит и хранит код). */
const EMAIL_PATTERN = /[^\s@]+@[^\s@]+\.[^\s@]+/g;
const URL_PATTERN = /(?:https?:\/\/|www\.)\S+/gi;
const PHONE_PATTERN = /\+?\d[\d\s().-]{7,}\d/g;

/** Проверенный ответ модели по одному домену. */
interface WebHitVerdict {
  relevant: boolean;
  type: WebHitType;
  company?: string | undefined;
  /**
   * Страница и цитата, которые назвала сводка (.84, F22): ссылка из выдачи этого сайта и цитата,
   * найденная в его фрагментах. Нет проверки - подсказки нет.
   */
  hint?: { url: string; quote: string } | undefined;
}

const verdictSchema = z.object({
  domain: z.string().min(1),
  relevant: z.preprocess(
    (value) => (value === 'да' ? true : value === 'нет' ? false : value),
    z.boolean(),
  ),
  type: z.enum(WEB_HIT_TYPES),
  company: z.string().nullish(),
});
const envelopeSchema = z.object({ results: z.array(z.unknown()) });

/** Текст хита для модели: без контактов и ссылок, схлопнутые пробелы, ограниченная длина. */
function digestText(text: string, maxChars: number): string {
  const clean = text
    .replace(EMAIL_PATTERN, ' ')
    .replace(URL_PATTERN, ' ')
    .replace(PHONE_PATTERN, ' ')
    .replace(WHITESPACE_RUN, ' ')
    .trim();
  return Array.from(clean).slice(0, maxChars).join('');
}

/** Название компании от модели либо undefined: пустое, обрезанное, с контактами, с токенами. */
function cleanCompanyName(raw: string | null | undefined): string | undefined {
  if (raw === null || raw === undefined) return undefined;
  const name = raw.replace(WHITESPACE_RUN, ' ').trim();
  if (name === '' || Array.from(name).length > COMPANY_NAME_MAX_CHARS) return undefined;
  if (ELLIPSIS.test(name) || externalQueryProblem(name) !== null) return undefined;
  if (digestText(name, COMPANY_NAME_MAX_CHARS) !== name) return undefined;
  return name;
}

/**
 * Разбор ответа классификатора. Всё, что не по схеме (не объект, не массив, чужой домен,
 * неизвестный тип), отбрасывается: домен без вердикта при рабочем классификаторе не
 * подтверждён. Пустая карта - сбой.
 */
export function parseWebHitVerdicts(
  raw: unknown,
  knownDomains: ReadonlySet<string>,
): Map<string, WebHitVerdict> {
  const verdicts = new Map<string, WebHitVerdict>();
  const envelope = envelopeSchema.safeParse(raw);
  if (!envelope.success) return verdicts;
  for (const item of envelope.data.results) {
    const parsed = verdictSchema.safeParse(item);
    if (!parsed.success) continue;
    const domain = registrableDomain(parsed.data.domain.trim());
    if (!knownDomains.has(domain) || verdicts.has(domain)) continue;
    const company = cleanCompanyName(parsed.data.company);
    verdicts.set(domain, {
      relevant: parsed.data.relevant,
      type: parsed.data.type,
      ...(company === undefined ? {} : { company }),
    });
  }
  return verdicts;
}

/** Хиты одного сайта: лучший (по оценке) и остальные ссылки. */
interface DomainGroup {
  domain: string;
  best: WebFound;
  /** Адреса всех хитов сайта без повторов, лучший первым. */
  urls: string[];
  /** Все хиты сайта по плановым запросам (для сводки сильной модели, .84 F22). */
  all: WebFound[];
  score: number;
}

/** Склейка хитов по регистрируемому домену; порядок - по оценке лучшего хита. */
function groupByDomain(found: readonly WebFound[]): DomainGroup[] {
  const groups = new Map<string, DomainGroup>();
  for (const item of found) {
    const domain = registrableDomain(item.hit.url);
    const group = groups.get(domain);
    if (group === undefined) {
      groups.set(domain, {
        domain,
        best: item,
        urls: [item.hit.url],
        all: [item],
        score: item.candidate.score,
      });
      continue;
    }
    group.all.push(item);
    if (!group.urls.includes(item.hit.url)) group.urls.push(item.hit.url);
    if (item.candidate.score > group.best.candidate.score) {
      group.best = item;
      group.urls = [item.hit.url, ...group.urls.filter((url) => url !== item.hit.url)];
      group.score = item.candidate.score;
    }
  }
  return [...groups.values()].sort((a, b) => b.score - a.score);
}

/** Тексты заявки, по которым определяется «про импорт»: позиции и значения полей формы. */
async function requestTexts(deps: OrderCalcDeps, request: PurchaseRequest): Promise<string[]> {
  const completeness = await loadCompleteness(deps, request.id).catch(() => null);
  return [
    ...request.items.map((item) => item.name),
    ...Object.values(completeness?.values ?? {}),
  ];
}

/** Вердикт отсева: нерелевантен или тип «тара». */
function isRejected(verdict: WebHitVerdict): boolean {
  return !verdict.relevant || verdict.type === DROPPED_TYPE;
}

/** Итог классификации: вердикты, либо `null` - модель не вызывали; `failed` - проверка не удалась. */
interface Classified {
  verdicts: Map<string, WebHitVerdict> | null;
  /** Классификатор вызывали, но ни одного вердикта не получили (D20): сайты не показываем. */
  failed: boolean;
}

/** Пределы входа сводки: ~17 тыс. токенов (около 2,6 знака на токен), не больше хитов на сайт. */
const AGGREGATE_INPUT_MAX_CHARS = 45_000;
const AGGREGATE_HITS_PER_DOMAIN = 6;
/** Порядок силы вердикта сводки при нескольких позициях: лучший по любой позиции. */
const AGGREGATE_VERDICT_RANK = { same: 0, similar: 1, foreign: 2 } as const;

/** Вход сводки: сайты по порядку оценки, пока входит в предел знаков; ссылки как есть. */
function aggregateDomainsOf(groups: readonly DomainGroup[]): WebAggregateDomain[] {
  const result: WebAggregateDomain[] = [];
  let chars = 0;
  for (const group of groups) {
    const hits = group.all.slice(0, AGGREGATE_HITS_PER_DOMAIN).map(({ hit }) => ({
      title: digestText(hit.title, DIGEST_TITLE_MAX_CHARS),
      url: hit.url,
      snippet: digestText(hit.snippet, DIGEST_SNIPPET_MAX_CHARS),
    }));
    const size = hits.reduce((sum, hit) => sum + hit.title.length + hit.url.length + hit.snippet.length, 0);
    if (result.length > 0 && chars + size > AGGREGATE_INPUT_MAX_CHARS) break;
    chars += size;
    result.push({ domain: group.domain, hits });
  }
  return result;
}

/** Цитата сводки есть в одном из хитов сайта (без регистра и лишних пробелов). */
function quoteInHits(quote: string, domain: WebAggregateDomain): boolean {
  const flat = (text: string): string => text.toLowerCase().replace(WHITESPACE_RUN, ' ').trim();
  const needle = flat(quote);
  if (needle === '') return false;
  return domain.hits.some((hit) => flat(`${hit.title} ${hit.snippet}`).includes(needle));
}

/** Адрес без регистра хоста, схемы и хвостового слеша: ссылка сводки сверяется с выдачей. */
function sameUrl(a: string, b: string): boolean {
  const flat = (url: string): string => url.trim().replace(/^https?:\/\//iu, '').replace(/\/+$/u, '');
  return flat(a).toLowerCase() === flat(b).toLowerCase();
}

/**
 * Страница и цитата сводки для кандидата: ссылка должна быть среди хитов этого сайта, цитата -
 * в их заголовках и фрагментах. Иначе подсказки нет (модель могла назвать чужое).
 */
function hintOf(
  candidate: { url: string; quote: string },
  domain: WebAggregateDomain,
): { url: string; quote: string } | undefined {
  const hit = domain.hits.find((item) => sameUrl(item.url, candidate.url));
  if (hit === undefined || !quoteInHits(candidate.quote, domain)) return undefined;
  return { url: hit.url, quote: candidate.quote.trim() };
}

/**
 * Сводка выдачи сильной моделью (.84, F22): один вызов на позицию, во вход - все хиты сайтов.
 * Вердикты складываются в ту же карту, что даёт классификатор (`foreign` - отказ), дальше идёт
 * прежняя цепочка. `null` - сводки нет: настройки нет, сбой, таймаут или пустой ответ (прежний
 * классификатор, событие `web_aggregate_fallback`, кроме случая «нет настройки»).
 */
async function aggregateDomains(
  deps: OrderCalcDeps,
  context: ToolContext,
  items: readonly WebPlanItem[],
  groups: readonly DomainGroup[],
): Promise<Map<string, WebHitVerdict> | null> {
  const aggregator = deps.webAggregator;
  if (aggregator === undefined || groups.length === 0) return null;
  const domains = aggregateDomainsOf(groups);
  const byDomain = new Map(domains.map((domain) => [domain.domain, domain]));
  try {
    const answers = await Promise.all(
      items.map((item) =>
        withTimeout((signal) => aggregator.aggregate({ item, domains }, { signal }), context.signal),
      ),
    );
    if (answers.some((answer) => answer === null)) return null;
    const verdicts = new Map<string, WebHitVerdict>();
    const rank = new Map<string, number>();
    for (const answer of answers) {
      for (const candidate of answer ?? []) {
        const domain = registrableDomain(candidate.domain.trim());
        const known = byDomain.get(domain);
        if (known === undefined) continue;
        // Вердикт «тот же» держится на цитате из выдачи: нет её - только «похожий».
        const verdict =
          candidate.verdict === 'same' && !quoteInHits(candidate.quote, known)
            ? 'similar'
            : candidate.verdict;
        const power = AGGREGATE_VERDICT_RANK[verdict];
        if ((rank.get(domain) ?? Number.POSITIVE_INFINITY) <= power) continue;
        rank.set(domain, power);
        const company = cleanCompanyName(candidate.name);
        const hint = hintOf(candidate, known);
        verdicts.set(domain, {
          relevant: verdict !== 'foreign',
          type: candidate.type,
          ...(company === undefined ? {} : { company }),
          ...(hint === undefined ? {} : { hint }),
        });
      }
    }
    if (verdicts.size === 0) throw new Error('empty_answer');
    deps.log?.('web_aggregate_done', {
      hits: domains.reduce((sum, domain) => sum + domain.hits.length, 0),
      candidates: [...verdicts.values()].filter((verdict) => verdict.relevant).length,
      calls: items.length,
    });
    return verdicts;
  } catch (error) {
    deps.log?.('web_aggregate_fallback', { code: codeOf(error) });
    return null;
  }
}

/**
 * Классификация доменов одним вызовом. `verdicts: null` - не вызывали (нет классификатора,
 * позиции с ПДн, нет доменов): кандидатов отбирает код. Вызывали, но вердиктов нет совсем -
 * `failed`: кандидатов из интернета нет, а не «все сайты как есть» (D20).
 */
async function classifyDomains(
  deps: OrderCalcDeps,
  context: ToolContext,
  request: PurchaseRequest,
  groups: readonly DomainGroup[],
): Promise<Classified> {
  const notCalled: Classified = { verdicts: null, failed: false };
  const classifier = deps.webClassifier;
  if (classifier === undefined || groups.length === 0) return notCalled;
  const items = request.items
    .filter((item) => externalQueryProblem(item.name) === null)
    .map(planItemOf);
  if (items.length === 0) return notCalled;
  const sent = groups.slice(0, WEB_CLASSIFY_MAX_DOMAINS);
  // .84 (F22): сначала сводка сильной моделью; нет настройки или сбой - прежний классификатор.
  const aggregated = await aggregateDomains(deps, context, items, sent);
  if (aggregated !== null) return { verdicts: aggregated, failed: false };
  const digestOf = (group: DomainGroup): WebHitDigest => ({
    domain: group.domain,
    title: digestText(group.best.hit.title, DIGEST_TITLE_MAX_CHARS),
    snippet: digestText(group.best.hit.snippet, DIGEST_SNIPPET_MAX_CHARS),
  });
  const verdicts = new Map<string, WebHitVerdict>();
  try {
    // Сбой - пустой ответ, ответ не по схеме или вердикты не на все сайты: недостающие спрашиваем
    // ещё раз. Много отказов сбоем не считается: вердикт «не подходит» - тоже вердикт (R7).
    for (let attempt = 0; attempt < WEB_CLASSIFY_ATTEMPTS; attempt += 1) {
      const pending = sent.filter((group) => !verdicts.has(group.domain));
      if (pending.length === 0) break;
      const hits = pending.map(digestOf);
      const raw = await withTimeout(
        (signal) => classifier.classify({ items, hits }, { signal }),
        context.signal,
      );
      const answered = parseWebHitVerdicts(raw, new Set(pending.map((group) => group.domain)));
      for (const [domain, verdict] of answered) verdicts.set(domain, verdict);
      deps.log?.('web_hit_classify', {
        sent: hits.length,
        answered: answered.size,
        attempt: attempt + 1,
      });
    }
    // Ни одного вердикта после повтора: проверка не удалась, сайты не показываем (D20).
    if (verdicts.size === 0) {
      deps.log?.('web_hit_classify_failed', { code: 'empty_answer' });
      return { verdicts: null, failed: true };
    }
    const rejected = [...verdicts.values()].filter(isRejected).length;
    deps.log?.('web_hit_classify_done', { sent: sent.length, rejected });
    return { verdicts, failed: false };
  } catch (error) {
    deps.log?.('web_hit_classify_failed', { code: codeOf(error) });
    // Уже полученные вердикты (в том числе отказы) не теряются из-за упавшего повтора.
    return verdicts.size > 0 ? { verdicts, failed: false } : { verdicts: null, failed: true };
  }
}

/** Доля типа сайта в оценке, когда просят изготовителя: производитель выше магазина (R12). */
const MAKER_TYPE_SHARE = 0.8;

/**
 * Как заголовок страницы соотносится с предметами заявки: `same` - назван сам предмет, `close` -
 * только другое существительное с той же основой, `adjective` - только прилагательное. Если хоть
 * одна позиция называет предмет или решение не принято (`unrelated`), сайт не отвергается.
 */
function subjectOfTitle(
  request: PurchaseRequest,
  title: string,
): 'same' | 'close' | 'adjective' | 'unrelated' {
  const kinds = request.items.map((item) => titleSubjectOf(item.name, title).kind);
  for (const kind of ['same', 'unrelated', 'adjective'] as const) {
    if (kinds.includes(kind)) return kind;
  }
  return kinds.length === 0 ? 'unrelated' : 'close';
}

/** Итог обработки выдачи. */
export interface RefinedWebHits {
  /** По одному кандидату на сайт (лучший хит): их и обогащают. */
  primary: WebFound[];
  /** Остальные ссылки тех же сайтов: кандидаты с тем же названием, при слиянии копят ссылки. */
  extras: SupplierCandidate[];
  /** Модель ответила про все сайты и отвергла все: «в интернете подходящих не нашли». */
  allRejected: boolean;
  /** Проверка сайтов моделью не удалась (нет ни одного вердикта): честная строка вместо списка. */
  checkFailed: boolean;
}

/**
 * Отсев, склейка и классификация хитов веб-выдачи (см. описание модуля). Название кандидата -
 * компания от модели, запасное - домен; заголовок выдачи названием не служит.
 */
export async function refineWebHits(
  deps: OrderCalcDeps,
  context: ToolContext,
  request: PurchaseRequest,
  found: readonly WebFound[],
): Promise<RefinedWebHits> {
  // Отраслевой сайт из списка - источник сведений о поставщиках, а не поставщик.
  const industryDomains = industryDomainsOf(deps);
  // Зарубежные зоны режем, только если заявка не про импорт: иначе «из Китая» дал бы пустоту.
  const allowForeign = requestMentionsImport(await requestTexts(deps, request));
  const allowed = found.filter(({ hit }) => {
    // Площадку определяем по полному хосту: `market.yandex.ru` и весь `yandex.ru` - площадки (.84, E).
    const host = hostOfUrl(hit.url);
    if (host === '' || isMarketplaceSite(host)) return false;
    if (industryDomains.includes(registrableDomain(host))) return false;
    return allowForeign || !isForeignHost(host);
  });
  // .84 (E): выдача по плановым запросам до 100 хитов - с домена не больше двух (товарный и
  // каталог), на входе сводки не больше 150 хитов; признаки заявки - те же, что видит планировщик.
  const traits = request.items.flatMap((item) => planItemOf(item).traits ?? []);
  // .84 (H): город заявки - хиты с городом в заголовке, сниппете или адресе идут первыми.
  const city = request.items.map((item) => item.criteria?.city).find((c) => c !== undefined);
  const usable = selectWebHits(allowed, traits, city);
  const groups = groupByDomain(usable);
  const { verdicts, failed: checkFailed } = await classifyDomains(deps, context, request, groups);
  const primary: WebFound[] = [];
  const extras: SupplierCandidate[] = [];
  let dropped = 0;
  let unconfirmed = 0;
  const makerAsk = request.items.some((item) => item.makerAsk === true);
  for (const group of checkFailed ? [] : groups) {
    const verdict = verdicts?.get(group.domain);
    if (verdict !== undefined && isRejected(verdict)) {
      dropped += 1;
      continue;
    }
    // Классификатор отработал, а про этот сайт промолчал: связь с товаром не подтверждена, в
    // список поставщиков он не идёт (.76, жалоба 10: сайты шоколада и игрушек в вязаных).
    if (verdicts !== null && verdict === undefined) {
      unconfirmed += 1;
      continue;
    }
    // R9: заголовок страницы проходит ту же сверку предмета, что строка прайса. Близкое слово
    // другого предмета («подвеска» при «подвес»): отказ модели убирает сайт всегда, вердикт
    // «подходит» оставляет его «похожим» без подтверждения (D4, R10), без вердикта - убираем.
    const subject = subjectOfTitle(request, group.best.hit.title);
    if (subject === 'close' && verdict === undefined) {
      dropped += 1;
      continue;
    }
    const name = verdict?.company ?? companyNameFromDomain(group.domain);
    // Просят изготовителя: тип сайта решает порядок сильнее места в выдаче (R12).
    const typeShare = makerAsk ? MAKER_TYPE_SHARE : TYPE_SHARE;
    const score =
      verdict === undefined
        ? group.score
        : group.score * (1 - typeShare) + TYPE_WEIGHT[verdict.type] * typeShare;
    // Сайт, который по вердикту модели делает именно это, - «подтверждённый по категории»
    // (D17). Без вердикта, с прилагательным вместо предмета и магазин на просьбу изготовить -
    // не подтверждённые: полоса 2, ниже подтверждённых.
    const confirmed =
      verdict !== undefined &&
      verdict.relevant &&
      subject !== 'adjective' &&
      subject !== 'close' &&
      !(makerAsk && verdict.type === 'магазин');
    // .84 (F22): страница - та, что назвала сводка (не первая по выдаче); её название и цитата
    // идут в оценку как текст кандидата без страницы (`offerText`).
    const named = verdict?.hint;
    const pick =
      (named === undefined ? undefined : group.all.find((item) => item.hit.url === named.url)) ??
      group.best;
    const offerText =
      named === undefined || pick.hit.url !== named.url
        ? undefined
        : digestText(`${pick.hit.title}. ${named.quote}`, CANDIDATE_OFFER_TEXT_MAX_CHARS);
    primary.push({
      candidate: {
        name,
        reference: pick.hit.url,
        score,
        ...(offerText === undefined ? {} : { offerText }),
        ...(confirmed ? { categoryConfirmed: true as const } : {}),
      },
      hit: pick.hit,
    });
    for (const url of group.urls.filter((item) => item !== pick.hit.url)) {
      extras.push({
        name,
        reference: url,
        score,
        ...(confirmed ? { categoryConfirmed: true as const } : {}),
      });
    }
  }
  if (makerAsk) primary.sort((a, b) => b.candidate.score - a.candidate.score);
  deps.log?.('web_hits_refined', {
    hits: found.length,
    marketplaceOrForeign: found.length - allowed.length,
    selected: usable.length,
    domains: groups.length,
    droppedByModel: dropped,
    unconfirmed,
    kept: primary.length,
  });
  const allRejected =
    !checkFailed && verdicts !== null && groups.length > 0 && primary.length === 0;
  return { primary, extras, allRejected, checkFailed };
}
