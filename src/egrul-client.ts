import { z } from 'zod';

import {
  REGISTRY_HTTP_FAILURE,
  RegistryHttpError,
  createRegistryHttp,
  type RegistryHttp,
  type RegistryResolver,
  type PinnedSend,
} from './registry-http';
import { RegistryRobots, type RegistryRobotsPolicy } from './registry-robots';
import { directorOfLabelled } from './registry-people';

/**
 * ЕГРЮЛ ФНС (egrul.nalog.ru) - основной источник руководителя юрлица (patch-143, Z2).
 * Как устроено (проверено 08.12 на двух крупных публичных компаниях, 8 запросов):
 * - robots.txt нет (404) - ограничений по RFC 9309 нет;
 * - поиск: POST `/` с полем формы `query=<ИНН>` -> JSON `{t, captchaRequired}`;
 * - результат: GET `/search-result/<t>` -> JSON `{rows: [...]}`; у строки `i` - ИНН, `k` -
 *   вид (`ul` - юрлицо), `e` - дата прекращения, `g` - «ДОЛЖНОСТЬ: Фамилия Имя Отчество»;
 * - учредителей в JSON нет: они только в PDF-выписке (`/vyp-request`, `/vyp-download`), её не
 *   читаем (DECISIONS отчёта patch-143), учредители - из запасных реестров.
 * Капча (`captchaRequired`) и отказ (401/403/429/503) не обходятся: источник встаёт на паузу,
 * работают запасные. Низкая частота, предел ответа и таймаут - константы ниже.
 */

export const EGRUL_ORIGIN = 'https://egrul.nalog.ru';
/** Название реестра для источника контакта в карточке. */
export const EGRUL_SOURCE_NAME = 'ЕГРЮЛ ФНС';
/** Пауза между началами запросов к ЕГРЮЛ, мс (не чаще 1 запроса в 3 с). */
export const EGRUL_MIN_INTERVAL_MS = 3000;
/** Пауза источника после капчи или отказа, мс (6 ч). */
export const EGRUL_PAUSE_MS = 21_600_000;
/** Срок ответа ЕГРЮЛ в кэше по ИНН, мс (7 дней). */
export const EGRUL_CACHE_MS = 604_800_000;
/** Таймаут одного запроса, мс. */
export const EGRUL_TIMEOUT_MS = 15_000;
/** Предел ответа, байт: ответ поиска по ИНН - около 0,5 КБ. */
export const EGRUL_MAX_BYTES = 256 * 1024;
/** Сколько раз переспросить результат, если ЕГРЮЛ ответил «ещё ищу». */
const RESULT_WAIT_RETRIES = 2;
/** Длина ИНН юрлица: у предпринимателя руководителя в ЕГРЮЛ нет. */
const LEGAL_INN = /^\d{10}$/u;
/** Вид записи «юрлицо» в ответе поиска. */
const LEGAL_KIND = 'ul';
const HTTP_OK = 200;
/** Ответы, которыми сайт отказывает читать (защита, предел частоты). */
const BLOCK_STATUSES: ReadonlySet<number> = new Set([401, 403, 429, 503]);
const JSON_ACCEPT = 'application/json, text/javascript, */*; q=0.01';

/** Хосты клиента ЕГРЮЛ. */
export const EGRUL_HOSTS: ReadonlySet<string> = new Set(['egrul.nalog.ru']);

/** Почему руководитель из ответа не взят (для чисел разового заполнения). */
export type EgrulReject = 'no_head' | 'not_director' | 'ambiguous';

/** Итог запроса по ИНН. */
export type EgrulLookup =
  | { status: 'found'; directors: string[]; reject?: EgrulReject | undefined }
  | { status: 'not_found' | 'skipped' | 'paused' | 'blocked' | 'robots' | 'budget' | 'error' };

/** Источник руководителя по ИНН. */
export interface EgrulSource {
  lookup(inn: string, signal?: AbortSignal): Promise<EgrulLookup>;
}

const searchSchema = z.object({
  t: z.string().min(1).optional(),
  captchaRequired: z.boolean().optional(),
});

const rowSchema = z.object({
  i: z.string().optional(),
  k: z.string().optional(),
  g: z.string().optional(),
  e: z.string().optional(),
});

const resultSchema = z.object({
  rows: z.array(z.unknown()).optional(),
  status: z.string().optional(),
});

/** Ответ поиска: руководитель из единственной действующей записи юрлица с этим ИНН. */
export function egrulDirectorOf(body: unknown, inn: string): EgrulLookup {
  const parsed = resultSchema.safeParse(body);
  if (!parsed.success || parsed.data.rows === undefined) return { status: 'error' };
  const rows = parsed.data.rows.flatMap((row) => {
    const item = rowSchema.safeParse(row);
    return item.success ? [item.data] : [];
  });
  const active = rows.filter(
    (row) => row.i === inn && row.k === LEGAL_KIND && (row.e ?? '') === '',
  );
  if (active.length === 0) return { status: 'not_found' };
  if (active.length > 1) return { status: 'found', directors: [], reject: 'ambiguous' };
  const head = active[0]?.g ?? '';
  const colon = head.indexOf(':');
  if (colon < 0) return { status: 'found', directors: [], reject: 'no_head' };
  const director = directorOfLabelled(head.slice(0, colon), head.slice(colon + 1));
  return director === undefined
    ? { status: 'found', directors: [], reject: 'not_director' }
    : { status: 'found', directors: [director] };
}

/** Предел запросов (разовое заполнение). */
export interface RequestBudget {
  take(): boolean;
}

export interface EgrulClientOptions {
  http?: RegistryHttp;
  robots?: RegistryRobotsPolicy;
  budget?: RequestBudget;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  minIntervalMs?: number;
  /** Для тестов: DNS и отправка без сети. */
  resolver?: RegistryResolver;
  send?: PinnedSend;
}

const realSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

/** Сбой отдельного шага: блокировка, предел, robots. */
class StepStop extends Error {
  constructor(readonly status: 'blocked' | 'budget' | 'robots' | 'error') {
    super(status);
  }
}

/** Клиент ЕГРЮЛ: кэш по ИНН, пауза после капчи, один запрос за раз. */
export class EgrulClient implements EgrulSource {
  private readonly http: RegistryHttp;
  private readonly robots: RegistryRobotsPolicy;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly minIntervalMs: number;
  private readonly cache = new Map<string, { at: number; result: EgrulLookup }>();
  private pausedUntil = 0;
  private nextStart = 0;
  /** Очередь: запросы к ЕГРЮЛ идут строго по одному. */
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly options: EgrulClientOptions = {}) {
    this.http =
      options.http ??
      createRegistryHttp({
        allowedHosts: EGRUL_HOSTS,
        timeoutMs: EGRUL_TIMEOUT_MS,
        maxBytes: EGRUL_MAX_BYTES,
        ...(options.resolver === undefined ? {} : { resolver: options.resolver }),
        ...(options.send === undefined ? {} : { send: options.send }),
      });
    this.robots = options.robots ?? new RegistryRobots(this.http);
    this.now = options.now ?? Date.now;
    this.sleep = options.sleep ?? realSleep;
    this.minIntervalMs = options.minIntervalMs ?? EGRUL_MIN_INTERVAL_MS;
  }

  /** Источник на паузе после капчи или отказа. */
  get paused(): boolean {
    return this.now() < this.pausedUntil;
  }

  lookup(inn: string, signal?: AbortSignal): Promise<EgrulLookup> {
    const run = this.queue.then(() => this.lookupNow(inn, signal));
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async lookupNow(inn: string, signal?: AbortSignal): Promise<EgrulLookup> {
    // Ход закончился, пока запрос ждал очереди: в ЕГРЮЛ не ходим.
    signal?.throwIfAborted();
    if (!LEGAL_INN.test(inn)) return { status: 'skipped' };
    const cached = this.cache.get(inn);
    if (cached !== undefined && this.now() - cached.at < EGRUL_CACHE_MS) return cached.result;
    if (this.paused) return { status: 'paused' };
    try {
      if (!(await this.robots.allows(`${EGRUL_ORIGIN}/`, signal))) return { status: 'robots' };
      const result = await this.search(inn, signal);
      // В кэш - только ответы реестра; сбой и отказ повторяются в следующий раз.
      if (result.status === 'found' || result.status === 'not_found') {
        this.cache.set(inn, { at: this.now(), result });
      }
      return result;
    } catch (error) {
      if (signal?.aborted === true) throw error;
      if (error instanceof StepStop) {
        if (error.status === 'blocked') this.pausedUntil = this.now() + EGRUL_PAUSE_MS;
        return { status: error.status };
      }
      return { status: 'error' };
    }
  }

  private async search(inn: string, signal?: AbortSignal): Promise<EgrulLookup> {
    const started = await this.request(
      {
        url: `${EGRUL_ORIGIN}/`,
        method: 'POST',
        // Поля - как у формы поиска сайта; капчу не заполняем и не обходим.
        form: {
          vyp3CaptchaToken: '',
          page: '',
          query: inn,
          region: '',
          PreventChromeAutocomplete: '',
        },
        accept: JSON_ACCEPT,
        signal,
      },
      searchSchema,
    );
    if (started.captchaRequired === true) throw new StepStop('blocked');
    if (started.t === undefined) throw new StepStop('error');
    const resultUrl = `${EGRUL_ORIGIN}/search-result/${encodeURIComponent(started.t)}`;
    for (let attempt = 0; ; attempt += 1) {
      const body = await this.request(
        { url: resultUrl, method: 'GET', accept: JSON_ACCEPT, signal },
        z.unknown(),
      );
      const waiting = resultSchema.safeParse(body).data?.status === 'wait';
      if (!waiting) return egrulDirectorOf(body, inn);
      if (attempt >= RESULT_WAIT_RETRIES) throw new StepStop('error');
    }
  }

  /** Один запрос: темп, предел, статус и JSON. */
  private async request<T>(
    request: Parameters<RegistryHttp>[0],
    schema: z.ZodType<T>,
  ): Promise<T> {
    if (this.options.budget !== undefined && !this.options.budget.take()) {
      throw new StepStop('budget');
    }
    const start = Math.max(this.now(), this.nextStart);
    this.nextStart = start + this.minIntervalMs;
    const wait = start - this.now();
    if (wait > 0) await this.sleep(wait);
    request.signal?.throwIfAborted();
    let response: Awaited<ReturnType<RegistryHttp>>;
    try {
      response = await this.http(request);
    } catch (error) {
      if (error instanceof RegistryHttpError && error.code === REGISTRY_HTTP_FAILURE.notAllowed) {
        throw new StepStop('error');
      }
      throw error;
    }
    if (BLOCK_STATUSES.has(response.status)) throw new StepStop('blocked');
    if (response.status !== HTTP_OK) throw new StepStop('error');
    let json: unknown;
    try {
      json = JSON.parse(response.body);
    } catch {
      // Вместо JSON пришла страница (проверка браузера и т.п.) - как отказ сайта.
      throw new StepStop('blocked');
    }
    const parsed = schema.safeParse(json);
    if (!parsed.success) throw new StepStop('error');
    return parsed.data;
  }
}
