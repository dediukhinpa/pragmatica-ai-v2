import { appendFileSync, chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { z } from 'zod';

import type { FetchFn } from '@business-ai/adapters';
import type { ToolContext } from '@business-ai/core';

import type { OrderCalcDeps } from '../../src/agents/order-calc/deps';
import { filterRelevantPrices } from '../../src/agents/order-calc/price-relevance';
import { setThreadTemperature } from '../../src/assembly/answer-limits';
import { PRICE_RELEVANCE_THREAD_ID } from '../../src/kit/adapters/litellm/price-relevance-model';
import type { PriceItem } from '../../src/kit/domain/models';
import type { SupplierCard } from '../../src/kit/domain/supplier-card';
import { buildSupplierRatingFacts } from '../../src/kit/domain/supplier-rating-facts';
import { digestSources } from '../../src/supplier-digest';
import {
  compareWithExpect,
  expectErrorRates,
  expectErrorsTsv,
  expectNameHash,
  parseExpect,
  type ExpectRun,
  type ExpectTable,
} from './expect';
import {
  anonymizeAnswer,
  compareFacts,
  expectedClass,
  namesToCheck,
  priceRowId,
  priceRows,
  signalsOf,
  withScheme,
  type AnswerSignals,
  type CallName,
} from './signals';

/*
 * Воспроизведение сбоев модели живого хода 08.12 (patch-142, п.1) на боевой модели: запрос
 * владельца теми же вызовами приложения (проверка цен - сама `filterRelevantPrices` с её
 * пачками, повтором и делением; сравнение, рейтинг, извлечение со страницы, сводка). База -
 * только чтение. Запускает связной в разовом контейнере из образа app (docs/RUNBOOK.md).
 *
 *   bun eval/model-answers/measure.ts --out <каталог> [--runs 10] [--reasoning default|on|off]
 *     [--calls relevance,compare,rating,enrich,digest] [--batch 40] [--sites 2]
 *     [--position "кружки с логотипом"] [--quantity 300] [--max-cost-usd 1]
 *     [--keep-words кружк,кружек] [--drop-words визитк,лент,бейдж] [--body-extra '<json>']
 *     [--expect <tsv>] [--temperature 0] [--recheck] [--save-requests] [--direct-route]
 *
 * Вывод - только коды, причина остановки, токены, длины, признаки цикла и рассуждения, путь
 * ошибки схемы и id строк (хэш, без названий). Сырые тела ответов шлюза - `<out>/raw/` (600),
 * обезличенные формы ответов для контрактных тестов - `<out>/shapes.jsonl` (буквы заменены, id
 * строк и ключи сохранены), итог - `<out>/summary.json` (600).
 *
 * patch-144: `--expect` - явный эталон `keep|drop<TAB>название` (ложные отсевы и оставления по
 * прогонам, частоты по строкам эталона - в `<out>/expect-errors.tsv`, 600); `--temperature` -
 * температура запросов проверки строк тем же путём, что `PRICE_RELEVANCE_TEMPERATURE` в app;
 * `--recheck` - повтор по отсеянным строкам тем же кодом, что `PRICE_RELEVANCE_RECHECK_DROPPED`.
 */

/** Запрос владельца дословно (тред order, 08.12 19:07). */
export const OWNER_REQUEST = 'найди поставщиков по кружкам с логотипом 300 шт';
const DEFAULT_POSITION = 'кружки с логотипом';
const DEFAULT_QUANTITY = 300;
/** Предел стоимости по умолчанию, USD (решение владельца 08.12). */
export const DEFAULT_MAX_COST_USD = 1;
const DEFAULT_RUNS = 10;
const DEFAULT_SITES = 2;
/** «кружек» (набор кружек) не содержит «кружк»: родительный множественного - отдельное слово. */
const DEFAULT_KEEP_WORDS = ['кружк', 'кружек'];
const DEFAULT_DROP_WORDS = ['визитк', 'лент', 'бейдж'];
/** Худший вызов для проверки предела: вход 20 тыс. и вывод 16 тыс. токенов. */
const WORST_CALL_USD = (20_000 * 0.05 + 16_000 * 0.48) / 1_000_000;
/** Худших вызовов на шаг: пачки проверки цен с повтором и делением. */
const WORST_CALLS_PER_STEP = 12;
const USD_DIGITS = 5;
const SHARE_DIGITS = 3;
const FILE_MODE = 0o600;
const DIR_MODE = 0o700;
const MODEL_PATH = /\/v1\/messages$/;
const PROXY_COST_HEADER = 'x-litellm-response-cost';
const ALL_CALLS: readonly CallName[] = ['relevance', 'compare', 'rating', 'enrich', 'digest'];
/** Пределы температуры запроса (как у `PRICE_RELEVANCE_TEMPERATURE`). */
const TEMPERATURE_MIN = 0;
const TEMPERATURE_MAX = 1;
const EXPECT_ERRORS_FILE = 'expect-errors.tsv';
/** Событие итога пачек проверки цен: из него берутся числа повтора по отсеянным. */
const BATCHES_EVENT = 'price_relevance_batches';
const RECHECK_FIELDS = ['recheckCalls', 'recheckSent', 'recheckRestored', 'recheckFailed'];
/** Поля сверки ключа с названием в журнале пачек (patch-144). */
const ECHO_FIELDS = ['echoMismatch', 'echoRetryCalls', 'echoMismatchLeft'];
const REQUESTS_DIR = 'requests';

/**
 * Режимы рассуждения: поля, которые команда добавляет в тело запроса к шлюзу (приложение их не
 * шлёт). `off` - выключение по OpenRouter (`reasoning.effort = none`) и по формату Anthropic
 * (`thinking.type = disabled`), которые шлюз переводит для OpenRouter; `on` - явное включение.
 */
export const REASONING_BODIES: Readonly<Record<string, Record<string, unknown>>> = {
  default: {},
  on: { reasoning: { enabled: true } },
  off: { reasoning: { effort: 'none' }, thinking: { type: 'disabled' } },
  'off-reasoning': { reasoning: { effort: 'none' } },
  'off-thinking': { thinking: { type: 'disabled' } },
};

/** Записать файл с правами 600. */
function writePrivate(path: string, text: string): void {
  writeFileSync(path, text, { mode: FILE_MODE });
  chmodSync(path, FILE_MODE);
}

/** Запись ответов шлюза: обёртка над fetch приложения. */
export class AnswerRecorder {
  readonly answers: AnswerSignals[] = [];
  /** Какой вызов идёт сейчас (шаги в скрипте последовательные). */
  current: CallName = 'relevance';
  run = 0;
  /** Запросов к модели с полем `temperature` в теле (проверка, что температура дошла). */
  temperatureBodies = 0;
  /**
   * Сохранять тела запросов к шлюзу в `<out>/requests/` (600, `--save-requests`): вход пачки
   * после псевдонимизатора, как его видит модель, - сверить ключи, порядок и названия.
   */
  saveRequests = false;
  private seq = 0;
  private requestSeq = 0;

  constructor(
    private readonly out: string,
    private readonly bodyExtra: Record<string, unknown>,
    private readonly inner: FetchFn = (input, init) => fetch(input, init),
  ) {}

  /** Потрачено по ответам, USD. */
  get spentUsd(): number {
    return this.answers.reduce((sum, answer) => sum + answer.costUsd, 0);
  }

  readonly fetch: FetchFn = async (input, init) => {
    const path = new URL(input).pathname;
    if (!MODEL_PATH.test(path)) return this.inner(input, init);
    let maxTokens: number | null = null;
    let request = init;
    if (typeof init.body === 'string') {
      const body = z.record(z.string(), z.unknown()).parse(JSON.parse(init.body));
      maxTokens = typeof body['max_tokens'] === 'number' ? body['max_tokens'] : null;
      if (body['temperature'] !== undefined || this.bodyExtra['temperature'] !== undefined) {
        this.temperatureBodies += 1;
      }
      if (Object.keys(this.bodyExtra).length > 0) {
        request = { ...init, body: JSON.stringify({ ...body, ...this.bodyExtra }) };
      }
    }
    if (this.saveRequests && typeof request.body === 'string') {
      // Номер берётся до ожидания ответа: пачки идут параллельно.
      this.requestSeq += 1;
      const number = String(this.requestSeq).padStart(4, '0');
      writePrivate(join(this.out, REQUESTS_DIR, `${number}-${this.current}.json`), request.body);
    }
    const started = Date.now();
    const response = await this.inner(input, request);
    const bodyText = await response.clone().text();
    this.seq += 1;
    const name = `${String(this.seq).padStart(4, '0')}-${this.current}.json`;
    writePrivate(join(this.out, 'raw', name), bodyText);
    const cost = Number.parseFloat(response.headers.get(PROXY_COST_HEADER) ?? '');
    const signals = signalsOf(this.current, bodyText, {
      run: this.run,
      seq: this.seq,
      route: path.startsWith('/webpage') ? 'webpage' : 'main',
      status: response.status,
      ms: Date.now() - started,
      maxTokens,
      proxyCostUsd: Number.isFinite(cost) ? cost : undefined,
    });
    this.answers.push(signals);
    appendFileSync(
      join(this.out, 'shapes.jsonl'),
      `${JSON.stringify({ call: this.current, ...anonymizeAnswer(signals, bodyText) })}\n`,
      { mode: FILE_MODE },
    );
    process.stdout.write(`${formatSignals(signals)}\n`);
    return response;
  };
}

/** Строка вывода по ответу: только коды и числа. */
export function formatSignals(answer: AnswerSignals): string {
  const fields: Array<[string, string | number | null]> = [
    ['run', answer.run],
    ['seq', answer.seq],
    ['call', answer.call],
    ['route', answer.route],
    ['status', answer.status],
    ['ok', answer.ok ? 'yes' : 'no'],
    ['code', answer.code],
    ['stop', answer.stopReason],
    ['maxTokens', answer.maxTokens],
    ['in', answer.inputTokens],
    ['out', answer.outputTokens],
    ['ms', answer.ms],
    ['textChars', answer.textChars],
    ['thinking', answer.thinkingBlocks > 0 ? 'yes' : 'no'],
    ['thinkingChars', answer.thinkingChars],
    ['loopChars', answer.loopChars],
    ['dupLines', answer.dupLineShare],
    ['windowRepeat', answer.windowRepeatShare],
    ['zodPath', answer.zodPath],
    ['usd', answer.costUsd.toFixed(USD_DIGITS)],
  ];
  return fields.map(([name, value]) => `${name}=${value ?? '-'}`).join(' ');
}

/** Имя ошибки шага (без текста: в нём могли быть данные). */
function errorName(error: unknown): string {
  return error instanceof Error ? error.name : 'unexpected';
}

/** Параметры прогона. */
interface RunOptions {
  out: string;
  position: string;
  quantity: number;
  calls: ReadonlySet<CallName>;
  batch: number | undefined;
  runs: number;
  sites: number;
  maxCostUsd: number;
  keepWords: readonly string[];
  dropWords: readonly string[];
  /** Явный эталон (`--expect`); нет - только сверка по словам. */
  expect: ExpectTable | undefined;
}

/** Сверка прогона с эталоном для итога: числа и хэши, без названий. */
interface ExpectCounts {
  falseDrops: number;
  falseKeeps: number;
  unexpected: number;
  matched: number;
  /** Хэши названий с ошибкой (как `wrongIds`). */
  errorIds: string[];
}

/** Итог проверки цен в одном прогоне: id строк, без названий. */
interface RelevanceRun {
  run: number;
  /**
   * Строк, проверка которых не удалась (сбой отсева): в образе patch-142 - признак
   * `unverified`, в прежнем - все строки без `checked`, когда модель не ответила ни разу.
   */
  unverified: number;
  /** Строк, ключ которых модель пропустила в ответившей пачке (не сбой отсева). */
  skipped: number;
  keepTotal: number;
  kept: number;
  dropTotal: number;
  dropped: number;
  /** id строк, оценённых не так, как ждали (кружка отсеяна или визитка оставлена). */
  wrongIds: string[];
  /** Числа повтора по отсеянным из журнала пачек (только при `--recheck`). */
  recheck?: Record<string, number> | undefined;
  /** Сверка ключа с названием из журнала пачек (`echoMismatch` и др.), если поля есть. */
  echo?: Record<string, number> | undefined;
  /** Сверка с эталоном (только при `--expect`). */
  expect?: ExpectCounts | undefined;
}

/** Контекст инструмента для вызова проверки цен вне хода. */
function evalContext(signal: AbortSignal): ToolContext {
  return {
    threadId: 'eval-model-answers',
    agentId: 'order-calc',
    operationId: 'eval-model-answers',
    initiator: { kind: 'unknown' },
    chain: ['order-calc'],
    depth: 0,
    turnNumber: 1,
    signal,
  };
}

/** Один прогон проверки цен: сама функция приложения, итог - по id строк. */
async function relevanceRun(
  deps: OrderCalcDeps,
  rows: readonly PriceItem[],
  options: RunOptions,
  run: number,
  /** Сверки с эталоном по прогонам (с названиями: только для файла частот). */
  expectRuns: ExpectRun[],
): Promise<RelevanceRun> {
  const signal = new AbortController().signal;
  // Числа повтора по отсеянным - из того же журнала пачек, что у app (только числа).
  let recheck: Record<string, number> | undefined;
  let echo: Record<string, number> | undefined;
  const log = deps.log;
  const [graded = []] = await filterRelevantPrices(
    {
      ...deps,
      log: (event, fields) => {
        if (event === BATCHES_EVENT && fields?.['recheckCalls'] !== undefined) {
          recheck = Object.fromEntries(
            RECHECK_FIELDS.map((name) => [name, Number(fields[name] ?? 0)]),
          );
        }
        if (event === BATCHES_EVENT && fields?.['echoMismatch'] !== undefined) {
          echo = Object.fromEntries(ECHO_FIELDS.map((name) => [name, Number(fields[name] ?? 0)]));
        }
        log?.(event, fields);
      },
    },
    evalContext(signal),
    [{ position: options.position, rows }],
  );
  const sent = new Set(namesToCheck(rows).map((name) => name.toLowerCase()));
  const unchecked = graded.filter((row) => row.checked !== true);
  const anyChecked = unchecked.length < graded.length;
  const failed = anyChecked
    ? unchecked.filter((row) => row.unverified === true).length
    : unchecked.length;
  const result: RelevanceRun = {
    run,
    unverified: failed,
    skipped: unchecked.length - failed,
    keepTotal: 0,
    kept: 0,
    dropTotal: 0,
    dropped: 0,
    wrongIds: [],
    ...(recheck === undefined ? {} : { recheck }),
    ...(echo === undefined ? {} : { echo }),
  };
  const keptRows = graded.filter((row) => row.checked === true).map((row) => row.row);
  const keptIds = new Set(keptRows.map((row) => priceRowId(row)));
  if (options.expect !== undefined) {
    const compared = expectOfRun(options.expect, rows, keptRows);
    expectRuns.push(compared);
    result.expect = expectCounts(compared);
  }
  for (const row of rows) {
    const name = row.productName.replace(/\s+/g, ' ').trim().toLowerCase();
    if (!sent.has(name)) continue;
    const expected = expectedClass(name, options.keepWords, options.dropWords);
    const id = priceRowId(row);
    if (expected === 'keep') {
      result.keepTotal += 1;
      if (keptIds.has(id)) result.kept += 1;
      else result.wrongIds.push(id);
    } else if (expected === 'drop') {
      result.dropTotal += 1;
      if (!keptIds.has(id)) result.dropped += 1;
      else result.wrongIds.push(id);
    }
  }
  return result;
}

/** Сверка прогона с явным эталоном: ушедшие на проверку названия и оставленные проверкой. */
export function expectOfRun(
  table: ExpectTable,
  rows: readonly PriceItem[],
  kept: readonly PriceItem[],
): ExpectRun {
  return compareWithExpect(
    table,
    namesToCheck(rows),
    kept.map((row) => row.productName),
  );
}

/** Числа и хэши сверки для вывода и итога. */
export function expectCounts(run: ExpectRun): ExpectCounts {
  return {
    falseDrops: run.falseDrops.length,
    falseKeeps: run.falseKeeps.length,
    unexpected: run.unexpected,
    matched: run.matched,
    errorIds: [...run.falseDrops, ...run.falseKeeps].map(expectNameHash),
  };
}

/** Прогоны вызовов. */
async function runAll(
  deps: OrderCalcDeps,
  recorder: AnswerRecorder,
  options: RunOptions,
  expectRuns: ExpectRun[],
): Promise<RelevanceRun[]> {
  const signal = new AbortController().signal;
  const budgetLeft = (): boolean =>
    recorder.spentUsd + WORST_CALL_USD * WORST_CALLS_PER_STEP <= options.maxCostUsd;
  const step = async (name: CallName, body: () => Promise<unknown>): Promise<void> => {
    if (!options.calls.has(name)) return;
    if (!budgetLeft()) {
      process.stdout.write(`run=${recorder.run} call=${name} skipped=max_cost\n`);
      return;
    }
    recorder.current = name;
    try {
      await body();
    } catch (error) {
      process.stdout.write(`run=${recorder.run} call=${name} error=${errorName(error)}\n`);
    }
  };
  if (options.batch !== undefined) deps.priceRelevanceMaxNames = options.batch;
  const rows = await priceRows(deps, options.position);
  process.stdout.write(
    `request="${OWNER_REQUEST}" rows=${rows.length} names=${namesToCheck(rows).length}\n`,
  );
  const ids = [...new Set(rows.map((row) => row.supplierId))];
  const cards = new Map(
    (await deps.suppliers.getCards(ids)).map((card): [string, SupplierCard] => [card.id, card]),
  );
  // Страницы читаются один раз: замер - про модель, а не про чтение сайтов.
  const pages = new Map<string, Awaited<ReturnType<typeof readPages>>>();
  for (const card of [...cards.values()].filter((one) => one.website !== undefined)) {
    if (pages.size >= options.sites) break;
    if (!options.calls.has('enrich') && !options.calls.has('digest')) break;
    const read = await readPages(deps, card, signal);
    if (read.length > 0) pages.set(card.id, read);
  }
  const relevance: RelevanceRun[] = [];
  for (let run = 1; run <= options.runs; run += 1) {
    recorder.run = run;
    await step('relevance', async () => {
      const outcome = await relevanceRun(deps, rows, options, run, expectRuns);
      relevance.push(outcome);
      process.stdout.write(
        `run=${run} relevance unverified=${outcome.unverified} skipped=${outcome.skipped} ` +
          `kept=${outcome.kept}/${outcome.keepTotal} ` +
          `dropped=${outcome.dropped}/${outcome.dropTotal} ` +
          `wrongIds=${outcome.wrongIds.join(',') || '-'}\n`,
      );
      if (outcome.echo !== undefined) {
        const fields = Object.entries(outcome.echo).map(([name, value]) => `${name}=${value}`);
        process.stdout.write(`run=${run} echo ${fields.join(' ')}\n`);
      }
      if (outcome.recheck !== undefined) {
        const fields = Object.entries(outcome.recheck).map(([name, value]) => `${name}=${value}`);
        process.stdout.write(`run=${run} recheck ${fields.join(' ')}\n`);
      }
      if (outcome.expect !== undefined) {
        const { falseDrops, falseKeeps, unexpected, matched, errorIds } = outcome.expect;
        process.stdout.write(
          `run=${run} expect matched=${matched} falseDrops=${falseDrops} ` +
            `falseKeeps=${falseKeeps} unexpected=${unexpected} ` +
            `expectIds=${errorIds.join(',') || '-'}\n`,
        );
      }
    });
    const comparer = deps.shortlistCompare?.comparer;
    if (comparer !== undefined) {
      const facts = compareFacts(options.position, options.quantity, rows, cards);
      await step('compare', () => comparer.compare(facts, { signal }));
    }
    const rater = deps.supplierRating?.rater;
    if (rater !== undefined) {
      const card = [...cards.values()][0];
      if (card !== undefined) {
        await step('rating', () => rater.rate(buildSupplierRatingFacts(card), { signal }));
      }
    }
    for (const [cardId, read] of pages) {
      const card = cards.get(cardId);
      if (card?.website === undefined) continue;
      const enricher = deps.webEnricher;
      if (enricher !== undefined) {
        const page = {
          name: card.name,
          url: withScheme(card.website),
          texts: read.map((one) => one.text),
          product: options.position,
          items: [options.position],
        };
        await step('enrich', () => enricher.extract(page, { signal }));
      }
      const digester = deps.supplierDigester;
      if (digester !== undefined) {
        const sources = digestSources(read).map(({ number, text }) => ({ number, text }));
        const input = { query: options.position, name: card.name, sources };
        await step('digest', () => digester.digest(input, { signal }));
      }
    }
  }
  return relevance;
}

/** Страницы сайта карточки (без аудита и записи: только чтение). */
async function readPages(
  deps: OrderCalcDeps,
  card: SupplierCard,
  signal: AbortSignal,
): Promise<Array<{ url: string; text: string }>> {
  const reader = deps.webPageReader;
  if (reader === undefined || card.website === undefined) return [];
  try {
    const outcome = await reader.readSite(card.website, { findContacts: true, signal });
    process.stdout.write(`read status=${outcome.status} pages=${outcome.pages.length}\n`);
    return outcome.status === 'ok'
      ? outcome.pages.map((page) => ({ url: page.url, text: page.text }))
      : [];
  } catch (error) {
    process.stdout.write(`read error=${errorName(error)}\n`);
    return [];
  }
}

/** Итог: доля успешных ответов по вызовам и сбои отсева по прогонам. */
export function summaryOf(
  answers: readonly AnswerSignals[],
  relevance: readonly RelevanceRun[],
): Record<string, string | number> {
  const out: Record<string, string | number> = {};
  for (const call of ALL_CALLS) {
    const own = answers.filter((answer) => answer.call === call);
    if (own.length === 0) continue;
    const ok = own.filter((answer) => answer.ok).length;
    out[`${call}Answers`] = own.length;
    out[`${call}OkShare`] = Number((ok / own.length).toFixed(SHARE_DIGITS));
    out[`${call}MaxOut`] = Math.max(...own.map((answer) => answer.outputTokens));
    out[`${call}Thinking`] = own.filter((answer) => answer.thinkingBlocks > 0).length;
    out[`${call}Loops`] = own.filter((answer) => answer.code === 'answer_repetitive').length;
  }
  const routes = [
    ...new Set(answers.filter((one) => one.call === 'relevance').map((one) => one.route)),
  ];
  // Каким маршрутом шлюза шла проверка строк: `main` - с псевдонимизатором, `webpage` - прямой.
  if (routes.length > 0) out['relevanceRoute'] = routes.sort().join(',');
  out['relevanceRuns'] = relevance.length;
  out['relevanceFailedRuns'] = relevance.filter((run) => run.unverified > 0).length;
  out['relevanceWrongRuns'] = relevance.filter((run) => run.wrongIds.length > 0).length;
  const compared = relevance.flatMap((run) => (run.expect === undefined ? [] : [run.expect]));
  if (compared.length > 0) {
    out['relevanceExpectFailedRuns'] = compared.filter(
      (run) => run.falseDrops > 0 || run.falseKeeps > 0,
    ).length;
    out['relevanceFalseDrops'] = compared.reduce((sum, run) => sum + run.falseDrops, 0);
    out['relevanceFalseKeeps'] = compared.reduce((sum, run) => sum + run.falseKeeps, 0);
    out['relevanceUnexpected'] = Math.max(...compared.map((run) => run.unexpected));
  }
  const echoed = relevance.flatMap((run) => (run.echo === undefined ? [] : [run.echo]));
  if (echoed.length > 0) {
    const echoTotal = (name: string): number =>
      echoed.reduce((sum, run) => sum + (run[name] ?? 0), 0);
    out['relevanceEchoMismatch'] = echoTotal('echoMismatch');
    const mismatchRuns = echoed.filter((run) => (run['echoMismatch'] ?? 0) > 0);
    out['relevanceEchoMismatchRuns'] = mismatchRuns.length;
    out['relevanceEchoLeft'] = echoTotal('echoMismatchLeft');
  }
  const rechecked = relevance.flatMap((run) => (run.recheck === undefined ? [] : [run.recheck]));
  if (rechecked.length > 0) {
    const total = (name: string): number =>
      rechecked.reduce((sum, run) => sum + (run[name] ?? 0), 0);
    out['relevanceRecheckCalls'] = total('recheckCalls');
    out['relevanceRecheckRestored'] = total('recheckRestored');
    out['relevanceRecheckFailed'] = total('recheckFailed');
  }
  return out;
}

/** Температура запроса из ключа: число в пределах 0..1. */
export function temperatureOf(text: string | undefined): number | undefined {
  if (text === undefined) return undefined;
  const value = Number(text);
  if (text.trim() === '' || !Number.isFinite(value)) throw new Error('bad_temperature');
  if (value < TEMPERATURE_MIN || value > TEMPERATURE_MAX) throw new Error('bad_temperature');
  return value;
}

function argValue(args: readonly string[], name: string): string | undefined {
  const at = args.indexOf(name);
  return at < 0 ? undefined : args[at + 1];
}

function positiveNumber(text: string | undefined, fallback: number): number {
  if (text === undefined) return fallback;
  const value = Number(text);
  if (!Number.isFinite(value) || value <= 0) throw new Error('not_positive');
  return value;
}

function wordsOf(text: string | undefined, fallback: readonly string[]): string[] {
  return text === undefined ? [...fallback] : text.split(',').map((word) => word.trim());
}

async function main(args: readonly string[]): Promise<number> {
  const out = argValue(args, '--out');
  const reasoning = argValue(args, '--reasoning') ?? 'default';
  const preset = REASONING_BODIES[reasoning];
  if (out === undefined || preset === undefined) {
    process.stderr.write(
      'Нужен --out <каталог>; --reasoning: default|on|off|off-reasoning|off-thinking\n',
    );
    return 2;
  }
  const callsText = argValue(args, '--calls');
  const calls = new Set(
    ALL_CALLS.filter((name) => callsText === undefined || callsText.split(',').includes(name)),
  );
  const extraText = argValue(args, '--body-extra');
  const extra =
    extraText === undefined ? {} : z.record(z.string(), z.unknown()).parse(JSON.parse(extraText));
  const batchText = argValue(args, '--batch');
  const expectPath = argValue(args, '--expect');
  const options: RunOptions = {
    out,
    position: argValue(args, '--position') ?? DEFAULT_POSITION,
    quantity: positiveNumber(argValue(args, '--quantity'), DEFAULT_QUANTITY),
    calls,
    batch: batchText === undefined ? undefined : positiveNumber(batchText, 0),
    runs: positiveNumber(argValue(args, '--runs'), DEFAULT_RUNS),
    sites: positiveNumber(argValue(args, '--sites'), DEFAULT_SITES),
    maxCostUsd: positiveNumber(argValue(args, '--max-cost-usd'), DEFAULT_MAX_COST_USD),
    keepWords: wordsOf(argValue(args, '--keep-words'), DEFAULT_KEEP_WORDS),
    dropWords: wordsOf(argValue(args, '--drop-words'), DEFAULT_DROP_WORDS),
    expect: expectPath === undefined ? undefined : parseExpect(readFileSync(expectPath, 'utf8')),
  };
  const temperature = temperatureOf(argValue(args, '--temperature'));
  const recheck = args.includes('--recheck');
  mkdirSync(join(out, 'raw'), { recursive: true, mode: DIR_MODE });
  chmodSync(out, DIR_MODE);
  chmodSync(join(out, 'raw'), DIR_MODE);
  const recorder = new AnswerRecorder(out, { ...preset, ...extra });
  // Прямой маршрут проверки строк - тем же кодом сборки app, что переменная окружения.
  const direct = args.includes('--direct-route');
  if (direct) process.env['PRICE_RELEVANCE_DIRECT_ROUTE'] = 'true';
  const { composeApp } = await import('./app');
  const app = await composeApp(recorder.fetch);
  // Тот же путь, что у app: сборка уже поставила значения из окружения, ключи их заменяют.
  if (temperature !== undefined) setThreadTemperature(PRICE_RELEVANCE_THREAD_ID, temperature);
  if (recheck) app.deps.priceRelevanceRecheckDropped = true;
  if (args.includes('--save-requests')) {
    mkdirSync(join(out, REQUESTS_DIR), { recursive: true, mode: DIR_MODE });
    chmodSync(join(out, REQUESTS_DIR), DIR_MODE);
    recorder.saveRequests = true;
  }
  let relevance: RelevanceRun[] = [];
  const expectRuns: ExpectRun[] = [];
  try {
    relevance = await runAll(app.deps, recorder, options, expectRuns);
  } finally {
    await app.close();
  }
  if (options.expect !== undefined) {
    const rates = expectErrorRates(options.expect, expectRuns);
    writePrivate(join(out, EXPECT_ERRORS_FILE), expectErrorsTsv(rates));
  }
  const summary = summaryOf(recorder.answers, relevance);
  summary['temperatureBodies'] = recorder.temperatureBodies;
  const report = {
    request: OWNER_REQUEST,
    reasoning,
    temperature: temperature ?? null,
    recheck,
    directRoute: direct,
    expect: options.expect === undefined ? null : options.expect.size,
    bodyExtraKeys: Object.keys({ ...preset, ...extra }),
    spentUsd: Number(recorder.spentUsd.toFixed(USD_DIGITS)),
    summary,
    relevance,
    answers: recorder.answers,
  };
  writePrivate(join(out, 'summary.json'), `${JSON.stringify(report, null, 2)}\n`);
  const line = Object.entries(summary).map(([name, value]) => `${name}=${value}`).join(' ');
  process.stdout.write(`summary reasoning=${reasoning} spentUsd=${report.spentUsd} ${line}\n`);
  return 0;
}

if (import.meta.main) {
  main(process.argv.slice(2))
    .then((code) => process.exit(code))
    .catch((error: unknown) => {
      // Только имя ошибки: текст мог бы нести адрес шлюза или фрагмент окружения.
      process.stderr.write(`воспроизведение: ${errorName(error)}\n`);
      process.exit(1);
    });
}
