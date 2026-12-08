import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  DirectWebPageReader,
  type HostResolver,
  type HttpTransport,
} from '@business-ai/adapters';

import {
  CAPTURE_FILE,
  PAGES_FILE,
  SITES_FILE,
  SiteCorpusWriter,
  idOf,
  loadResponses,
  siteDir,
  type CorpusPage,
  type PageRole,
} from './corpus';
import { fullPageText, symbolCount, truncatedLikePlatform } from './full-text';
import { parseSitesTsv, type SiteEntry } from './sites-tsv';
import {
  RecordingTransport,
  decodingTransport,
  decompressBody,
  isEncoded,
  mediaTypeOf,
  siteKeyOf,
  type RecordingStats,
} from './transports';

/*
 * Запись набора: для каждого сайта из sites.tsv через `DirectWebPageReader` платформы с
 * записывающим транспортом читается то, что читает текущая схема (`readSite` с `findContacts`,
 * как `readCandidatePages` без каталога), каждая ссылка главной (до LINKS_MAX), страницы выдачи
 * из TSV, сырые /robots.txt и /sitemap.xml. По каждой прочитанной странице - полный текст.
 *
 * Запуск: bun eval/site-digest/capture.ts --corpus <каталог> [--sites a.ru,b.ru] [--parallel N]
 *   [--timeout-ms N --retry-failed] (медленный сайт: повторить сбои с большим таймаутом)
 */

/** Сколько ссылок главной читается целиком. */
export const LINKS_MAX = 60;
/** Сколько сайтов пишется одновременно (у каждого свой интервал вежливости). */
const DEFAULT_PARALLEL_SITES = 4;
/** Ссылки на файлы, которые платформа всё равно не прочитает: в сеть за ними не ходим. */
const BINARY_LINK = /\.(?:pdf|jpe?g|png|gif|webp|svg|zip|rar|7z|docx?|xlsx?|pptx?|mp4|avi)$/iu;
/** Служебные файлы сайта для карты новой схемы. */
const ROBOTS_PATH = '/robots.txt';
const SITEMAP_PATH = '/sitemap.xml';
const SITEMAP_LINE = /^\s*sitemap\s*:\s*(\S+)/gimu;

/** Итог записи сайта (capture.json). */
export interface SiteCaptureSummary {
  host: string;
  category: string;
  capturedAt: string;
  /** Что вернул `readSite(host, { findContacts: true })` - вход текущей схемы. */
  readSite: {
    status: string;
    failureCode?: string;
    pages: string[];
    errorCodes: string[];
    reads: number;
    siteLinks: number;
  };
  /** То же чтение по распакованным телам (отличается на сайтах, сжимающих ответ). */
  readSiteDecoded: { pages: string[]; siteLinks: number };
  /** Страниц, текст которых боевой транспорт видит мусором (сжатое тело). */
  garbledPages: number;
  linksTaken: number;
  linksSkippedBinary: number;
  pagesOk: number;
  pagesFailed: number;
  parityMismatches: number;
  /** Сырые служебные файлы: статус чтения платформой (xml она не читает). */
  robots: { url: string; status: string; sitemaps: string[] };
  sitemaps: Array<{ url: string; platformStatus: string; recorded: boolean; bytes: number }>;
  requests: RecordingStats;
}

/** Страницы сайта, собираемые по адресу запроса. */
class PageBook {
  readonly pages = new Map<string, CorpusPage>();

  note(url: string, role: PageRole, query?: string): CorpusPage {
    let page = this.pages.get(url);
    if (page === undefined) {
      page = { requestedUrl: url, roles: [], status: 'pending' };
      this.pages.set(url, page);
    }
    if (!page.roles.includes(role)) page.roles.push(role);
    if (query !== undefined) page.queries = [...new Set([...(page.queries ?? []), query])];
    return page;
  }
}

/**
 * Два читателя платформы над одной записью: `raw` видит тела как боевой транспорт (сжатое тело
 * сайта, игнорирующего identity, раскодируется как текст), `decoded` - распакованными.
 */
export interface CaptureReaders {
  raw: DirectWebPageReader;
  decoded: DirectWebPageReader;
}

/** Прочитать страницу платформой (как на бою и по распакованному телу), записать полный текст. */
async function readOne(
  readers: CaptureReaders,
  recorder: RecordingTransport,
  writer: SiteCorpusWriter,
  page: CorpusPage,
): Promise<void> {
  if (page.status !== 'pending') return;
  const raw = await readers.raw.readUrl(page.requestedUrl);
  const decoded = await readers.decoded.readUrl(page.requestedUrl);
  const rawPage = raw.status === 'ok' ? raw.pages[0] : undefined;
  const read = decoded.status === 'ok' ? decoded.pages[0] : undefined;
  page.status = rawPage === undefined ? (raw.failureCode ?? 'failed') : 'ok';
  const decodedStatus = read === undefined ? (decoded.failureCode ?? 'failed') : 'ok';
  if (decodedStatus !== page.status) page.decodedStatus = decodedStatus;
  if (rawPage !== undefined) page.platformChars = symbolCount(rawPage.text);
  if (read === undefined) return;
  const recorded = recorder.recorded(read.url);
  const plain = mediaTypeOf(recorded?.contentType ?? '') === 'text/plain';
  const full = fullPageText(read.html ?? '', plain);
  const id = idOf('p', read.url);
  writer.writeText(id, full);
  page.id = id;
  page.url = read.url;
  if (read.title !== undefined) page.title = read.title;
  page.fullChars = symbolCount(full);
  page.parityOk = truncatedLikePlatform(full) === read.text;
  const encoding = recorded?.contentEncoding;
  if (encoding !== undefined && isEncoded(encoding)) page.contentEncoding = encoding;
  if (rawPage !== undefined && rawPage.text !== read.text) page.garbled = true;
}

/** Адреса карт сайта из robots.txt того же сайта. */
function sitemapsFromRobots(text: string, host: string): string[] {
  const out: string[] = [];
  for (const match of text.matchAll(SITEMAP_LINE)) {
    try {
      const url = new URL(match[1] ?? '');
      if (siteKeyOf(url.hostname) === siteKeyOf(host)) out.push(url.href);
    } catch {
      // не адрес - пропускаем
    }
  }
  return out;
}

/** Записать один сайт. */
export async function captureSite(
  entry: SiteEntry,
  readers: CaptureReaders,
  recorder: RecordingTransport,
  writer: SiteCorpusWriter,
  now: () => Date = () => new Date(),
): Promise<SiteCaptureSummary> {
  const book = new PageBook();
  // Вход текущей схемы - как на бою; ссылки главной - по распакованному телу (на сжатой главной
  // боевой читатель ссылок не видит, а для эталона и новой схемы страницы нужны).
  const site = await readers.raw.readSite(entry.host, { findContacts: true });
  const decodedSite = await readers.decoded.readSite(entry.host, { findContacts: true });
  const siteLinks = decodedSite.siteLinks ?? [];
  for (const pages of [site.pages, decodedSite.pages]) {
    pages.forEach((page, index) => book.note(page.url, index === 0 ? 'home' : 'contacts'));
  }
  for (const query of entry.queries) {
    if (query.hitUrl !== undefined) book.note(query.hitUrl, 'hit', query.id);
  }
  const usable = siteLinks.filter((link) => !BINARY_LINK.test(new URL(link.url).pathname));
  const taken = usable.slice(0, LINKS_MAX);
  for (const link of taken) book.note(link.url, 'link');
  for (const page of book.pages.values()) await readOne(readers, recorder, writer, page);

  const home = site.pages[0]?.url ?? `https://${entry.host}/`;
  const robotsUrl = new URL(ROBOTS_PATH, home).href;
  const robotsPage = book.note(robotsUrl, 'robots');
  await readOne(readers, recorder, writer, robotsPage);
  // robots.txt приходит text/plain: полный текст сохраняет переводы строк только как пробелы,
  // поэтому строки Sitemap ищем в записанном теле, а не в очищенном тексте.
  const robotsRaw = recorder.recordedBody(robotsPage.url ?? robotsUrl);
  const robotsEncoding = recorder.recorded(robotsPage.url ?? robotsUrl)?.contentEncoding ?? '';
  const robotsBytes = decompressBody(robotsRaw, robotsEncoding) ?? robotsRaw;
  const robotsBody = new TextDecoder().decode(robotsBytes);
  const listed = sitemapsFromRobots(robotsBody, entry.host);
  const sitemapUrls = [...new Set([new URL(SITEMAP_PATH, home).href, ...listed.slice(0, 1)])];
  const sitemaps: SiteCaptureSummary['sitemaps'] = [];
  for (const url of sitemapUrls) {
    const page = book.note(url, 'sitemap');
    await readOne(readers, recorder, writer, page);
    const recorded = recorder.recorded(url);
    sitemaps.push({
      url,
      platformStatus: page.status,
      recorded: recorded?.hasBody === true,
      bytes: recorded?.bytes ?? 0,
    });
  }

  const pages = [...book.pages.values()];
  writer.writeJson(PAGES_FILE, pages);
  const summary: SiteCaptureSummary = {
    host: entry.host,
    category: entry.category,
    capturedAt: now().toISOString(),
    readSite: {
      status: site.status,
      ...(site.failureCode === undefined ? {} : { failureCode: site.failureCode }),
      pages: site.pages.map((page) => page.url),
      errorCodes: site.errorCodes,
      reads: site.usage.reads,
      siteLinks: site.siteLinks?.length ?? 0,
    },
    readSiteDecoded: {
      pages: decodedSite.pages.map((page) => page.url),
      siteLinks: siteLinks.length,
    },
    garbledPages: pages.filter((page) => page.garbled === true).length,
    linksTaken: taken.length,
    linksSkippedBinary: siteLinks.length - usable.length,
    pagesOk: pages.filter((page) => page.status === 'ok').length,
    pagesFailed: pages.filter((page) => page.status !== 'ok').length,
    parityMismatches: pages.filter((page) => page.parityOk === false).length,
    robots: { url: robotsUrl, status: robotsPage.status, sitemaps: listed },
    sitemaps,
    requests: recorder.stats.get(siteKeyOf(entry.host)) ?? {
      network: 0,
      cached: 0,
      failed: 0,
      budgetExceeded: 0,
    },
  };
  writer.writeJson(CAPTURE_FILE, summary);
  return summary;
}

/** Параметры записи набора. */
export interface CaptureRunOptions {
  corpus: string;
  sites?: readonly string[];
  parallel?: number;
  /** Сетевой транспорт (тесты); по умолчанию боевой `nodeTransport`. */
  network?: HttpTransport;
  /** Резолвер DNS (тесты); по умолчанию системный. */
  resolver?: HostResolver;
  /** Промежуток между запросами к сайту, мс (тесты). */
  minIntervalMs?: number;
  /** Куда писать строку итога по сайту; по умолчанию никуда. */
  report?: (line: string) => void;
  /**
   * Таймаут чтения страницы при записи, мс. Медленный сайт можно записать с большим таймаутом:
   * время ответа пишется в набор, и воспроизведение повторяет таймаут боя.
   */
  timeoutMs?: number;
  /** Повторить адреса, записанные сбоем (таймаут, соединение). */
  retryFailed?: boolean;
}

/**
 * Записать сайты из sites.tsv набора. Уже записанные ответы сайта берутся из набора: повторный
 * запуск (например, после добавления адресов выдачи в TSV) ходит в сеть только за новыми
 * адресами и пересобирает pages.json и capture.json. Перезаписать сайт целиком - удалить его
 * каталог вручную.
 */
export async function captureCorpus(options: CaptureRunOptions): Promise<SiteCaptureSummary[]> {
  const entries = parseSitesTsv(readFileSync(join(options.corpus, SITES_FILE), 'utf8')).filter(
    (entry) => options.sites === undefined || options.sites.includes(entry.host),
  );
  const writers = new Map<string, SiteCorpusWriter>();
  // Поддомен сайта записи (shop.<сайт>, online.<сайт>) пишется в каталог самого сайта.
  const siteOf = (hostname: string): string => {
    const key = siteKeyOf(hostname);
    const owner = entries.find((item) => {
      const own = siteKeyOf(item.host);
      return key === own || key.endsWith(`.${own}`);
    });
    return owner === undefined ? key : siteKeyOf(owner.host);
  };
  const writerFor = (site: string): SiteCorpusWriter => {
    let writer = writers.get(site);
    if (writer === undefined) {
      const entry = entries.find((item) => siteKeyOf(item.host) === site);
      writer = new SiteCorpusWriter(siteDir(options.corpus, entry?.host ?? site));
      writers.set(site, writer);
    }
    return writer;
  };
  const recorder = new RecordingTransport((site) => writerFor(site), {
    siteOf,
    ...(options.network === undefined ? {} : { network: options.network }),
    ...(options.minIntervalMs === undefined ? {} : { minIntervalMs: options.minIntervalMs }),
  });
  for (const entry of entries) {
    const dir = siteDir(options.corpus, entry.host);
    if (existsSync(dir)) recorder.preload(loadResponses(dir), options.retryFailed === true);
  }
  // Журнал читателя (без адресов) не нужен: сбои чтения видны в pages.json.
  const readerOptions = {
    log: (): void => undefined,
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    ...(options.resolver === undefined ? {} : { resolver: options.resolver }),
  };
  const readers: CaptureReaders = {
    raw: new DirectWebPageReader({ ...readerOptions, transport: recorder.transport }),
    decoded: new DirectWebPageReader({
      ...readerOptions,
      transport: decodingTransport(recorder.transport),
    }),
  };
  const queue = [...entries];
  const results: SiteCaptureSummary[] = [];
  const worker = async (): Promise<void> => {
    for (let entry = queue.shift(); entry !== undefined; entry = queue.shift()) {
      const writer = writerFor(siteKeyOf(entry.host));
      const summary = await captureSite(entry, readers, recorder, writer);
      results.push(summary);
      // В итог - только числа и хост: тексты страниц не выводим.
      options.report?.(
        `${entry.host}: ok ${summary.pagesOk}, failed ${summary.pagesFailed}, ` +
          `network ${summary.requests.network}, parity mismatches ${summary.parityMismatches}, ` +
          `garbled ${summary.garbledPages}`,
      );
    }
  };
  const parallel = Math.max(1, options.parallel ?? DEFAULT_PARALLEL_SITES);
  await Promise.all(Array.from({ length: parallel }, () => worker()));
  return results;
}

function argValue(args: readonly string[], name: string): string | undefined {
  const at = args.indexOf(name);
  return at < 0 ? undefined : args[at + 1];
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const corpus = argValue(args, '--corpus');
  if (corpus === undefined) {
    process.stderr.write('Нужен --corpus <каталог набора>\n');
    process.exit(2);
  }
  const sites = argValue(args, '--sites')?.split(',').map((host) => host.trim());
  const parallel = argValue(args, '--parallel');
  const timeoutMs = argValue(args, '--timeout-ms');
  await captureCorpus({
    corpus,
    ...(sites === undefined ? {} : { sites }),
    ...(parallel === undefined ? {} : { parallel: Number(parallel) }),
    ...(timeoutMs === undefined ? {} : { timeoutMs: Number(timeoutMs) }),
    retryFailed: args.includes('--retry-failed'),
    report: (line) => process.stdout.write(`${line}\n`),
  });
}
