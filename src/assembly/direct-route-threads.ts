import {
  emptyWebPiiCounts,
  sanitizeWebPageText,
  totalWebPiiCounts,
  WEB_PII_KINDS,
} from '@business-ai/core';
import type {
  ModelGateway,
  ModelMessage,
  ModelRequest,
  ModelResponse,
  ModelStreamEvent,
  ModelStreamOptions,
} from '@business-ai/core';
import { echoMatches } from '../agents/order-calc/price-relevance';
import type { PriceRelevancePiiStrip } from '../kit/adapters/litellm/price-relevance-model';
import { SHORTLIST_COMPARE_THREAD_ID } from '../kit/adapters/litellm/shortlist-model-comparer';
import {
  WEB_HIT_CLASSIFY_THREAD_ID,
  WEB_QUERY_PLAN_THREAD_ID,
} from '../kit/adapters/litellm/web-candidate-model';
import { ModelAnswerError, extractModelJson } from '../kit/domain/model-answer';

/**
 * Прямой маршрут тредов (patch-145, `MODEL_DIRECT_ROUTE_THREADS`). Псевдонимизатор основного
 * шлюза принимал товарные слова за ФИО и менял их на токены (синтетика 145: сравнение
 * шорт-листа - 110 из 137 полей, план запросов - 10 из 17), поэтому треды из списка идут
 * маршрутом страниц сайтов (`WEB_PAGE_MODEL_ROUTE`), как проверка строк прайсов (patch-144) и
 * подбор контрактных предложений (п.5). Вместо псевдонимизатора - локальная очистка от ПДн,
 * всегда `enforce` (как п.5, независимо от `WEB_PAGE_PII_STRIP`).
 *
 * Сделано обёрткой шлюза, как и сам псевдонимизатор платформы: адаптеры тредов и их промпты не
 * меняются, обёртка чистит строки данных в сообщении пользователя, а там, где ответ по ключам,
 * добавляет к правилам эхо и сверяет его кодом.
 */

/** Тред правки текстов сайта: у адаптера тред агента, на прямом маршруте - этот. */
export const SITE_TEXT_EDIT_THREAD_ID = 'site-text-edit';

/** Треды, которые можно перевести на прямой маршрут (решение владельца 09.12). */
export const DIRECT_ROUTE_THREADS = [
  SHORTLIST_COMPARE_THREAD_ID,
  WEB_QUERY_PLAN_THREAD_ID,
  WEB_HIT_CLASSIFY_THREAD_ID,
  SITE_TEXT_EDIT_THREAD_ID,
] as const;

/** Имя треда прямого маршрута. */
export type DirectRouteThread = (typeof DIRECT_ROUTE_THREADS)[number];

/** Температура тредов на прямом маршруте: один и тот же вход - один и тот же ответ. */
export const DIRECT_ROUTE_TEMPERATURE = 0;

/** Код отказа: строку данных не удалось очистить, запрос модели не уходит (fail closed). */
export const DIRECT_ROUTE_STRIP_FAILED = 'model_direct_route_strip_failed';
/** Код отказа: данные запроса не разобраны как JSON - очищать нечего надёжно, запрос не уходит. */
export const DIRECT_ROUTE_UNPARSED = 'model_direct_route_unparsed';
/** Код в `issue` отказа ответа: эхо не совпало и после переспроса. */
export const ECHO_MISMATCH_ISSUE = 'echo_mismatch';

/** Пометки очистки `sanitizeWebPageText`: на прямом маршруте их никто не восстанавливает. */
export const WEB_PII_MARKS: readonly string[] = ['[телефон]', '[почта]', '[ФИО]', '[адрес]'];

/** Входит ли имя в список допустимых тредов. */
export function isDirectRouteThread(name: string): name is DirectRouteThread {
  return (DIRECT_ROUTE_THREADS as readonly string[]).includes(name);
}

/**
 * Поля данных, которые не чистятся: коды и ключи, по которым код сверяет ответ, домены и
 * перечисления. Всё прочее строковое - текст (названия, требования, заголовки, фрагменты).
 */
const KEEP_KEYS: Readonly<Record<DirectRouteThread, ReadonlySet<string>>> = {
  [SHORTLIST_COMPARE_THREAD_ID]: new Set([
    'id',
    'position',
    'source',
    'priceTier',
    'currency',
    'grade',
    'site',
  ]),
  [WEB_QUERY_PLAN_THREAD_ID]: new Set(),
  [WEB_HIT_CLASSIFY_THREAD_ID]: new Set(['domain']),
  [SITE_TEXT_EDIT_THREAD_ID]: new Set(['id']),
};

/**
 * Эхо к правилам (только треды с ответом по ключам). Примеры вымышленные. План запросов и
 * правка текстов сайта отвечают свободным текстом - им эха нет.
 */
const ECHO_RULES: Readonly<Partial<Record<DirectRouteThread, string>>> = {
  [SHORTLIST_COMPARE_THREAD_ID]: [
    'Сверка кодов: сразу после id пиши s - сайт этого кандидата (поле site) копией из входа;',
    'у кандидата без site поле s не пиши. По s проверяется, что код относится к своему',
    'кандидату. Пример: {"id":"c3","s":"primer-podarki.ru","reason":"точный товар, цена ниже"}.',
  ].join('\n'),
  [WEB_HIT_CLASSIFY_THREAD_ID]: [
    'Сверка доменов: сразу после domain пиши n - первые три слова заголовка (title) этого',
    'домена копией из входа. По n проверяется, что ответ относится к своему домену. Пример:',
    '{"domain":"primer-posuda.ru","n":"Термокружки оптом от","relevant":true,"type":"оптовик",',
    '"company":"Пример Посуда"}.',
  ].join('\n'),
};

/** Журнал: событие и поля (только числа и коды). */
export type DirectRouteLog = (event: string, fields: Record<string, string | number>) => void;

/** Настройки обёртки треда. */
export interface DirectRouteOptions {
  thread: DirectRouteThread;
  /** Очистка строк данных; режим на прямом маршруте - `enforce` (сборка). */
  strip: PriceRelevancePiiStrip;
  log?: DirectRouteLog | undefined;
}

/** Данные сообщения пользователя: текст до JSON, сам JSON и текст после. */
interface Payload {
  head: string;
  data: unknown;
  tail: string;
}

/** Начало и конец данных в сообщении адаптера (`Кандидаты (JSON):\n<<<...>>>`). */
const PAYLOAD_OPEN = '<<<';
const PAYLOAD_CLOSE = '>>>';

/**
 * Разобрать данные сообщения: в `<<<...>>>` или всё сообщение - JSON (правка текстов сайта:
 * `<<<` может оказаться внутри самого текста); иначе `null`.
 */
export function splitPayload(content: string): Payload | null {
  const open = content.indexOf(PAYLOAD_OPEN);
  const close = content.lastIndexOf(PAYLOAD_CLOSE);
  if (open >= 0 && close > open) {
    const framed = parseJson(content.slice(open + PAYLOAD_OPEN.length, close));
    if (framed !== null) {
      const head = content.slice(0, open + PAYLOAD_OPEN.length);
      return { head, data: framed.value, tail: content.slice(close) };
    }
  }
  const whole = parseJson(content);
  return whole === null ? null : { head: '', data: whole.value, tail: '' };
}

/** JSON из текста или `null` (значение `null` в JSON - `{ value: null }`). */
function parseJson(text: string): { value: unknown } | null {
  try {
    return { value: JSON.parse(text) as unknown };
  } catch {
    return null;
  }
}

/** Собрать сообщение обратно из частей. */
function joinPayload(payload: Payload, data: unknown): string {
  return `${payload.head}${JSON.stringify(data)}${payload.tail}`;
}

/** Счётчики очистки одного запроса. */
interface StripTally {
  counts: ReturnType<typeof emptyWebPiiCounts>;
  failed: number;
}

/** Очистить строки данных (кроме ключей `keep`); ключи объектов не меняются. */
function stripLeaves(
  value: unknown,
  key: string | undefined,
  keep: ReadonlySet<string>,
  sanitize: (text: string) => string,
): unknown {
  if (typeof value === 'string') {
    return key !== undefined && keep.has(key) ? value : sanitize(value);
  }
  if (Array.isArray(value)) return value.map((item) => stripLeaves(item, key, keep, sanitize));
  if (typeof value === 'object' && value !== null) {
    return Object.fromEntries(
      Object.entries(value).map(([name, item]) => [name, stripLeaves(item, name, keep, sanitize)]),
    );
  }
  return value;
}

/** Объект ли (не массив). */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Сайт для сверки: без схемы, `www.`, косой черты в конце и регистра. */
function siteKey(site: string): string {
  return site
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/^www\./, '')
    .replace(/\/+$/, '');
}

/** Код кандидата для сверки: `c3`, `C3` и `3` - один код. */
function candidateCode(id: unknown): string | undefined {
  if (typeof id === 'number' && Number.isInteger(id)) return `c${id}`;
  if (typeof id !== 'string') return undefined;
  const code = id.trim().toLowerCase();
  return /^\d+$/.test(code) ? `c${code}` : code;
}

/** Подготовленный запрос: очищенный, с эхом в правилах, и его данные (что видит модель). */
interface Prepared {
  request: ModelRequest;
  payload: Payload;
  sent: unknown;
}

/**
 * Шлюз треда на прямом маршруте: очистка строк данных от ПДн (`enforce`), тред и эхо в правилах,
 * сверка эха (сравнение шорт-листа, классификация выдачи), запрет пометок очистки в тексте
 * сайта. Транспорт, потолок и температура - у внутреннего шлюза маршрута страниц.
 */
export class DirectRouteGateway implements ModelGateway {
  constructor(
    private readonly inner: ModelGateway,
    private readonly options: DirectRouteOptions,
  ) {}

  async complete(request: ModelRequest, options?: ModelStreamOptions): Promise<ModelResponse> {
    const prepared = this.prepare(request);
    const response = await this.inner.complete(prepared.request, options);
    const thread = this.options.thread;
    if (thread === SHORTLIST_COMPARE_THREAD_ID) {
      return this.checkCompareEcho(prepared, response, options);
    }
    if (thread === WEB_HIT_CLASSIFY_THREAD_ID) {
      return this.checkHitEcho(prepared, response, options);
    }
    if (thread === SITE_TEXT_EDIT_THREAD_ID) return this.guardSiteText(request, response);
    this.note({});
    return response;
  }

  async *stream(
    request: ModelRequest,
    options?: ModelStreamOptions,
  ): AsyncGenerator<ModelStreamEvent> {
    yield* this.inner.stream(this.prepare(request).request, options);
  }

  /**
   * Очистить данные (первое сообщение пользователя - JSON адаптера; остальные - подсказки
   * повтора слоя со схемой, текст кода) и добавить эхо к правилам. Сбой очистки или неразобранные
   * данные - исключение: запрос не уходит, адаптер идёт своим запасным путём.
   */
  private prepare(request: ModelRequest): Prepared {
    const { thread, strip } = this.options;
    const sanitize = strip.sanitize ?? sanitizeWebPageText;
    const tally: StripTally = { counts: emptyWebPiiCounts(), failed: 0 };
    const clean = (text: string): string => {
      try {
        const result = sanitize(text);
        for (const kind of WEB_PII_KINDS) tally.counts[kind] += result.counts[kind];
        return result.text;
      } catch {
        tally.failed += 1;
        return text;
      }
    };
    const echo = ECHO_RULES[thread];
    let found: { payload: Payload; sent: unknown } | undefined;
    const messages: ModelMessage[] = [];
    for (const message of request.messages) {
      if (message.role === 'system') {
        const content = echo === undefined ? message.content : `${message.content}\n${echo}`;
        messages.push({ ...message, content });
      } else if (message.role !== 'user') {
        messages.push(message);
      } else if (found !== undefined) {
        messages.push({ ...message, content: clean(message.content) });
      } else {
        const payload = splitPayload(message.content);
        if (payload === null) throw new Error(DIRECT_ROUTE_UNPARSED);
        const sent = stripLeaves(payload.data, undefined, KEEP_KEYS[thread], clean);
        found = { payload, sent };
        messages.push({ ...message, content: joinPayload(payload, sent) });
      }
    }
    this.report(tally);
    if (found === undefined) throw new Error(DIRECT_ROUTE_UNPARSED);
    return { request: { ...request, threadId: thread, messages }, ...found };
  }

  /** Отчёт об очистке (только числа); сбой очистки в `enforce` - отказ запроса. */
  private report(tally: StripTally): void {
    const dropped = tally.failed > 0 ? 1 : 0;
    if (totalWebPiiCounts(tally.counts) > 0 || tally.failed > 0) {
      try {
        this.options.strip.onReport?.({
          mode: 'enforce',
          counts: tally.counts,
          failed: tally.failed,
          dropped,
        });
      } catch {
        // Сбой журнала не должен влиять на вызов.
      }
    }
    if (dropped > 0) throw new Error(DIRECT_ROUTE_STRIP_FAILED);
  }

  /** Событие вызова: маршрут треда и числа сверки. */
  private note(fields: Record<string, number>): void {
    this.options.log?.('model_direct_route', {
      thread: this.options.thread,
      route: 'direct',
      ...fields,
    });
  }

  /** Тот же запрос плюс подсказка кода (без данных) - одним сообщением пользователя у шлюза. */
  private async reask(
    prepared: Prepared,
    hint: string,
    content: string | undefined,
    options: ModelStreamOptions | undefined,
  ): Promise<ModelResponse> {
    const messages = prepared.request.messages.map((message, index) =>
      content !== undefined && message.role === 'user' && index === firstUser(prepared)
        ? { ...message, content }
        : message,
    );
    return this.inner.complete(
      { ...prepared.request, messages: [...messages, { role: 'user', content: hint }] },
      options,
    );
  }

  /**
   * Сравнение шорт-листа: `s` у кода должен совпасть с сайтом этого кандидата. Несовпадение -
   * один переспрос всего сравнения; снова чужой сайт - негодный ответ (`ModelAnswerError`):
   * вызывающий код берёт порядок по правилу, как при любом негодном ответе.
   */
  private async checkCompareEcho(
    prepared: Prepared,
    response: ModelResponse,
    options: ModelStreamOptions | undefined,
  ): Promise<ModelResponse> {
    const sites = candidateSites(prepared.sent);
    const first = compareMismatches(response.content, sites);
    if (first.length === 0) {
      this.note({ echoMismatch: 0 });
      return response;
    }
    const hint =
      `Сверка: у кодов ${first.join(', ')} поле s не совпало с site этого кандидата во ` +
      'входе. Проверь, что каждый код относится к своему кандидату, и ответь заново целиком.';
    const again = await this.reask(prepared, hint, undefined, options);
    const left = compareMismatches(again.content, sites);
    this.mismatch(first.length, left.length);
    if (left.length === 0) return again;
    throw new ModelAnswerError([
      {
        code: 'schema',
        stopReason: again.stopReason ?? 'unknown',
        length: again.content.length,
        path: 'picks.s',
        issue: ECHO_MISMATCH_ISSUE,
      },
    ]);
  }

  /**
   * Классификация выдачи: `n` у домена - начало его заголовка. Чужие домены переспрашиваются
   * малым запросом (только эти домены); снова чужие или сбой переспроса - домены без вердикта
   * (вызывающий код оставляет их в выдаче, как пропущенные в ответе).
   */
  private async checkHitEcho(
    prepared: Prepared,
    response: ModelResponse,
    options: ModelStreamOptions | undefined,
  ): Promise<ModelResponse> {
    const titles = hitTitles(prepared.sent);
    const answer = extractModelJson(response.content);
    if (!isRecord(answer) || !Array.isArray(answer['results'])) {
      this.note({});
      return response;
    }
    const results: unknown[] = answer['results'];
    const wrong = new Set(hitMismatches(results, titles));
    if (wrong.size === 0) {
      this.note({ echoMismatch: 0 });
      return response;
    }
    const kept = results.filter((result) => !wrong.has(resultDomain(result) ?? ''));
    const accepted = await this.reaskHits(prepared, wrong, titles, options);
    this.mismatch(wrong.size, wrong.size - accepted.length);
    const merged = { ...answer, results: [...kept, ...accepted] };
    return { ...response, content: JSON.stringify(merged) };
  }

  /** Малый переспрос доменов с чужим эхом: принятые ответы с верным эхом. */
  private async reaskHits(
    prepared: Prepared,
    wrong: ReadonlySet<string>,
    titles: ReadonlyMap<string, string>,
    options: ModelStreamOptions | undefined,
  ): Promise<unknown[]> {
    if (!isRecord(prepared.sent) || !Array.isArray(prepared.sent['hits'])) return [];
    const hits = prepared.sent['hits'].filter(
      (hit) => isRecord(hit) && typeof hit['domain'] === 'string' && wrong.has(hit['domain']),
    );
    const content = joinPayload(prepared.payload, { ...prepared.sent, hits });
    const hint =
      'Сверка: проверь, что каждый ответ относится к своему домену, n - начало заголовка ' +
      'ЭТОГО домена.';
    let again: ModelResponse;
    try {
      again = await this.reask(prepared, hint, content, options);
    } catch (error) {
      if (options?.signal?.aborted === true) throw error;
      return [];
    }
    const answer = extractModelJson(again.content);
    if (!isRecord(answer) || !Array.isArray(answer['results'])) return [];
    const stillWrong = new Set(hitMismatches(answer['results'], titles));
    const seen = new Set<string>();
    return answer['results'].filter((result) => {
      const domain = resultDomain(result);
      if (domain === undefined || !wrong.has(domain) || stillWrong.has(domain)) return false;
      if (seen.has(domain)) return false;
      seen.add(domain);
      return true;
    });
  }

  /** Предупреждение о чужом эхе: сколько ключей и сколько осталось после переспроса. */
  private mismatch(mismatched: number, left: number): void {
    this.note({ echoMismatch: mismatched, echoRetryCalls: 1, echoMismatchLeft: left });
    this.options.log?.('model_direct_route_echo_mismatch', {
      thread: this.options.thread,
      mismatched,
      left,
    });
  }

  /**
   * Текст сайта: пометок очистки никто не восстановит, а ответ пишется на сайт. Текст с
   * пометкой, которой не было в исходном тексте, заменяется исходным: проверка вызывающего
   * кода решает по нему, как по любому ответу (без сжатия - прежний текст, со сжатием - отказ
   * и прежний путь повтора).
   */
  private guardSiteText(request: ModelRequest, response: ModelResponse): ModelResponse {
    const sources = siteTexts(request);
    const answer = extractModelJson(response.content);
    if (!isRecord(answer) || !Array.isArray(answer['items'])) {
      this.note({});
      return response;
    }
    let reverted = 0;
    const items = answer['items'].map((item) => {
      if (!isRecord(item) || typeof item['id'] !== 'string' || typeof item['text'] !== 'string') {
        return item;
      }
      const source = sources.get(item['id']);
      if (source === undefined || !hasNewMark(item['text'], source)) return item;
      reverted += 1;
      return { ...item, text: source };
    });
    this.note({ marksReverted: reverted });
    if (reverted === 0) return response;
    return { ...response, content: JSON.stringify({ ...answer, items }) };
  }
}

/** Номер первого сообщения пользователя (данные адаптера). */
function firstUser(prepared: Prepared): number {
  return prepared.request.messages.findIndex((message) => message.role === 'user');
}

/** Сайты кандидатов сравнения по коду (что видела модель). */
function candidateSites(sent: unknown): Map<string, string> {
  const sites = new Map<string, string>();
  if (!isRecord(sent) || !Array.isArray(sent['candidates'])) return sites;
  for (const candidate of sent['candidates']) {
    if (!isRecord(candidate) || typeof candidate['site'] !== 'string') continue;
    const code = candidateCode(candidate['id']);
    if (code !== undefined) sites.set(code, siteKey(candidate['site']));
  }
  return sites;
}

/** Коды, у которых `s` есть и не совпал с сайтом кандидата; неразобранный ответ - пусто. */
function compareMismatches(content: string, sites: ReadonlyMap<string, string>): string[] {
  const answer = extractModelJson(content);
  const picks = Array.isArray(answer)
    ? answer
    : isRecord(answer)
      ? (answer['picks'] ?? answer['order'])
      : undefined;
  if (!Array.isArray(picks)) return [];
  const wrong: string[] = [];
  for (const pick of picks) {
    if (!isRecord(pick) || typeof pick['s'] !== 'string') continue;
    const code = candidateCode(pick['id']);
    const site = code === undefined ? undefined : sites.get(code);
    if (code !== undefined && site !== undefined && siteKey(pick['s']) !== site) wrong.push(code);
  }
  return wrong;
}

/** Заголовки выдачи по домену (что видела модель). */
function hitTitles(sent: unknown): Map<string, string> {
  const titles = new Map<string, string>();
  if (!isRecord(sent) || !Array.isArray(sent['hits'])) return titles;
  for (const hit of sent['hits']) {
    if (!isRecord(hit) || typeof hit['domain'] !== 'string') continue;
    if (typeof hit['title'] === 'string') titles.set(hit['domain'], hit['title']);
  }
  return titles;
}

/** Домен ответа классификатора. */
function resultDomain(result: unknown): string | undefined {
  return isRecord(result) && typeof result['domain'] === 'string' ? result['domain'] : undefined;
}

/** Домены, у которых `n` есть и не совпал с началом заголовка (ответ без `n` принимается). */
function hitMismatches(results: readonly unknown[], titles: ReadonlyMap<string, string>): string[] {
  const wrong: string[] = [];
  for (const result of results) {
    const domain = resultDomain(result);
    if (domain === undefined || !isRecord(result) || typeof result['n'] !== 'string') continue;
    const title = titles.get(domain);
    if (title !== undefined && !echoMatches(result['n'], title)) wrong.push(domain);
  }
  return wrong;
}

/** Исходные тексты правки сайта по id (до очистки). */
function siteTexts(request: ModelRequest): Map<string, string> {
  const texts = new Map<string, string>();
  const user = request.messages.find((message) => message.role === 'user');
  const payload = user === undefined ? null : splitPayload(user.content);
  if (payload === null || !Array.isArray(payload.data)) return texts;
  for (const item of payload.data) {
    if (isRecord(item) && typeof item['id'] === 'string' && typeof item['text'] === 'string') {
      texts.set(item['id'], item['text']);
    }
  }
  return texts;
}

/** Есть ли в ответе пометка очистки, которой не было в исходном тексте. */
function hasNewMark(text: string, source: string): boolean {
  return WEB_PII_MARKS.some((mark) => text.includes(mark) && !source.includes(mark));
}
