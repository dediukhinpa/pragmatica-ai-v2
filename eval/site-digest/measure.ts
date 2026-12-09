import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { z } from 'zod';

import {
  DirectWebPageReader,
  HeuristicTokenEstimator,
  HttpEmbedder,
  type FetchFn,
} from '@business-ai/adapters';
import type { Embedder, WebPage } from '@business-ai/core';

import { xmlAsTextTransport } from '../../src/adapters/decoding-web-page-reader';
import { DIGEST_PAGES_SYSTEM_PROMPT } from '../../src/adapters/digest-page-picker-model';
import type {
  DigestNextPicker,
  DigestPagePickInput,
  DigestPagePicker,
} from '../../src/supplier-digest-v2';
import { REASONING_BODIES } from '../model-answers/measure';

import { codeOf, withTimeout } from '../../src/agents/order-calc/web-enrichment';
import { DIGEST_SYSTEM_PROMPT } from '../../src/kit/adapters/litellm/web-candidate-model';
import {
  SUPPLIER_DIGEST_SECTIONS,
  type SupplierDigestSection,
} from '../../src/kit/domain/supplier-digest';
import type { SupplierDigester } from '../../src/kit/ports/web-candidate-model';
import {
  DIGEST_SOURCES_MAX,
  acceptQuotes,
  buildDigestText,
  digestSources,
  type DigestQuote,
  type DigestSource,
} from '../../src/supplier-digest';
import { deriveDiscoveredFacts } from '../../src/supplier-discovery';
import { SITES_FILE, loadPages, loadText, siteDir } from './corpus';
import { flatText, loadEtalon, type Etalon } from './etalon';
import { costOf, loadTariff, UsageMeter, type ModelTariff } from './model-run';
import { CountingReader, SCHEMES, hitUrlOf, type ReadScheme } from './schemes';
import { parseSitesTsv, type SiteEntry, type SiteQuery } from './sites-tsv';
import { ReplayStore } from './transports';

/*
 * Замер схемы сводки о поставщике на записанном наборе (patch-140, T3).
 *
 *   bun eval/site-digest/measure.ts --corpus <набор> --out <каталог> [--scheme current|v2]
 *     [--sites a.ru,b.ru] [--limit N] [--transport raw|decoded]
 *     [--model --max-cost-usd 2 --tariffs <файл> --reasoning default|on|off]
 *     [--answers <answers.jsonl>] [--check-quotes <answers.jsonl>] [--embeddings-url <адрес>]
 *     [--picker words|oracle]
 *
 * Без `--model` (по умолчанию, бесплатно): настоящий путь discovery (схема -> `digestSources`)
 * по каждой паре сайт x запрос; страниц, чтений, знаков и токенов во входе модели, покрытие
 * эталона. `--model`: боевая модель сводки из окружения app (app-digester.ts), затем
 * `acceptQuotes`; ответы модели пишутся в answers.jsonl, `--answers` разбирает их повторно без
 * вызовов. В вывод - только числа, адреса страниц и готовые сводки, без текстов страниц.
 * Схема v2 без `--model` выбирает страницы по словам (модели выбора нет), с `--model` - моделью
 * выбора страниц из того же приложения (`SUPPLIER_DIGEST_SCHEME=v2` в окружении).
 * `--check-quotes`: цитаты прошлого прогона с моделью, не совпавшие с эталоном (на бою это
 * почти всегда пункты меню), - сколько из них осталось во входе модели этой схемы.
 */

/** Предел стоимости прогона с моделью по умолчанию, USD. */
export const DEFAULT_MAX_COST_USD = 2;
/** Предел ответа модели сводки (DIGEST_ANSWER_MAX_TOKENS адаптера): для оценки худшего случая. */
const DIGEST_ANSWER_MAX_TOKENS = 4000;
/** Доля символов замены (U+FFFD и управляющих), при которой источник считается мусором. */
const GARBLED_SHARE = 0.05;
const GARBLED_CHARS = /[�\u0000-\u0008\u000E-\u001F]/gu;
/** Совпадение цитаты с эталоном: общий кусок не короче стольких знаков... */
const OVERLAP_MIN_CHARS = 30;
/** ...или не короче этой доли более короткой из двух строк. */
const OVERLAP_MIN_SHARE = 0.5;
/** Знаков после запятой в долларах и долях. */
const USD_DIGITS = 4;
const SHARE_DIGITS = 2;
/** Дата сводки (ГГГГ-ММ-ДД) - первые знаки ISO-времени. */
const ISO_DATE_CHARS = 10;

/** Покрытие раздела эталона входом модели. */
export type SectionCoverage =
  /** эталонный фрагмент целиком во входе модели */
  | 'input'
  /** страница с фрагментом прочитана, но фрагмент не дошёл до модели (пределы, очистка) */
  | 'cut'
  /** страница с фрагментом не прочитана схемой */
  | 'not_read'
  /** раздела на сайте нет (по эталону) */
  | 'absent'
  /** в эталоне нет фрагментов раздела */
  | 'no_etalon';

/** Итог вызова модели по паре. */
export interface ModelPairResult {
  called: boolean;
  /** Код сбоя вызова (как `supplier_digest_failed code`) или answer_unparsed. */
  failure?: string;
  stopReason?: string;
  inputTokens: number;
  outputTokens: number;
  ms: number;
  costUsd: number;
  proxyCostUsd?: number;
  quotes: number;
  sectionsWithQuotes: number;
  correct: number;
  review: number;
  digest?: string;
}

/** Итог по паре сайт x запрос. */
export interface PairResult {
  host: string;
  category: string;
  queryId: string;
  query: string;
  hitUrl: string;
  /** Страниц вернула схема. */
  pages: number;
  /** Чтений по счёту платформы. */
  reads: number;
  /** Запросов к адресам, которых нет в наборе. */
  notInCorpus: number;
  sources: number;
  sourceUrls: string[];
  /** Источников, текст которых - мусор (сжатое тело, раскодированное как текст). */
  garbledSources: number;
  inputChars: number;
  inputTokens: number;
  coverage?: Partial<Record<SupplierDigestSection, SectionCoverage>>;
  /** Разделов, которые модель в принципе может заполнить (покрытие input). */
  fillable?: number;
  /** Важные для запроса разделы: сколько из них покрыто входом. */
  perQuery?: { covered: number; total: number };
  /** Цитаты прошлого прогона, не совпавшие с эталоном: всего и сколько их во входе модели. */
  unconfirmedQuotes?: { total: number; inInput: number };
  /** Числа хода схемы v2 (карта, выбор, второй проход), без адресов. */
  schemeStats?: Record<string, string | number | boolean>;
  /** Вход модели выбора страниц схемы v2, токенов (оценка): столько стоил бы её вызов. */
  pickerInputTokens?: number;
  model?: ModelPairResult;
}

/** Параметры замера. */
export interface MeasureOptions {
  corpus: string;
  scheme: string;
  sites?: readonly string[];
  limit?: number;
  /** raw - тела как видит боевой транспорт; decoded - сжатые тела распакованы. */
  transport?: 'raw' | 'decoded';
  model?: {
    digester: SupplierDigester;
    meter: UsageMeter;
    tariff: ModelTariff;
    maxCostUsd: number;
    /** Куда дописывать ответы модели (для повторного разбора). */
    onAnswer?: (record: AnswerRecord) => void;
  };
  /** Сохранённые ответы модели: разбор без вызовов. */
  answers?: ReadonlyMap<string, AnswerRecord>;
  /** Ответы прошлого прогона: неподтверждённые эталоном цитаты ищутся во входе этой схемы. */
  checkQuotes?: ReadonlyMap<string, AnswerRecord>;
  /** Выбор страниц моделью для схемы v2. */
  picker?: DigestPagePicker;
  /** Агентное чтение схемы v2 (модель приложения, patch-147). */
  next?: DigestNextPicker;
  /**
   * Без модели (схема v2): `words` - выбор по словам (запасной путь боя), `oracle` - потолок
   * выбора: из предложенных модели ссылок берутся страницы с эталонными фрагментами.
   */
  pickerMode?: 'words' | 'oracle';
  /** Эмбеддинги для схемы v2. */
  embedder?: Embedder;
  now?: () => Date;
}

/** Ответ модели по паре: только разделы, номера источников и цитаты, без текстов страниц. */
const answerRecordSchema = z.object({
  key: z.string(),
  raw: z.unknown(),
  inputTokens: z.number(),
  outputTokens: z.number(),
  ms: z.number(),
  stopReason: z.string().optional(),
  proxyCostUsd: z.number().optional(),
  failure: z.string().optional(),
});
export type AnswerRecord = z.infer<typeof answerRecordSchema>;

/** Ключ пары для ответов модели. */
export function pairKey(host: string, queryId: string): string {
  return `${host}#${queryId}`;
}

const estimator = new HeuristicTokenEstimator();

/** Сообщение пользователя - так же, как его собирает `ModelSupplierDigester`. */
function userMessage(query: string, name: string, sources: readonly DigestSource[]): string {
  const body = { query, name, sources: sources.map(({ number, text }) => ({ number, text })) };
  return `Компания и страницы (JSON):\n<<<${JSON.stringify(body)}>>>`;
}

/** Мусор вместо текста: много символов замены и управляющих. */
export function looksGarbled(text: string): boolean {
  if (text === '') return false;
  const bad = text.match(GARBLED_CHARS)?.length ?? 0;
  return bad / text.length >= GARBLED_SHARE;
}

/** Длиннейший общий кусок двух строк (динамика по строке, память O(n)). */
function longestCommon(a: string, b: string): number {
  let best = 0;
  let previous = new Array<number>(b.length + 1).fill(0);
  for (let i = 1; i <= a.length; i += 1) {
    const current = new Array<number>(b.length + 1).fill(0);
    for (let j = 1; j <= b.length; j += 1) {
      if (a[i - 1] === b[j - 1]) {
        const value = (previous[j - 1] ?? 0) + 1;
        current[j] = value;
        if (value > best) best = value;
      }
    }
    previous = current;
  }
  return best;
}

/** Цитата совпадает или пересекается с эталонным фрагментом. */
export function quoteMatches(quote: string, fragment: string): boolean {
  const a = flatText(quote).toLowerCase();
  const b = flatText(fragment).toLowerCase();
  if (a.includes(b) || b.includes(a)) return true;
  const common = longestCommon(a, b);
  return common >= OVERLAP_MIN_CHARS || common >= OVERLAP_MIN_SHARE * Math.min(a.length, b.length);
}

/** Полные тексты прочитанных страниц набора по адресу (для «прочитано, но не дошло»). */
function fullTexts(dir: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const page of loadPages(dir)) {
    if (page.url === undefined || page.id === undefined) continue;
    const text = loadText(dir, page.id);
    if (text !== null) out.set(page.url, flatText(text));
  }
  return out;
}

/** Покрытие разделов эталона входом модели. */
export function coverageOf(
  etalon: Etalon,
  sources: readonly DigestSource[],
  pages: readonly Pick<WebPage, 'url'>[],
  full: ReadonlyMap<string, string>,
): Partial<Record<SupplierDigestSection, SectionCoverage>> {
  const inputs = sources.map((source) => flatText(source.text));
  const readUrls = new Set(pages.map((page) => page.url));
  const result: Partial<Record<SupplierDigestSection, SectionCoverage>> = {};
  for (const section of SUPPLIER_DIGEST_SECTIONS) {
    const fragments = etalon.sections[section] ?? [];
    if (etalon.absent.includes(section)) {
      result[section] = 'absent';
      continue;
    }
    if (fragments.length === 0) {
      result[section] = 'no_etalon';
      continue;
    }
    const quotes = fragments.map((fragment) => ({ ...fragment, flat: flatText(fragment.quote) }));
    if (quotes.some((item) => inputs.some((input) => input.includes(item.flat)))) {
      result[section] = 'input';
    } else if (
      quotes.some((item) => readUrls.has(item.url) && full.get(item.url)?.includes(item.flat))
    ) {
      result[section] = 'cut';
    } else {
      result[section] = 'not_read';
    }
  }
  return result;
}

/** Схема ответа - та же, что у `buildSupplierDigest` (иначе answer_unparsed). */
const answerSchema = z.object({ items: z.array(z.unknown()) });
const answerItemSchema = z
  .object({ section: z.unknown(), source: z.unknown(), quote: z.unknown() })
  .partial();

function parsedAnswer(raw: unknown): boolean {
  return answerSchema.safeParse(raw).success;
}

/** Вердикты цитат по эталону: верна (пересекается с фрагментом раздела) или на проверку. */
function judgeQuotes(
  quotes: readonly DigestQuote[],
  etalon: Etalon | null,
): { correct: number; review: number } {
  let correct = 0;
  for (const quote of quotes) {
    const fragments = etalon?.sections[quote.section] ?? [];
    if (fragments.some((fragment) => quoteMatches(quote.quote, fragment.quote))) correct += 1;
  }
  return { correct, review: quotes.length - correct };
}

/** Сбой «выбора моделью» в замере без модели: схема идёт запасным путём (слова). */
class DryRunPicker extends Error {
  override readonly name = 'DryRunPicker';
}

/** Вход модели выбора страниц, токенов (оценка): как его собирает `ModelDigestPagePicker`. */
function pickerTokens(input: DigestPagePickInput): number {
  const body = {
    query: input.query,
    sections: input.sections.map(({ label }) => label),
    min: input.min,
    max: input.max,
    links: input.links,
  };
  return (
    estimator.count(DIGEST_PAGES_SYSTEM_PROMPT) +
    estimator.count(`Запрос и ссылки (JSON):\n<<<${JSON.stringify(body)}>>>`) +
    2 * estimator.messageOverheadTokens
  );
}

/**
 * Выбор страниц в замере без модели. Считает вход, который ушёл бы модели; `words` - затем
 * отказ (схема выбирает словами, как при сбое модели на бою), `oracle` - страницы с эталонными
 * фрагментами из предложенного списка (потолок того, что может дать модель).
 */
function measuringPicker(
  mode: 'words' | 'oracle',
  etalon: Etalon | null,
  tokens: number[],
): DigestPagePicker {
  const wanted = new Set(
    Object.values(etalon?.sections ?? {}).flatMap((items) => items.map((item) => item.url)),
  );
  return {
    async pickPages(input) {
      tokens.push(pickerTokens(input));
      if (mode === 'words') throw new DryRunPicker();
      return input.links.filter((link) => wanted.has(link.url)).map((link) => link.n);
    },
  };
}

/**
 * Цитаты прошлого ответа модели, не совпавшие с эталоном своего раздела, и сколько из них
 * дословно стоит во входе модели этой схемы.
 */
export function unconfirmedInInput(
  answer: AnswerRecord,
  etalon: Etalon,
  sources: readonly DigestSource[],
): { total: number; inInput: number } {
  const parsed = answerSchema.safeParse(answer.raw);
  if (!parsed.success) return { total: 0, inInput: 0 };
  const inputs = sources.map((source) => flatText(source.text).toLowerCase());
  let total = 0;
  let inInput = 0;
  for (const item of parsed.data.items) {
    const fields = answerItemSchema.safeParse(item);
    if (!fields.success) continue;
    const { section, quote } = fields.data;
    if (typeof quote !== 'string' || typeof section !== 'string') continue;
    const fragments = etalon.sections[section as SupplierDigestSection] ?? [];
    if (fragments.some((fragment) => quoteMatches(quote, fragment.quote))) continue;
    total += 1;
    const flat = flatText(quote).toLowerCase();
    if (inputs.some((input) => input.includes(flat))) inInput += 1;
  }
  return { total, inInput };
}

/** Вызов модели по паре (или разбор сохранённого ответа). */
async function runModel(
  options: MeasureOptions,
  key: string,
  input: { query: string; name: string; sources: DigestSource[] },
): Promise<AnswerRecord> {
  const saved = options.answers?.get(key);
  if (saved !== undefined) return saved;
  const model = options.model;
  if (model === undefined) throw new Error('Замер: модели нет');
  const mark = model.meter.calls.length;
  const started = performance.now();
  let raw: unknown = null;
  let failure: string | undefined;
  try {
    // Тот же предел ожидания, что у сводки на бою (`withTimeout`, 120 с).
    raw = await withTimeout(
      (signal) =>
        model.digester.digest(
          {
            query: input.query,
            name: input.name,
            sources: input.sources.map(({ number, text }) => ({ number, text })),
          },
          { signal },
        ),
      undefined,
    );
  } catch (error) {
    failure = codeOf(error);
  }
  const ms = Math.round(performance.now() - started);
  const calls = model.meter.since(mark);
  const last = calls.at(-1);
  const proxy = calls.reduce((sum, call) => sum + (call.proxyCostUsd ?? 0), 0);
  const record: AnswerRecord = {
    key,
    raw: answerItemsOnly(raw),
    inputTokens: calls.reduce((sum, call) => sum + call.inputTokens, 0),
    outputTokens: calls.reduce((sum, call) => sum + call.outputTokens, 0),
    ms,
    ...(last?.stopReason === undefined ? {} : { stopReason: last.stopReason }),
    ...(calls.some((call) => call.proxyCostUsd !== undefined) ? { proxyCostUsd: proxy } : {}),
    ...(failure === undefined ? {} : { failure }),
  };
  model.onAnswer?.(record);
  return record;
}

/** Из ответа модели - только пункты (раздел, источник, цитата): лишнего в файл не пишем. */
function answerItemsOnly(raw: unknown): unknown {
  const answer = answerSchema.safeParse(raw);
  if (!answer.success) return raw === null ? null : { unparsed: true };
  const items = answer.data.items.map((item) => {
    const parsed = answerItemSchema.safeParse(item);
    if (!parsed.success) return null;
    const { section, source, quote } = parsed.data;
    return { section, source, quote };
  });
  return { items };
}

/** Замер одной пары. */
async function measurePair(
  options: MeasureOptions,
  scheme: ReadScheme,
  store: ReplayStore,
  site: SiteEntry,
  query: SiteQuery,
  etalon: Etalon | null,
  full: ReadonlyMap<string, string>,
  spent: { usd: number; stopped: boolean },
): Promise<PairResult> {
  store.resetCounters();
  const transport = options.transport === 'decoded' ? store.decodedTransport : store.transport;
  const reader = new CountingReader(
    new DirectWebPageReader({ transport, resolver: store.resolver, log: () => undefined }),
  );
  const sitemapReader = new CountingReader(
    new DirectWebPageReader({
      transport: xmlAsTextTransport(transport),
      resolver: store.resolver,
      log: () => undefined,
    }),
  );
  let schemeStats: Record<string, string | number | boolean> | undefined;
  const offerTokens: number[] = [];
  const pages = await scheme({
    reader,
    site,
    query,
    sitemapReader,
    picker: options.picker ?? measuringPicker(options.pickerMode ?? 'words', etalon, offerTokens),
    next: options.next,
    embedder: options.embedder,
    log: (event, fields) => {
      if (event === 'supplier_digest_pages' && fields !== undefined) schemeStats = fields;
    },
  });
  // Как в `addDigests`: страниц сайта не больше предела источников (отраслевых в замере нет).
  const sources = digestSources(pages.slice(0, DIGEST_SOURCES_MAX));
  const name = deriveDiscoveredFacts({
    texts: pages.map((page) => page.text),
    candidateName: site.host,
    domain: site.host,
    query: query.text,
  }).name;
  const user = userMessage(query.text, name, sources);
  const inputTokens =
    estimator.count(DIGEST_SYSTEM_PROMPT) +
    estimator.count(user) +
    2 * estimator.messageOverheadTokens;
  const result: PairResult = {
    host: site.host,
    category: site.category,
    queryId: query.id,
    query: query.text,
    hitUrl: hitUrlOf(site, query),
    pages: pages.length,
    reads: reader.reads + sitemapReader.reads,
    notInCorpus: store.misses.count,
    sources: sources.length,
    sourceUrls: sources.map((source) => source.url),
    garbledSources: sources.filter((source) => looksGarbled(source.text)).length,
    inputChars: DIGEST_SYSTEM_PROMPT.length + user.length,
    inputTokens,
    ...(schemeStats === undefined ? {} : { schemeStats }),
    ...(offerTokens.length === 0 ? {} : { pickerInputTokens: offerTokens[0] }),
  };
  const previous = options.checkQuotes?.get(pairKey(site.host, query.id));
  if (previous !== undefined && etalon !== null) {
    result.unconfirmedQuotes = unconfirmedInInput(previous, etalon, sources);
  }
  if (etalon !== null) {
    const coverage = coverageOf(etalon, sources, pages, full);
    result.coverage = coverage;
    result.fillable = Object.values(coverage).filter((value) => value === 'input').length;
    const important = etalon.perQuery[query.id] ?? [];
    result.perQuery = {
      covered: important.filter((section) => coverage[section] === 'input').length,
      total: important.length,
    };
  }
  const key = pairKey(site.host, query.id);
  const wantModel = options.model !== undefined || options.answers?.has(key) === true;
  if (!wantModel || sources.length === 0 || spent.stopped) return result;
  if (options.answers?.has(key) !== true && options.model !== undefined) {
    // Худший случай этой пары (вход по оценке и полный предел ответа) не должен выйти за предел.
    const worst = costOf(options.model.tariff, inputTokens, DIGEST_ANSWER_MAX_TOKENS);
    if (spent.usd + worst > options.model.maxCostUsd) {
      spent.stopped = true;
      return result;
    }
  }
  const answer = await runModel(options, key, { query: query.text, name, sources });
  const tariff = options.model?.tariff;
  const cost = tariff === undefined ? 0 : costOf(tariff, answer.inputTokens, answer.outputTokens);
  spent.usd += cost;
  const unparsed = answer.failure === undefined && !parsedAnswer(answer.raw);
  const quotes = unparsed ? [] : acceptQuotes(answer.raw, sources);
  const judged = judgeQuotes(quotes, etalon);
  const date = (options.now ?? (() => new Date()))().toISOString().slice(0, ISO_DATE_CHARS);
  result.model = {
    called: true,
    ...(answer.failure === undefined
      ? unparsed
        ? { failure: 'answer_unparsed' }
        : {}
      : { failure: answer.failure }),
    ...(answer.stopReason === undefined ? {} : { stopReason: answer.stopReason }),
    inputTokens: answer.inputTokens,
    outputTokens: answer.outputTokens,
    ms: answer.ms,
    costUsd: cost,
    ...(answer.proxyCostUsd === undefined ? {} : { proxyCostUsd: answer.proxyCostUsd }),
    quotes: quotes.length,
    sectionsWithQuotes: new Set(quotes.map((quote) => quote.section)).size,
    ...judged,
    ...(answer.failure === undefined && !unparsed
      ? { digest: buildDigestText(query.text, quotes, sources, date) }
      : {}),
  };
  return result;
}

/** Итог замера. */
export interface MeasureReport {
  scheme: string;
  /** Приставка к имени файлов отчёта (режим выбора страниц, эмбеддинги). */
  label?: string;
  transport: 'raw' | 'decoded';
  pairs: PairResult[];
  /** Прогон с моделью остановлен пределом стоимости. */
  stoppedByCost: boolean;
  spentUsd: number;
}

/** Замер по набору. */
export async function measure(options: MeasureOptions): Promise<MeasureReport> {
  const scheme = SCHEMES[options.scheme];
  if (scheme === undefined) throw new Error(`Замер: схемы ${options.scheme} нет`);
  const sites = parseSitesTsv(readFileSync(join(options.corpus, SITES_FILE), 'utf8')).filter(
    (site) => options.sites === undefined || options.sites.includes(site.host),
  );
  const limited = options.limit === undefined ? sites : sites.slice(0, options.limit);
  const spent = { usd: 0, stopped: false };
  const pairs: PairResult[] = [];
  for (const site of limited) {
    const dir = siteDir(options.corpus, site.host);
    const store = new ReplayStore();
    store.addSiteDir(dir);
    const etalon = loadEtalon(dir);
    const full = fullTexts(dir);
    // Запросы и адреса выдачи - из sites.tsv (эталон повторяет их для удобства людей).
    for (const query of site.queries) {
      pairs.push(await measurePair(options, scheme, store, site, query, etalon, full, spent));
    }
  }
  const label = [
    options.pickerMode === 'oracle' ? '-oracle' : '',
    options.embedder === undefined ? '' : '-embed',
  ].join('');
  return {
    scheme: options.scheme,
    ...(label === '' ? {} : { label }),
    transport: options.transport ?? 'raw',
    pairs,
    stoppedByCost: spent.stopped,
    spentUsd: spent.usd,
  };
}

const COVERAGE_MARK: Readonly<Record<SectionCoverage, string>> = {
  input: '+',
  cut: 'c',
  not_read: '-',
  absent: '0',
  no_etalon: '?',
};

/** Таблица и итог в markdown: только числа и адреса, без текстов страниц. */
export function renderMarkdown(report: MeasureReport): string {
  const withEtalon = report.pairs.some((pair) => pair.coverage !== undefined);
  const withModel = report.pairs.some((pair) => pair.model !== undefined);
  const head = [
    'сайт',
    'запрос',
    'страниц',
    'чтений',
    'источников',
    'мусор',
    'знаков входа',
    'токенов (оценка)',
    ...(withEtalon ? ['покрытие a/pr/p/d/+/r', 'можно заполнить', 'важные'] : []),
    ...(withModel
      ? ['цитат', 'разделов', 'верных', 'на проверку', 'вход/выход ток.', 'мс', 'USD']
      : []),
  ];
  const rows = report.pairs.map((pair) => [
    pair.host,
    pair.queryId,
    String(pair.pages),
    String(pair.reads),
    String(pair.sources),
    String(pair.garbledSources),
    String(pair.inputChars),
    String(pair.inputTokens),
    ...(withEtalon
      ? [
          SUPPLIER_DIGEST_SECTIONS.map((section) => {
            const value = pair.coverage?.[section];
            return value === undefined ? '?' : COVERAGE_MARK[value];
          }).join(''),
          pair.fillable === undefined ? '' : `${pair.fillable}/6`,
          pair.perQuery === undefined ? '' : `${pair.perQuery.covered}/${pair.perQuery.total}`,
        ]
      : []),
    ...(withModel
      ? pair.model === undefined
        ? ['', '', '', '', '', '', '']
        : [
            pair.model.failure ?? String(pair.model.quotes),
            String(pair.model.sectionsWithQuotes),
            String(pair.model.correct),
            String(pair.model.review),
            `${pair.model.inputTokens}/${pair.model.outputTokens}`,
            String(pair.model.ms),
            pair.model.costUsd.toFixed(USD_DIGITS),
          ]
      : []),
  ]);
  const total = summaryOf(report);
  const lines = [
    `# Замер схемы ${report.scheme} (тела: ${report.transport})`,
    '',
    `| ${head.join(' | ')} |`,
    `| ${head.map(() => '---').join(' | ')} |`,
    ...rows.map((row) => `| ${row.join(' | ')} |`),
    '',
    '## Итог',
    '',
    `- пар сайт x запрос: ${total.pairs}; без источников: ${total.noSources}`,
    `- страниц в среднем: ${total.avgPages}; источников в среднем: ${total.avgSources}`,
    `- пар с мусором во входе (сжатое тело): ${total.garbledPairs}`,
    `- знаков входа в среднем: ${total.avgChars}; токенов (оценка) в среднем: ${total.avgTokens}`,
    `- обращений к адресам вне набора: ${total.notInCorpus}`,
    `- чтений в среднем: ${total.avgReads}`,
    ...(report.pairs.some((pair) => pair.pickerInputTokens !== undefined)
      ? [`- вход модели выбора страниц, токенов (оценка) в среднем: ${total.avgPickerTokens}`]
      : []),
    ...(withEtalon
      ? [
          `- можно заполнить разделов (из 6) в среднем: ${total.avgFillable}`,
          `- разделов, которые есть на сайте: ${total.present}; во входе: ${total.covered} ` +
            `(${total.coveredShare}); прочитано, но не дошло: ${total.cut}; ` +
            `не прочитано: ${total.notRead}`,
          '- покрытие: + во входе, c прочитано но не дошло, - не прочитано, 0 нет на сайте, ' +
            '? нет эталона',
        ]
      : []),
    ...(report.pairs.some((pair) => pair.unconfirmedQuotes !== undefined)
      ? [
          `- неподтверждённых эталоном цитат прошлого прогона: ${total.unconfirmed}; ` +
            `из них во входе этой схемы: ${total.unconfirmedInInput}`,
        ]
      : []),
    ...(withModel
      ? [
          `- вызовов модели: ${total.modelCalls}; сбоев: ${total.modelFailures}`,
          `- цитат принято: ${total.quotes}; верных: ${total.correct}; ` +
            `на проверку: ${total.review}`,
          `- потрачено по тарифу, USD: ${report.spentUsd.toFixed(USD_DIGITS)}` +
            (report.stoppedByCost ? ' (остановлено пределом стоимости)' : ''),
        ]
      : []),
  ];
  return `${lines.join('\n')}\n`;
}

function average(values: readonly number[]): string {
  if (values.length === 0) return '0';
  return (values.reduce((sum, value) => sum + value, 0) / values.length).toFixed(SHARE_DIGITS);
}

/** Сводные числа замера. */
export function summaryOf(report: MeasureReport): Record<string, string | number> {
  const pairs = report.pairs;
  const models = pairs.flatMap((pair) => (pair.model === undefined ? [] : [pair.model]));
  const marks = pairs.flatMap((pair) => Object.values(pair.coverage ?? {}));
  const count = (mark: SectionCoverage): number => marks.filter((item) => item === mark).length;
  const present = count('input') + count('cut') + count('not_read');
  return {
    present,
    covered: count('input'),
    coveredShare: present === 0 ? '0' : (count('input') / present).toFixed(SHARE_DIGITS),
    cut: count('cut'),
    notRead: count('not_read'),
    avgReads: average(pairs.map((pair) => pair.reads)),
    unconfirmed: pairs.reduce((sum, pair) => sum + (pair.unconfirmedQuotes?.total ?? 0), 0),
    unconfirmedInInput: pairs.reduce(
      (sum, pair) => sum + (pair.unconfirmedQuotes?.inInput ?? 0),
      0,
    ),
    pairs: pairs.length,
    noSources: pairs.filter((pair) => pair.sources === 0).length,
    avgPages: average(pairs.map((pair) => pair.pages)),
    avgSources: average(pairs.map((pair) => pair.sources)),
    garbledPairs: pairs.filter((pair) => pair.garbledSources > 0).length,
    avgChars: average(pairs.map((pair) => pair.inputChars)),
    avgTokens: average(pairs.map((pair) => pair.inputTokens)),
    notInCorpus: pairs.reduce((sum, pair) => sum + pair.notInCorpus, 0),
    avgPickerTokens: average(
      pairs.flatMap((pair) =>
        pair.pickerInputTokens === undefined ? [] : [pair.pickerInputTokens],
      ),
    ),
    avgFillable: average(
      pairs.flatMap((pair) => (pair.fillable === undefined ? [] : [pair.fillable])),
    ),
    modelCalls: models.length,
    modelFailures: models.filter((model) => model.failure !== undefined).length,
    quotes: models.reduce((sum, model) => sum + model.quotes, 0),
    correct: models.reduce((sum, model) => sum + model.correct, 0),
    review: models.reduce((sum, model) => sum + model.review, 0),
  };
}

/** Сохранённые ответы модели из answers.jsonl. */
export function loadAnswers(path: string): Map<string, AnswerRecord> {
  const out = new Map<string, AnswerRecord>();
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    if (line.trim() === '') continue;
    const record = answerRecordSchema.parse(JSON.parse(line));
    out.set(record.key, record);
  }
  return out;
}

/** Записать итог замера в каталог: markdown, json и готовые сводки. */
export function writeReport(out: string, report: MeasureReport): void {
  mkdirSync(out, { recursive: true });
  const base = `measure-${report.scheme}-${report.transport}${report.label ?? ''}`;
  writeFileSync(join(out, `${base}.md`), renderMarkdown(report));
  writeFileSync(
    join(out, `${base}.json`),
    `${JSON.stringify({ ...report, summary: summaryOf(report) }, null, 2)}\n`,
  );
  const digests = report.pairs.flatMap((pair) =>
    pair.model?.digest === undefined
      ? []
      : [`## ${pair.host} ${pair.queryId}\n\n${pair.model.digest}\n`],
  );
  if (digests.length > 0) writeFileSync(join(out, `${base}-digests.md`), digests.join('\n'));
}

/** Путь запросов модели у шлюза: к ним добавляются поля режима рассуждения. */
const MODEL_PATH = /\/v1\/messages$/u;

/**
 * fetch с полями режима рассуждения в теле запросов модели (как `--reasoning` в
 * eval/model-answers): приложение их не шлёт, режим задаёт команда замера.
 */
export function withBodyExtra(
  extra: Record<string, unknown>,
  inner: FetchFn = (input, init) => fetch(input, init),
): FetchFn {
  return async (input, init) => {
    if (Object.keys(extra).length === 0 || typeof init.body !== 'string') return inner(input, init);
    if (!MODEL_PATH.test(new URL(input).pathname)) return inner(input, init);
    const body: unknown = JSON.parse(init.body);
    if (typeof body !== 'object' || body === null) return inner(input, init);
    return inner(input, { ...init, body: JSON.stringify({ ...body, ...extra }) });
  };
}

function argValue(args: readonly string[], name: string): string | undefined {
  const at = args.indexOf(name);
  return at < 0 ? undefined : args[at + 1];
}

async function main(args: readonly string[]): Promise<number> {
  const corpus = argValue(args, '--corpus');
  const out = argValue(args, '--out');
  if (corpus === undefined || out === undefined) {
    process.stderr.write('Нужны --corpus <набор> и --out <каталог вывода>\n');
    return 2;
  }
  const transport = argValue(args, '--transport') === 'decoded' ? 'decoded' : 'raw';
  const sites = argValue(args, '--sites')?.split(',').map((host) => host.trim());
  const limitText = argValue(args, '--limit');
  const answersPath = argValue(args, '--answers');
  const checkPath = argValue(args, '--check-quotes');
  const embeddingsUrl = argValue(args, '--embeddings-url');
  const base: MeasureOptions = {
    corpus,
    scheme: argValue(args, '--scheme') ?? 'current',
    transport,
    ...(sites === undefined ? {} : { sites }),
    ...(limitText === undefined ? {} : { limit: Number(limitText) }),
    ...(answersPath === undefined ? {} : { answers: loadAnswers(answersPath) }),
    ...(checkPath === undefined ? {} : { checkQuotes: loadAnswers(checkPath) }),
    ...(argValue(args, '--picker') === 'oracle' ? { pickerMode: 'oracle' as const } : {}),
    ...(embeddingsUrl === undefined
      ? {}
      : { embedder: new HttpEmbedder({ baseUrl: embeddingsUrl }) }),
  };
  if (!args.includes('--model')) {
    const report = await measure(base);
    writeReport(out, report);
    process.stdout.write(renderMarkdown(report));
    return 0;
  }
  const maxCostText = argValue(args, '--max-cost-usd');
  const maxCostUsd = maxCostText === undefined ? DEFAULT_MAX_COST_USD : Number(maxCostText);
  if (!Number.isFinite(maxCostUsd) || maxCostUsd <= 0) {
    process.stderr.write('--max-cost-usd: нужно положительное число\n');
    return 2;
  }
  const tariffPath = argValue(args, '--tariffs') ?? join(import.meta.dir, 'tariffs.json');
  const tariff = loadTariff(tariffPath, argValue(args, '--tariff-model'));
  const reasoning = argValue(args, '--reasoning') ?? 'default';
  const preset = REASONING_BODIES[reasoning];
  if (preset === undefined) {
    process.stderr.write('--reasoning: default|on|off|off-reasoning|off-thinking\n');
    return 2;
  }
  const meter = new UsageMeter(withBodyExtra(preset));
  const { appDigestModel } = await import('./app-digester');
  const model = await appDigestModel(meter);
  mkdirSync(out, { recursive: true });
  const answersFile = join(out, `answers-${base.scheme}-${transport}.jsonl`);
  try {
    const report = await measure({
      ...base,
      ...(model.picker === undefined ? {} : { picker: model.picker }),
      ...(model.next === undefined ? {} : { next: model.next }),
      // Эмбеддинги - как у приложения (`EMBEDDINGS_*`), если `--embeddings-url` не задан.
      ...(base.embedder !== undefined || model.embedder === undefined
        ? {}
        : { embedder: model.embedder }),
      model: {
        digester: model.digester,
        meter,
        tariff,
        maxCostUsd,
        onAnswer: (record) => appendFileSync(answersFile, `${JSON.stringify(record)}\n`),
      },
    });
    writeReport(out, report);
    process.stdout.write(renderMarkdown(report));
    return 0;
  } finally {
    await model.close();
  }
}

if (import.meta.main) {
  main(process.argv.slice(2))
    .then((code) => process.exit(code))
    .catch((error: unknown) => {
      // Только имя ошибки: текст мог бы нести адрес шлюза или фрагмент окружения.
      process.stderr.write(`замер: ${error instanceof Error ? error.name : 'сбой'}\n`);
      process.exit(1);
    });
}
