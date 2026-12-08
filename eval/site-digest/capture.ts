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
  siteDir,
  type CorpusPage,
  type PageRole,
} from './corpus';
import { fullPageText, symbolCount, truncatedLikePlatform } from './full-text';
import { parseSitesTsv, type SiteEntry } from './sites-tsv';
import { RecordingTransport, mediaTypeOf, siteKeyOf, type RecordingStats } from './transports';

/*
 * Запись набора: для каждого сайта из sites.tsv через `DirectWebPageReader` платформы с
 * записывающим транспортом читается то, что читает текущая схема (`readSite` с `findContacts`,
 * как `readCandidatePages` без каталога), каждая ссылка главной (до LINKS_MAX), страницы выдачи
 * из TSV, сырые /robots.txt и /sitemap.xml. По каждой прочитанной странице - полный текст.
 *
 * Запуск: bun eval/site-digest/capture.ts --corpus <каталог> [--sites a.ru,b.ru] [--parallel N]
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

/** Прочитать страницу платформой и записать полный текст. */
async function readOne(
  reader: DirectWebPageReader,
  recorder: RecordingTransport,
  writer: SiteCorpusWriter,
  page: CorpusPage,
): Promise<void> {
  if (page.status !== 'pending') return;
  const outcome = await reader.readUrl(page.requestedUrl);
  const read = outcome.pages[0];
  if (outcome.status !== 'ok' || read === undefined) {
    page.status = outcome.failureCode ?? 'failed';
    return;
  }
  const html = read.html ?? '';
  const contentType = recorder.recorded(read.url)?.contentType ?? '';
  const full = fullPageText(html, mediaTypeOf(contentType) === 'text/plain');
  const id = idOf('p', read.url);
  writer.writeText(id, full);
  page.status = 'ok';
  page.id = id;
  page.url = read.url;
  if (read.title !== undefined) page.title = read.title;
  page.platformChars = symbolCount(read.text);
  page.fullChars = symbolCount(full);
  page.parityOk = truncatedLikePlatform(full) === read.text;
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
  reader: DirectWebPageReader,
  recorder: RecordingTransport,
  writer: SiteCorpusWriter,
  now: () => Date = () => new Date(),
): Promise<SiteCaptureSummary> {
  const book = new PageBook();
  const site = await reader.readSite(entry.host, { findContacts: true });
  const siteLinks = site.siteLinks ?? [];
  site.pages.forEach((page, index) => book.note(page.url, index === 0 ? 'home' : 'contacts'));
  for (const query of entry.queries) {
    if (query.hitUrl !== undefined) book.note(query.hitUrl, 'hit', query.id);
  }
  const usable = siteLinks.filter((link) => !BINARY_LINK.test(new URL(link.url).pathname));
  const taken = usable.slice(0, LINKS_MAX);
  for (const link of taken) book.note(link.url, 'link');
  for (const page of book.pages.values()) await readOne(reader, recorder, writer, page);

  const home = site.pages[0]?.url ?? `https://${entry.host}/`;
  const robotsUrl = new URL(ROBOTS_PATH, home).href;
  const robotsPage = book.note(robotsUrl, 'robots');
  await readOne(reader, recorder, writer, robotsPage);
  // robots.txt приходит text/plain: полный текст сохраняет переводы строк только как пробелы,
  // поэтому строки Sitemap ищем в записанном теле, а не в очищенном тексте.
  const robotsBody = new TextDecoder().decode(recorder.recordedBody(robotsPage.url ?? robotsUrl));
  const listed = sitemapsFromRobots(robotsBody, entry.host);
  const sitemapUrls = [...new Set([new URL(SITEMAP_PATH, home).href, ...listed.slice(0, 1)])];
  const sitemaps: SiteCaptureSummary['sitemaps'] = [];
  for (const url of sitemapUrls) {
    const page = book.note(url, 'sitemap');
    await readOne(reader, recorder, writer, page);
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
      siteLinks: siteLinks.length,
    },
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
}

/**
 * Записать сайты из sites.tsv набора. Уже записанные (`capture.json` есть) пропускаются: повторная
 * запись не ходит на сайт второй раз; перезаписать - удалить каталог сайта вручную.
 */
export async function captureCorpus(options: CaptureRunOptions): Promise<SiteCaptureSummary[]> {
  const entries = parseSitesTsv(readFileSync(join(options.corpus, SITES_FILE), 'utf8'))
    .filter((entry) => options.sites === undefined || options.sites.includes(entry.host))
    .filter((entry) => !existsSync(join(siteDir(options.corpus, entry.host), CAPTURE_FILE)));
  const writers = new Map<string, SiteCorpusWriter>();
  const writerFor = (host: string): SiteCorpusWriter => {
    const key = siteKeyOf(host);
    let writer = writers.get(key);
    if (writer === undefined) {
      const entry = entries.find((item) => siteKeyOf(item.host) === key);
      writer = new SiteCorpusWriter(siteDir(options.corpus, entry?.host ?? key));
      writers.set(key, writer);
    }
    return writer;
  };
  const recorder = new RecordingTransport((key) => writerFor(key), {
    ...(options.network === undefined ? {} : { network: options.network }),
    ...(options.minIntervalMs === undefined ? {} : { minIntervalMs: options.minIntervalMs }),
  });
  // Журнал читателя (без адресов) не нужен: сбои чтения видны в pages.json.
  const reader = new DirectWebPageReader({
    transport: recorder.transport,
    log: () => undefined,
    ...(options.resolver === undefined ? {} : { resolver: options.resolver }),
  });
  const queue = [...entries];
  const results: SiteCaptureSummary[] = [];
  const worker = async (): Promise<void> => {
    for (let entry = queue.shift(); entry !== undefined; entry = queue.shift()) {
      const summary = await captureSite(entry, reader, recorder, writerFor(entry.host));
      results.push(summary);
      // В итог - только числа и хост: тексты страниц не выводим.
      options.report?.(
        `${entry.host}: ok ${summary.pagesOk}, failed ${summary.pagesFailed}, ` +
          `network ${summary.requests.network}, parity mismatches ${summary.parityMismatches}`,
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
  await captureCorpus({
    corpus,
    ...(sites === undefined ? {} : { sites }),
    ...(parallel === undefined ? {} : { parallel: Number(parallel) }),
    report: (line) => process.stdout.write(`${line}\n`),
  });
}
