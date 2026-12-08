import { closeSync, fchmodSync, openSync, writeFileSync, writeSync } from 'node:fs';
import { brotliDecompressSync, gunzipSync, inflateSync } from 'node:zlib';

import {
  DEFAULT_WEB_PAGE_FETCH_MAX_BYTES,
  DirectWebPageReader,
  createPgClient,
  nodeTransport,
  type HostResolver,
  type HttpTransport,
  type PgClient,
  type TransportResponse,
} from '@business-ai/adapters';

import { registrableDomain } from '@business-ai/core';

import { isValidInn } from '../../src/kit/domain/requisites';
import { parseRegistryPage, plainText, stripNoise } from '../../src/kit/domain/supplier-registry';
import {
  REJECT_REASONS,
  countReasons,
  diagnoseRegistryPeople,
  samePeople,
  type PeopleDiagnosis,
  type RejectReason,
} from './diagnose';
import { SOURCES, type RegistrySource } from './sources';

/*
 * Разовая сверка разбора людей на настоящих страницах реестров (patch-143, Z1). Только чтение:
 * N поставщиков с ИНН из базы (SELECT в транзакции READ ONLY) -> поиск реестра по ИНН ->
 * страница компании -> `parseRegistryPeople` и диагностический разбор с причинами отказа.
 *
 *   bun run eval/registry-check/check.ts [--limit 20] [--offset 0] [--max-requests 150]
 *     [--sources checko,listorg] [--out <файл.json>] [--people-file <файл.jsonl>]
 *
 * Страницы читает `DirectWebPageReader` платформы (проверка адресов внутри), сеть - боевой
 * транспорт с паузой не меньше 3 с между запросами к хосту и общим пределом запросов. Капча
 * и блокировка не обходятся: считаются, после 3 подряд источник останавливается.
 * В stdout и --out - только числа. ФИО и строки отказов - только в --people-file (права 600).
 */

/** Пауза между началами запросов к одному хосту, мс (не чаще 1 запроса в 3 с). */
export const HOST_MIN_INTERVAL_MS = 3000;
/** Сколько блокировок подряд останавливают источник. */
export const BLOCKS_TO_STOP = 3;
/** Поставщиков по умолчанию. */
export const DEFAULT_LIMIT = 20;
/** Предел сетевых запросов за запуск по умолчанию (на 20 поставщиков x 2 реестра хватает). */
export const DEFAULT_MAX_REQUESTS = 150;
/** Статусы ответа, означающие отказ сайта читать (защита, предел частоты). */
const BLOCK_STATUSES: ReadonlySet<number> = new Set([401, 403, 429, 503]);
/** Статусы «страницы нет». */
const MISSING_STATUSES: ReadonlySet<number> = new Set([404, 410]);
/**
 * Признаки страницы-проверки (капча, проверка браузера) в видимом тексте: скрипты не смотрим,
 * на обычной странице бывает скрипт капчи формы обратной связи.
 */
const CHALLENGE_TEXT = new RegExp(
  'captcha|капч|проверка браузера|проверяем браузер|не робот|' +
    'подозрительн\\S* (?:трафик|активност)|доступ (?:ограничен|запрещ)|' +
    'just a moment|checking your browser|verify you are human',
  'iu',
);
const SCRIPT_BLOCK = /<script\b[\s\S]*?<\/script>/giu;
/** Одно соединение с базой: один SELECT. */
const DB_POOL_SIZE = 1;
/** Предел распакованного тела, байт: как предел читателя, с запасом на сжатие разметки. */
const DECODED_MAX_BYTES = DEFAULT_WEB_PAGE_FETCH_MAX_BYTES * 4;
const EXIT_OK = 0;
const EXIT_USAGE = 2;
const EXIT_ERROR = 1;
/** Отступ JSON итога. */
const JSON_INDENT = 2;
/** Права файла людей: только владелец. */
const PEOPLE_FILE_MODE = 0o600;

const SUPPLIERS_SQL =
  "SELECT id, inn FROM suppliers WHERE inn IS NOT NULL AND inn <> '' ORDER BY id " +
  'LIMIT $1 OFFSET $2';

/** Поставщик для сверки. */
export interface SupplierRow {
  id: string;
  inn: string;
}

/** Общий предел запросов всех источников. */
export class RequestBudget {
  used = 0;
  exhausted = false;
  constructor(readonly max: number) {}

  /** Взять один запрос; false - предел исчерпан. */
  take(): boolean {
    if (this.used >= this.max) {
      this.exhausted = true;
      return false;
    }
    this.used += 1;
    return true;
  }
}

/** Ошибка транспорта: предел запросов исчерпан. */
export const BUDGET_EXCEEDED = 'request_budget_exceeded';

/** Параметры вежливого транспорта. */
export interface PoliteOptions {
  network?: HttpTransport;
  minIntervalMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

const realSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

/** Распаковщики Content-Encoding (как в eval/site-digest/transports.ts patch-140). */
const DECOMPRESSORS: ReadonlyMap<string, (body: Uint8Array) => Uint8Array> = new Map([
  ['gzip', (body: Uint8Array) => gunzipSync(body, { maxOutputLength: DECODED_MAX_BYTES })],
  ['x-gzip', (body: Uint8Array) => gunzipSync(body, { maxOutputLength: DECODED_MAX_BYTES })],
  ['deflate', (body: Uint8Array) => inflateSync(body, { maxOutputLength: DECODED_MAX_BYTES })],
  [
    'br',
    (body: Uint8Array) => brotliDecompressSync(body, { maxOutputLength: DECODED_MAX_BYTES }),
  ],
]);

function bufferedResponse(
  status: number,
  headers: Record<string, string>,
  body: Uint8Array,
): TransportResponse {
  return {
    status,
    headers,
    body: (async function* bodyOf(): AsyncGenerator<Uint8Array> {
      if (body.length > 0) yield body;
    })(),
    close: () => undefined,
  };
}

/** Дочитать тело до предела. */
async function readBody(response: TransportResponse, maxBytes: number): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  for await (const chunk of response.body) {
    chunks.push(chunk);
    total += chunk.length;
    if (total >= maxBytes) break;
  }
  const joined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    joined.set(chunk, offset);
    offset += chunk.length;
  }
  return joined;
}

/**
 * Транспорт для читателя: пауза между запросами к хосту, общий предел, статусы ответов
 * текущего чтения (для счёта блокировок) и распаковка тела, сжатого вопреки
 * `accept-encoding: identity` (иначе читатель видит мусор).
 */
export class PoliteTransport {
  /** Статусы ответов с последнего `resetStatuses` (одно чтение с редиректами). */
  statuses: number[] = [];
  /** Сетевых запросов этого транспорта. */
  requests = 0;
  private readonly lastStart = new Map<string, number>();
  private readonly network: HttpTransport;
  private readonly minIntervalMs: number;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(
    private readonly budget: RequestBudget,
    options: PoliteOptions = {},
  ) {
    this.network = options.network ?? nodeTransport;
    this.minIntervalMs = options.minIntervalMs ?? HOST_MIN_INTERVAL_MS;
    this.now = options.now ?? Date.now;
    this.sleep = options.sleep ?? realSleep;
  }

  resetStatuses(): void {
    this.statuses = [];
  }

  readonly transport: HttpTransport = async (request) => {
    if (!this.budget.take()) throw new Error(BUDGET_EXCEEDED);
    const host = registrableDomain(request.url.hostname);
    const last = this.lastStart.get(host);
    const start = last === undefined ? this.now() : Math.max(this.now(), last + this.minIntervalMs);
    this.lastStart.set(host, start);
    const wait = start - this.now();
    if (wait > 0) await this.sleep(wait);
    this.requests += 1;
    const response = await this.network(request);
    this.statuses.push(response.status);
    const encoding = (response.headers['content-encoding'] ?? '').trim().toLowerCase();
    const decompress = DECOMPRESSORS.get(encoding);
    if (decompress === undefined) return response;
    const raw = await readBody(response, DECODED_MAX_BYTES);
    response.close();
    const headers = Object.fromEntries(
      Object.entries(response.headers).filter(([name]) => name !== 'content-encoding'),
    );
    let body: Uint8Array = raw;
    try {
      body = new Uint8Array(decompress(raw));
    } catch {
      // Битое сжатие: тело как есть, читатель увидит мусор - страница не разберётся.
    }
    return bufferedResponse(response.status, headers, body);
  };
}

/** Итог чтения одной страницы. */
type PageRead =
  | { kind: 'page'; url: string; html: string }
  | { kind: 'blocked' | 'missing' | 'error' | 'budget' };

async function readPage(
  reader: DirectWebPageReader,
  polite: PoliteTransport,
  budget: RequestBudget,
  url: string,
): Promise<PageRead> {
  polite.resetStatuses();
  const outcome = await reader.readUrl(url);
  const page = outcome.status === 'ok' ? outcome.pages[0] : undefined;
  if (page !== undefined) return { kind: 'page', url: page.url, html: page.html ?? '' };
  if (budget.exhausted) return { kind: 'budget' };
  if (polite.statuses.some((status) => BLOCK_STATUSES.has(status))) return { kind: 'blocked' };
  if (polite.statuses.some((status) => MISSING_STATUSES.has(status))) return { kind: 'missing' };
  return { kind: 'error' };
}

/** Страница-проверка вместо страницы компании: признак проверки и нет своего ИНН. */
export function isChallengePage(html: string, inn: string): boolean {
  const text = plainText(stripNoise(html).replace(SCRIPT_BLOCK, ' '));
  return CHALLENGE_TEXT.test(text) && parseRegistryPage(html)?.inn !== inn;
}

/** Исход по поставщику и источнику. */
export type Outcome = 'found' | 'not_found' | 'inn_mismatch' | 'blocked' | 'error' | 'skipped';

/** Результат по поставщику и источнику. */
export interface SourceResult {
  outcome: Outcome;
  url?: string;
  diagnosis?: PeopleDiagnosis;
}

/** Сверить одного поставщика по одному источнику. */
export async function checkOne(
  source: RegistrySource,
  supplier: SupplierRow,
  reader: DirectWebPageReader,
  polite: PoliteTransport,
  budget: RequestBudget,
): Promise<SourceResult> {
  const fail = (read: PageRead): SourceResult => {
    if (read.kind === 'budget') return { outcome: 'skipped' };
    if (read.kind === 'blocked') return { outcome: 'blocked' };
    if (read.kind === 'missing') return { outcome: 'not_found' };
    return { outcome: 'error' };
  };
  const search = await readPage(reader, polite, budget, source.searchUrl(supplier.inn));
  if (search.kind !== 'page') return fail(search);
  const companyUrl = source.companyUrl(search, supplier.inn);
  if (companyUrl === null) {
    return isChallengePage(search.html, supplier.inn)
      ? { outcome: 'blocked' }
      : { outcome: 'not_found' };
  }
  const company =
    companyUrl === search.url ? search : await readPage(reader, polite, budget, companyUrl);
  if (company.kind !== 'page') return fail(company);
  if (isChallengePage(company.html, supplier.inn)) return { outcome: 'blocked' };
  if (parseRegistryPage(company.html)?.inn !== supplier.inn) {
    return { outcome: 'inn_mismatch', url: company.url };
  }
  return { outcome: 'found', url: company.url, diagnosis: diagnoseRegistryPeople(company.html) };
}

/** Числа по источнику. */
export interface SourceStats {
  attempted: number;
  pageFound: number;
  pageNotFound: number;
  innMismatch: number;
  blockedOrCaptcha: number;
  errors: number;
  skipped: number;
  /** Источник остановлен после BLOCKS_TO_STOP блокировок подряд. */
  stopped: number;
  directorFound: number;
  ownersFoundPages: number;
  ownersTotal: number;
  rejected: Record<RejectReason, number>;
  /** Копия правил в диагностике разошлась с `parseRegistryPeople`. */
  parityMismatches: number;
  requests: number;
}

/** Числа в целом по поставщикам. */
export interface OverallStats {
  suppliers: number;
  invalidInnSkipped: number;
  withPage: number;
  withDirector: number;
  withOwners: number;
  /** Директор найден в двух и более источниках: совпал / разошёлся. */
  directorAgree: number;
  directorDisagree: number;
  requests: number;
  maxRequests: number;
  budgetExhausted: number;
}

/** Итог сверки (только числа). */
export interface CheckSummary {
  sources: Record<string, SourceStats>;
  overall: OverallStats;
}

function emptyStats(): SourceStats {
  return {
    attempted: 0,
    pageFound: 0,
    pageNotFound: 0,
    innMismatch: 0,
    blockedOrCaptcha: 0,
    errors: 0,
    skipped: 0,
    stopped: 0,
    directorFound: 0,
    ownersFoundPages: 0,
    ownersTotal: 0,
    rejected: countReasons([]),
    parityMismatches: 0,
    requests: 0,
  };
}

/** Строка файла людей (ПДн: только в файл с правами 600). */
export interface PeopleRecord {
  supplierId: string;
  inn: string;
  source: string;
  url: string;
  directors: string[];
  owners: string[];
  rejected: Array<{ reason: RejectReason; text: string }>;
}

/** Параметры прогона. */
export interface CheckOptions {
  sources?: readonly RegistrySource[];
  maxRequests?: number;
  invalidInnSkipped?: number;
  polite?: Omit<PoliteOptions, 'network'>;
  network?: HttpTransport;
  resolver?: HostResolver;
  /** Куда писать людей; не задано - никуда. */
  onPeople?: (record: PeopleRecord) => void;
  /** Ход работы (только числа). */
  progress?: (line: string) => void;
}

/** Внести результат в числа источника. */
function tally(stats: SourceStats, result: SourceResult): void {
  if (result.outcome === 'skipped') {
    stats.skipped += 1;
    return;
  }
  stats.attempted += 1;
  if (result.outcome === 'not_found') stats.pageNotFound += 1;
  if (result.outcome === 'inn_mismatch') stats.innMismatch += 1;
  if (result.outcome === 'blocked') stats.blockedOrCaptcha += 1;
  if (result.outcome === 'error') stats.errors += 1;
  const diagnosis = result.diagnosis;
  if (result.outcome !== 'found' || diagnosis === undefined) return;
  stats.pageFound += 1;
  if (diagnosis.people.directors.length > 0) stats.directorFound += 1;
  if (diagnosis.people.owners.length > 0) stats.ownersFoundPages += 1;
  stats.ownersTotal += diagnosis.people.owners.length;
  const reasons = countReasons(diagnosis.rejected);
  for (const reason of REJECT_REASONS) stats.rejected[reason] += reasons[reason];
  if (!samePeople(diagnosis.people, diagnosis.replica)) stats.parityMismatches += 1;
}

/** ФИО для сравнения источников: регистр, ё и пробелы не различаются. */
function nameKey(names: readonly string[]): string {
  return names
    .map((name) => name.toUpperCase().replace(/Ё/gu, 'Е').replace(/\s+/gu, ' ').trim())
    .sort()
    .join('|');
}

/** Сверить поставщиков по источникам (источники идут параллельно, каждый - по порядку). */
export async function runCheck(
  suppliers: readonly SupplierRow[],
  options: CheckOptions = {},
): Promise<CheckSummary> {
  const sources = options.sources ?? SOURCES;
  const budget = new RequestBudget(options.maxRequests ?? DEFAULT_MAX_REQUESTS);
  const results = new Map<string, Map<string, SourceResult>>();
  const stats: Record<string, SourceStats> = {};
  const runSource = async (source: RegistrySource): Promise<void> => {
    const polite = new PoliteTransport(budget, {
      ...options.polite,
      ...(options.network === undefined ? {} : { network: options.network }),
    });
    const reader = new DirectWebPageReader({
      transport: polite.transport,
      // Журнал читателя не нужен: в нём нет ничего, кроме кодов, а коды видны в числах.
      log: () => undefined,
      ...(options.resolver === undefined ? {} : { resolver: options.resolver }),
    });
    const own = emptyStats();
    stats[source.kind] = own;
    let blocksInRow = 0;
    for (const [index, supplier] of suppliers.entries()) {
      const stop = own.stopped > 0 || budget.exhausted;
      const result = stop
        ? { outcome: 'skipped' as const }
        : await checkOne(source, supplier, reader, polite, budget);
      tally(own, result);
      if (result.outcome === 'blocked') blocksInRow += 1;
      else if (result.outcome !== 'error' && result.outcome !== 'skipped') blocksInRow = 0;
      if (blocksInRow >= BLOCKS_TO_STOP) own.stopped = 1;
      let bySource = results.get(supplier.id);
      if (bySource === undefined) {
        bySource = new Map();
        results.set(supplier.id, bySource);
      }
      bySource.set(source.kind, result);
      const diagnosis = result.diagnosis;
      if (diagnosis !== undefined && options.onPeople !== undefined) {
        options.onPeople({
          supplierId: supplier.id,
          inn: supplier.inn,
          source: source.kind,
          url: result.url ?? '',
          directors: diagnosis.people.directors,
          owners: diagnosis.people.owners,
          rejected: diagnosis.rejected,
        });
      }
      options.progress?.(`${source.kind} ${index + 1}/${suppliers.length}`);
    }
    own.requests = polite.requests;
  };
  await Promise.all(sources.map((source) => runSource(source)));

  const overall: OverallStats = {
    suppliers: suppliers.length,
    invalidInnSkipped: options.invalidInnSkipped ?? 0,
    withPage: 0,
    withDirector: 0,
    withOwners: 0,
    directorAgree: 0,
    directorDisagree: 0,
    requests: budget.used,
    maxRequests: budget.max,
    budgetExhausted: budget.exhausted ? 1 : 0,
  };
  for (const bySource of results.values()) {
    const found = [...bySource.values()].flatMap((result) =>
      result.diagnosis === undefined ? [] : [result.diagnosis.people],
    );
    if (found.length > 0) overall.withPage += 1;
    const directors = found.filter((people) => people.directors.length > 0);
    if (directors.length > 0) overall.withDirector += 1;
    if (found.some((people) => people.owners.length > 0)) overall.withOwners += 1;
    if (directors.length >= 2) {
      const keys = new Set(directors.map((people) => nameKey(people.directors)));
      if (keys.size === 1) overall.directorAgree += 1;
      else overall.directorDisagree += 1;
    }
  }
  return { sources: stats, overall };
}

/** Итог строками «ключ: число» (без имён, адресов и ИНН). */
export function renderSummary(summary: CheckSummary): string {
  const lines: string[] = [];
  for (const [kind, own] of Object.entries(summary.sources)) {
    for (const [key, value] of Object.entries(own)) {
      if (typeof value === 'number') lines.push(`${kind}.${key}: ${value}`);
      else {
        for (const [reason, count] of Object.entries(value)) {
          lines.push(`${kind}.${key}.${reason}: ${count}`);
        }
      }
    }
  }
  for (const [key, value] of Object.entries(summary.overall)) {
    lines.push(`overall.${key}: ${value}`);
  }
  return `${lines.join('\n')}\n`;
}

/** Поставщики с ИНН из базы: один SELECT в транзакции только для чтения. */
export async function loadSuppliers(
  db: PgClient,
  limit: number,
  offset: number,
): Promise<{ suppliers: SupplierRow[]; invalidInn: number }> {
  const rows = await db.transaction(async (tx) => {
    await tx.query('SET TRANSACTION READ ONLY');
    return tx.query(SUPPLIERS_SQL, [limit, offset]);
  });
  const all = rows.map((row) => ({ id: String(row['id']), inn: String(row['inn']) }));
  const suppliers = all.filter((row) => isValidInn(row.inn));
  return { suppliers, invalidInn: all.length - suppliers.length };
}

/** Куда пишутся люди. */
export interface PeopleSink {
  write: (record: PeopleRecord) => void;
  close(): void;
}

/** Файл людей: создаётся с правами 600 (и права выставляются, если файл уже был). */
export function openPeopleFile(path: string): PeopleSink {
  const fd = openSync(path, 'w', PEOPLE_FILE_MODE);
  fchmodSync(fd, PEOPLE_FILE_MODE);
  return {
    write: (record) => {
      writeSync(fd, `${JSON.stringify(record)}\n`);
    },
    close: () => closeSync(fd),
  };
}

/** Разобранные ключи командной строки. */
export interface CheckArgs {
  limit: number;
  offset: number;
  maxRequests: number;
  sources: RegistrySource[];
  out?: string;
  peopleFile?: string;
}

function argValue(args: readonly string[], name: string): string | undefined {
  const at = args.indexOf(name);
  return at < 0 ? undefined : args[at + 1];
}

function nonNegative(text: string | undefined, fallback: number): number | null {
  if (text === undefined) return fallback;
  const value = Number(text);
  return Number.isInteger(value) && value >= 0 ? value : null;
}

/** Разобрать ключи; ошибка - текст для stderr. */
export function parseCheckArgs(args: readonly string[]): CheckArgs | { error: string } {
  const limit = nonNegative(argValue(args, '--limit'), DEFAULT_LIMIT);
  const offset = nonNegative(argValue(args, '--offset'), 0);
  const maxRequests = nonNegative(argValue(args, '--max-requests'), DEFAULT_MAX_REQUESTS);
  if (limit === null || offset === null || maxRequests === null) {
    return { error: '--limit, --offset, --max-requests: целое число не меньше 0' };
  }
  const names = argValue(args, '--sources')?.split(',').map((name) => name.trim());
  const sources =
    names === undefined ? [...SOURCES] : SOURCES.filter((source) => names.includes(source.kind));
  if (names !== undefined && sources.length !== names.length) {
    return { error: `--sources: только ${SOURCES.map((source) => source.kind).join(', ')}` };
  }
  const out = argValue(args, '--out');
  const peopleFile = argValue(args, '--people-file');
  return {
    limit,
    offset,
    maxRequests,
    sources,
    ...(out === undefined ? {} : { out }),
    ...(peopleFile === undefined ? {} : { peopleFile }),
  };
}

async function main(argv: readonly string[]): Promise<number> {
  const args = parseCheckArgs(argv);
  if ('error' in args) {
    process.stderr.write(`${args.error}\n`);
    return EXIT_USAGE;
  }
  const url = process.env['DATABASE_URL'];
  if (url === undefined || url === '') {
    process.stderr.write('не задана переменная DATABASE_URL\n');
    return EXIT_USAGE;
  }
  const db = createPgClient({ url, maxConnections: DB_POOL_SIZE });
  let loaded: { suppliers: SupplierRow[]; invalidInn: number };
  try {
    loaded = await loadSuppliers(db, args.limit, args.offset);
  } finally {
    await db.close();
  }
  const people = args.peopleFile === undefined ? undefined : openPeopleFile(args.peopleFile);
  try {
    const summary = await runCheck(loaded.suppliers, {
      sources: args.sources,
      maxRequests: args.maxRequests,
      invalidInnSkipped: loaded.invalidInn,
      ...(people === undefined ? {} : { onPeople: people.write }),
      progress: (line) => process.stderr.write(`${line}\n`),
    });
    if (args.out !== undefined) {
      writeFileSync(args.out, `${JSON.stringify(summary, null, JSON_INDENT)}\n`);
    }
    process.stdout.write(renderSummary(summary));
    return EXIT_OK;
  } finally {
    people?.close();
  }
}

if (import.meta.main) {
  main(process.argv.slice(2))
    .then((code) => process.exit(code))
    .catch((error: unknown) => {
      // Только имя ошибки: текст мог бы нести адрес базы или фрагмент страницы.
      process.stderr.write(`сверка: ${error instanceof Error ? error.name : 'сбой'}\n`);
      process.exit(EXIT_ERROR);
    });
}
