import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { createToolContext, mapPool } from '@business-ai/core';
import type { WebPageReader } from '@business-ai/core';

import { createDecodingWebPageReader } from '../../src/adapters/decoding-web-page-reader';
import { readLeadTimeSite, type LeadSiteResult } from '../../src/lead-time-site';

/*
 * Замер чтения срока с сайтов поставщиков (177) на отложенной выборке. Сайты - из файла вне
 * репозитория (по адресу в строке), итог - в каталог вне репозитория: адреса сайтов и цитаты в
 * репозиторий не попадают. Читает тот же код, что бой (`readLeadTimeSite`): robots.txt
 * соблюдается, капча не обходится, платных сервисов нет (прямой читатель). Темп умеренный:
 * сайты по `concurrency` одновременно, у одного сайта чтения по очереди, между сайтами пауза.
 *
 * Запуск: bun eval/lead-time/measure.ts --sites <файл> --out <каталог>
 *   [--concurrency 3] [--pause-ms 1500] [--limit N] [--budget-ms 20000]
 */

/** Сколько сайтов читается одновременно (разные хосты). */
export const MEASURE_CONCURRENCY = 3;
/** Пауза после сайта перед следующим в том же потоке, мс. */
export const MEASURE_PAUSE_MS = 1_500;
/** Предел чтения одного сайта, мс: как у шорт-листа (`LEAD_SITE_READ_BUDGET_MS`). */
export const MEASURE_SITE_BUDGET_MS = 20_000;
/** Таймаут и предел байт страницы - как у боя по умолчанию. */
const PAGE_TIMEOUT_MS = 10_000;
const PAGE_MAX_BYTES = 2 * 1024 * 1024;

/** Хост из строки выборки: адрес со схемой или без; пусто - строка не адрес. */
export function sampleHost(line: string): string {
  const raw = line.trim();
  if (raw === '' || raw.startsWith('#')) return '';
  try {
    const url = new URL(/^https?:\/\//iu.test(raw) ? raw : `https://${raw}`);
    return url.hostname.includes('.') ? url.hostname.toLowerCase() : '';
  } catch {
    return '';
  }
}

/** Итог по одному сайту. */
export interface SiteOutcome {
  host: string;
  status: LeadSiteResult['status'] | 'error';
  pages: number;
  ms: number;
  found: Array<{
    url: string;
    quote: string;
    stage: string;
    negotiable: boolean;
    region?: string | undefined;
    condition?: string | undefined;
  }>;
}

/** Сводка: число с цифрой, «по согласованию», не прочитано, домен истёк, нет срока. */
export interface MeasureSummary {
  sites: number;
  withNumber: number;
  negotiableOnly: number;
  unread: number;
  parked: number;
  broken: number;
  robots: number;
  limited: number;
  none: number;
}

export function summarize(outcomes: readonly SiteOutcome[]): MeasureSummary {
  const count = (test: (item: SiteOutcome) => boolean): number => outcomes.filter(test).length;
  const numeric = (item: SiteOutcome): boolean => item.found.some((found) => !found.negotiable);
  return {
    sites: outcomes.length,
    withNumber: count(numeric),
    negotiableOnly: count((item) => item.found.length > 0 && !numeric(item)),
    unread: count((item) => item.status === 'unread' || item.status === 'error'),
    parked: count((item) => item.status === 'parked'),
    broken: count((item) => item.status === 'broken'),
    robots: count((item) => item.status === 'robots'),
    limited: count((item) => item.status === 'limited' && item.found.length === 0),
    none: count((item) => item.status === 'read' && item.found.length === 0),
  };
}

/** Прочитать один сайт в пределах бюджета. Сбой - исход `error` (код в журнале). */
export async function measureSite(
  reader: WebPageReader,
  host: string,
  budgetMs: number,
  now: () => number = Date.now,
): Promise<SiteOutcome> {
  const started = now();
  const context = {
    ...createToolContext({
      threadId: 'lead-time-measure',
      agentId: 'order-calc',
      operationId: `lead-${host}`,
      initiator: { kind: 'scheduler' },
    }),
    signal: AbortSignal.timeout(budgetMs),
  };
  try {
    const result = await readLeadTimeSite({ webPageReader: reader }, context, {
      host,
      cardUrls: [],
      limit: 2,
    });
    return {
      host,
      status: result.status,
      pages: result.pages,
      ms: now() - started,
      found: result.found.map(({ finding, url }) => ({
        url,
        quote: finding.quote,
        stage: finding.stage,
        negotiable: finding.negotiable,
        region: finding.region,
        condition: finding.condition,
      })),
    };
  } catch {
    return { host, status: 'error', pages: 0, ms: now() - started, found: [] };
  }
}

function argOf(args: readonly string[], name: string): string | undefined {
  const at = args.indexOf(name);
  return at < 0 ? undefined : args[at + 1];
}

async function main(args: readonly string[]): Promise<void> {
  const sitesFile = argOf(args, '--sites');
  const out = argOf(args, '--out');
  if (sitesFile === undefined || out === undefined) {
    throw new Error('нужны --sites <файл> и --out <каталог>');
  }
  const concurrency = Number(argOf(args, '--concurrency') ?? MEASURE_CONCURRENCY);
  const pauseMs = Number(argOf(args, '--pause-ms') ?? MEASURE_PAUSE_MS);
  const budgetMs = Number(argOf(args, '--budget-ms') ?? MEASURE_SITE_BUDGET_MS);
  const limit = Number(argOf(args, '--limit') ?? Number.MAX_SAFE_INTEGER);
  const hosts = [
    ...new Set(readFileSync(sitesFile, 'utf8').split('\n').map(sampleHost).filter(Boolean)),
  ].slice(0, limit);
  const reader = createDecodingWebPageReader({
    timeoutMs: PAGE_TIMEOUT_MS,
    maxBytes: PAGE_MAX_BYTES,
  });
  mkdirSync(out, { recursive: true });
  let done = 0;
  const outcomes = await mapPool(hosts, concurrency, async (host) => {
    const outcome = await measureSite(reader, host, budgetMs);
    done += 1;
    // Ход замера: только счётчики и исход, без адреса.
    process.stderr.write(`${done}/${hosts.length} ${outcome.status} ${outcome.found.length}\n`);
    await new Promise((resolve) => setTimeout(resolve, pauseMs));
    return outcome;
  });
  const summary = summarize(outcomes);
  writeFileSync(join(out, 'sites.json'), `${JSON.stringify(outcomes, null, 1)}\n`);
  writeFileSync(join(out, 'summary.json'), `${JSON.stringify(summary, null, 1)}\n`);
  process.stdout.write(`${JSON.stringify(summary)}\n`);
}

if (import.meta.main) {
  await main(process.argv.slice(2));
}
