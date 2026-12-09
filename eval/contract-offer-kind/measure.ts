import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { z } from 'zod';

import type { FetchFn } from '@business-ai/adapters';

import {
  decideOfferKinds,
  type OfferKindPair,
  type OfferKindStats,
} from '../../src/agents/order-calc/contract-offer-kind';
import type { OrderCalcDeps } from '../../src/agents/order-calc/deps';
import type { SupplierOffering } from '../../src/kit/domain/supplier-card-extra';
import { signalsOf, type AnswerSignals } from '../model-answers/signals';
import {
  compareKinds,
  kindErrorRates,
  kindErrorsTsv,
  parseKindExpect,
  runErrorIds,
  type ExpectPair,
  type KindExpectRun,
} from './expect';

/*
 * Замер подбора контрактных предложений по виду (patch-145) на боевой модели: тот же код
 * приложения (`decideOfferKinds`), та же сборка, что у app при `CONTRACT_OFFER_KIND_MATCH=true`
 * (маршрут страниц сайтов, очистка `enforce`, температура 0). База - только чтение. Запускает
 * связной в разовом контейнере из образа app (docs/RUNBOOK.md, 5ш).
 *
 *   bun eval/contract-offer-kind/measure.ts --out <каталог>
 *     (--expect <tsv> | --request "<товар заявки>") [--runs 3] [--max-cost-usd 1]
 *     [--max-candidates 200]
 *
 * `--expect` - эталон `match|nomatch<TAB>товар<TAB>предложение`: ложные совпадения и
 * несовпадения по прогонам. `--request` - контрактные предложения всех карточек базы (SELECT)
 * против товара заявки: сколько подобрано словами, моделью, откатом. В stdout - только числа и
 * хэши пар; названия - только в `<out>/*.tsv` (600), итог - `<out>/summary.json` (600, числа).
 */

const DEFAULT_RUNS = 3;
/** Предел стоимости по умолчанию, USD (как у замера проверки строк). */
const DEFAULT_MAX_COST_USD = 1;
/** Предел пар на модель в замере: база целиком больше, чем шорт-лист одного хода. */
const DEFAULT_MAX_CANDIDATES = 200;
/** Карточек за одно чтение базы в режиме `--request`. */
const CARDS_PAGE = 200;
/** Худший вызов: вход 10 тыс. и вывод 8192 токена (предел маршрута страниц), USD. */
const WORST_CALL_USD = (10_000 * 0.05 + 8_192 * 0.48) / 1_000_000;
/** Названий в пачке и запас на повтор слоя и переспрос повтора начала названия. */
const NAMES_PER_CALL = 40;
const CALLS_PER_BATCH = 4;
const USD_DIGITS = 5;
const SHARE_DIGITS = 3;
const FILE_MODE = 0o600;
const DIR_MODE = 0o700;
const MODEL_PATH = /\/v1\/messages$/;
const PROXY_COST_HEADER = 'x-litellm-response-cost';
const EXPECT_ERRORS_FILE = 'expect-errors.tsv';
const REQUEST_FILE = 'request-offers.tsv';
const STAT_FIELDS: ReadonlyArray<keyof OfferKindStats> = [
  'byWords',
  'byModel',
  'byFallback',
  'modelMatched',
  'wordsConfirmed',
  'wordsRejected',
  'overLimit',
  'calls',
  'failedCalls',
  'echoMismatch',
  'echoRetryCalls',
];

/** Записать файл с правами 600. */
function writePrivate(path: string, text: string): void {
  writeFileSync(path, text, { mode: FILE_MODE });
  chmodSync(path, FILE_MODE);
}

/** Имя ошибки (без текста: в нём могли быть данные). */
function errorName(error: unknown): string {
  return error instanceof Error ? error.name : 'unexpected';
}

/**
 * Учёт ответов шлюза: обёртка над fetch приложения. Только числа: маршрут, код, токены,
 * стоимость, признак `temperature` в теле. Тела запросов и ответов не сохраняются.
 */
export class KindRecorder {
  readonly answers: AnswerSignals[] = [];
  run = 0;
  /** Запросов к модели с полем `temperature` в теле. */
  temperatureBodies = 0;
  private seq = 0;

  constructor(private readonly inner: FetchFn = (input, init) => fetch(input, init)) {}

  get spentUsd(): number {
    return this.answers.reduce((sum, answer) => sum + answer.costUsd, 0);
  }

  readonly fetch: FetchFn = async (input, init) => {
    const path = new URL(input).pathname;
    if (!MODEL_PATH.test(path)) return this.inner(input, init);
    let maxTokens: number | null = null;
    if (typeof init.body === 'string') {
      const body = z.record(z.string(), z.unknown()).parse(JSON.parse(init.body));
      maxTokens = typeof body['max_tokens'] === 'number' ? body['max_tokens'] : null;
      if (body['temperature'] !== undefined) this.temperatureBodies += 1;
    }
    const started = Date.now();
    const response = await this.inner(input, init);
    const cost = Number.parseFloat(response.headers.get(PROXY_COST_HEADER) ?? '');
    this.seq += 1;
    // Форма ответа подбора та же, что у проверки строк (`results[].grades[].key/grade`).
    const signals = signalsOf('relevance', await response.clone().text(), {
      run: this.run,
      seq: this.seq,
      route: path.startsWith('/webpage') ? 'webpage' : 'main',
      status: response.status,
      ms: Date.now() - started,
      maxTokens,
      proxyCostUsd: Number.isFinite(cost) ? cost : undefined,
    });
    this.answers.push(signals);
    process.stdout.write(
      `run=${signals.run} seq=${signals.seq} route=${signals.route} status=${signals.status} ` +
        `ok=${signals.ok ? 'yes' : 'no'} code=${signals.code} stop=${signals.stopReason} ` +
        `maxTokens=${signals.maxTokens ?? '-'} out=${signals.outputTokens} ms=${signals.ms} ` +
        `usd=${signals.costUsd.toFixed(USD_DIGITS)}\n`,
    );
    return response;
  };
}

/** Итог прогона: числа подбора и сверка с эталоном (только при `--expect`). */
export interface KindRun {
  run: number;
  stats: OfferKindStats;
  falseMatches?: number | undefined;
  falseNomatches?: number | undefined;
  /** Хэши пар с ошибкой. */
  errorIds?: string[] | undefined;
}

/** Строка чисел подбора прогона для stdout (те же поля, что в журнале app). */
export function statsLine(stats: OfferKindStats): string {
  return STAT_FIELDS.map((name) => `${name}=${stats[name]}`).join(' ');
}

/** Итог: ошибки по эталону, доли решённых словами / моделью / откатом, маршрут, ответы. */
export function kindSummary(
  answers: readonly AnswerSignals[],
  runs: readonly KindRun[],
): Record<string, string | number> {
  const out: Record<string, string | number> = { runs: runs.length };
  const total = (name: keyof OfferKindStats): number =>
    runs.reduce((sum, run) => sum + run.stats[name], 0);
  const decided = total('byWords') + total('byModel') + total('byFallback');
  const share = (value: number): number =>
    decided === 0 ? 0 : Number((value / decided).toFixed(SHARE_DIGITS));
  out['shareWords'] = share(total('byWords'));
  out['shareModel'] = share(total('byModel'));
  out['shareFallback'] = share(total('byFallback'));
  for (const name of STAT_FIELDS) out[name] = total(name);
  const compared = runs.filter((run) => run.falseMatches !== undefined);
  if (compared.length > 0) {
    out['falseMatches'] = compared.reduce((sum, run) => sum + (run.falseMatches ?? 0), 0);
    out['falseNomatches'] = compared.reduce((sum, run) => sum + (run.falseNomatches ?? 0), 0);
    out['expectFailedRuns'] = compared.filter(
      (run) => (run.falseMatches ?? 0) + (run.falseNomatches ?? 0) > 0,
    ).length;
  }
  const routes = [...new Set(answers.map((answer) => answer.route))].sort();
  out['route'] = routes.length === 0 ? '-' : routes.join(',');
  out['answers'] = answers.length;
  if (answers.length > 0) {
    const ok = answers.filter((answer) => answer.ok).length;
    out['okShare'] = Number((ok / answers.length).toFixed(SHARE_DIGITS));
    out['maxOut'] = Math.max(...answers.map((answer) => answer.outputTokens));
    out['non200'] = answers.filter((answer) => answer.status !== 200).length;
  }
  return out;
}

/** Пары эталона для подбора: предложение - контрактное с названием из эталона. */
export function expectPairs(pairs: readonly ExpectPair[]): OfferKindPair[] {
  return pairs.map((pair) => ({
    product: pair.product,
    offering: { kind: 'contract', name: pair.offer },
  }));
}

/** Контрактные предложения всех карточек базы: только чтение (`listPage` и `getCards`). */
async function contractOfferings(deps: OrderCalcDeps): Promise<SupplierOffering[]> {
  const found: SupplierOffering[] = [];
  let after: string | null = null;
  for (;;) {
    const page = await deps.suppliers.listPage(after, CARDS_PAGE);
    if (page.length === 0) break;
    const cards = await deps.suppliers.getCards(page.map((supplier) => supplier.id));
    for (const card of cards) {
      found.push(...(card.offerings ?? []).filter((offering) => offering.kind === 'contract'));
    }
    after = page[page.length - 1]?.id ?? null;
    if (page.length < CARDS_PAGE || after === null) break;
  }
  return found;
}

/** Худшая стоимость прогона: пачки по 40 названий с повторами. */
function worstRunUsd(pairs: number, maxCandidates: number): number {
  const batches = Math.max(1, Math.ceil(Math.min(pairs, maxCandidates) / NAMES_PER_CALL));
  return WORST_CALL_USD * CALLS_PER_BATCH * batches;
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

/** Подобрано ли предложение по названию к товару в прогоне режима `--request`. */
export interface RequestTally {
  name: string;
  /** Прогонов, в которых предложение подобрано. */
  matched: number;
  /** Кто решил в последнем прогоне: `words`, `model`, `fallback`. */
  source: string;
}

/** Файл режима `--request`: `source<TAB>matchedRuns<TAB>runs<TAB>name`, с заголовком. */
export function requestTsv(tallies: readonly RequestTally[], runs: number): string {
  const lines = tallies.map(
    (tally) => `${tally.source}\t${tally.matched}\t${runs}\t${tally.name.replaceAll('\t', ' ')}`,
  );
  return `${['source\tmatchedRuns\truns\tname', ...lines].join('\n')}\n`;
}

async function main(args: readonly string[]): Promise<number> {
  const out = argValue(args, '--out');
  const expectPath = argValue(args, '--expect');
  const request = argValue(args, '--request');
  if (out === undefined || (expectPath === undefined) === (request === undefined)) {
    process.stderr.write('Нужны --out <каталог> и один из --expect <tsv> | --request "<товар>"\n');
    return 2;
  }
  const runs = positiveNumber(argValue(args, '--runs'), DEFAULT_RUNS);
  const maxCostUsd = positiveNumber(argValue(args, '--max-cost-usd'), DEFAULT_MAX_COST_USD);
  const maxCandidates = positiveNumber(
    argValue(args, '--max-candidates'),
    DEFAULT_MAX_CANDIDATES,
  );
  const expect =
    expectPath === undefined ? undefined : parseKindExpect(readFileSync(expectPath, 'utf8'));
  const mode = expect === undefined ? 'request' : 'expect';
  mkdirSync(out, { recursive: true, mode: DIR_MODE });
  chmodSync(out, DIR_MODE);
  // Тот же путь сборки, что у app с переменной: маршрут страниц, очистка, температура 0.
  process.env['CONTRACT_OFFER_KIND_MATCH'] = 'true';
  const recorder = new KindRecorder();
  const { composeApp } = await import('../model-answers/app');
  const app = await composeApp(recorder.fetch);
  const kindRuns: KindRun[] = [];
  const expectRuns: KindExpectRun[] = [];
  const tallies = new Map<string, RequestTally>();
  try {
    if (app.deps.contractOfferKind === undefined) {
      process.stderr.write('нет маршрута страниц: нужен WEB_PAGE_MODEL_ROUTE=true в app\n');
      return 3;
    }
    const pairs =
      expect !== undefined
        ? expectPairs(expect)
        : (await contractOfferings(app.deps)).map((offering) => ({
            product: request ?? '',
            offering,
          }));
    const names = new Set(pairs.map((pair) => pair.offering.name.trim().toLowerCase()));
    process.stdout.write(`mode=${mode} pairs=${pairs.length} names=${names.size}\n`);
    for (let run = 1; run <= runs; run += 1) {
      if (recorder.spentUsd + worstRunUsd(names.size, maxCandidates) > maxCostUsd) {
        process.stdout.write(`run=${run} skipped=max_cost\n`);
        break;
      }
      recorder.run = run;
      // Сам код приложения: слова, модель, переспрос, откат и событие журнала.
      const outcome = await decideOfferKinds(app.deps, pairs, { maxCandidates });
      const kindRun: KindRun = { run, stats: outcome.stats };
      if (expect !== undefined) {
        const compared = compareKinds(
          expect,
          (pair) =>
            outcome.verdictOf({ kind: 'contract', name: pair.offer }, pair.product)?.matched ===
            true,
        );
        expectRuns.push(compared);
        kindRun.falseMatches = compared.falseMatches.length;
        kindRun.falseNomatches = compared.falseNomatches.length;
        kindRun.errorIds = runErrorIds(compared);
      } else {
        for (const pair of pairs) {
          const key = pair.offering.name.trim().toLowerCase();
          const verdict = outcome.verdictOf(pair.offering, pair.product);
          const tally = tallies.get(key) ?? { name: pair.offering.name, matched: 0, source: '-' };
          if (verdict?.matched === true) tally.matched += 1;
          tally.source = verdict?.source ?? '-';
          tallies.set(key, tally);
        }
      }
      kindRuns.push(kindRun);
      const errors =
        kindRun.falseMatches === undefined
          ? ''
          : ` falseMatches=${kindRun.falseMatches} falseNomatches=${kindRun.falseNomatches} ` +
            `errorIds=${kindRun.errorIds?.join(',') || '-'}`;
      process.stdout.write(`run=${run} ${statsLine(outcome.stats)}${errors}\n`);
    }
  } finally {
    await app.close();
  }
  if (expect !== undefined) {
    writePrivate(join(out, EXPECT_ERRORS_FILE), kindErrorsTsv(kindErrorRates(expect, expectRuns)));
  } else {
    // По названию: в скольких прогонах подобрано и кем решено в последнем (без дублей).
    writePrivate(join(out, REQUEST_FILE), requestTsv([...tallies.values()], kindRuns.length));
  }
  const summary = kindSummary(recorder.answers, kindRuns);
  summary['temperatureBodies'] = recorder.temperatureBodies;
  const spentUsd = Number(recorder.spentUsd.toFixed(USD_DIGITS));
  const report = { mode, spentUsd, summary, runs: kindRuns, answers: recorder.answers };
  writePrivate(join(out, 'summary.json'), `${JSON.stringify(report, null, 2)}\n`);
  const line = Object.entries(summary).map(([name, value]) => `${name}=${value}`).join(' ');
  process.stdout.write(`summary spentUsd=${spentUsd} ${line}\n`);
  return 0;
}

if (import.meta.main) {
  main(process.argv.slice(2))
    .then((code) => process.exit(code))
    .catch((error: unknown) => {
      // Только имя ошибки: текст мог бы нести адрес шлюза или фрагмент окружения.
      process.stderr.write(`замер подбора по виду: ${errorName(error)}\n`);
      process.exit(1);
    });
}
