import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { MemoryModelGateway, WEB_PAGE_ROUTE } from '@business-ai/adapters';
import type { OrderCalcDeps } from '../../src/agents/order-calc/deps';
import {
  PRICE_RECHECK_REASON,
  PRICE_RELEVANCE_MAX_NAMES,
  echoMatches,
  filterRelevantPrices,
  type GradedPriceRow,
  type PriceRowsOfItem,
} from '../../src/agents/order-calc/price-relevance';
import {
  installAnswerLimits,
  setThreadTemperature,
  withThreadTemperature,
} from '../../src/assembly/answer-limits';
import { attachModelAdapters, type ModelAdapterInput } from '../../src/assembly/model-adapters';
import { pragmatikaConfigSchema } from '../../src/config';
import {
  ModelPriceRelevanceChecker,
  PRICE_RELEVANCE_THREAD_ID,
  priceRecheckAnswerTokens,
  stripRelevanceInput,
  priceRelevanceAnswerTokens,
} from '../../src/kit/adapters/litellm/price-relevance-model';
import {
  SHORTLIST_COMPARE_THREAD_ID,
} from '../../src/kit/adapters/litellm/shortlist-model-comparer';
import type { PriceItem } from '../../src/kit/domain/models';
import type {
  PriceRelevanceChecker,
  PriceRelevanceInput,
} from '../../src/kit/ports/price-relevance';
import { PlatformModelGateway } from '../../src/model-clients';
import { CTX } from '../agents/support';
import { buildOrderDeps } from '../agents/order-support';
import { setIncomingReader } from '../../src/incoming-reading-model';
import { resetAssemblyGuards } from './guards-reset';

// Охраны сборки глобальны на весь процесс: после файла возвращаем исходное состояние.
afterAll(resetAssemblyGuards);

// Сборка адаптеров ставит читателя реплик на весь процесс: следующим файлам он не нужен.
afterAll(() => setIncomingReader(undefined));

/**
 * patch-144: проверка строк прайсов без ложных отсевов - правило «сомнение - оставить» в
 * промпте, температура только треда проверки, повтор по отсеянным строкам за переменной.
 * Названия вымышленные; модель и сеть - двойники.
 */

const REQUIRED_ENV = {
  PRICES_FILES_ROOT: '/files/prices',
  TEMPLATES_FILES_ROOT: '/files/templates',
  OWN_COMPANY_NAMES: 'Тестовая компания',
};
const signal = (): { signal: AbortSignal } => ({ signal: new AbortController().signal });
const INPUT: PriceRelevanceInput = {
  items: [
    {
      item: 0,
      position: 'Стаканы с логотипом',
      names: [
        { key: 'p1', name: 'Стакан стеклянный с крышкой' },
        { key: 'p2', name: 'Брелок «Стакан»' },
      ],
    },
  ],
};
const ANSWER = JSON.stringify({
  results: [{ item: 0, grades: [{ key: 'p1', grade: 'analog', reason: 'вариант' }] }],
});

describe('промпт проверки строк: сомнение - оставить (а)', () => {
  test('есть правила вариаций и явно другого товара, нет «между analog и wrong»', async () => {
    const models = new MemoryModelGateway(() => ANSWER);
    await new ModelPriceRelevanceChecker(models, 'alias').check(INPUT, signal());
    const prompt = String(models.requests[0]?.messages[0]?.content);
    expect(prompt).toContain('"wrong": другой вид товара, тот же вид другого назначения');
    expect(prompt).toContain('Вариация того же товара - НЕ "wrong"');
    expect(prompt).toContain('крышка, термо- или двойные стенки');
    expect(prompt).toContain('набор из нескольких штук того же');
    expect(prompt).toContain('Сомнение - оставить');
    expect(prompt).toContain('- "analog", а не "wrong"');
    // Количество в наборе - признак, только если названо в позиции; тираж заявки - нет.
    expect(prompt).toContain('только если оно названо в позиции');
    expect(prompt).toContain('«300 шт») - не признак товара');
    expect(prompt).not.toMatch(/между "analog" и\s+"wrong" - "wrong"/);
    expect(prompt).not.toContain('сувениры и аксессуары к товару - "wrong"');
    expect(prompt).not.toContain('материал, цвет, количество в наборе');
  });

  test('вид обязан совпасть, логотип не сближает, утварь и изображение - wrong', async () => {
    const models = new MemoryModelGateway(() => ANSWER);
    await new ModelPriceRelevanceChecker(models, 'alias').check(INPUT, signal());
    const prompt = String(models.requests[0]?.messages[0]?.content);
    expect(prompt).toContain('Вид строки ОБЯЗАН совпасть с видом позиции');
    expect(prompt).toContain('Другой вид - "wrong", даже если остальные слова');
    expect(prompt).toContain('совпадение с позицией строку НЕ');
    expect(prompt).toContain('«с логотипом», «под нанесение», «для нанесения», «сувенир»');
    expect(prompt).toContain('только изображение, форма или надпись');
    expect(prompt).toContain('другого назначения - "wrong": мерная, со сливным');
    expect(prompt).toContain('носиком, сито');
    // Сомнение - только внутри того же вида; вариации по-прежнему не отсеиваются.
    expect(prompt).toContain('Сомнение - оставить, но только внутри того же вида');
    expect(prompt).toContain('Вид другой - "wrong" без сомнений');
    expect(prompt).toContain('Вариация того же товара - НЕ "wrong"');
  });

  test('вид совпадает по смыслу: синоним, составное слово и подвид - тот же вид', async () => {
    const models = new MemoryModelGateway(() => ANSWER);
    await new ModelPriceRelevanceChecker(models, 'alias').check(INPUT, signal());
    const prompt = String(models.requests[0]?.messages[0]?.content);
    expect(prompt).toContain('Вид совпадает по смыслу, а не по слову');
    expect(prompt).toContain('синоним, составное слово или подвид того же товара');
    expect(prompt).toContain('пауэрбанк = внешний аккумулятор');
    expect(prompt).toContain('Другой вид - это другое изделие, а не другое слово');
    // kind строки пишется словом вида позиции: сравнение одним словом.
    expect(prompt).toMatch(/Если товар строки тот же, пиши её kind\s+словом вида позиции/);
    expect(prompt).toContain('«Сумка-шоппер» - "exact" (kind «шопер»)');
  });

  test('вид товара называется до оценки: в образце ответа kind стоит перед grade', async () => {
    const models = new MemoryModelGateway(() => ANSWER);
    await new ModelPriceRelevanceChecker(models, 'alias').check(INPUT, signal());
    const prompt = String(models.requests[0]?.messages[0]?.content);
    expect(prompt).toContain('Порядок полей: key, n, kind, grade, reason');
    expect(prompt).toContain('{"results":[{"item":0,"kind":"бутылка","grades":[');
    const first = '{"key":"p1","n":"Бутылка стеклянная с","kind":"бутылка","grade":"exact",';
    expect(prompt).toContain(`${first}"reason":"с крышкой"}`);
    expect(prompt).toContain('{"key":"p2","n":"Ручка шариковая с","kind":"ручка","grade":"wrong"}');
    expect(prompt).not.toMatch(/"grade":"[a-z]+","kind"/);
    // Повтор начала названия - сразу после ключа: оценка привязывается к своему названию.
    expect(prompt).toContain('Сразу после key пиши n - первые три');
    expect(prompt).toContain('слова названия ЭТОГО ключа как есть');
  });

  test('ответ с видом товара читается: kind не мешает оценке', async () => {
    const withKind = (input: PriceRelevanceInput): unknown => ({
      results: input.items.map((item) => ({
        item: item.item,
        kind: 'стакан',
        grades: item.names.map(({ key, name }) => ({
          key,
          kind: name === KEYRING ? 'брелок' : 'стакан',
          grade: name === KEYRING ? 'wrong' : 'exact',
          ...(name === KEYRING ? {} : { reason: 'стакан: вариант' }),
        })),
      })),
    });
    const { graded } = await run({ check: async (input) => withKind(input) }, undefined);
    expect(namesOf(graded)).toEqual([PLAIN, GLASS_LID, GLASS_THERMO]);
    expect(graded.every((row) => row.checked === true && row.grade === 'exact')).toBe(true);
  });

  test('потолок вывода учитывает вид товара у позиции и названий', () => {
    const names = (count: number): PriceRelevanceInput => ({
      items: [
        {
          item: 0,
          position: 'Стаканы',
          names: Array.from({ length: count }, (_, i) => ({ key: `p${i + 1}`, name: 'Стакан' })),
        },
      ],
    });
    const [one, two] = [names(1), names(2)];
    // На название: оценка с причиной, вид товара и повтор названия (48 токенов) с запасом x2.
    expect(priceRelevanceAnswerTokens(two) - priceRelevanceAnswerTokens(one)).toBe(96);
  });

  test('правило числовых признаков patch-142: другое значение - wrong, нет - analog', async () => {
    const models = new MemoryModelGateway(() => ANSWER);
    await new ModelPriceRelevanceChecker(models, 'alias').check(INPUT, signal());
    const prompt = String(models.requests[0]?.messages[0]?.content);
    expect(prompt).toContain('год («2027»), объём или ёмкость');
    expect(prompt).toContain('ДРУГОЕ значение - "wrong"');
    expect(prompt).toContain('значения нет вовсе - "analog"');
    expect(prompt).toContain('причину НЕ пиши');
  });

  test('повтор: свой короткий вопрос, тот же тред, потолок меньше первой проверки', async () => {
    const models = new MemoryModelGateway(
      () => '{"results":[{"item":0,"grades":[{"key":"p1","grade":"same"}]}]}',
    );
    const checker = new ModelPriceRelevanceChecker(models, 'alias');
    const raw = await checker.recheck(INPUT, signal());
    expect(raw).toEqual({ results: [{ item: 0, grades: [{ key: 'p1', grade: 'same' }] }] });
    const request = models.requests[0];
    expect(request?.threadId).toBe(PRICE_RELEVANCE_THREAD_ID);
    expect(request?.maxTokens).toBe(priceRecheckAnswerTokens(INPUT));
    expect(priceRecheckAnswerTokens(INPUT)).toBeLessThan(priceRelevanceAnswerTokens(INPUT));
    const prompt = String(request?.messages[0]?.content);
    expect(prompt).toContain('"same": тот же товар или его вариация');
    expect(prompt).toContain('"other": ЯВНО другой товар');
    expect(prompt).toContain('Сомневаешься - "same"');
    expect(request?.messages[1]?.content).toContain(JSON.stringify(INPUT));
  });
});

/** Подменённая сеть: тела запросов строкой, ответ модели. */
function recordingFetch(bodies: string[]): typeof fetch {
  return (async (_url: unknown, init?: RequestInit) => {
    bodies.push(String(init?.body));
    return Response.json({
      model: 'm',
      content: [{ type: 'text', text: ANSWER }],
      stop_reason: 'end_turn',
      usage: { input_tokens: 1, output_tokens: 1 },
    });
  }) as unknown as typeof fetch;
}

/** Запрос шлюзу платформы в тред с потолком (как у вызовов со схемой). */
async function bodyOf(threadId: string): Promise<string> {
  const bodies: string[] = [];
  const gateway = new PlatformModelGateway({
    baseUrl: 'http://gateway.test',
    apiKey: 'test-key',
    fetchFn: recordingFetch(bodies),
  });
  await gateway.complete({
    model: 'alias',
    threadId,
    maxTokens: 500,
    messages: [{ role: 'user', content: 'q' }],
  });
  return bodies[0] ?? '';
}

describe('температура только проверки строк (б)', () => {
  afterEach(() => setThreadTemperature(PRICE_RELEVANCE_THREAD_ID, undefined));

  test('не задана - тело запроса прежнее байт в байт, поля нет', async () => {
    installAnswerLimits();
    const before = await bodyOf(PRICE_RELEVANCE_THREAD_ID);
    expect(before).not.toContain('temperature');
    setThreadTemperature(PRICE_RELEVANCE_THREAD_ID, 0);
    setThreadTemperature(PRICE_RELEVANCE_THREAD_ID, undefined);
    expect(await bodyOf(PRICE_RELEVANCE_THREAD_ID)).toBe(before);
  });

  test('задана - в теле проверки строк, у других вызовов со схемой её нет', async () => {
    installAnswerLimits();
    setThreadTemperature(PRICE_RELEVANCE_THREAD_ID, 0);
    const body = JSON.parse(await bodyOf(PRICE_RELEVANCE_THREAD_ID)) as Record<string, unknown>;
    expect(body['temperature']).toBe(0);
    expect(body['max_tokens']).toBe(500);
    expect(await bodyOf(SHORTLIST_COMPARE_THREAD_ID)).not.toContain('temperature');
  });

  test('переменная окружения: 0..1, пусто - не задана; сборка ставит её только треду', () => {
    const parse = (value: string): unknown =>
      pragmatikaConfigSchema.parse({ ...REQUIRED_ENV, PRICE_RELEVANCE_TEMPERATURE: value })
        .PRICE_RELEVANCE_TEMPERATURE;
    expect(parse('')).toBeUndefined();
    expect(parse('0')).toBe(0);
    const bad = { ...REQUIRED_ENV, PRICE_RELEVANCE_TEMPERATURE: '1.5' };
    expect(pragmatikaConfigSchema.safeParse(bad).success).toBe(false);
    const thread = { threadId: PRICE_RELEVANCE_THREAD_ID };
    attach({ PRICE_RELEVANCE_TEMPERATURE: '0' });
    expect(withThreadTemperature({}, thread)).toEqual({ temperature: 0 });
    attach({ PRICE_RELEVANCE_TEMPERATURE: '' });
    expect(withThreadTemperature({}, thread)).toEqual({});
    attach({ PRICE_RELEVANCE_TEMPERATURE: '0', PRICE_RELEVANCE_ENABLED: 'false' });
    expect(withThreadTemperature({}, thread)).toEqual({});
  });
});

/** Подключить адаптеры на модели по окружению (как сборка). */
function attach(env: Record<string, string>): Partial<OrderCalcDeps> {
  const orderCalc: Partial<OrderCalcDeps> = {};
  const input = {
    models: {},
    config: {
      project: pragmatikaConfigSchema.parse({ ...REQUIRED_ENV, ...env }),
      agents: { webPageModelRoute: false },
    },
    services: { log: () => undefined, webPagePiiStrip: {} },
    ports: {},
    modelOf: (agentId: string) => `alias-${agentId}`,
    mailConnected: false,
    yandexReady: false,
    prices: {},
    orderCalc,
    siteExport: {},
  };
  attachModelAdapters(input as unknown as ModelAdapterInput);
  return orderCalc;
}

/** Вымышленные строки: вариации стаканов и явно другой товар. */
const GLASS_LID = 'Стакан стеклянный с крышкой';
const GLASS_THERMO = 'Термостакан двойные стенки';
const PLAIN = 'Стакан керамический';
const KEYRING = 'Брелок «Стакан»';
const NAMES = [PLAIN, GLASS_LID, GLASS_THERMO, KEYRING];

function rowOf(index: number, productName: string): PriceItem {
  return { supplierId: `s${index}`, productName, price: 100, currency: 'RUB', date: '2026-01-01' };
}

function group(names: readonly string[] = NAMES): PriceRowsOfItem {
  return { position: 'Стаканы с логотипом', rows: names.map((name, index) => rowOf(index, name)) };
}

/** Оценка по названию; `undefined` - ключ пропущен. */
type GradeOf = (name: string) => string | undefined;

/** Ответ по названию для каждого ключа входа. */
function answerBy(gradeOf: GradeOf): (input: PriceRelevanceInput) => unknown {
  return (input) => ({
    results: input.items.map((item) => ({
      item: item.item,
      grades: item.names.flatMap(({ key, name }) => {
        const grade = gradeOf(name);
        return grade === undefined ? [] : [{ key, grade, reason: 'причина' }];
      }),
    })),
  });
}

/** Первая проверка отсеивает вариации (ложный отсев) и брелок. */
const FIRST = answerBy((name) => (name === PLAIN ? 'exact' : 'wrong'));
/** Повтор: вариации - тот же товар, брелок - другой. */
const RECHECK = answerBy((name) => (name === KEYRING ? 'other' : 'same'));

/** Проверяющий-двойник с повтором; входы обоих вызовов запоминаются. */
class FakeChecker implements PriceRelevanceChecker {
  readonly checks: PriceRelevanceInput[] = [];
  readonly rechecks: PriceRelevanceInput[] = [];

  constructor(
    private readonly first: (input: PriceRelevanceInput) => unknown,
    private readonly again: (input: PriceRelevanceInput) => unknown,
  ) {}

  async check(input: PriceRelevanceInput): Promise<unknown> {
    this.checks.push(input);
    return this.first(input);
  }

  async recheck(input: PriceRelevanceInput): Promise<unknown> {
    this.rechecks.push(input);
    return this.again(input);
  }
}

interface Outcome {
  graded: GradedPriceRow[];
  events: Array<[string, Record<string, unknown>]>;
}

async function run(
  checker: PriceRelevanceChecker,
  recheckOn: boolean | undefined,
  rows: PriceRowsOfItem = group(),
): Promise<Outcome> {
  const deps = await buildOrderDeps({ request: null });
  const events: Outcome['events'] = [];
  deps.log = (event, fields) => void events.push([event, fields ?? {}]);
  deps.priceRelevance = checker;
  if (recheckOn !== undefined) deps.priceRelevanceRecheckDropped = recheckOn;
  const [graded = []] = await filterRelevantPrices(deps, CTX, [rows]);
  return { graded, events };
}

const namesOf = (graded: readonly GradedPriceRow[]): string[] =>
  graded.map((row) => row.row.productName);
const batchesOf = (events: Outcome['events']): Record<string, unknown> =>
  events.find(([event]) => event === 'price_relevance_batches')?.[1] ?? {};

describe('повтор по отсеянным строкам (в)', () => {
  test('вариации возвращаются как analog, брелок отсеян; повтор - только по wrong', async () => {
    const checker = new FakeChecker(FIRST, RECHECK);
    const { graded, events } = await run(checker, true);
    expect(namesOf(graded)).toEqual([PLAIN, GLASS_LID, GLASS_THERMO]);
    const restored = graded.filter((row) => row.row.productName !== PLAIN);
    for (const row of restored) {
      expect(row).toMatchObject({ grade: 'analog', reason: PRICE_RECHECK_REASON, checked: true });
    }
    expect(checker.rechecks).toHaveLength(1);
    const sent = checker.rechecks[0]?.items[0]?.names ?? [];
    expect(sent.map(({ name }) => name)).toEqual([GLASS_LID, GLASS_THERMO, KEYRING]);
    // Ключи прежние: ответ повтора сопоставляется с той же строкой.
    expect(sent.map(({ key }) => key)).toEqual(['p2', 'p3', 'p4']);
    expect(batchesOf(events)).toMatchObject({
      recheckSent: 3,
      recheckCalls: 1,
      recheckRestored: 2,
      recheckConfirmed: 1,
      recheckFailed: 0,
    });
  });

  test('переменная выключена - повтора нет, итог и журнал прежние байт в байт', async () => {
    const off = new FakeChecker(FIRST, RECHECK);
    const plain: PriceRelevanceChecker = { check: async (input) => FIRST(input) };
    const [withOff, unset, without] = await Promise.all([
      run(off, false),
      run(new FakeChecker(FIRST, RECHECK), undefined),
      run(plain, true),
    ]);
    expect(off.rechecks).toHaveLength(0);
    expect(namesOf(withOff.graded)).toEqual([PLAIN]);
    expect(JSON.stringify(withOff)).toBe(JSON.stringify(without));
    expect(JSON.stringify(unset)).toBe(JSON.stringify(without));
    expect(Object.keys(batchesOf(withOff.events)).some((key) => key.startsWith('recheck'))).toBe(
      false,
    );
  });

  test('сбой повтора - остаётся первая оценка (отсев) и событие в журнал', async () => {
    const checker = new FakeChecker(FIRST, () => {
      throw new Error('timeout');
    });
    const { graded, events } = await run(checker, true);
    expect(namesOf(graded)).toEqual([PLAIN]);
    const failed = events.find(([event]) => event === 'price_relevance_recheck_failed');
    expect(failed?.[1]).toMatchObject({ sent: 3 });
    expect(batchesOf(events)).toMatchObject({ recheckCalls: 1, recheckFailed: 1 });
  });

  test('негодный ответ повтора и пропущенный ключ - отсев не отменяется', async () => {
    const bad = await run(new FakeChecker(FIRST, () => ({ verdicts: [] })), true);
    expect(namesOf(bad.graded)).toEqual([PLAIN]);
    const code = bad.events.find(([event]) => event === 'price_relevance_recheck_failed');
    expect(code?.[1]).toMatchObject({ code: 'bad_answer' });
    const onlyLid = answerBy((name) => (name === GLASS_LID ? 'same' : undefined));
    const partial = await run(new FakeChecker(FIRST, onlyLid), true);
    expect(namesOf(partial.graded)).toEqual([PLAIN, GLASS_LID]);
    expect(batchesOf(partial.events)).toMatchObject({ recheckRestored: 1, recheckConfirmed: 2 });
  });

  test('нечего повторять - вызова нет; много отсеянных - пачки не больше предела', async () => {
    const allExact = new FakeChecker(answerBy(() => 'exact'), RECHECK);
    const quiet = await run(allExact, true);
    expect(allExact.rechecks).toHaveLength(0);
    expect(batchesOf(quiet.events)).toMatchObject({ recheckCalls: 0, recheckSent: 0 });
    const many = Array.from({ length: PRICE_RELEVANCE_MAX_NAMES + 10 }, (_, i) => `Стакан ${i}`);
    const checker = new FakeChecker(answerBy(() => 'wrong'), answerBy(() => 'same'));
    const { graded } = await run(checker, true, group(many));
    expect(graded).toHaveLength(many.length);
    expect(checker.rechecks).toHaveLength(2);
    for (const input of checker.rechecks) {
      const names = input.items.reduce((sum, item) => sum + item.names.length, 0);
      expect(names).toBeLessThanOrEqual(PRICE_RELEVANCE_MAX_NAMES);
    }
  });

  test('переменная окружения повтора: пусто - false, только true|false', () => {
    const parse = (value: string): unknown =>
      pragmatikaConfigSchema.parse({ ...REQUIRED_ENV, PRICE_RELEVANCE_RECHECK_DROPPED: value })
        .PRICE_RELEVANCE_RECHECK_DROPPED;
    // Пустое значение (переменная в .env не задана) - выключено.
    expect(parse('')).toBe('false');
    expect(parse('true')).toBe('true');
    const parsed = pragmatikaConfigSchema.parse(REQUIRED_ENV);
    expect(parsed.PRICE_RELEVANCE_RECHECK_DROPPED).toBe('false');
    const bad = { ...REQUIRED_ENV, PRICE_RELEVANCE_RECHECK_DROPPED: 'yes' };
    expect(pragmatikaConfigSchema.safeParse(bad).success).toBe(false);
  });

  test('сборка: повтор включается только переменной', () => {
    expect(attach({}).priceRelevanceRecheckDropped).toBeUndefined();
    expect(attach({ PRICE_RELEVANCE_RECHECK_DROPPED: 'false' }).priceRelevanceRecheckDropped)
      .toBeUndefined();
    expect(attach({ PRICE_RELEVANCE_RECHECK_DROPPED: 'true' }).priceRelevanceRecheckDropped).toBe(
      true,
    );
    expect(
      attach({ PRICE_RELEVANCE_RECHECK_DROPPED: 'true', PRICE_RELEVANCE_ENABLED: 'false' })
        .priceRelevanceRecheckDropped,
    ).toBeUndefined();
  });
});

/** Первые три слова названия - как их повторяет модель. */
const echoOf = (name: string): string => name.split(' ').slice(0, 3).join(' ');
/** Оценка вымышленного названия: брелок - другой вид, остальное - стаканы. */
const gradeOfName = (name: string): string => (name === KEYRING ? 'wrong' : 'exact');

/**
 * Ответ с повтором названия; `shift` - модель ставит каждому ключу название и оценку соседнего
 * (по кругу), как в сырых ответах боя 09.12.
 */
function echoAnswer(shift: number): (input: PriceRelevanceInput) => unknown {
  return (input) => ({
    results: input.items.map((item) => ({
      item: item.item,
      grades: item.names.map(({ key }, index) => {
        const other = item.names[(index + shift) % item.names.length]?.name ?? '';
        return { key, n: echoOf(other), kind: 'стакан', grade: gradeOfName(other) };
      }),
    })),
  });
}

/** Проверяющий: ответы по очереди вызовов, последний повторяется. */
function scripted(answers: Array<(input: PriceRelevanceInput) => unknown>): {
  checker: PriceRelevanceChecker;
  inputs: PriceRelevanceInput[];
} {
  const inputs: PriceRelevanceInput[] = [];
  const checker: PriceRelevanceChecker = {
    check: async (input) => {
      inputs.push(input);
      const answer = answers[Math.min(inputs.length, answers.length) - 1];
      return answer === undefined ? {} : answer(input);
    },
  };
  return { checker, inputs };
}

describe('сверка ключа с названием (patch-144, третий круг)', () => {
  test('повтор сверяется без регистра, «ё», кавычек и знаков; чужое и короткое - нет', () => {
    expect(echoMatches('Стакан стеклянный с', 'Стакан стеклянный с крышкой')).toBe(true);
    expect(echoMatches('ЁЛКА «Зимняя» 0.6', 'Елка "зимняя" 0,6 л')).toBe(true);
    expect(echoMatches('Брелок «Стакан»', KEYRING)).toBe(true);
    expect(echoMatches('Термостакан двойные стенки', GLASS_LID)).toBe(false);
    expect(echoMatches('Стакан', 'Стакан стеклянный с крышкой')).toBe(false);
    expect(echoMatches('', PLAIN)).toBe(false);
    expect(echoMatches('Стакан керамический белый', PLAIN)).toBe(false);
  });

  test('оценки сдвинуты на ключ - строки переспрошены и не остаются с чужой оценкой', async () => {
    const { checker, inputs } = scripted([echoAnswer(1), echoAnswer(0)]);
    const { graded, events } = await run(checker, undefined);
    // Без сверки брелок получил бы «exact» соседа, а термостакан - «wrong» брелока.
    expect(namesOf(graded)).toEqual([PLAIN, GLASS_LID, GLASS_THERMO]);
    expect(graded.every((row) => row.checked === true && row.grade === 'exact')).toBe(true);
    expect(inputs).toHaveLength(2);
    const again = inputs[1]?.items[0]?.names ?? [];
    expect(again.map(({ key }) => key)).toEqual(['p1', 'p2', 'p3', 'p4']);
    expect(batchesOf(events)).toMatchObject({
      echoMismatch: 4,
      echoRetryCalls: 1,
      echoMismatchLeft: 0,
    });
    const warned = events.find(([event]) => event === 'price_relevance_echo_mismatch');
    expect(warned?.[1]).toMatchObject({ mismatched: 4 });
  });

  test('верное эхо - поведение прежнее: итог как без повтора, переспросов нет', async () => {
    const withEcho = scripted([echoAnswer(0)]);
    const plainAnswer = answerBy(gradeOfName);
    const without = scripted([plainAnswer]);
    const [echoed, plain] = await Promise.all([
      run(withEcho.checker, undefined),
      run(without.checker, undefined),
    ]);
    expect(withEcho.inputs).toHaveLength(1);
    expect(namesOf(echoed.graded)).toEqual(namesOf(plain.graded));
    expect(echoed.graded.map((row) => row.grade)).toEqual(plain.graded.map((row) => row.grade));
    expect(batchesOf(echoed.events)).toMatchObject({ echoMismatch: 0, echoRetryCalls: 0 });
    expect(echoed.events.some(([event]) => event === 'price_relevance_echo_mismatch')).toBe(false);
  });

  test('расхождение и после переспроса - ключ пропущен: непроверенный analog', async () => {
    const { checker, inputs } = scripted([echoAnswer(1), echoAnswer(1)]);
    const { graded, events } = await run(checker, undefined);
    expect(inputs).toHaveLength(2);
    expect(namesOf(graded)).toEqual(NAMES);
    for (const row of graded) {
      expect(row.grade).toBe('analog');
      expect(row.checked).toBeUndefined();
      expect(row.unverified).toBeUndefined();
    }
    expect(batchesOf(events)).toMatchObject({ echoMismatch: 4, echoMismatchLeft: 4 });
  });

  test('сбой переспроса - ключи пропущены, остальные оценки целы', async () => {
    const half = (input: PriceRelevanceInput): unknown => ({
      results: input.items.map((item) => ({
        item: item.item,
        grades: item.names.map(({ key, name }) => ({
          key,
          n: name === KEYRING ? echoOf(PLAIN) : echoOf(name),
          grade: name === KEYRING ? 'exact' : gradeOfName(name),
        })),
      })),
    });
    const { checker } = scripted([half, () => ({ broken: true })]);
    const { graded } = await run(checker, undefined);
    expect(namesOf(graded)).toEqual(NAMES);
    const keyring = graded.find((row) => row.row.productName === KEYRING);
    expect(keyring).toMatchObject({ grade: 'analog' });
    expect(keyring?.checked).toBeUndefined();
    expect(graded.filter((row) => row.checked === true)).toHaveLength(3);
  });
});

/** Сборка с двойниками основного шлюза и шлюза страниц сайтов. */
function attachRoutes(env: Record<string, string>, pageRoute: boolean): {
  orderCalc: Partial<OrderCalcDeps>;
  main: MemoryModelGateway;
  page: MemoryModelGateway;
  logged: string[];
} {
  const main = new MemoryModelGateway(() => ANSWER);
  const page = new MemoryModelGateway(() => ANSWER);
  const logged: string[] = [];
  const orderCalc: Partial<OrderCalcDeps> = {};
  const input = {
    models: main,
    config: {
      project: pragmatikaConfigSchema.parse({ ...REQUIRED_ENV, ...env }),
      agents: { webPageModelRoute: pageRoute },
    },
    services: {
      log: (event: string) => logged.push(event),
      webPagePiiStrip: { mode: 'enforce', onReport: () => undefined },
      webPageModels: page,
    },
    ports: {},
    modelOf: (agentId: string) => `alias-${agentId}`,
    mailConnected: false,
    yandexReady: false,
    prices: {},
    orderCalc,
    siteExport: {},
  };
  attachModelAdapters(input as unknown as ModelAdapterInput);
  return { orderCalc, main, page, logged };
}

const DIRECT = { PRICE_RELEVANCE_DIRECT_ROUTE: 'true' };
/** Название с телефоном и почтой (вымышленные). */
const WITH_CONTACTS = 'Стакан, тел. +7 912 345-67-89, zakaz@example.test';

describe('прямой маршрут проверки строк (patch-144, четвёртый круг)', () => {
  afterEach(() => setThreadTemperature(PRICE_RELEVANCE_THREAD_ID, undefined));

  test('флаг выключен - основной шлюз с псевдонимизатором, вход как есть', async () => {
    const { orderCalc, main, page } = attachRoutes({}, true);
    await orderCalc.priceRelevance?.check(INPUT, signal());
    expect(main.requests).toHaveLength(1);
    expect(page.requests).toHaveLength(0);
    expect(orderCalc.priceRelevanceRoute).toBe('main');
    expect(main.requests[0]?.messages[1]?.content).toContain(JSON.stringify(INPUT));
  });

  test('флаг включён - маршрут страниц, без основного шлюза', async () => {
    const { orderCalc, main, page, logged } = attachRoutes(DIRECT, true);
    await orderCalc.priceRelevance?.check(INPUT, signal());
    expect(page.requests).toHaveLength(1);
    expect(main.requests).toHaveLength(0);
    expect(page.requests[0]?.threadId).toBe(PRICE_RELEVANCE_THREAD_ID);
    expect(orderCalc.priceRelevanceRoute).toBe('direct');
    expect(logged).not.toContain('price_relevance_direct_route_unavailable');
  });

  test('флаг включён, маршрута страниц нет - основной шлюз и предупреждение', async () => {
    const { orderCalc, main, page, logged } = attachRoutes(DIRECT, false);
    await orderCalc.priceRelevance?.check(INPUT, signal());
    expect(main.requests).toHaveLength(1);
    expect(page.requests).toHaveLength(0);
    expect(orderCalc.priceRelevanceRoute).toBe('main');
    expect(logged).toContain('price_relevance_direct_route_unavailable');
  });

  test('маскировка на прямом маршруте: телефон и почта не уходят в модель', async () => {
    const { orderCalc, page } = attachRoutes(DIRECT, true);
    const input: PriceRelevanceInput = {
      items: [{ item: 0, position: 'Стаканы', names: [{ key: 'p1', name: WITH_CONTACTS }] }],
    };
    await orderCalc.priceRelevance?.check(input, signal());
    const sent = String(page.requests[0]?.messages[1]?.content);
    expect(sent).not.toContain('345-67-89');
    expect(sent).not.toContain('zakaz@example.test');
    expect(sent).toContain('"key":"p1"');
  });

  test('очистка: off - как есть, log_only - отчёт без замены, сбой enforce - отказ', () => {
    const input: PriceRelevanceInput = {
      items: [{ item: 0, position: 'Стаканы', names: [{ key: 'p1', name: WITH_CONTACTS }] }],
    };
    expect(stripRelevanceInput(input, { mode: 'off' })).toBe(input);
    expect(stripRelevanceInput(input, undefined)).toBe(input);
    const reports: unknown[] = [];
    const logged = stripRelevanceInput(input, {
      mode: 'log_only',
      onReport: (report) => reports.push(report),
    });
    expect(logged.items[0]?.names[0]?.name).toBe(WITH_CONTACTS);
    expect(reports).toHaveLength(1);
    const broken = (): never => {
      throw new Error('detector');
    };
    expect(() => stripRelevanceInput(input, { mode: 'enforce', sanitize: broken })).toThrow(
      'price_relevance_pii_strip_failed',
    );
  });

  test('температура и свой потолок работают и на маршруте страниц', async () => {
    installAnswerLimits();
    setThreadTemperature(PRICE_RELEVANCE_THREAD_ID, 0);
    const bodies: string[] = [];
    const urls: string[] = [];
    const fetchFn = (async (url: unknown, init?: RequestInit) => {
      urls.push(String(url));
      return recordingFetch(bodies)(String(url), init);
    }) as unknown as typeof fetch;
    const gateway = new PlatformModelGateway({
      baseUrl: 'http://gateway.test',
      apiKey: 'test-key',
      messagesPath: WEB_PAGE_ROUTE,
      fetchFn,
    });
    const ask = (maxTokens: number): Promise<unknown> =>
      gateway.complete({
        model: 'alias',
        threadId: PRICE_RELEVANCE_THREAD_ID,
        maxTokens,
        messages: [{ role: 'user', content: 'q' }],
      });
    await ask(500);
    await ask(9000);
    const [small, large] = bodies.map((body) => JSON.parse(body) as Record<string, unknown>);
    expect(urls[0]).toEndWith(WEB_PAGE_ROUTE);
    expect(small).toMatchObject({ max_tokens: 500, temperature: 0 });
    // Маршрут страниц с проверкой формы: потолок не выше его предела.
    expect(large).toMatchObject({ max_tokens: 8192, temperature: 0 });
  });

  test('журнал пачек: маршрут проверки', async () => {
    const deps = await buildOrderDeps({ request: null });
    const events: Array<[string, Record<string, unknown>]> = [];
    deps.log = (event, fields) => void events.push([event, fields ?? {}]);
    deps.priceRelevance = { check: async (input) => FIRST(input) };
    deps.priceRelevanceRoute = 'direct';
    await filterRelevantPrices(deps, CTX, [group()]);
    expect(batchesOf(events)).toMatchObject({ route: 'direct' });
  });

  test('переменная окружения прямого маршрута: пусто - false, только true|false', () => {
    const parse = (value: string): unknown =>
      pragmatikaConfigSchema.parse({ ...REQUIRED_ENV, PRICE_RELEVANCE_DIRECT_ROUTE: value })
        .PRICE_RELEVANCE_DIRECT_ROUTE;
    expect(parse('')).toBe('false');
    expect(parse('true')).toBe('true');
    const bad = { ...REQUIRED_ENV, PRICE_RELEVANCE_DIRECT_ROUTE: 'yes' };
    expect(pragmatikaConfigSchema.safeParse(bad).success).toBe(false);
  });
});
