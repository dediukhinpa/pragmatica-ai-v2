import {
  WebSearchLimiter,
  mapPool,
  runAuditedWebPageRead,
  type ToolContext,
  type WebPage,
  type WebPageReadOptions,
  type WebPageReadOutcome,
  type WebPageReader,
  type WebSearchScope,
} from '@business-ai/core';

import type { SupplierDigestScheme } from '../../src/kit/ports/supplier-digest-scheme';
import { findSuppliersForBase } from '../../src/supplier-discovery';
import {
  SiteDigestSchemeV2,
  type DigestNextPicker,
  type DigestPagePicker,
} from '../../src/supplier-digest-v2';
import {
  buildDiscoveryWorld,
  companyPage,
  employeeContext,
  hit,
} from '../../tests/project/supplier-discovery-support';
import { VirtualTime } from '../../tests/project/virtual-time';

/*
 * Время и чтения сводки сайтов в пополнении базы (patch-145), синтетика без сети и модели.
 *
 *   bun eval/site-digest/discovery-timing.ts [--seeds 20] [--pick-ms 5000] [--digest-ms 15000]
 *     [--search-ms 3000] [--agentic]
 *
 * Один вызов `findSuppliersForBase` на 10 новых веб-кандидатов, схемы `current` и `v2`: все в
 * выдаче одного поиска или 5 + 5 в двух поисках (как на бою 09.12, patch-147). `--agentic` -
 * ещё строка `v2+a`: схема v2 с агентным чтением (шаг модели - как выбор страниц, `--pick-ms`).
 * Читатель-подделка: обычная страница - `PAGE_MS`, доля страниц (по хэшу адреса и зерну) - в
 * таймаут платформы `PAGE_TIMEOUT_MS` с исходом `failed`. Модель выбора страниц и модель сводки -
 * подделки с задержкой. Время - виртуальные часы: задержки не ждутся по-настоящему, порядок
 * событий тот же, что при настоящих таймерах. Лимитеры - как на бою: чтения сайтов 60 за ход
 * (`WEB_FETCH_MAX_PER_TURN=60`), чтения по адресу 12 за ход и 60 за окно. «Проверка артикулов»
 * шорт-листа в том же ходе - чтения сайтов строк показа (10 строк по 5, как
 * `shortlist-web-details.ts`), идут параллельно с discovery и тем же лимитером хода.
 */

/** Обычная страница платформы, мс. */
export const PAGE_MS = 1_000;
/** Таймаут страницы платформы, мс. */
export const PAGE_TIMEOUT_MS = 10_000;
/** Новых веб-кандидатов за вызов (выдача одного поиска, все новые). */
export const CANDIDATES = 10;
/** Лимиты хода и окна на бою (patch-141: `WEB_FETCH_MAX_PER_TURN=60`). */
export const FETCH_MAX_PER_TURN = 60;
export const FETCH_MAX_PER_WINDOW = 60;
export const URL_READ_MAX_PER_TURN = 12;
export const URL_READ_MAX_PER_WINDOW = 60;
/** Строк шорт-листа в проверке того же хода и их параллель (`DETAILS_CONCURRENCY`). */
export const SHORTLIST_ROWS = 10;
const SHORTLIST_CONCURRENCY = 5;
/** Сколько номеров ссылок возвращает подделка выбора страниц (верх `DIGEST_PICK_MAX`). */
const PICKED_NUMBERS = 6;
/** Сколько страниц каталога в sitemap.xml каждого сайта. */
const SITEMAP_CATALOG_PAGES = 30;
/** Шаг FNV-1a. */
const FNV_OFFSET = 0x811c9dc5;
const FNV_PRIME = 0x01000193;
const UINT32 = 0x1_0000_0000;

const QUERY = 'ёлочные игрушки';
const HIT_PATH = '/catalog/igrushki/';
/** Разделы сайта: адреса со словами разделов (их выбирают и слова, и модель). */
const SECTION_PATHS = [
  '/o-kompanii/',
  '/proizvodstvo/',
  '/nanesenie-logotipa/',
  '/ceny/',
  '/akcii/',
  '/skidki/',
  '/dostavka/',
  '/oplata/',
  '/preimushchestva/',
  '/otzyvy/',
  '/garantiya/',
  '/kontakty/',
];

/** Текст страниц разделов: слова разделов из `SECTION_TEXT_WORDS` схемы v2. */
const SECTION_TEXTS: Readonly<Record<string, string>> = {
  '/o-kompanii/': 'Наша компания занимается ёлочными игрушками',
  '/proizvodstvo/': 'Производство ёлочных игрушек на своём оборудовании',
  '/nanesenie-logotipa/': 'Нанесение логотипа печатью и гравировкой',
  '/ceny/': 'Цена шара от 120 руб. за штуку',
  '/akcii/': 'Акция: скидка 10% на первый заказ',
  '/skidki/': 'Скидка 5% постоянным клиентам',
  '/preimushchestva/': 'Гарантия качества и быстрая отгрузка',
  '/otzyvy/': 'Клиенты отмечают опыт и надёжность',
};

/** Псевдослучайное число [0, 1) по строке: страница в таймауте при любом порядке чтений. */
function unitHash(text: string): number {
  let hash = FNV_OFFSET;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, FNV_PRIME) >>> 0;
  }
  return hash / UINT32;
}

const hostOf = (index: number): string => `postavshik-${String(index + 1).padStart(2, '0')}.test`;

function pageHtml(host: string, path: string): string {
  const links =
    path === '/'
      ? [...SECTION_PATHS, HIT_PATH].map((link) => `<a href="${link}">Раздел ${link}</a>`).join('')
      : '';
  // Пять разделов из шести; условий заказа («риски») нет нигде, поэтому второй проход по карте
  // идёт всегда - как на бою (12,2 чтения и 5,09 раздела на пару).
  const text = SECTION_TEXTS[path] ?? 'Ёлочные игрушки в каталоге';
  const body = `<p>${text} (страница ${path} сайта ${host}).</p>`;
  return `<html><head><title>${host}</title></head><body>${links}${body}</body></html>`;
}

function sitemapXml(host: string): string {
  const paths = [
    ...SECTION_PATHS,
    ...Array.from({ length: SITEMAP_CATALOG_PAGES }, (_, i) => `/catalog/tovar-${i + 1}/`),
  ];
  const urls = paths.map((path) => `<url><loc>https://${host}${path}</loc></url>`).join('');
  return `<?xml version="1.0" encoding="UTF-8"?><urlset>${urls}</urlset>`;
}

const failed = (code: string): WebPageReadOutcome => ({
  status: 'failed',
  pages: [],
  failureCode: code,
  errorCodes: [code],
  interrupted: false,
  usage: { reads: 1, sourceDomains: [], estimatedCostUsd: 0 },
});

const ok = (pages: WebPage[], host: string): WebPageReadOutcome => ({
  status: 'ok',
  pages,
  errorCodes: [],
  interrupted: false,
  usage: { reads: pages.length, sourceDomains: [host], estimatedCostUsd: 0 },
});

type ReadUrlOptions = Pick<WebPageReadOptions, 'signal'>;

/** Счётчики читателя-подделки. */
export interface ReaderCounts {
  site: number;
  url: number;
  sitemap: number;
  timeouts: number;
}

/** Читатель-подделка платформы: сайт (главная и контакты) и страница по адресу. */
class FakePlatformReader implements WebPageReader {
  constructor(
    private readonly time: VirtualTime,
    private readonly timeoutShare: number,
    private readonly seed: number,
    readonly counts: ReaderCounts,
  ) {}

  /** Страница: обычная или в таймауте (по хэшу адреса и зерна). */
  async wait(url: string, signal?: AbortSignal): Promise<boolean> {
    const timedOut = unitHash(`${this.seed}|${url}`) < this.timeoutShare;
    await this.time.sleep(timedOut ? PAGE_TIMEOUT_MS : PAGE_MS, signal);
    if (timedOut) this.counts.timeouts += 1;
    return !timedOut;
  }

  async readSite(site: string, options?: WebPageReadOptions): Promise<WebPageReadOutcome> {
    this.counts.site += 1;
    const host = site.replace(/^https?:\/\//u, '').replace(/\/.*$/u, '');
    if (!(await this.wait(`https://${host}/#site`, options?.signal))) return failed('timeout');
    const index = Number(host.match(/\d+/u)?.[0] ?? '0');
    const home: WebPage = {
      url: `https://${host}/`,
      text: companyPage({ legal: `ООО «Поставщик-${index}»`, city: 'Тестовск' }),
    };
    const contacts = `https://${host}/kontakty/`;
    if (!(await this.wait(`${contacts}#site`, options?.signal))) return ok([home], host);
    return ok([home, { url: contacts, text: `Контакты поставщика ${index}: склад.` }], host);
  }

  async readUrl(url: string, options?: ReadUrlOptions): Promise<WebPageReadOutcome> {
    this.counts.url += 1;
    const parsed = new URL(url);
    if (!(await this.wait(url, options?.signal))) return failed('timeout');
    const html = pageHtml(parsed.hostname, parsed.pathname);
    return ok([{ url, text: html.replace(/<[^>]+>/gu, ' '), html }], parsed.hostname);
  }
}

/** Читатель sitemap.xml (у схемы v2 свой, xml отдаётся текстом). */
class FakeSitemapReader implements WebPageReader {
  constructor(private readonly platform: FakePlatformReader) {}

  async readSite(): Promise<WebPageReadOutcome> {
    return failed('not_supported');
  }

  async readUrl(url: string, options?: ReadUrlOptions): Promise<WebPageReadOutcome> {
    this.platform.counts.sitemap += 1;
    if (!(await this.platform.wait(url, options?.signal))) return failed('timeout');
    const host = new URL(url).hostname;
    return ok([{ url, text: sitemapXml(host) }], host);
  }
}

/** Лимитер со счётчиком занятого и отказов. */
class CountingLimiter extends WebSearchLimiter {
  used = 0;
  denied = 0;

  override acquire(scope: WebSearchScope, cost = 1): void {
    try {
      super.acquire(scope, cost);
    } catch (error) {
      this.denied += 1;
      throw error;
    }
    this.used += cost;
  }

  override release(scope: WebSearchScope): void {
    super.release(scope);
    this.used -= 1;
  }
}

/** Параметры прогона. */
export interface TimingOptions {
  scheme: 'current' | 'v2';
  timeoutShare: number;
  seed: number;
  pickMs: number;
  digestMs: number;
  /** Проверка строк шорт-листа в том же ходе, параллельно. */
  shortlist: boolean;
  /** Кандидатов в выдаче каждого поиска (по умолчанию все в одном). */
  searches?: readonly number[];
  /** Время одного платного поиска, мс (по умолчанию 0). */
  searchMs?: number;
  /** Схема v2 с агентным чтением (patch-147): шаг модели берёт первые предложенные ссылки. */
  agentic?: boolean;
}

/** Итог прогона. */
export interface TimingResult {
  scheme: 'current' | 'v2';
  timeoutShare: number;
  seed: number;
  shortlist: boolean;
  /** Платные чтения (лимитер занят) и бесплатные (лимитер не трогается). */
  charged: { site: number; url: number };
  free: number;
  timeouts: number;
  /** Отказы лимитера за ход (discovery + шорт-лист). */
  denied: number;
  /** Остаток лимитов хода после вызова. */
  left: { site: number; url: number };
  digests: number;
  /** Время вызова discovery, мс виртуального времени. */
  callMs: number;
  /** От начала работы сводок (первая сводка) до конца вызова, мс. */
  digestPhaseMs: number;
  /** Худший кандидат: от начала его сводки до ответа модели сводки, мс. */
  worstCandidateMs: number;
  /** Строк шорт-листа, которым отказал лимит. */
  shortlistLimited: number;
  shortlistMs: number;
  /** События: сводка не успела к потолку, сбой чтения сайта, чтение оборвано потолком. */
  timeOuts: number;
  fetchErrors: number;
  readsCancelled: number;
}

/** Один вызов `findSuppliersForBase` на виртуальных часах. */
export async function simulateDiscovery(options: TimingOptions): Promise<TimingResult> {
  const hosts = Array.from({ length: CANDIDATES }, (_, index) => hostOf(index));
  const hits = hosts.map((host, i) => hit(host, `Поставщик-${i + 1}`, QUERY, HIT_PATH));
  let from = 0;
  const hitsBySearch = (options.searches ?? [CANDIDATES]).map((size) => {
    from += size;
    return hits.slice(from - size, from);
  });
  const world = await buildDiscoveryWorld({ hitsBySearch });
  const { deps } = world;
  // Часы зависимостей идут вместе с виртуальными: по ним считается потолок сводок вызова.
  const time = new VirtualTime(deps.clock);
  const counts: ReaderCounts = { site: 0, url: 0, sitemap: 0, timeouts: 0 };
  const reader = new FakePlatformReader(time, options.timeoutShare, options.seed, counts);
  deps.webPageReader = reader;
  const fetchLimiter = new CountingLimiter({
    clock: deps.clock,
    maxPerTurn: FETCH_MAX_PER_TURN,
    userMaxPerWindow: FETCH_MAX_PER_WINDOW,
  });
  const urlLimiter = new CountingLimiter({
    clock: deps.clock,
    maxPerTurn: URL_READ_MAX_PER_TURN,
    userMaxPerWindow: URL_READ_MAX_PER_WINDOW,
  });
  deps.webFetchLimiter = fetchLimiter;
  deps.webUrlReadLimiter = urlLimiter;
  const events = { timeOuts: 0, fetchErrors: 0, readsCancelled: 0 };
  const count = (event: string): void => {
    if (event === 'supplier_digest_time_out') events.timeOuts += 1;
    if (event === 'web_fetch_error') events.fetchErrors += 1;
    if (event === 'supplier_digest_read_cancelled') events.readsCancelled += 1;
  };
  deps.log = count;
  deps.webSearchLog = count;
  const search = deps.web.search.bind(deps.web);
  deps.web.search = async (...args) => {
    await time.sleep(options.searchMs ?? 0);
    return search(...args);
  };
  // Кандидат - по номеру сайта: он есть и в адресе, и в названии (юрлицо или заголовок выдачи).
  const keyOf = (text: string): string => text.match(/\d+/u)?.[0]?.replace(/^0+/u, '') ?? text;
  const started = new Map<string, number>();
  const finished: number[] = [];
  let firstDigestWork = Number.POSITIVE_INFINITY;
  const mark = (key: string): void => {
    if (!started.has(key)) started.set(key, time.now);
    firstDigestWork = Math.min(firstDigestWork, time.now);
  };
  deps.supplierDigester = {
    async digest(input, { signal }) {
      const key = keyOf(input.name);
      mark(key);
      await time.sleep(options.digestMs, signal);
      finished.push(time.now - (started.get(key) ?? time.now));
      return { items: [] };
    },
  };
  if (options.scheme === 'v2') {
    const picker: DigestPagePicker = {
      async pickPages(input, { signal }) {
        await time.sleep(options.pickMs, signal);
        return input.links.slice(0, PICKED_NUMBERS).map((link) => link.n);
      },
    };
    const next: DigestNextPicker = {
      async pickNext(input, { signal }) {
        await time.sleep(options.pickMs, signal);
        return input.links.slice(0, input.max).map((link) => ({ n: link.n, url: link.url }));
      },
    };
    const v2 = new SiteDigestSchemeV2({
      sitemapReader: new FakeSitemapReader(reader),
      picker,
      next: options.agentic === true ? next : undefined,
    });
    const scheme: SupplierDigestScheme = {
      readPages(host, context, input) {
        mark(keyOf(new URL(input.hitUrl).hostname));
        return v2.readPages(host, context, input);
      },
    };
    deps.supplierDigestScheme = scheme;
  }
  const context = employeeContext();
  const discovery = async (): Promise<number> => {
    await findSuppliersForBase.execute({ query: QUERY }, deps, context);
    return time.now;
  };
  const shortlist = async (): Promise<{ limited: number; ms: number }> =>
    options.shortlist ? shortlistCheck(deps, context, time) : { limited: 0, ms: 0 };
  const [callMs, checked] = await time.run(() => Promise.all([discovery(), shortlist()]));
  const charged = { site: fetchLimiter.used, url: urlLimiter.used };
  const total = counts.site + counts.url + counts.sitemap;
  return {
    scheme: options.scheme,
    timeoutShare: options.timeoutShare,
    seed: options.seed,
    shortlist: options.shortlist,
    charged,
    free: total - charged.site - charged.url,
    timeouts: counts.timeouts,
    denied: fetchLimiter.denied + urlLimiter.denied,
    left: { site: FETCH_MAX_PER_TURN - charged.site, url: URL_READ_MAX_PER_TURN - charged.url },
    digests: finished.length,
    callMs,
    digestPhaseMs: Number.isFinite(firstDigestWork) ? callMs - firstDigestWork : 0,
    worstCandidateMs: Math.max(0, ...finished),
    shortlistLimited: checked.limited,
    shortlistMs: checked.ms,
    ...events,
  };
}

/** Чтения сайтов строк шорт-листа в том же ходе (как `readOwnPages`, по 5 одновременно). */
async function shortlistCheck(
  deps: Parameters<typeof runAuditedWebPageRead>[0],
  context: ToolContext,
  time: VirtualTime,
): Promise<{ limited: number; ms: number }> {
  const rows = Array.from({ length: SHORTLIST_ROWS }, (_, i) => `stroka-${i + 1}.test`);
  const outcomes = await mapPool(rows, SHORTLIST_CONCURRENCY, (host) =>
    runAuditedWebPageRead(deps, context, host, { catalog: { words: [QUERY] } }),
  );
  return {
    limited: outcomes.filter((outcome) => outcome.failureCode === 'rate_limited').length,
    ms: time.now,
  };
}

/** Число из аргумента `--name value`. */
function argNumber(name: string, fallback: number): number {
  const at = process.argv.indexOf(name);
  const value = at >= 0 ? Number(process.argv[at + 1]) : Number.NaN;
  return Number.isFinite(value) ? value : fallback;
}

const SECOND = 1_000;
const DEFAULT_SEEDS = 20;
const DEFAULT_PICK_MS = 5_000;
const DEFAULT_DIGEST_MS = 15_000;
const SHARES = [0, 0.2];
const DEFAULT_SEARCH_MS = 3_000;
/** Раскладки кандидатов по поискам: один поиск на 10 и два по 5 (бой 09.12). */
const LAYOUTS: readonly (readonly number[])[] = [[CANDIDATES], [CANDIDATES / 2, CANDIDATES / 2]];

const seconds = (ms: number): string => (ms / SECOND).toFixed(0);

function percentile(values: readonly number[], share: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(share * sorted.length))] ?? 0;
}

async function main(): Promise<void> {
  const seeds = argNumber('--seeds', DEFAULT_SEEDS);
  const pickMs = argNumber('--pick-ms', DEFAULT_PICK_MS);
  const digestMs = argNumber('--digest-ms', DEFAULT_DIGEST_MS);
  const searchMs = argNumber('--search-ms', DEFAULT_SEARCH_MS);
  console.log(`pick ${pickMs} ms, digest ${digestMs} ms, search ${searchMs} ms, seeds ${seeds}`);
  console.log(
    'scheme|searches|timeouts|shortlist|charged site/url|free|timeouts|denied|left site/url|' +
      'digests|call s p50/max|digest phase s p50/max|worst candidate s|shortlist limited|' +
      'time_out|web_fetch_error|read_cancelled',
  );
  const variants = [
    { scheme: 'current' as const, agentic: false, label: 'current' },
    { scheme: 'v2' as const, agentic: false, label: 'v2' },
    ...(process.argv.includes('--agentic')
      ? [{ scheme: 'v2' as const, agentic: true, label: 'v2+a' }]
      : []),
  ];
  for (const searches of LAYOUTS) {
    for (const shortlist of [false, true]) {
      for (const timeoutShare of SHARES) {
        for (const { scheme, agentic, label } of variants) {
          const runs: TimingResult[] = [];
          const count = timeoutShare === 0 ? 1 : seeds;
          for (let seed = 1; seed <= count; seed += 1) {
            runs.push(
              await simulateDiscovery({
                scheme,
                timeoutShare,
                seed,
                pickMs,
                digestMs,
                shortlist,
                searches,
                searchMs,
                agentic,
              }),
            );
          }
          const avg = (pick: (run: TimingResult) => number): string =>
            (runs.reduce((sum, run) => sum + pick(run), 0) / runs.length).toFixed(1);
          const calls = runs.map((run) => run.callMs);
          const phases = runs.map((run) => run.digestPhaseMs);
          console.log(
            [
              label,
              searches.join('+'),
              `${timeoutShare * 100}%`,
              shortlist ? 'yes' : 'no',
              `${avg((run) => run.charged.site)}/${avg((run) => run.charged.url)}`,
              avg((run) => run.free),
              avg((run) => run.timeouts),
              avg((run) => run.denied),
              `${avg((run) => run.left.site)}/${avg((run) => run.left.url)}`,
              avg((run) => run.digests),
              `${seconds(percentile(calls, 0.5))}/${seconds(Math.max(...calls))}`,
              `${seconds(percentile(phases, 0.5))}/${seconds(Math.max(...phases))}`,
              seconds(Math.max(...runs.map((run) => run.worstCandidateMs))),
              avg((run) => run.shortlistLimited),
              avg((run) => run.timeOuts),
              avg((run) => run.fetchErrors),
              avg((run) => run.readsCancelled),
            ].join('|'),
          );
        }
      }
    }
  }
}

if (import.meta.main) await main();
