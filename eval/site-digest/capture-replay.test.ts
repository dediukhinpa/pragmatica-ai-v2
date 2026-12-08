import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DirectWebPageReader, type HttpTransport } from '@business-ai/adapters';

import { captureCorpus } from './capture';
import {
  CAPTURE_FILE,
  RESPONSES_FILE,
  SITES_FILE,
  loadPages,
  loadText,
  siteDir,
} from './corpus';
import { PLATFORM_PAGE_TEXT_MAX_CHARS, fullPageText, truncatedLikePlatform } from './full-text';
import { parseSitesTsv } from './sites-tsv';
import {
  GZIP_HOST,
  HOST,
  ORIGIN,
  TAIL_MARK,
  fakeNetwork,
  html,
  publicResolver,
} from './synthetic-site';
import {
  BUDGET_EXCEEDED,
  RecordingTransport,
  ReplayStore,
  replayAddressAllowed,
  type ResponseSink,
} from './transports';

const dirs: string[] = [];
function tempCorpus(): string {
  const dir = mkdtempSync(join(tmpdir(), 'site-digest-'));
  dirs.push(dir);
  writeFileSync(
    join(dir, SITES_FILE),
    `# host\tкатегория\tзапросы\n${HOST}\tсклад сувенирки\t` +
      `кружки с логотипом|${ORIGIN}/catalog/mugs\tакции на кружки\n`,
  );
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function captured(): Promise<{ dir: string; hits: Map<string, number> }> {
  const dir = tempCorpus();
  const hits = new Map<string, number>();
  await captureCorpus({
    corpus: dir,
    network: fakeNetwork(hits),
    resolver: publicResolver,
    minIntervalMs: 0,
    parallel: 1,
  });
  return { dir, hits };
}

describe('запись набора', () => {
  test('каждый адрес запрашивается у сайта один раз, pdf и чужой сайт не читаются', async () => {
    const { hits } = await captured();
    expect([...hits.values()].every((count) => count === 1)).toBe(true);
    expect(hits.has(`${ORIGIN}/price.pdf`)).toBe(false);
    expect([...hits.keys()].some((url) => url.includes('other.test'))).toBe(false);
    expect(hits.has(`${ORIGIN}/sitemap-main.xml`)).toBe(true);
  });

  test('страницы, роли, полный текст за пределом платформы и сверка с ней', async () => {
    const { dir } = await captured();
    const site = siteDir(dir, HOST);
    const pages = loadPages(site);
    const mugs = pages.find((page) => page.requestedUrl === `${ORIGIN}/catalog/mugs`);
    expect(mugs?.roles).toEqual(['hit', 'link']);
    expect(mugs?.queries).toEqual(['q1']);
    expect(mugs?.platformChars).toBe(PLATFORM_PAGE_TEXT_MAX_CHARS);
    expect(mugs?.fullChars ?? 0).toBeGreaterThan(PLATFORM_PAGE_TEXT_MAX_CHARS);
    expect(loadText(site, mugs?.id ?? '')).toContain(TAIL_MARK);
    expect(pages.every((page) => page.parityOk !== false)).toBe(true);
    const old = pages.find((page) => page.requestedUrl === `${ORIGIN}/old-promo`);
    expect(old?.url).toBe(`${ORIGIN}/promo`);
    const summary = JSON.parse(readFileSync(join(site, CAPTURE_FILE), 'utf8')) as {
      readSite: { pages: string[] };
      sitemaps: Array<{ url: string; platformStatus: string; recorded: boolean }>;
      robots: { sitemaps: string[] };
      linksSkippedBinary: number;
    };
    expect(summary.readSite.pages).toEqual([`${ORIGIN}/`, `${ORIGIN}/contacts`]);
    expect(summary.robots.sitemaps).toEqual([`${ORIGIN}/sitemap-main.xml`]);
    expect(summary.sitemaps.map((item) => item.platformStatus)).toEqual([
      'unsupported_content_type',
      'unsupported_content_type',
    ]);
    expect(summary.sitemaps.every((item) => item.recorded)).toBe(true);
    expect(summary.linksSkippedBinary).toBe(1);
  });

  test('дозапись ходит в сеть только за новыми адресами и не дублирует ответы', async () => {
    const { dir } = await captured();
    const site = siteDir(dir, HOST);
    const before = readFileSync(join(site, RESPONSES_FILE), 'utf8').split('\n').length;
    writeFileSync(
      join(dir, SITES_FILE),
      `${HOST}\tсклад\tкружки|${ORIGIN}/catalog/mugs\tновое|${ORIGIN}/catalog/new\n`,
    );
    const hits = new Map<string, number>();
    const [again] = await captureCorpus({
      corpus: dir,
      network: fakeNetwork(hits),
      resolver: publicResolver,
      minIntervalMs: 0,
    });
    expect([...hits.keys()]).toEqual([`${ORIGIN}/catalog/new`]);
    expect(again?.requests.network).toBe(1);
    const after = readFileSync(join(site, RESPONSES_FILE), 'utf8').split('\n').length;
    expect(after).toBe(before + 1);
    const added = loadPages(site).find((page) => page.requestedUrl === `${ORIGIN}/catalog/new`);
    expect(added).toMatchObject({ roles: ['hit'], queries: ['q2'], status: 'http_error' });
  });
});

describe('сайт, сжимающий ответ вопреки identity', () => {
  test('боевой читатель видит мусор, полный текст и ссылки - по распакованному телу', async () => {
    const dir = tempCorpus();
    writeFileSync(join(dir, SITES_FILE), `${GZIP_HOST}\tсклад\tкружки\n`);
    await captureCorpus({
      corpus: dir,
      network: fakeNetwork(new Map()),
      resolver: publicResolver,
      minIntervalMs: 0,
    });
    const site = siteDir(dir, GZIP_HOST);
    const summary = JSON.parse(readFileSync(join(site, CAPTURE_FILE), 'utf8')) as {
      readSite: { siteLinks: number };
      readSiteDecoded: { siteLinks: number };
      garbledPages: number;
      robots: { sitemaps: string[] };
    };
    expect(summary.readSite.siteLinks).toBe(0);
    expect(summary.readSiteDecoded.siteLinks).toBeGreaterThan(0);
    expect(summary.garbledPages).toBeGreaterThan(0);
    expect(summary.robots.sitemaps).toEqual([`https://${GZIP_HOST}/sitemap-main.xml`]);
    const home = loadPages(site).find((page) => page.roles.includes('home'));
    expect(home).toMatchObject({ status: 'ok', garbled: true, contentEncoding: 'gzip' });
    expect(loadText(site, home?.id ?? '')).toContain('Склад сувенирной продукции');

    const store = new ReplayStore();
    store.addSiteDir(site);
    const asProduction = new DirectWebPageReader({
      transport: store.transport,
      resolver: store.resolver,
      log: () => undefined,
    });
    const asDecoded = new DirectWebPageReader({
      transport: store.decodedTransport,
      resolver: store.resolver,
      log: () => undefined,
    });
    const raw = await asProduction.readUrl(`https://${GZIP_HOST}/`);
    const decoded = await asDecoded.readUrl(`https://${GZIP_HOST}/`);
    expect(raw.pages[0]?.text.includes('Склад сувенирной')).toBe(false);
    expect(decoded.pages[0]?.text).toContain('Склад сувенирной продукции');
  });
});

describe('воспроизведение', () => {
  test('читатель платформы на записанном отдаёт те же страницы без сети', async () => {
    const { dir } = await captured();
    const store = new ReplayStore();
    store.addSiteDir(siteDir(dir, HOST));
    const reader = new DirectWebPageReader({
      transport: store.transport,
      resolver: store.resolver,
      log: () => undefined,
    });
    const site = await reader.readSite(HOST, { findContacts: true });
    expect(site.pages.map((page) => page.url)).toEqual([`${ORIGIN}/`, `${ORIGIN}/contacts`]);
    const mugs = await reader.readUrl(`${ORIGIN}/catalog/mugs`);
    const stored = loadPages(siteDir(dir, HOST)).find(
      (page) => page.url === `${ORIGIN}/catalog/mugs`,
    );
    expect(truncatedLikePlatform(loadText(siteDir(dir, HOST), stored?.id ?? '') ?? '')).toBe(
      mugs.pages[0]?.text ?? '',
    );
    expect(store.misses.count).toBe(0);
  });

  test('незаписанный адрес - 404 и счётчик «нет в наборе»', async () => {
    const { dir } = await captured();
    const store = new ReplayStore();
    store.addSiteDir(siteDir(dir, HOST));
    const reader = new DirectWebPageReader({
      transport: store.transport,
      resolver: store.resolver,
      log: () => undefined,
    });
    const outcome = await reader.readUrl(`${ORIGIN}/nowhere`);
    expect(outcome.status).toBe('failed');
    expect(outcome.failureCode).toBe('http_error');
    expect(store.misses).toEqual({ count: 1, urls: [`${ORIGIN}/nowhere`] });
  });

  test('записанный сбой сети воспроизводится сбоем, а не пустой страницей', async () => {
    const sink: ResponseSink = { addResponse: () => undefined };
    const failing: HttpTransport = async () => {
      throw new Error('connect');
    };
    const recorder = new RecordingTransport(() => sink, { network: failing, minIntervalMs: 0 });
    const reader = new DirectWebPageReader({
      transport: recorder.transport,
      resolver: publicResolver,
      log: () => undefined,
    });
    const first = await reader.readUrl(`${ORIGIN}/down`);
    const second = await reader.readUrl(`${ORIGIN}/down`);
    expect(first.failureCode).toBe('url_not_accessible');
    expect(second.failureCode).toBe('url_not_accessible');
    expect(recorder.stats.get(HOST)).toEqual({
      network: 1,
      cached: 1,
      failed: 1,
      budgetExceeded: 0,
    });
  });

  test('ответ медленнее таймаута боя воспроизводится сбоем', async () => {
    const slowMs = 500;
    const timeoutMs = 100;
    const store = new ReplayStore(timeoutMs);
    const meta = {
      id: 'r-slow',
      url: `${ORIGIN}/slow`,
      status: 200,
      contentType: 'text/html',
      bytes: 1,
      hasBody: true,
      at: new Date(0).toISOString(),
      elapsedMs: slowMs,
    };
    store.add({ meta, body: new TextEncoder().encode('<p>медленно</p>') });
    const reader = new DirectWebPageReader({
      transport: store.transport,
      resolver: store.resolver,
      log: () => undefined,
    });
    const outcome = await reader.readUrl(`${ORIGIN}/slow`);
    expect(outcome.status).toBe('failed');
    expect(store.timedOut).toBe(1);
  });

  test('адрес-заглушка резолвера проходит защиту читателя', () => {
    expect(replayAddressAllowed()).toBe(true);
  });
});

describe('вежливость и предел записи', () => {
  test('запросы к одному сайту не чаще интервала, к разным - без ожидания', async () => {
    const interval = 60;
    const starts: Array<{ host: string; at: number }> = [];
    const network: HttpTransport = async (request) => {
      starts.push({ host: request.url.hostname, at: performance.now() });
      return fakeNetwork(new Map())(request);
    };
    const sink: ResponseSink = { addResponse: () => undefined };
    const recorder = new RecordingTransport(() => sink, { network, minIntervalMs: interval });
    const reader = new DirectWebPageReader({
      transport: recorder.transport,
      resolver: publicResolver,
      log: () => undefined,
    });
    await Promise.all([
      reader.readUrl(`${ORIGIN}/`).then(() => reader.readUrl(`${ORIGIN}/promo`)),
      reader.readUrl('https://drugoy-primer.test/'),
    ]);
    const own = starts.filter((item) => item.host === HOST);
    const other = starts.find((item) => item.host !== HOST);
    // Допуск на точность таймера: интервал между началами не меньше заданного без 5 мс.
    const timerSlackMs = 5;
    expect((own[1]?.at ?? 0) - (own[0]?.at ?? 0)).toBeGreaterThanOrEqual(interval - timerSlackMs);
    expect((other?.at ?? Infinity) - (own[0]?.at ?? 0)).toBeLessThan(interval);
  });

  test('сверх предела запросов на сайт - сбой без обращения к сети', async () => {
    const hits = new Map<string, number>();
    const sink: ResponseSink = { addResponse: () => undefined };
    const recorder = new RecordingTransport(() => sink, {
      network: fakeNetwork(hits),
      minIntervalMs: 0,
      maxRequestsPerSite: 1,
    });
    const request = {
      address: { address: '93.184.215.14', family: 4 as const },
      headers: {},
      signal: new AbortController().signal,
    };
    await recorder.transport({ ...request, url: new URL(`${ORIGIN}/`) });
    const over = recorder.transport({ ...request, url: new URL(`${ORIGIN}/promo`) });
    await expect(over).rejects.toThrow(BUDGET_EXCEEDED);
    expect(hits.size).toBe(1);
  });
});

describe('полный текст и список сайтов', () => {
  test('меню вырезается, текст после предела сохраняется', () => {
    const page = html('Т', `<nav><a href="/">Меню</a></nav><p>${'а '.repeat(13_000)}конец</p>`);
    const full = fullPageText(page, false);
    expect(full.includes('Меню')).toBe(false);
    expect(full.endsWith('конец')).toBe(true);
    expect(fullPageText('строка 1\n\nстрока 2', true)).toBe('строка 1 строка 2');
  });

  test('TSV: запросы с адресом выдачи и без, ошибки формата с номером строки', () => {
    const sites = parseSitesTsv(`# заголовок\n${HOST}\tкат\tзапрос один|${ORIGIN}/a\tзапрос два\n`);
    expect(sites).toEqual([
      {
        host: HOST,
        category: 'кат',
        queries: [
          { id: 'q1', text: 'запрос один', hitUrl: `${ORIGIN}/a` },
          { id: 'q2', text: 'запрос два' },
        ],
      },
    ]);
    expect(() => parseSitesTsv(`${HOST}\tкат\n`)).toThrow('sites.tsv:1');
    expect(() => parseSitesTsv(`не сайт\tкат\tq\n`)).toThrow('sites.tsv:1');
    expect(() => parseSitesTsv(`${HOST}\tкат\tq|ftp://x\n`)).toThrow('sites.tsv:1');
  });

  test('поддомен сайта пишется в каталог самого сайта', async () => {
    const dir = tempCorpus();
    writeFileSync(
      join(dir, SITES_FILE),
      `${HOST}\tсклад\tкружки|https://shop.${HOST}/catalog\n`,
    );
    await captureCorpus({
      corpus: dir,
      network: fakeNetwork(new Map()),
      resolver: publicResolver,
      minIntervalMs: 0,
    });
    expect(existsSync(siteDir(dir, `shop.${HOST}`))).toBe(false);
    const responses = readFileSync(join(siteDir(dir, HOST), RESPONSES_FILE), 'utf8');
    expect(responses).toContain(`https://shop.${HOST}/catalog`);
  });

  test('каталог набора не создаётся для сайтов, которых нет в списке', async () => {
    const dir = tempCorpus();
    await captureCorpus({
      corpus: dir,
      sites: ['drugoy-primer.test'],
      network: fakeNetwork(new Map()),
      resolver: publicResolver,
      minIntervalMs: 0,
    });
    expect(existsSync(siteDir(dir, HOST))).toBe(false);
  });
});
