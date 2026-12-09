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
import { SiteDigestSchemeV2, type DigestPagePicker } from '../../src/supplier-digest-v2';
import {
  buildDiscoveryWorld,
  companyPage,
  employeeContext,
  hit,
} from '../../tests/project/supplier-discovery-support';

/*
 * Время и чтения сводки сайтов в пополнении базы (patch-145), синтетика без сети и модели.
 *
 *   bun eval/site-digest/discovery-timing.ts [--seeds 20] [--pick-ms 5000] [--digest-ms 15000]
 *
 * Один вызов `findSuppliersForBase` на 10 новых веб-кандидатов, схемы `current` и `v2`.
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
/** Пустых шагов виртуальных часов подряд до признания зависания. */
const IDLE_STEPS_MAX = 200;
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

const realSetTimeout = globalThis.setTimeout;
const realClearTimeout = globalThis.clearTimeout;

/** Таймер виртуальных часов. */
interface VirtualTimer {
  at: number;
  seq: number;
  wake: () => void;
}

/**
 * Виртуальные часы: `sleep` и `setTimeout` кода (потолки, таймауты моделей) ставят таймер,
 * `run` двигает время к ближайшему, когда всё остальное ждёт таймеров.
 */
export class VirtualTime {
  now = 0;
  private seq = 0;
  private timers: VirtualTimer[] = [];

  private add(ms: number, wake: () => void): VirtualTimer {
    const timer = { at: this.now + Math.max(0, ms), seq: this.seq, wake };
    this.seq += 1;
    this.timers.push(timer);
    return timer;
  }

  /** Пауза; отмена сигналом - ошибка `AbortError`, как у настоящего чтения. */
  sleep(ms: number, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      if (signal?.aborted === true) {
        reject(new DOMException('aborted', 'AbortError'));
        return;
      }
      const timer = this.add(ms, resolve);
      signal?.addEventListener(
        'abort',
        () => {
          this.timers = this.timers.filter((other) => other !== timer);
          reject(new DOMException('aborted', 'AbortError'));
        },
        { once: true },
      );
    });
  }

  /** Довести работу до конца на виртуальных таймерах (глобальные таймеры подменены). */
  async run<T>(work: () => Promise<T>): Promise<T> {
    const patched = globalThis as unknown as Record<'setTimeout' | 'clearTimeout', unknown>;
    patched.setTimeout = (fn: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) =>
      this.add(ms ?? 0, () => fn(...args));
    patched.clearTimeout = (timer: unknown) => {
      this.timers = this.timers.filter((other) => other !== timer);
    };
    try {
      return await this.loop(work());
    } finally {
      patched.setTimeout = realSetTimeout;
      patched.clearTimeout = realClearTimeout;
    }
  }

  private async loop<T>(work: Promise<T>): Promise<T> {
    let settled = false;
    const done = work.finally(() => {
      settled = true;
    });
    done.catch(() => undefined);
    let idle = 0;
    while (!settled) {
      await drain();
      if (settled) break;
      if (this.timers.length === 0) {
        idle += 1;
        if (idle > IDLE_STEPS_MAX) throw new Error('virtual time stuck');
        continue;
      }
      idle = 0;
      this.timers.sort((a, b) => a.at - b.at || a.seq - b.seq);
      const at = this.timers[0]?.at ?? this.now;
      this.now = at;
      const due = this.timers.filter((timer) => timer.at === at);
      this.timers = this.timers.filter((timer) => timer.at !== at);
      for (const timer of due) timer.wake();
    }
    return done;
  }
}

/** Дать отработать всем ожидающим продолжениям (микрозадачи и настоящие таймеры 0 мс). */
async function drain(): Promise<void> {
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => realSetTimeout(resolve, 0));
  await new Promise((resolve) => setImmediate(resolve));
}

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
}

/** Один вызов `findSuppliersForBase` на виртуальных часах. */
export async function simulateDiscovery(options: TimingOptions): Promise<TimingResult> {
  const time = new VirtualTime();
  const hosts = Array.from({ length: CANDIDATES }, (_, index) => hostOf(index));
  const world = await buildDiscoveryWorld({
    hitsBySearch: [hosts.map((host, i) => hit(host, `Поставщик-${i + 1}`, QUERY, HIT_PATH))],
  });
  const { deps } = world;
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
  deps.log = () => undefined;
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
    const v2 = new SiteDigestSchemeV2({
      sitemapReader: new FakeSitemapReader(reader),
      picker,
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

const seconds = (ms: number): string => (ms / SECOND).toFixed(0);

function percentile(values: readonly number[], share: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(share * sorted.length))] ?? 0;
}

async function main(): Promise<void> {
  const seeds = argNumber('--seeds', DEFAULT_SEEDS);
  const pickMs = argNumber('--pick-ms', DEFAULT_PICK_MS);
  const digestMs = argNumber('--digest-ms', DEFAULT_DIGEST_MS);
  console.log(`pick ${pickMs} ms, digest ${digestMs} ms, seeds ${seeds}`);
  console.log(
    'scheme|timeouts|shortlist|charged site/url|free|timeouts|denied|left site/url|digests|' +
      'call s p50/max|digest phase s p50/max|worst candidate s|shortlist limited',
  );
  for (const shortlist of [false, true]) {
    for (const timeoutShare of SHARES) {
      for (const scheme of ['current', 'v2'] as const) {
        const runs: TimingResult[] = [];
        const count = timeoutShare === 0 ? 1 : seeds;
        for (let seed = 1; seed <= count; seed += 1) {
          runs.push(
            await simulateDiscovery({ scheme, timeoutShare, seed, pickMs, digestMs, shortlist }),
          );
        }
        const avg = (pick: (run: TimingResult) => number): string =>
          (runs.reduce((sum, run) => sum + pick(run), 0) / runs.length).toFixed(1);
        const calls = runs.map((run) => run.callMs);
        const phases = runs.map((run) => run.digestPhaseMs);
        console.log(
          [
            scheme,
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
          ].join('|'),
        );
      }
    }
  }
}

if (import.meta.main) await main();
