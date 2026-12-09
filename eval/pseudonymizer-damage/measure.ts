import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { createPgClient, HttpPseudonymizer } from '@business-ai/adapters';
import {
  hasPersonName,
  sanitizeWebPageText,
  setPiiAllowedWords,
  type WebPageSanitized,
} from '@business-ai/core';

import { PSEUDONYMIZER_TOKEN, replacedSpans, SANITIZE_MARK, type ReplacedSpan } from './align';
import {
  addText,
  emptyScore,
  finishScore,
  productDictionary,
  type DetailRow,
  type MeasuredText,
  type ScoreOptions,
  type ThreadScore,
} from './score';
import { loadSources } from './sources';
import {
  MEASURED_THREADS,
  NO_INPUT_THREADS,
  type Route,
  type SourceData,
  type ThreadSpec,
} from './threads';

/*
 * Замер порчи текстов псевдонимизатором (patch-145). По каждому треду app тексты запросов
 * строят сами адаптеры app (без вызова модели), вход - база боя (только SELECT) и вымышленные
 * сценарии. Тексты идут в сервис псевдонимизации клиентом платформы (`/pseudonymize_batch`,
 * пачки до 100, строго по очереди, тред `eval-pd145-<прогон>-<тред>`) и, для сравнения, через
 * локальную очистку `sanitizeWebPageText` (режим `enforce`, как прямой маршрут patch-144).
 * Вызовов модели и шлюза моделей нет - траты 0. Запускает связной в разовом контейнере из
 * образа .8 (docs/RUNBOOK.md, 5ч), не в часы работы сотрудников: сервис - один процесс.
 *
 *   bun eval/pseudonymizer-damage/measure.ts --out <каталог> [--limit 30] [--max-texts 500]
 *     [--run <метка>] [--threads order-dialog,price-relevance,...]
 *
 * Вывод в stdout и `<out>/summary.json` (600) - только числа и хэши. Слова под метками с
 * частотами - `<out>/details.tsv` (600), только товарные слова и названия организаций (слова,
 * похожие на ФИО, и названия ИП - только числом). Треды сервиса - `<out>/service-threads.txt`.
 */

/** Выборка на тред по умолчанию. */
export const DEFAULT_LIMIT = 30;
/** Общий предел текстов на прогон по умолчанию. */
export const DEFAULT_MAX_TEXTS = 500;
/** Пачка `/pseudonymize_batch`: не больше предела клиента платформы. */
export const BATCH_SIZE = 100;
/** Префикс тредов сервиса: по нему владелец найдёт и удалит таблицы замен замера. */
export const SERVICE_THREAD_PREFIX = 'eval-pd145';
/** Метка прогона: буквы, цифры, дефис (часть id треда сервиса). */
const RUN_LABEL = /^[A-Za-z0-9-]{1,40}$/;
/** Длина хэша входов в выводе. */
const HASH_CHARS = 12;
const FILE_MODE = 0o600;
const DIR_MODE = 0o700;
/** Срок запроса к сервису, мс (как у клиента app по умолчанию). */
const DEFAULT_TIMEOUT_MS = 300_000;
/** Код «нет входа» у треда, для которого в базе не нашлось строк. */
export const NO_DB_ROWS = 'no_rows_in_db';
/** Код ошибки самого замера (`no_env_X`, `bad_limit`): его можно печатать. */
const ERROR_CODE = /^[a-z_]+[A-Za-z_-]*$/;

/** Ключи командной строки. */
export interface MeasureArgs {
  out: string;
  limit: number;
  maxTexts: number;
  run: string;
  threads: readonly string[] | undefined;
}

/** Маскирование пачки текстов одного треда сервиса. */
export type BatchMasker = (threadId: string, texts: string[]) => Promise<string[]>;

/** Итог треда: маршрут, входы, счёт обоих вариантов. */
export interface ThreadReport {
  thread: string;
  route: Route | 'none';
  noInput?: string;
  calls: number;
  fromDb: number;
  fromScenarios: number;
  /** Уникальных текстов (повторы маскирует кэш шлюза один раз). */
  texts: number;
  /** Текстов, не вошедших из-за `--max-texts`. */
  skipped: number;
  /** Хэш набора текстов: одинаковый - входы те же. */
  inputsHash: string;
  pseudonymizer: ThreadScore;
  strip: ThreadScore;
}

/** Итог прогона. */
export interface MeasureReport {
  run: string;
  threads: ThreadReport[];
  details: Array<DetailRow & { thread: string; variant: 'pseudonymizer' | 'strip' }>;
  serviceThreads: string[];
}

/** Положительное целое ключа. */
function positive(value: string | undefined, key: string): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) throw new Error(`bad_${key}`);
  return parsed;
}

/** Метка прогона по умолчанию: время UTC до минуты. */
function defaultRun(now: Date): string {
  return now.toISOString().slice(0, 16).replaceAll(/[-:]/g, '').replace('T', 't');
}

/** Разобрать ключи. Неизвестный ключ или неверное значение - исключение. */
export function parseArgs(argv: readonly string[], now: Date = new Date()): MeasureArgs {
  const args: MeasureArgs = {
    out: '',
    limit: DEFAULT_LIMIT,
    maxTexts: DEFAULT_MAX_TEXTS,
    run: defaultRun(now),
    threads: undefined,
  };
  for (let i = 0; i < argv.length; i += 2) {
    const key = argv[i];
    const value = argv[i + 1];
    if (value === undefined) throw new Error(`no_value_${key ?? ''}`);
    if (key === '--out') args.out = value;
    else if (key === '--limit') args.limit = positive(value, 'limit');
    else if (key === '--max-texts') args.maxTexts = positive(value, 'max_texts');
    else if (key === '--run') args.run = value;
    else if (key === '--threads') args.threads = value.split(',').filter((item) => item !== '');
    else throw new Error(`unknown_key_${key ?? ''}`);
  }
  if (args.out === '') throw new Error('no_out');
  if (!RUN_LABEL.test(args.run)) throw new Error('bad_run');
  const known = new Set([
    ...MEASURED_THREADS.map((spec) => spec.id),
    ...Object.keys(NO_INPUT_THREADS),
  ]);
  for (const thread of args.threads ?? []) {
    if (!known.has(thread)) throw new Error('unknown_thread');
  }
  return args;
}

/** Тред сервиса для треда app в этом прогоне. */
export function serviceThreadId(run: string, thread: string): string {
  return `${SERVICE_THREAD_PREFIX}-${run}-${thread}`;
}

/** Хэш набора текстов (sha256, начало). */
function inputsHash(texts: readonly MeasuredText[]): string {
  const hash = createHash('sha256');
  for (const item of texts) hash.update(item.text).update('\u0000');
  return hash.digest('hex').slice(0, HASH_CHARS);
}

/** Повторы текстов маскирует кэш шлюза один раз: оставить первое вхождение. */
export function uniqueTexts(texts: readonly MeasuredText[]): MeasuredText[] {
  const seen = new Set<string>();
  return texts.filter((item) => {
    if (seen.has(item.text)) return false;
    seen.add(item.text);
    return true;
  });
}

/** Сопоставить исходник и результат; не сопоставилось - `undefined`. */
function spansOf(
  original: string,
  masked: string | undefined,
  marks: RegExp,
): ReplacedSpan[] | undefined {
  if (masked === undefined) return undefined;
  try {
    return replacedSpans(original, masked, marks);
  } catch {
    return undefined;
  }
}

/** Это системный промпт (класс «инструкции»): на прямом маршруте он уходит без очистки. */
function isInstructions(item: MeasuredText): boolean {
  return item.fields.length === 1 && item.fields[0]?.cls === 'instructions';
}

/** Вариант «прямой маршрут с очисткой»: `enforce` - заменённое; сбой очистки - не сопоставлено. */
function stripSpans(
  item: MeasuredText,
  sanitize: (text: string) => WebPageSanitized,
): ReplacedSpan[] | undefined {
  if (isInstructions(item)) return [];
  try {
    return spansOf(item.text, sanitize(item.text).text, SANITIZE_MARK);
  } catch {
    return undefined;
  }
}

/** Зависимости прогона (подменяются в тестах). */
export interface MeasureDeps {
  mask: BatchMasker;
  sanitize: (text: string) => WebPageSanitized;
  personLike: (word: string) => boolean;
}

/** Прогнать треды: маскирование по очереди пачками, счёт обоих вариантов. */
export async function measureThreads(
  specs: readonly ThreadSpec[],
  data: SourceData,
  dictionaryNames: readonly string[],
  args: MeasureArgs,
  deps: MeasureDeps,
): Promise<MeasureReport> {
  const options: ScoreOptions = {
    dictionary: productDictionary(dictionaryNames),
    personLike: deps.personLike,
  };
  const report: MeasureReport = { run: args.run, threads: [], details: [], serviceThreads: [] };
  let budget = args.maxTexts;
  const wanted = args.threads === undefined ? undefined : new Set(args.threads);
  for (const spec of specs) {
    if (wanted !== undefined && !wanted.has(spec.id)) continue;
    const input = await spec.build(data, args.limit);
    const all = uniqueTexts(input.texts);
    const texts = all.slice(0, Math.max(0, budget));
    budget -= texts.length;
    const masked: string[] = [];
    const serviceThread = serviceThreadId(args.run, spec.id);
    if (texts.length > 0) report.serviceThreads.push(serviceThread);
    for (let start = 0; start < texts.length; start += BATCH_SIZE) {
      const chunk = texts.slice(start, start + BATCH_SIZE).map((item) => item.text);
      masked.push(...(await deps.mask(serviceThread, chunk)));
    }
    const pseudoDetails = new Map<string, DetailRow>();
    const stripDetails = new Map<string, DetailRow>();
    const pseudonymizer = emptyScore();
    const strip = emptyScore();
    texts.forEach((item, index) => {
      const spans = spansOf(item.text, masked[index], PSEUDONYMIZER_TOKEN);
      addText(pseudonymizer, pseudoDetails, item, spans, options);
      addText(strip, stripDetails, item, stripSpans(item, deps.sanitize), options);
    });
    for (const [variant, rows] of [
      ['pseudonymizer', pseudoDetails],
      ['strip', stripDetails],
    ] as const) {
      for (const row of rows.values()) report.details.push({ ...row, thread: spec.id, variant });
    }
    report.threads.push({
      thread: spec.id,
      route: spec.route,
      // Строк в базе нет и сценариев у треда нет - «нет входа», а не нулевая порча.
      ...(input.calls === 0 ? { noInput: NO_DB_ROWS } : {}),
      calls: input.calls,
      fromDb: input.fromDb,
      fromScenarios: input.fromScenarios,
      texts: texts.length,
      skipped: all.length - texts.length,
      inputsHash: inputsHash(texts),
      pseudonymizer: finishScore(pseudonymizer),
      strip: finishScore(strip),
    });
  }
  for (const [thread, reason] of Object.entries(NO_INPUT_THREADS)) {
    if (wanted !== undefined && !wanted.has(thread)) continue;
    report.threads.push({
      thread,
      route: 'none',
      noInput: reason,
      calls: 0,
      fromDb: 0,
      fromScenarios: 0,
      texts: 0,
      skipped: 0,
      inputsHash: '',
      pseudonymizer: emptyScore(),
      strip: emptyScore(),
    });
  }
  return report;
}

/** Строки `details.tsv`: тред, вариант, класс, слово, частота; по убыванию частоты. */
export function detailsTsv(report: MeasureReport): string {
  const rows = [...report.details].sort(
    (a, b) => b.count - a.count || a.word.localeCompare(b.word),
  );
  const lines = rows.map((row) =>
    [row.thread, row.variant, row.cls, row.word, row.count].join('\t'),
  );
  return ['thread\tvariant\tclass\tword\tcount', ...lines].join('\n') + '\n';
}

/** Итог без слов: только числа и хэши (stdout и summary.json). */
export function summaryOf(report: MeasureReport): Omit<MeasureReport, 'details'> {
  return { run: report.run, threads: report.threads, serviceThreads: report.serviceThreads };
}

/** Записать файл с правами 600. */
function writePrivate(path: string, text: string): void {
  writeFileSync(path, text, { mode: FILE_MODE });
  chmodSync(path, FILE_MODE);
}

/** Обязательная переменная окружения app (значение не печатается). */
function env(name: string): string {
  const value = process.env[name];
  if (value === undefined || value.trim() === '') throw new Error(`no_env_${name}`);
  return value;
}

/** Запуск из командной строки. */
async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  mkdirSync(args.out, { recursive: true, mode: DIR_MODE });
  // Белый список слов детектора - как в app (проектный список пуст, дополняет переменная).
  setPiiAllowedWords((process.env['PII_ALLOWED_WORDS'] ?? '').split(','));
  const timeout = Number(process.env['PSEUDONYMIZER_TIMEOUT_MS']);
  const client = new HttpPseudonymizer({
    baseUrl: env('PSEUDONYMIZER_URL'),
    apiToken: process.env['PSEUDONYMIZER_API_TOKEN'],
    timeoutMs: Number.isFinite(timeout) && timeout > 0 ? timeout : DEFAULT_TIMEOUT_MS,
    // Один запрос в полёте: сервис один процесс, замер не должен теснить app.
    maxInFlight: 1,
  });
  const db = createPgClient({ url: env('DATABASE_URL'), maxConnections: 1 });
  try {
    const { data, dictionaryNames } = await loadSources(db, args.limit);
    const report = await measureThreads(MEASURED_THREADS, data, dictionaryNames, args, {
      mask: (threadId, texts) => client.pseudonymizeBatch(threadId, texts),
      sanitize: sanitizeWebPageText,
      personLike: hasPersonName,
    });
    const summary = summaryOf(report);
    writePrivate(join(args.out, 'summary.json'), `${JSON.stringify(summary, null, 2)}\n`);
    writePrivate(join(args.out, 'details.tsv'), detailsTsv(report));
    writePrivate(join(args.out, 'service-threads.txt'), `${report.serviceThreads.join('\n')}\n`);
    for (const thread of summary.threads) console.log(JSON.stringify(thread));
  } finally {
    await db.close();
  }
}

if (import.meta.main) {
  main().catch((error: unknown) => {
    // Только код ошибки: текст чужого исключения может нести фрагмент данных.
    const own = error instanceof Error && ERROR_CODE.test(error.message);
    const code = own ? error.message : error instanceof Error ? error.name : '?';
    console.error(`pd145_failed: ${code}`);
    process.exit(1);
  });
}
