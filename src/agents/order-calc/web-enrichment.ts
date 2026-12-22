import {
  SHORTLIST_MAX_SIZE,
  webFieldsOfCandidate,
  type SupplierCandidate,
} from '../../kit/domain/shortlist';
import { leadTimeOrUndefined } from '../../kit/domain/lead-time';
import type { MarketPriceSample } from '../../kit/domain/market-price';
import {
  extractWebPageFactsByCode,
  parseWebPageFacts,
  webContactsLine,
  type WebPageFacts,
} from '../../kit/domain/web-candidate';
import { registrableDomain } from '@business-ai/core';
import { type PurchaseRequest } from '../../kit/domain/models';
import { SNIPPET_PRICE_NOTE, traitsOfItem } from '../../candidate-verdict-apply';
import type { WebPlanItem } from '../../kit/ports/web-candidate-model';
import { ModelAnswerError, modelAnswerLogFields } from '../../kit/domain/model-answer';
import type { WebSearchHit } from '@business-ai/core';
import type { ToolContext } from '@business-ai/core';
import { runTurnWebSearch } from '../../web-search-turn';
import {
  externalQueryProblem,
  requirementsForModel,
  siteScopedQueryProblem,
  isWebSearchLimited,
  isDomainError,
  mapPool,
  runAuditedWebSearch,
} from '@business-ai/core';
import {
  UNKNOWN_VERDICT_TEXT,
  checkVerdictItem,
  unknownVerdict,
  verdictRankOf,
  type CandidateVerdict,
} from '../../candidate-verdict';
import { UNIT_UNCLEAR_NOTE, unitUnclearOnPage } from '../../price-unit-evidence';
import { withoutMinOrderPrices } from '../../min-order-price';
import { loadCompleteness } from './state';
import type { OrderCalcDeps, WebEnrichBudget } from './deps';
import { pageFactsCoverKeyFields, readCandidatePageTexts } from './web-page-facts';

/**
 * Веб-поиск поставщиков с участием модели (ТЗ, разд. 3-4).
 *
 * Почему отдельный вызов модели через `ModelGateway`, а не запросы самого агента: (1) ход
 * агента уже строит ответ сотруднику, лишние рассуждения о поиске раздувают контекст;
 * (2) вход и выход узкие и проверяемые: на входе позиции и поля формы, на выходе список
 * строк, который код фильтрует так же строго, как прежние запросы (длина, ПДн, токены);
 * (3) бюджет и таймаут задаёт код, при сбое модели есть запасной путь - названия позиций;
 * (4) тот же приём уже работает для рейтинга поставщиков. Шлюз - обёртка псевдонимизации:
 * ПДн заявки и контакты со страниц уходят модели токенами, ответ приходит восстановленным.
 */

/** Сколько запросов остаётся от плана модели. */
export const WEB_PLAN_MAX_QUERIES = 3;
/**
 * Предел ожидания ответа модели (план или извлечение), мс. Равен таймауту одного запроса к
 * модели (120 с, решение владельца 09.11): при 20 с отменялись ~2% вызовов, часть из них
 * успела бы ответить; по истечении запрос отменяется, берётся запасной путь.
 */
const WEB_MODEL_TIMEOUT_MS = 120_000;
/**
 * Для скольких лучших кандидатов выполняется обогащение по умолчанию: для всех, кто может
 * попасть в показ (кандидат вне показа обогащать незачем). Каждое обогащение - платный поиск.
 */
export const WEB_ENRICH_MAX_CANDIDATES = SHORTLIST_MAX_SIZE;
/** Платных поисков `site:` на заявку по умолчанию: по одному на показанного кандидата. */
export const WEB_ENRICH_MAX_QUERIES = SHORTLIST_MAX_SIZE;
/** Сколько кандидатов обогащается одновременно по умолчанию (бережём лимитер и шлюз). */
export const WEB_ENRICH_CONCURRENCY = 3;
/**
 * Поисков за ход агента в боевой сборке - защита от цикла, а не бюджет (владелец 08.12,
 * patch-142: «убрать лимит», проверка в интернете по всем строкам шорт-листа). Один ход со
 * сборкой шорт-листа: план и searchWeb до 3 + 8, `site:`-обогащение до `WEB_ENRICH_MAX_QUERIES`
 * (10), дополнение строк с других сайтов до 10 x 2, шаг «ещё» до 6, пополнение базы до 4 -
 * около 51; 60 - с запасом на повторный вызов. Обогащение карточек базы этот лимит не тратит
 * (без лимитов за ход с 28.10, решение владельца). Прежние 20 обрывали проверку строк; 60
 * увеличено вдесятеро решением владельца 14.12 (все лимиты чтения и поиска в интернете x10).
 */
export const WEB_SEARCH_PER_TURN_WITH_ENRICH = 600;
/** Бюджет по умолчанию, когда боевая сборка его не задала. */
const DEFAULT_ENRICH_BUDGET: WebEnrichBudget = {
  maxCandidates: WEB_ENRICH_MAX_CANDIDATES,
  maxQueries: WEB_ENRICH_MAX_QUERIES,
  concurrency: WEB_ENRICH_CONCURRENCY,
};
/** Запрос обогащения: страница контактов именно этого сайта. */
const ENRICH_QUERY_TEMPLATE = (domain: string): string => `site:${domain} контакты`;
/** Сколько результатов поиска просим при обогащении. */
const ENRICH_HITS_LIMIT = 5;
/** Сколько названий позиций заявки уходит в запрос извлечения как «искомый товар». */
const PRODUCT_NAMES_MAX = 3;
/** Сколько позиций заявки уходит модели для поиска цен (больше - пустая трата токенов). */
const WEB_ITEMS_MAX = 10;
/** Знаков одного названия товара в запросе извлечения. */
const PRODUCT_NAME_MAX_CHARS = 100;
/** Знаков значения поля формы, отдаваемых планировщику. */
const FIELD_VALUE_MAX_CHARS = 300;
const WHITESPACE_RUN = /\s+/g;

type Log = OrderCalcDeps['log'];

/**
 * Название искомого товара для запроса извлечения: только названия позиций (без количеств,
 * полей формы и данных заказчика), коротко. Пустая заявка - `undefined`.
 */
export function webProductName(itemNames: readonly string[]): string | undefined {
  const names = itemNames
    .map((name) => name.replace(WHITESPACE_RUN, ' ').trim().slice(0, PRODUCT_NAME_MAX_CHARS))
    .filter((name) => name !== '')
    .slice(0, PRODUCT_NAMES_MAX);
  return names.length === 0 ? undefined : names.join('; ');
}

/** Названия позиций заявки для модели: без лишних пробелов, не длиннее предела, не больше N. */
export function webItemNames(itemNames: readonly string[]): string[] {
  return itemNames
    .map((name) => name.replace(WHITESPACE_RUN, ' ').trim().slice(0, PRODUCT_NAME_MAX_CHARS))
    .filter((name) => name !== '')
    .slice(0, WEB_ITEMS_MAX);
}

/** Требования одной позиции для извлечения цен со страницы. */
export interface WebItemRequirements {
  name: string;
  requirements: string;
  /** Названные сотрудником признаки (`traitsOfItem`, те же, что у общей оценки); по ним модель отвечает в `verdicts`. */
  traits?: readonly string[] | undefined;
}

/** Ключ сравнения позиции: без регистра, «ё» как «е». */
function itemKey(name: string): string {
  return name.trim().toLowerCase().replaceAll('ё', 'е');
}

/** Слово названия короче этого не считается названием товара. */
const POSITION_WORD_MIN_CHARS = 3;
/** Длина основы слова позиции: «орехи» и «грецкий орех» сходятся по «орех». */
const POSITION_STEM_CHARS = 4;
/** Сколько букв допускается после основы («мёд» - «медовый», но не «медведь»). */
const POSITION_ENDING_MAX_CHARS = 3;
/** Слова позиции, которые не называют товар. */
const POSITION_STOP_WORDS: ReadonlySet<string> = new Set([
  'банка', 'банки', 'банках', 'упаковка', 'набор', 'штука',
]);

/** Основы слов позиции (по ним цена с названием сорта сводится к позиции заявки). */
function positionStems(name: string): string[] {
  const words = itemKey(name).match(/[а-яa-z]+/gu) ?? [];
  return words
    .filter((word) => word.length >= POSITION_WORD_MIN_CHARS && !POSITION_STOP_WORDS.has(word))
    .map((word) => word.slice(0, POSITION_STEM_CHARS));
}

/** Слово текста подходит основе: начинается с неё, хвост короткий или «ов…» (медовый). */
function wordMatchesStem(word: string, stem: string): boolean {
  if (!word.startsWith(stem)) return false;
  const rest = word.length - stem.length;
  return rest <= POSITION_ENDING_MAX_CHARS || word.startsWith(`${stem}ов`);
}

/**
 * Позиция заявки для цены, у которой модель написала не название позиции, а сорт товара
 * («Донниковый мёд Светлый» при позиции «Мёд»): по словам названия и предложения. Одна позиция
 * в заявке - она и есть; иначе совпадение по основе слова, неоднозначное - не берём.
 */
function positionOfPrice(
  price: { item?: string | undefined; offer?: string | undefined },
  positions: readonly string[],
): string | undefined {
  if (positions.length === 1) return positions[0];
  const words = itemKey(`${price.item ?? ''} ${price.offer ?? ''}`).match(/[а-яa-z]+/gu) ?? [];
  const matched = positions.filter((name) =>
    positionStems(name).some((stem) => words.some((word) => wordMatchesStem(word, stem))),
  );
  return matched.length === 1 ? matched[0] : undefined;
}

/**
 * Цены страницы для кандидата: по позициям заявки (позиция ответа сводится к названию из
 * заявки: точно либо по словам названия и предложения; чужие позиции отбрасываются), иначе
 * прежняя одна цена без позиции. По одной цене на позицию - первая в ответе страницы.
 */
/**
 * Вердикты модели по страницам сайта, проверенные кодом (E1): по каждой позиции один вердикт.
 * Цитата должна буквально быть в текстах страницы, иначе `unknown`; позиции без ответа - тоже
 * `unknown`. Код вердикт по словам не меняет. Ответ без поля `verdicts` - `undefined`: вердикта
 * страницы нет, кандидата оценит общая пачка (не «тот же» молча).
 */
export function pageVerdictsOf(
  facts: WebPageFacts,
  positions: readonly string[],
  pageTexts: readonly string[],
  traitsOf: ReadonlyMap<string, readonly string[]> = new Map(),
): Map<string, CandidateVerdict> | undefined {
  const answered = facts.verdicts;
  if (answered === undefined || positions.length === 0) return undefined;
  const text = pageTexts.join('\n');
  const verdicts = new Map<string, CandidateVerdict>();
  for (const position of positions) {
    const raw = answered.find((entry) => itemKey(entry.item) === itemKey(position));
    const checked =
      raw === undefined
        ? unknownVerdict('site')
        : checkVerdictItem(raw, text, traitsOf.get(position) ?? [], 'site');
    verdicts.set(position, { ...checked, source: 'site' });
  }
  return verdicts;
}

/**
 * Вердикт кандидата по вердиктам его позиций: лучший по рангу (E1), `foreign` - только если чужая
 * каждая позиция. Выбор среди ответов модели, а не новое решение кода.
 */
export function bestPageVerdict(
  verdicts: ReadonlyMap<string, CandidateVerdict>,
): CandidateVerdict | undefined {
  let best: CandidateVerdict | undefined;
  for (const verdict of verdicts.values()) {
    if (best === undefined || verdictRankOf({ verdict }) < verdictRankOf({ verdict: best })) {
      best = verdict;
    }
  }
  return best;
}

/** Сумма в рублях: «1 845 ₽», «683 руб.», «от 500 р.»; группы разрядов - пробелы. */
const SNIPPET_PRICE =
  /(?<![\d.,])(\d{1,3}(?:[\s\u00a0]\d{3})+|\d+)(?:[.,](\d{1,2}))?[\s\u00a0]*(?:₽|руб(?:л(?:ей|я|ь))?\.?|р\.?)(?![а-яёa-z])/giu;
/** Граница фраз сниппета: точка с пробелом и заглавной буквой, перевод строки, разделители. */
const SNIPPET_SEGMENT_SPLIT = /\n|[|•]|(?<=[.!?])\s+(?=[A-ZА-ЯЁ])/u;
/**
 * Что может стоять в той же фразе сразу после суммы: конец, знаки, «за ...» или «/ ...» (единица
 * цены), новая фраза с заглавной буквы. Слово с маленькой буквы («5 рублей нанесение») называет,
 * за что сумма, и это уже не цена самого товара.
 */
const SNIPPET_PRICE_TAIL = /^(?:[\s.,;:!)]*|[\s]*(?:за|\/)[\s\S]*|[\s]+[A-ZА-ЯЁ][\s\S]*)$/u;
/** Предел длины фразы сниппета, которая идёт в предложение (текст для оценки модели). */
const SNIPPET_OFFER_MAX_CHARS = 200;
/** Пометка цены, взятой из сниппета выдачи, а не со страницы. */
// Константа живёт в `candidate-verdict-apply` (там по ней различают подтверждение товара).
export { SNIPPET_PRICE_NOTE };

/**
 * Цена товара из сниппета выдачи (.84, Q4d): когда страница цен не дала. Берётся, только если
 * позиция одна и в сниппете и заголовке ровно одна сумма в рублях (границы слова у «руб», «р»,
 * «₽» своё), не названная «за что-то» словом с маленькой буквы. Несколько разных сумм - цены нет.
 * Связь суммы с товаром по корню слова код не ищет (правил слов нет): «тот же, похожий, чужой»
 * решает оценка кандидатов по тексту фразы (`offer`), бюджет - `withWebBudget`.
 */
export function snippetPricesOf(
  texts: readonly string[],
  positions: readonly string[],
): MarketPriceSample[] {
  // Позиций несколько - к какой относится цена, код не знает: цены нет.
  const [position] = positions;
  if (positions.length !== 1 || position === undefined) return [];
  const found: Array<{ amount: number; segment: string; before: string }> = [];
  for (const segment of texts.flatMap((text) => text.split(SNIPPET_SEGMENT_SPLIT))) {
    for (const match of segment.matchAll(SNIPPET_PRICE)) {
      const whole = (match[1] ?? '').replace(/[\s\u00a0]/gu, '');
      const amount = Number(`${whole}${match[2] === undefined ? '' : `.${match[2]}`}`);
      if (!Number.isFinite(amount) || amount <= 0) continue;
      const index = match.index ?? 0;
      const tail = segment.slice(index + match[0].length);
      // Сумма названа «за что-то» словом с маленькой буквы (нанесение, доставка): не цена товара.
      if (!SNIPPET_PRICE_TAIL.test(tail)) return [];
      found.push({ amount, segment, before: segment.slice(0, index).trimEnd().toLowerCase() });
    }
  }
  // Несколько разных сумм в одном сниппете: чья из них цена товара, код не решает - цены нет.
  const first = found[0];
  if (first === undefined || found.some((item) => item.amount !== first.amount)) return [];
  return [
    {
      item: position,
      offer: first.segment.replace(WHITESPACE_RUN, ' ').trim().slice(0, SNIPPET_OFFER_MAX_CHARS),
      amount: first.amount,
      currency: 'RUB',
      note: SNIPPET_PRICE_NOTE,
      // Товар по сниппету не проверен страницей: «тот же» снимет пометку вердикт строки, а
      // чужой товар (цена соседнего, услуга) убирает та же оценка кандидатов по тексту `offer`.
      approximate: true as const,
      ...(first.before.endsWith('от') ? { qualifier: 'from' as const } : {}),
    },
  ];
}

export function webPricesFields(
  facts: WebPageFacts,
  positions: readonly string[],
  /** Вердикты страницы по позициям (`pageVerdictsOf`); нет - цена без вердикта, как ответила. */
  verdicts: ReadonlyMap<string, CandidateVerdict> | undefined = undefined,
  /** Тексты страницы: по ним проверяется, названа ли единица у суммы «от N». */
  pageTexts: readonly string[] = [],
): Pick<SupplierCandidate, 'webPrice' | 'webPrices'> {
  const byKey = new Map(positions.map((name) => [itemKey(name), name]));
  const taken = new Set<string>();
  // Минимальная сумма заказа, прочитанная как цена, ценой не является (пакет 224).
  const named = withoutMinOrderPrices(facts.prices ?? [], pageTexts);
  const prices = named.flatMap((price) => {
    const item =
      (price.item === undefined ? undefined : byKey.get(itemKey(price.item))) ??
      positionOfPrice(price, positions);
    if (item === undefined || taken.has(item)) return [];
    taken.add(item);
    // .83 (E1): «тот же / похожий / чужой» решает вердикт модели по странице, а не слова
    // названия. Нет вердикта (ответ прежней формы) - цена как ответила страница: оценку даст
    // общая пачка.
    const verdict = verdicts?.get(item);
    if (verdict === undefined) return [{ ...price, item }];
    // Чужое (другой товар, услуга, статья, категория сайта) цены в список не даёт.
    if (verdict.verdict === 'foreign') return [];
    if (verdict.verdict === 'same') {
      const { approximate: _approximate, ...exact } = price;
      return [{ ...exact, item }];
    }
    // Похожий - причина отличия от модели; `unknown` - честная формулировка (E9).
    const gradeReason =
      verdict.verdict === 'similar'
        ? (verdict.differs ?? UNKNOWN_VERDICT_TEXT)
        : UNKNOWN_VERDICT_TEXT;
    return [{ ...price, item, approximate: true as const, similar: true as const, gradeReason }];
  });
  // Сумма стоит после «от», а «за шт» рядом нет: единицу назвала модель, страница её не называет.
  // Цена показывается как «от N» без единицы и в сравнение цен не входит (есть признак «от»).
  const checked = prices.map((price): typeof price => {
    if (!unitUnclearOnPage(price.amount, pageTexts)) return price;
    const { unit: _unit, ...rest } = price;
    const note =
      price.note === undefined ? UNIT_UNCLEAR_NOTE : `${UNIT_UNCLEAR_NOTE}; ${price.note}`;
    return { ...rest, qualifier: 'from' as const, note };
  });
  if (checked.length > 0) return { webPrices: checked };
  const [single] =
    facts.price === undefined ? [] : withoutMinOrderPrices([facts.price], pageTexts);
  return single === undefined ? {} : { webPrice: single };
}

/** Выполнить вызов модели с пределом ожидания; по таймауту запрос отменяется. */
export async function withTimeout<T>(
  run: (signal: AbortSignal) => Promise<T>,
  outer: AbortSignal | undefined,
  /** Предел ожидания; проверка цен большой пачкой передаёт свой, остальные - общий. */
  timeoutMs: number = WEB_MODEL_TIMEOUT_MS,
): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(new Error('web_model_timeout')),
    timeoutMs,
  );
  const onOuter = (): void => controller.abort(outer?.reason);
  // .84: ход уже отменён к началу - события abort не будет, ждать предел модели незачем.
  if (outer?.aborted === true) {
    clearTimeout(timer);
    throw outer.reason instanceof Error ? outer.reason : new Error('aborted');
  }
  outer?.addEventListener('abort', onOuter, { once: true });
  try {
    return await run(controller.signal);
  } finally {
    clearTimeout(timer);
    outer?.removeEventListener('abort', onOuter);
  }
}

/**
 * Код ошибки для журнала (без текста: в нём могли быть данные заявки). Негодный ответ модели
 * после повтора - его код (`answer_repetitive`, `truncated`, `schema`...), а не имя класса.
 */
export function codeOf(error: unknown): string {
  if (error instanceof ModelAnswerError) return error.last.code;
  // Доменная ошибка: её код (`unavailable`, `timeout`...), а не имя класса `DomainError`: по имени
  // сбой транспорта нельзя было отличить от других причин (журнал 10:28, 5 сбоев подряд).
  if (isDomainError(error)) return error.code;
  return error instanceof Error ? error.name : 'unexpected';
}

/**
 * Поля журнала по сбою вызова модели: код и, у негодного ответа, причина остановки, длина
 * ответа, путь первой ошибки схемы и число попыток (patch-142). Текста ответа нет.
 */
export function failureFields(error: unknown): Record<string, string | number> {
  return error instanceof ModelAnswerError ? modelAnswerLogFields(error) : { code: codeOf(error) };
}

/**
 * Проверка запросов модели кодом: строки, без пробельных повторов, не длиннее предела,
 * без ПДн и токенов (`externalQueryProblem`), без повторов; остаётся не больше трёх.
 */
/** Предел запросов сильной модели на заявку: не выше этого, что бы ни вернул адаптер. */
const WEB_PLAN_STRONG_CEILING = 12;

/** Ответ сильной модели `{queries, max}` или `null`, если это обычный список. */
function strongPlanOf(raw: unknown): { queries: unknown; max: number } | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const { queries, max } = raw as { queries?: unknown; max?: unknown };
  if (typeof max !== 'number' || !Number.isInteger(max) || max < 1) return null;
  return { queries, max: Math.min(max, WEB_PLAN_STRONG_CEILING) };
}

export function validateWebQueries(raw: unknown, max: number = WEB_PLAN_MAX_QUERIES): string[] {
  if (!Array.isArray(raw)) return [];
  const result: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const query = item.replace(WHITESPACE_RUN, ' ').trim();
    const key = query.toLowerCase();
    if (query === '' || seen.has(key) || externalQueryProblem(query) !== null) continue;
    seen.add(key);
    result.push(query);
    if (result.length >= max) break;
  }
  return result;
}

/** Слова, по которым запрос уже говорит о сувенирах и корпоративных подарках. */
const SOUVENIR_CONTEXT = /сувенир|подар|рекламн|корпоратив|промо/iu;
/** Смысловая опора запроса: многозначное слово («обвес», «пин») читается как сувенир (R8). */
export const SOUVENIR_CONTEXT_WORDS = 'сувенирная продукция';
/** Сколько букв города достаточно, чтобы узнать его в другой падежной форме. */
const CITY_STEM_CHARS = 5;

/**
 * Опорные слова запросов: (1) смысл сувениров и корпоративных подарков, если запрос его не
 * называет (R8: «обвесы» - не автотюнинг, «подвесы» - не мебельная фурнитура); (2) город из
 * критериев, когда сотрудник просит только свой город или только интернет (R6). Запрос не
 * удлиняется сверх предела; не прошедший проверку остаётся прежним.
 */
export function withQueryContext(queries: readonly string[], request: PurchaseRequest): string[] {
  const criteria = request.items.map((item) => item.criteria).find((c) => c?.city !== undefined);
  const city = criteria?.cityOnly === true || criteria?.webOnly === true ? criteria?.city : undefined;
  return queries.map((query) => {
    let result = query;
    const extend = (extra: string): void => {
      const next = `${result} ${extra}`;
      if (externalQueryProblem(next) === null) result = next;
    };
    if (!SOUVENIR_CONTEXT.test(result) && isShortQuery(result)) extend(SOUVENIR_CONTEXT_WORDS);
    if (city !== undefined && !result.toLowerCase().includes(cityStem(city))) extend(city);
    return result;
  });
}

/** Служебные слова запроса, которые предмет не уточняют. */
const QUERY_NOISE = new Set(['оптом', 'купить', 'цена', 'цены', 'заказать']);
/** Короткий запрос (до трёх слов предмета) многозначен; длинный уже уточнён материалом и т. п. */
const SHORT_QUERY_MAX_WORDS = 3;

function isShortQuery(query: string): boolean {
  const words = query.toLowerCase().split(/\s+/u).filter((word) => !QUERY_NOISE.has(word));
  return words.length <= SHORT_QUERY_MAX_WORDS;
}

function cityStem(city: string): string {
  return city.toLowerCase().slice(0, CITY_STEM_CHARS);
}

/**
 * Позиция заявки для модели (составитель запросов, сводка выдачи, классификатор): название,
 * требования (через проверку на ПДн) и признаки из критериев заявки с уточнениями - те же, что
 * берёт оценка кандидатов (`traitsOfItem`), без требований, они идут отдельным полем.
 */
export function planItemOf(item: PurchaseRequest['items'][number]): WebPlanItem {
  // Требования идут тем же путём, что и название: проверка на ПДн, затем шлюз.
  const requirements = requirementsForModel(item.requirements);
  const traits = traitsOfItem({ ...item, requirements: undefined });
  const { city, maxPrice } = item.criteria ?? {};
  return {
    name: item.name,
    ...(item.quantity === undefined ? {} : { quantity: item.quantity }),
    unit: item.unit,
    ...(requirements === undefined ? {} : { requirements }),
    ...(traits.length === 0 ? {} : { traits }),
    ...(city === undefined ? {} : { city }),
    ...(maxPrice === undefined ? {} : { maxPrice }),
  };
}

/**
 * Веб-запросы по заявке и полям формы. Нет составителя, сбой модели или все запросы не
 * прошли проверку - `null`: вызывающий код берёт прежние запросы по названиям позиций.
 */
export async function planWebQueries(
  deps: OrderCalcDeps,
  request: PurchaseRequest,
  signal: AbortSignal | undefined,
): Promise<string[] | null> {
  return planQueries(deps, request, signal, undefined);
}

/** Сколько прежних запросов показываем модели при повторе. */
const WEB_RETRY_AVOID_MAX = 10;
/** Сколько запросов даёт повтор поиска: поиск платный. */
export const WEB_RETRY_MAX_QUERIES = 2;

/** Ключ запроса для сравнения с прежними: без регистра, знаков, служебных слов и опоры смысла. */
function queryKey(query: string): string {
  const context = new Set(SOUVENIR_CONTEXT_WORDS.split(' '));
  return (query.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])
    .filter((word) => !QUERY_NOISE.has(word) && !context.has(word))
    .sort()
    .join(' ');
}

/**
 * Повтор поиска, когда все найденные сайты отвергнуты (R7): другие слова для того же предмета, смысл
 * сувениров, город из критериев, для просьбы об изготовителе - слова производства. Запрос,
 * повторяющий уже выполненный (после нормализации), отбрасывается. `null` - других слов нет
 * (повтора не будет, ответ честный) или нет планировщика.
 */
export async function planRetryWebQueries(
  deps: OrderCalcDeps,
  request: PurchaseRequest,
  usedQueries: readonly string[],
  signal: AbortSignal | undefined,
): Promise<string[] | null> {
  const planned = await planQueries(deps, request, signal, usedQueries);
  if (planned === null) return null;
  const used = new Set(usedQueries.map(queryKey));
  const fresh = planned.filter((query) => {
    const key = queryKey(query);
    if (used.has(key)) return false;
    used.add(key);
    return true;
  });
  return fresh.length === 0 ? null : fresh.slice(0, WEB_RETRY_MAX_QUERIES);
}

async function planQueries(
  deps: OrderCalcDeps,
  request: PurchaseRequest,
  signal: AbortSignal | undefined,
  avoid: readonly string[] | undefined,
): Promise<string[] | null> {
  const planner = deps.webQueryPlanner;
  if (planner === undefined) return null;
  try {
    const completeness = await loadCompleteness(deps, request.id);
    const fields = Object.fromEntries(
      Object.entries(completeness?.values ?? {}).map(([key, value]) => [
        key,
        value.slice(0, FIELD_VALUE_MAX_CHARS),
      ]),
    );
    const makerAsk = request.items.some((item) => item.makerAsk === true);
    const raw = await withTimeout(
      (inner) =>
        planner.plan(
          {
            items: request.items.map(planItemOf),
            ...(completeness === null ? {} : { kind: completeness.kind }),
            fields,
            ...(avoid === undefined ? {} : { avoid: avoid.slice(0, WEB_RETRY_AVOID_MAX) }),
            ...(makerAsk && avoid !== undefined ? { makerAsk: true as const } : {}),
          },
          { signal: inner },
        ),
      signal,
    );
    // .84 (F20): сильная модель отдаёт {queries, max} (до 6 на позицию), основная - массив (3).
    const strong = strongPlanOf(raw);
    const list: unknown = strong === null ? raw : strong.queries;
    const queries = withQueryContext(
      validateWebQueries(list, strong === null ? WEB_PLAN_MAX_QUERIES : strong.max),
      request,
    );
    deps.log?.('web_query_plan', {
      proposed: Array.isArray(list) ? list.length : 0,
      kept: queries.length,
      retry: avoid !== undefined,
    });
    return queries.length === 0 ? null : queries;
  } catch (error) {
    deps.log?.('web_query_plan_failed', { code: codeOf(error) });
    return null;
  }
}

/**
 * Запрос обогащения `site:<регистрируемый домен> контакты`. Не по заголовку: заголовок
 * приводит на чужие сайты и маркетплейсы, а `site:` держит поиск на самом поставщике.
 * Проверка - `siteScopedQueryProblem`, а не `externalQueryProblem`: последняя принимает
 * любой реальный домен за ссылку. Небезопасный запрос (домен с ИНН/телефоном, длина) или
 * нет домена - null, поиск без обогащения.
 */
export function enrichmentQuery(url: string): { query: string; domain: string } | null {
  const domain = registrableDomain(url);
  if (domain === '') return null;
  const query = ENRICH_QUERY_TEMPLATE(domain);
  return siteScopedQueryProblem(query, domain) === null ? { query, domain } : null;
}

/**
 * Веб-кандидат с отметкой, какие его поля взяты из интернета. Всё, что есть у кандидата
 * `searchWeb`, найдено в сети (заголовок выдачи, страница, поиск по сайту), поэтому отметка
 * ставится здесь, один раз, а показ шорт-листа её только читает (п.6 доработок 08.11).
 */
export function markWebFields(candidate: SupplierCandidate): SupplierCandidate {
  const webFields = webFieldsOfCandidate(candidate);
  return webFields.length === 0 ? candidate : { ...candidate, webFields };
}

/** Кандидат и страница, по которой он найден. */
export interface WebFound {
  candidate: SupplierCandidate;
  hit: WebSearchHit;
}

/** Найденное на страницах: адрес кандидата -> поля. */
type WebFacts = Map<string, Partial<SupplierCandidate>>;

/**
 * Ход обогащения: вызывающий код видит найденное, даже если не дождался конца (вышло время
 * хода). `pending` - адреса, которые ещё не проверены; нет - чтение не начиналось.
 */
export interface WebEnrichProgress {
  facts: WebFacts;
  pending?: Set<string> | undefined;
}

/** Кандидаты с найденными полями, в прежнем порядке. */
export function applyWebFacts(
  found: readonly WebFound[],
  facts: Readonly<WebFacts>,
): SupplierCandidate[] {
  return found.map(({ candidate, hit }) => {
    const own = facts.get(hit.url);
    // .84 (F15): город кандидата - из извлечения; нет его (сбой извлечения, кандидат вне бюджета
    // обогащения) - из адреса «г. <город>» в заголовке и сниппете выдачи, разбором кода. Адреса
    // нет - поля нет: строка честно «город не подтверждён», угадывания нет.
    const city =
      own?.city ??
      candidate.city ??
      parseWebPageFacts(extractWebPageFactsByCode([hit.title, hit.snippet], hit.url)).city;
    return { ...candidate, ...own, ...(city === undefined ? {} : { city }) };
  });
}

/**
 * Обогащение веб-кандидатов, попавших в показ: дополнительный поиск `site:<домен> контакты`
 * (общий лимитер и аудит; только если чтение страницы не дало город и контакты),
 * тексты страницы (фрагмент, сводка, фрагменты того же сайта) - модели,
 * ответ проверяет код (`parseWebPageFacts`). Нет сведения - поле не заполняется («не
 * указано» в шорт-листе). Сбой любого шага (лимит, модель) кандидата не убирает и другим
 * не мешает. Бюджет заявки - `deps.webEnrichBudget`: кандидатов не больше `maxCandidates`,
 * поисков не больше `maxQueries`; кому поиска не досталось, тому остаются фрагмент и заголовок.
 * Стоимость: до `maxQueries` поисков на заявку (10 USD за 1000 -> до 0,1 USD при 10).
 * Возвращает кандидатов в прежнем порядке.
 */
export async function enrichWebCandidates(
  deps: OrderCalcDeps,
  context: ToolContext,
  found: readonly WebFound[],
  items: readonly string[] = [],
  itemRequirements: readonly WebItemRequirements[] = [],
  progress: WebEnrichProgress = { facts: new Map() },
): Promise<SupplierCandidate[]> {
  const positions = webItemNames(items);
  // Требования только тех позиций, что остались после усечения списка названий.
  const needs = itemRequirements.flatMap(({ name, requirements }) => {
    const [item] = webItemNames([name]);
    return item !== undefined && positions.includes(item) && requirements !== ''
      ? [{ item, requirements }]
      : [];
  });
  // Признаки, названные сотрудником, - по ним модель отвечает в вердикте (E1).
  const traitsOf = new Map<string, readonly string[]>();
  const itemTraits = itemRequirements.flatMap(({ name, traits }) => {
    const [item] = webItemNames([name]);
    if (item === undefined || !positions.includes(item) || (traits ?? []).length === 0) return [];
    traitsOf.set(item, traits ?? []);
    return [{ item, traits: [...(traits ?? [])] }];
  });
  const productField = {
    ...(positions.length === 0 ? {} : { items: positions }),
    ...(needs.length === 0 ? {} : { itemRequirements: needs }),
    ...(itemTraits.length === 0 ? {} : { itemTraits }),
  };
  const enricher = deps.webEnricher;
  if (enricher === undefined) return found.map((item) => item.candidate);
  const log: Log = deps.log;
  const budget = deps.webEnrichBudget ?? DEFAULT_ENRICH_BUDGET;
  // Лучшие кандидаты по релевантности, без повторов по адресу страницы.
  const targets: WebFound[] = [];
  const seenUrls = new Set<string>();
  for (const item of [...found].sort((a, b) => b.candidate.score - a.candidate.score)) {
    if (targets.length >= budget.maxCandidates) break;
    if (seenUrls.has(item.hit.url)) continue;
    seenUrls.add(item.hit.url);
    targets.push(item);
  }
  const enriched = progress.facts;
  const pending = new Set(targets.map(({ hit }) => hit.url));
  progress.pending = pending;
  let limited = false;
  let queriesLeft = budget.maxQueries;
  await mapPool(targets, budget.concurrency, async ({ candidate, hit }) => {
    const texts = [hit.title, hit.snippet];
    // Страница сайта читается ПЕРВОЙ: она дешевле и точнее второго поиска; поиск (дорогой)
    // нужен, только если по странице не заполнены город и контакты. Сбой чтения даёт [] -
    // прежнее поведение. Тексты страницы идут лишь в extract, не в модель агента.
    const pageTexts = await readCandidatePageTexts(
      deps,
      context,
      hit.url,
      positions.length === 0 ? undefined : { words: positions, hintUrl: hit.url },
    );
    let pageRaw: unknown;
    let pageCovers = false;
    if (pageTexts.length > 0) {
      texts.push(...pageTexts);
      try {
        const early = texts.filter((text) => text.trim() !== '');
        pageRaw = await withTimeout(
          (signal) =>
            enricher.extract(
              { name: candidate.name, url: hit.url, texts: early, ...productField },
              { signal },
            ),
          context.signal,
        );
        const pageFacts = parseWebPageFacts(pageRaw);
        pageCovers = pageFactsCoverKeyFields(pageFacts);
      } catch (error) {
        log?.('web_enrich_model_failed', { code: codeOf(error) });
      }
    }
    const search = enrichmentQuery(hit.url);
    if (search !== null && !limited && !pageCovers && queriesLeft > 0) {
      // Счётчик списывается до await: параллельные кандидаты не превысят бюджет заявки.
      queriesLeft -= 1;
      try {
        const outcome = await runTurnWebSearch(deps, context, search.query, {
          limit: ENRICH_HITS_LIMIT,
          siteDomain: search.domain,
        });
        texts.push(outcome.summary);
        const domain = registrableDomain(hit.url);
        for (const other of outcome.hits) {
          if (domain !== '' && registrableDomain(other.url) === domain) texts.push(other.snippet);
        }
      } catch (error) {
        // Лимит поиска исчерпан: дальше не ходим, но уже найденное обогащаем по фрагментам.
        if (isWebSearchLimited(error)) limited = true;
        log?.('web_enrich_search_failed', { code: codeOf(error) });
      }
    }
    const allTexts = texts.filter((text) => text.trim() !== '');
    try {
      // Страница уже закрыла ключевые поля - повторный вызов модели не нужен.
      const raw = pageCovers
        ? pageRaw
        : await withTimeout(
            (signal) =>
              enricher.extract(
                { name: candidate.name, url: hit.url, texts: allTexts, ...productField },
                { signal },
              ),
            context.signal,
          );
      const facts = parseWebPageFacts(raw);
      const contacts = webContactsLine(facts);
      // Вердикты страницы пришли в том же ответе, что цена и контакты: отдельного вызова нет.
      // Цитата сверяется с текстами, которые видела модель (`allTexts`).
      const verdicts = pageVerdictsOf(facts, positions, allTexts, traitsOf);
      const siteVerdict = verdicts === undefined ? undefined : bestPageVerdict(verdicts);
      const pageFields = webPricesFields(facts, positions, verdicts, allTexts);
      // .84 (Q4d): страница цен не дала и не назвала товар чужим - цена товара из сниппета выдачи.
      const fromSnippet =
        pageFields.webPrices === undefined &&
        pageFields.webPrice === undefined &&
        siteVerdict?.verdict !== 'foreign'
          ? withoutMinOrderPrices(snippetPricesOf([hit.title, hit.snippet], positions), allTexts)
          : [];
      const priceFields = fromSnippet.length > 0 ? { webPrices: fromSnippet } : pageFields;
      // Модель могла вернуть заметку не о сроке («ожидалась в сентябре 2025») - не показываем.
      const leadTime = leadTimeOrUndefined(facts.leadTime, deps.clock.now());
      // Только счётчики, без текстов: видно, вернула ли модель цены и сколько отбросил код
      // при сведении к позициям заявки (орехи-оптом.рф, 29.10 - цены «пропали» без следа).
      log?.('web_enrich_prices', {
        returned: facts.prices?.length ?? 0,
        kept: priceFields.webPrices?.length ?? 0,
        single: facts.price !== undefined,
        pages: pageTexts.length,
      });
      enriched.set(hit.url, {
        ...(facts.city === undefined ? {} : { city: facts.city }),
        ...(contacts === undefined ? {} : { contacts }),
        ...(leadTime === undefined ? {} : { leadTime }),
        ...priceFields,
        ...(siteVerdict === undefined ? {} : { siteVerdict }),
      });
    } catch (error) {
      log?.('web_enrich_model_failed', { code: codeOf(error) });
    }
    // Прерванный по времени кандидат остаётся непроверенным: это не «на сайте ничего нет».
    if (context.signal?.aborted !== true) pending.delete(hit.url);
  });
  return applyWebFacts(found, enriched);
}
