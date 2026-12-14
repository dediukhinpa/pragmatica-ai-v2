import { z } from 'zod';
import { sanitizeWebPageText } from '@business-ai/core';
import type { ToolContext, WebPage } from '@business-ai/core';
import type { OrderCalcDeps } from './agents/order-calc/deps';
import { failureFields, withTimeout } from './agents/order-calc/web-enrichment';
import { MAX_ANALYTICS_LENGTH } from './kit/domain/supplier-card-full';
import {
  SUPPLIER_DIGEST_LABELS,
  SUPPLIER_DIGEST_SECTIONS,
  type SupplierDigestSection,
} from './kit/domain/supplier-digest';
import { SENTENCE_BREAK, isAboutPerson } from './page-sentences';
import { labelled } from './chat-layout';

/**
 * Краткая сводка о поставщике при пополнении базы (доработки 01.12.2026, п.5): чем занимается,
 * производство и технологии, цены, скидки и акции, плюсы, риски и чего не нашли.
 *
 * Как обеспечена опора на страницы. Модель не пишет утверждений, а выбирает дословные цитаты и
 * раздел. Код сверяет цитату с текстом ИМЕННО того источника, на который она ссылается, по
 * границам слов, и не берёт обрывок, рядом с которым осталось отрицание («собственное
 * производство отсутствует»). Адрес страницы и дату просмотра подставляет код. Раздел без
 * принятой цитаты попадает в «Не нашли». Пересказа намеренно нет: проверить по странице можно
 * только дословный текст.
 *
 * ПДн: предложения о людях выбрасываются, телефоны, почты, ФИО и адреса вырезаются всегда, при
 * любом режиме `WEB_PAGE_PII_STRIP`; сбой очистки страницу исключает. Сверка идёт по тому же
 * очищенному тексту, поэтому вырезанное в сводку вернуться не может.
 */

/** Сколько страниц идёт в сводку и сколько знаков каждой видит модель. */
export const DIGEST_SOURCES_MAX = 6;
export const DIGEST_SOURCE_MAX_CHARS = 5_000;
/** Цитат на раздел. */
export const DIGEST_QUOTES_PER_SECTION = 2;
/** Границы длины цитаты, знаков: короче - ни о чём, длиннее - уже не кратко. */
export const DIGEST_QUOTE_MIN_CHARS = 10;
export const DIGEST_QUOTE_MAX_CHARS = 240;
/** Адрес длиннее в сводку не помещается: такая страница источником не служит. */
const SOURCE_URL_MAX_CHARS = 300;
/** Дата: первые десять знаков ISO-времени (ГГГГ-ММ-ДД). */
const ISO_DATE_CHARS = 10;

/** Разделы, в которых цитата обязана содержать число (цена, размер скидки). */
const SECTIONS_WITH_NUMBER: ReadonlySet<SupplierDigestSection> = new Set(['prices']);
/**
 * Отрицание рядом с цитатой меняет её смысл: «не производим» нельзя сократить до «производим»,
 * а «производство отсутствует» - до «производство».
 */
const NEGATION = new RegExp(
  '(?<![\\p{L}])(?:не|нет|без|ни|кроме|нельзя|отсутств\\p{L}*|невозможн\\p{L}*|' +
    'недоступн\\p{L}*|прекра[щт]\\p{L}*|закрыт\\p{L}*)(?![\\p{L}])',
  'iu',
);
/** Сколько соседних слов с каждой стороны проверяется (в пределах части предложения). */
const NEGATION_WORDS = 3;
/** Знаки, на которых кончается часть предложения. */
const CLAUSE_BREAK = /[.,;:!?()«»"–—]/u;
/** Пометки очистки, ссылки и почта: в цитате их быть не должно. */
const FORBIDDEN_IN_QUOTE = /\[[^\]]*\]|https?:\/\/|www\.|@/iu;

const answerSchema = z.object({ items: z.array(z.unknown()) });
const itemSchema = z.object({
  section: z.enum(SUPPLIER_DIGEST_SECTIONS),
  source: z.number().int().positive(),
  quote: z.string(),
});

/** Источник сводки: номер, адрес страницы и очищенный текст. */
export interface DigestSource {
  number: number;
  url: string;
  text: string;
}

/** Принятая цитата. */
export interface DigestQuote {
  section: SupplierDigestSection;
  source: number;
  quote: string;
}

function flat(text: string): string {
  return text.replace(/\s+/gu, ' ').trim();
}

/** Текст страницы для модели и сверки; null - показывать нечего или очистка не сработала. */
function cleanPageText(text: string): string | null {
  const sentences = text
    .split(SENTENCE_BREAK)
    .filter((sentence) => sentence.trim() !== '' && !isAboutPerson(sentence));
  try {
    const clean = flat(sanitizeWebPageText(sentences.join('\n')).text);
    return clean === '' ? null : clean.slice(0, DIGEST_SOURCE_MAX_CHARS);
  } catch {
    // Очистка не сработала: страница модели не уходит и источником не служит.
    return null;
  }
}

/** Источники сводки по страницам: без повторов адреса, с номерами по порядку. */
export function digestSources(pages: readonly Pick<WebPage, 'url' | 'text'>[]): DigestSource[] {
  const result: DigestSource[] = [];
  const seen = new Set<string>();
  for (const page of pages) {
    if (result.length >= DIGEST_SOURCES_MAX) break;
    if (seen.has(page.url) || page.url.length > SOURCE_URL_MAX_CHARS) continue;
    seen.add(page.url);
    const text = cleanPageText(page.text);
    if (text !== null) result.push({ number: result.length + 1, url: page.url, text });
  }
  return result;
}

const isWordChar = (char: string | undefined): boolean =>
  char !== undefined && /[\p{L}\p{N}]/u.test(char);

/** Отрицание среди соседних слов той же части предложения слева или справа от цитаты. */
function negatedNearby(before: string, after: string): boolean {
  const left = before.split(CLAUSE_BREAK).at(-1) ?? '';
  const right = after.split(CLAUSE_BREAK)[0] ?? '';
  const near = [
    ...left.trim().split(' ').slice(-NEGATION_WORDS),
    ...right.trim().split(' ').slice(0, NEGATION_WORDS),
  ];
  return near.some((word) => NEGATION.test(word));
}

/** Цитата стоит в тексте целыми словами, и рядом с ней не осталось отрицания. */
function quoteStands(text: string, quote: string): boolean {
  for (let at = text.indexOf(quote); at >= 0; at = text.indexOf(quote, at + 1)) {
    const end = at + quote.length;
    const cutsWord =
      (isWordChar(quote[0]) && isWordChar(text[at - 1])) ||
      (isWordChar(quote.at(-1)) && isWordChar(text[end]));
    if (!cutsWord && !negatedNearby(text.slice(0, at), text.slice(end))) return true;
  }
  return false;
}

/**
 * Проверить ответ модели: раздел из списка, источник из присланных, цитата дословно стоит в
 * этом источнике и не содержит ПДн, контактов и ссылок. Всё остальное отбрасывается.
 */
export function acceptQuotes(raw: unknown, sources: readonly DigestSource[]): DigestQuote[] {
  const answer = answerSchema.safeParse(raw);
  if (!answer.success) return [];
  const result: DigestQuote[] = [];
  for (const value of answer.data.items) {
    const item = itemSchema.safeParse(value);
    if (!item.success) continue;
    const { section, source } = item.data;
    const quote = flat(item.data.quote);
    const text = sources.find((candidate) => candidate.number === source)?.text;
    if (text === undefined) continue;
    if (quote.length < DIGEST_QUOTE_MIN_CHARS || quote.length > DIGEST_QUOTE_MAX_CHARS) continue;
    if (FORBIDDEN_IN_QUOTE.test(quote) || isAboutPerson(quote)) continue;
    if (SECTIONS_WITH_NUMBER.has(section) && !/\d/u.test(quote)) continue;
    if (!quoteStands(text, quote)) continue;
    const sameSection = result.filter((known) => known.section === section);
    if (sameSection.length >= DIGEST_QUOTES_PER_SECTION) continue;
    if (result.some((known) => known.quote === quote)) continue;
    result.push({ section, source, quote });
  }
  return result;
}

/** Собрать текст сводки; ссылки и дату подставляет код. */
function renderDigest(
  query: string,
  quotes: readonly DigestQuote[],
  sources: readonly DigestSource[],
  date: string,
  pagesRead: number,
): string {
  const bySection = SUPPLIER_DIGEST_SECTIONS.map((section) => ({
    label: SUPPLIER_DIGEST_LABELS[section],
    items: quotes.filter((quote) => quote.section === section),
  }));
  const missing = bySection.filter((part) => part.items.length === 0).map((part) => part.label);
  const used = sources.filter((source) => quotes.some((quote) => quote.source === source.number));
  return [
    `Сводка по запросу «${query}» (цитаты со страниц, проверьте перед решением):`,
    ...bySection
      .filter((part) => part.items.length > 0)
      .flatMap((part) =>
        labelled(
          part.label,
          part.items.map((item) => `«${item.quote}» [${item.source}]`),
        ),
      ),
    ...(missing.length === 0 ? [] : [`Не нашли: ${missing.join(', ')}.`]),
    ...(used.length === 0
      ? [`Просмотрено страниц: ${pagesRead}, дата ${date}.`]
      : [`Источники, просмотрены ${date}:`, ...used.map((item) => `[${item.number}] ${item.url}`)]),
  ].join('\n');
}

/**
 * Сводка целиком в пределах поля карточки. Не помещается - убираются последние цитаты, а не
 * обрезается текст: обрезанная ссылка или цитата ни на что бы не опиралась. `pagesRead` -
 * сколько страниц реально прочитано (patch-150: схема v2 читает больше, чем отдаёт модели
 * источников); нет - число источников, как раньше. Меньше числа источников не бывает.
 */
export function buildDigestText(
  query: string,
  accepted: readonly DigestQuote[],
  sources: readonly DigestSource[],
  date: string,
  pagesRead?: number,
): string {
  const quotes = [...accepted];
  const read = Math.max(pagesRead ?? 0, sources.length);
  let text = renderDigest(query, quotes, sources, date, read);
  while (text.length > MAX_ANALYTICS_LENGTH && quotes.length > 0) {
    quotes.pop();
    text = renderDigest(query, quotes, sources, date, read);
  }
  return text;
}

/**
 * Сводка о поставщике по прочитанным страницам. `undefined` - сводки нет: флаг выключен,
 * страниц нет или модель не ответила. Сбой сводки поиску кандидатов не мешает.
 */
export async function buildSupplierDigest(
  deps: OrderCalcDeps,
  context: ToolContext,
  input: {
    name: string;
    query: string;
    pages: readonly Pick<WebPage, 'url' | 'text'>[];
    /** Сколько страниц реально прочитано (patch-150); нет - число источников. */
    pagesRead?: number;
  },
): Promise<string | undefined> {
  const digester = deps.supplierDigester;
  if (digester === undefined) return undefined;
  const sources = digestSources(input.pages);
  if (sources.length === 0) return undefined;
  let raw: unknown;
  try {
    raw = await withTimeout(
      (signal) =>
        digester.digest(
          {
            query: input.query,
            name: input.name,
            sources: sources.map(({ number, text }) => ({ number, text })),
          },
          { signal },
        ),
      context.signal,
    );
  } catch (error) {
    // Отмена хода - не сбой модели: её нельзя глотать.
    if (context.signal?.aborted === true) throw error;
    // Негодный ответ модели (цикл, обрыв, не та форма после повтора) - код, причина остановки,
    // длина и путь ошибки схемы; прочие сбои - имя ошибки.
    deps.log?.('supplier_digest_failed', failureFields(error));
    return undefined;
  }
  if (!answerSchema.safeParse(raw).success) {
    // Неразобранный ответ - не «ничего не нашли»: такой вывод был бы ложным.
    deps.log?.('supplier_digest_failed', { code: 'answer_unparsed' });
    return undefined;
  }
  const quotes = acceptQuotes(raw, sources);
  deps.log?.('supplier_digest', { sources: sources.length, quotes: quotes.length });
  const date = deps.clock.now().toISOString().slice(0, ISO_DATE_CHARS);
  return buildDigestText(input.query, quotes, sources, date, input.pagesRead);
}
