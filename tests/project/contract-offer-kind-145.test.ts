import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { MemoryModelGateway, WEB_PAGE_ROUTE } from '@business-ai/adapters';

import {
  CONTRACT_OFFER_KIND_EVENT,
  CONTRACT_OFFER_KIND_MAX_CANDIDATES,
  decideOfferKinds,
  offerKindFit,
  type OfferKindPair,
} from '../../src/agents/order-calc/contract-offer-kind';
import type { OrderCalcDeps } from '../../src/agents/order-calc/deps';
import { withSupplierProfiles } from '../../src/agents/order-calc/shortlist-profiles';
import {
  CEILED_THREAD_IDS,
  installAnswerLimits,
  setThreadTemperature,
  withThreadTemperature,
} from '../../src/assembly/answer-limits';
import { attachModelAdapters, type ModelAdapterInput } from '../../src/assembly/model-adapters';
import { pragmatikaConfigSchema } from '../../src/config';
import { PROJECT_EVENT_SEVERITY } from '../../src/event-severity';
import {
  CONTRACT_OFFER_KIND_THREAD_ID,
  ModelContractOfferKindChecker,
  contractOfferKindAnswerTokens,
} from '../../src/kit/adapters/litellm/contract-offer-kind-model';
import type { ShortlistEntry } from '../../src/kit/domain/shortlist';
import {
  matchOfferings,
  matchesProductWords,
  type OfferingRequest,
} from '../../src/kit/domain/shortlist-profile';
import type { SupplierCard } from '../../src/kit/domain/supplier-card';
import type { SupplierOffering } from '../../src/kit/domain/supplier-card-extra';
import type { ContractOfferKindChecker } from '../../src/kit/ports/contract-offer-kind';
import type { PriceRelevanceInput } from '../../src/kit/ports/price-relevance';
import { PlatformModelGateway } from '../../src/model-clients';
import { parseKindExpect, type ExpectPair } from '../../eval/contract-offer-kind/expect';
import { setIncomingReader } from '../../src/incoming-reading-model';
import { resetAssemblyGuards } from './guards-reset';

// Охраны сборки глобальны на весь процесс: после файла возвращаем исходное состояние.
afterAll(resetAssemblyGuards);

// Сборка адаптеров ставит читателя реплик на весь процесс: следующим файлам он не нужен.
afterAll(() => setIncomingReader(undefined));

/**
 * patch-145: подбор контрактных предложений карточек по виду товара. Все пары решает модель
 * (повтор начала названия сверяет код), подошедшие по словам - тоже: `other` их снимает; без
 * ответа модели - прежнее правило слов и событие. За переменной `CONTRACT_OFFER_KIND_MATCH`,
 * только прямой маршрут. Названия вымышленные (эталон `eval/contract-offer-kind/synthetic.tsv`);
 * модель - двойник.
 */

const ROOT = join(import.meta.dir, '..', '..');
const SYNTHETIC = parseKindExpect(
  readFileSync(join(ROOT, 'eval', 'contract-offer-kind', 'synthetic.tsv'), 'utf8'),
);
const REQUIRED_ENV = {
  PRICES_FILES_ROOT: '/files/prices',
  TEMPLATES_FILES_ROOT: '/files/templates',
  OWN_COMPANY_NAMES: 'Тестовая компания',
};
const MIN_PAIRS = 30;
/** Пары эталона, которые прежнее правило слов подбирает ошибочно (до и после patch-145). */
const WORDS_FALSE_MATCHES = ['Брелоки в форме кружки', 'Обложки для блокнотов'];
const ECHO_WORDS = 3;

const offer = (name: string, description?: string): SupplierOffering => ({
  kind: 'contract',
  name,
  ...(description === undefined ? {} : { description }),
});
const pairOf = (pair: ExpectPair): OfferKindPair => ({
  product: pair.product,
  offering: offer(pair.offer),
});
const echoOf = (name: string): string => name.split(' ').slice(0, ECHO_WORDS).join(' ');
const expected = (product: string, name: string): ExpectPair['outcome'] | undefined =>
  SYNTHETIC.find((pair) => pair.product === product && pair.offer === name)?.outcome;

/** Ответ модели по входу: `grade(товар, название)`, повтор начала названия `echo(название)`. */
type Grade = (product: string, name: string) => string | undefined;

/** Двойник модели: ответ строится по входу; входы запоминаются. */
class FakeKindModel implements ContractOfferKindChecker {
  readonly inputs: PriceRelevanceInput[] = [];
  constructor(
    private readonly grade: Grade,
    private readonly echo: (name: string, call: number) => string | undefined = echoOf,
  ) {}

  async check(input: PriceRelevanceInput): Promise<unknown> {
    this.inputs.push(input);
    const call = this.inputs.length;
    return {
      results: input.items.map((item) => ({
        item: item.item,
        kind: 'вид',
        grades: item.names.flatMap(({ key, name }) => {
          const grade = this.grade(item.position, name);
          const n = this.echo(name, call);
          return grade === undefined
            ? []
            : [{ key, ...(n === undefined ? {} : { n }), kind: 'вид', grade }];
        }),
      })),
    };
  }

  /** Названия, ушедшие модели (по всем вызовам). */
  get names(): string[] {
    return this.inputs.flatMap((input) => input.items.flatMap((item) => item.names))
      .map(({ name }) => name);
  }
}

/** Двойник, отвечающий по эталону. */
const byEtalon = (): FakeKindModel =>
  new FakeKindModel((product, name) => (expected(product, name) === 'match' ? 'same' : 'other'));

interface Logged {
  event: string;
  fields: Record<string, unknown>;
}

function depsWith(checker: ContractOfferKindChecker | undefined): {
  deps: Pick<OrderCalcDeps, 'log' | 'contractOfferKind'>;
  events: Logged[];
} {
  const events: Logged[] = [];
  return {
    deps: {
      contractOfferKind: checker,
      log: (event, fields) => void events.push({ event, fields: fields ?? {} }),
    },
    events,
  };
}

describe('синтетический эталон (patch-145)', () => {
  test('30+ пар, оба исхода; ложные совпадения прежнего правила слов известны', () => {
    expect(SYNTHETIC.length).toBeGreaterThanOrEqual(MIN_PAIRS);
    const nomatch = SYNTHETIC.filter((pair) => pair.outcome === 'nomatch');
    const match = SYNTHETIC.filter((pair) => pair.outcome === 'match');
    expect(nomatch.length).toBeGreaterThanOrEqual(MIN_PAIRS / 2);
    expect(match.length).toBeGreaterThanOrEqual(MIN_PAIRS / 2);
    // Ложные совпадения прежнего правила слов - однословный товар внутри названия аксессуара
    // или предмета в форме товара: их снимает подтверждение моделью (замер 5ш на бою).
    const wordsWrong = nomatch.filter((pair) =>
      matchesProductWords(offer(pair.offer), pair.product),
    );
    expect(wordsWrong.map((pair) => pair.offer).sort()).toEqual(WORDS_FALSE_MATCHES);
    // Прежнее правило теряет большую часть того же вида - ради этого и подбор по виду.
    const lost = match.filter((pair) => !matchesProductWords(offer(pair.offer), pair.product));
    expect(lost.length).toBeGreaterThan(match.length / 2);
    expect(matchesProductWords(offer('Кружки керамические'), 'кружка с логотипом')).toBe(false);
  });

  test('модель по эталону: все пары решены верно, пары слов подтверждает модель', async () => {
    const model = byEtalon();
    const { deps, events } = depsWith(model);
    const outcome = await decideOfferKinds(deps, SYNTHETIC.map(pairOf));
    const byWords = SYNTHETIC.filter((pair) =>
      matchesProductWords(offer(pair.offer), pair.product),
    );
    for (const pair of SYNTHETIC) {
      const verdict = outcome.verdictOf(offer(pair.offer), pair.product);
      expect({ pair, verdict }).toEqual({
        pair,
        verdict: { matched: pair.outcome === 'match', source: 'model' },
      });
    }
    expect(byWords.length).toBeGreaterThan(WORDS_FALSE_MATCHES.length);
    // Пары слов идут в те же пачки, что и остальные: вызовов не больше, чем по товарам.
    expect(model.names.sort()).toEqual(SYNTHETIC.map((pair) => pair.offer).sort());
    const counts = {
      byWords: 0,
      byModel: SYNTHETIC.length,
      byFallback: 0,
      wordsConfirmed: byWords.length - WORDS_FALSE_MATCHES.length,
      wordsRejected: WORDS_FALSE_MATCHES.length,
    };
    expect(outcome.stats).toMatchObject({
      ...counts,
      // Товаров в эталоне больше 12 (`PRICE_RELEVANCE_MAX_ITEMS`) - две пачки.
      calls: 2,
      failedCalls: 0,
      echoMismatch: 0,
    });
    const summary = events.find((item) => item.event === CONTRACT_OFFER_KIND_EVENT);
    expect(summary?.fields).toMatchObject(counts);
    // В журнале только числа: ни товаров, ни названий.
    for (const value of Object.values(summary?.fields ?? {})) expect(typeof value).toBe('number');
  });

  test('пара «кружка с логотипом» - «Кружки керамические» подбирается моделью', async () => {
    const { deps } = depsWith(byEtalon());
    const outcome = await decideOfferKinds(deps, [
      { product: 'кружка с логотипом', offering: offer('Кружки керамические') },
    ]);
    expect(outcome.verdictOf(offer('Кружки керамические'), 'кружка с логотипом')).toEqual({
      matched: true,
      source: 'model',
    });
  });

  test('пара слов и ответ other - не подходит; same - подтверждена', async () => {
    const pairs = [
      { product: 'кружки', offering: offer('Брелоки в форме кружки') },
      { product: 'кружка с логотипом', offering: offer('Кружка') },
    ];
    for (const { product, offering } of pairs) {
      expect(matchesProductWords(offering, product)).toBe(true);
    }
    const { deps, events } = depsWith(byEtalon());
    const outcome = await decideOfferKinds(deps, pairs);
    expect(outcome.verdictOf(offer('Брелоки в форме кружки'), 'кружки')).toEqual({
      matched: false,
      source: 'model',
    });
    expect(outcome.verdictOf(offer('Кружка'), 'кружка с логотипом')).toEqual({
      matched: true,
      source: 'model',
    });
    const counts = { byWords: 0, byModel: 2, wordsConfirmed: 1, wordsRejected: 1 };
    expect(outcome.stats).toMatchObject(counts);
    const summary = events.find((item) => item.event === CONTRACT_OFFER_KIND_EVENT);
    expect(summary?.fields).toMatchObject(counts);
  });
});

describe('откат на правило слов (patch-145)', () => {
  const PAIRS: OfferKindPair[] = [
    { product: 'кружка с логотипом', offering: offer('Кружки керамические') },
    { product: 'кружка с логотипом', offering: offer('Кружка') },
  ];

  /** Итог без ответа модели: пара слов остаётся, не подошедшая по словам - нет. */
  const expectWordsKept = (outcome: Awaited<ReturnType<typeof decideOfferKinds>>): void => {
    expect(outcome.verdictOf(offer('Кружки керамические'), 'кружка с логотипом')).toEqual({
      matched: false,
      source: 'fallback',
    });
    expect(outcome.verdictOf(offer('Кружка'), 'кружка с логотипом')).toEqual({
      matched: true,
      source: 'words',
    });
    expect(outcome.stats).toMatchObject({
      byWords: 1,
      byModel: 0,
      byFallback: 1,
      wordsConfirmed: 0,
      wordsRejected: 0,
    });
  };

  test('сбой модели - прежнее правило слов и событие: пара слов остаётся', async () => {
    const broken: ContractOfferKindChecker = {
      check: () => Promise.reject(new Error('gateway_down')),
    };
    const { deps, events } = depsWith(broken);
    const outcome = await decideOfferKinds(deps, PAIRS);
    expectWordsKept(outcome);
    expect(events.map((item) => item.event)).toContain('contract_offer_kind_failed');
    expect(outcome.stats).toMatchObject({ failedCalls: 1 });
  });

  test('негодный и пустой ответ - сбой с кодом, откат', async () => {
    for (const [answer, code] of [
      [{ foo: 1 }, 'bad_answer'],
      [{ results: [] }, 'no_items'],
    ] as const) {
      const { deps, events } = depsWith({ check: () => Promise.resolve(answer) });
      const outcome = await decideOfferKinds(deps, PAIRS);
      expectWordsKept(outcome);
      const failed = events.find((item) => item.event === 'contract_offer_kind_failed');
      // Пара слов уходит в ту же пачку: два названия в одном вызове.
      expect(failed?.fields).toMatchObject({ code, sent: 2 });
    }
  });

  test('пропущенный ключ и неизвестный ответ - откат, а не совпадение', async () => {
    for (const grade of [() => 'maybe', () => undefined]) {
      const { deps } = depsWith(new FakeKindModel(grade));
      expectWordsKept(await decideOfferKinds(deps, PAIRS));
    }
  });

  test('нет модели - вызовов нет, журнал молчит, решают слова', async () => {
    const { deps, events } = depsWith(undefined);
    const outcome = await decideOfferKinds(deps, PAIRS);
    expect(outcome.verdictOf(offer('Кружки керамические'), 'кружка с логотипом')?.matched).toBe(
      false,
    );
    expect(events).toEqual([]);
    expect(await offerKindFit(deps, PAIRS)).toBeUndefined();
  });
});

describe('сверка повтора начала названия (patch-145)', () => {
  const NAMES = ['Кружки керамические', 'Подставки под кружки'];
  const PAIRS = NAMES.map((name) => ({ product: 'кружка с логотипом', offering: offer(name) }));
  /** Повтор соседнего названия в первом вызове (сдвиг на ключ), верный - потом. */
  const shifted = (name: string, call: number): string =>
    call === 1 ? echoOf(NAMES[(NAMES.indexOf(name) + 1) % NAMES.length] ?? '') : echoOf(name);

  test('чужой повтор - ответ не принят, малый переспрос, верный повтор принят', async () => {
    const model = new FakeKindModel(
      (product, name) => (expected(product, name) === 'match' ? 'same' : 'other'),
      shifted,
    );
    const { deps, events } = depsWith(model);
    const outcome = await decideOfferKinds(deps, PAIRS);
    expect(model.inputs).toHaveLength(2);
    expect(outcome.stats).toMatchObject({ echoMismatch: 2, echoRetryCalls: 1, byModel: 2 });
    expect(outcome.verdictOf(offer(NAMES[0] ?? ''), 'кружка с логотипом')?.matched).toBe(true);
    expect(outcome.verdictOf(offer(NAMES[1] ?? ''), 'кружка с логотипом')?.matched).toBe(false);
    expect(events.map((item) => item.event)).toContain('contract_offer_kind_echo_mismatch');
  });

  test('чужой повтор и после переспроса, или повтора нет - откат', async () => {
    for (const echo of [() => 'Ложки чайные', () => undefined]) {
      const model = new FakeKindModel(() => 'same', echo);
      const { deps } = depsWith(model);
      const outcome = await decideOfferKinds(deps, PAIRS);
      expect(model.inputs).toHaveLength(2);
      expect(outcome.stats).toMatchObject({ byModel: 0, byFallback: 2 });
      expect(outcome.verdictOf(offer(NAMES[0] ?? ''), 'кружка с логотипом')?.matched).toBe(false);
    }
  });

  test('пара слов: other с чужим повтором не снимает её, после переспроса - снимает', async () => {
    const words = [{ product: 'кружка с логотипом', offering: offer('Кружка') }];
    const stuck = new FakeKindModel(() => 'other', () => 'Ложки чайные');
    const kept = await decideOfferKinds(depsWith(stuck).deps, words);
    expect(stuck.inputs).toHaveLength(2);
    expect(kept.verdictOf(offer('Кружка'), 'кружка с логотипом')).toEqual({
      matched: true,
      source: 'words',
    });
    const late = new FakeKindModel(() => 'other', (name, call) =>
      call === 1 ? 'Ложки чайные' : echoOf(name),
    );
    const dropped = await decideOfferKinds(depsWith(late).deps, words);
    expect(dropped.verdictOf(offer('Кружка'), 'кружка с логотипом')).toEqual({
      matched: false,
      source: 'model',
    });
    expect(dropped.stats).toMatchObject({ wordsRejected: 1, echoRetryCalls: 1 });
  });
});

describe('пределы пачки и хода (patch-145)', () => {
  test('сверх предела кандидатов - правило слов; пачки не больше 40 названий', async () => {
    const extra = 5;
    const pairs = Array.from({ length: CONTRACT_OFFER_KIND_MAX_CANDIDATES + extra }, (_, i) => ({
      product: 'стакан',
      offering: offer(`Изделие номер ${i + 1}`),
    }));
    const model = new FakeKindModel(() => 'other');
    const { deps } = depsWith(model);
    const outcome = await decideOfferKinds(deps, pairs);
    expect(model.names).toHaveLength(CONTRACT_OFFER_KIND_MAX_CANDIDATES);
    for (const input of model.inputs) {
      expect(input.items.reduce((sum, item) => sum + item.names.length, 0)).toBeLessThanOrEqual(40);
    }
    expect(outcome.stats).toMatchObject({ overLimit: extra, byFallback: extra });
  });

  test('пары слов входят в общий предел; сверх него - решают слова', async () => {
    const pairs = [
      { product: 'кружка с логотипом', offering: offer('Кружка') },
      { product: 'кружки', offering: offer('Брелоки в форме кружки') },
      { product: 'кружка с логотипом', offering: offer('Кружки керамические') },
    ];
    const model = new FakeKindModel(() => 'other');
    const outcome = await decideOfferKinds(depsWith(model).deps, pairs, { maxCandidates: 1 });
    expect(model.names).toEqual(['Кружка']);
    expect(outcome.verdictOf(offer('Кружка'), 'кружка с логотипом')).toEqual({
      matched: false,
      source: 'model',
    });
    expect(outcome.verdictOf(offer('Брелоки в форме кружки'), 'кружки')).toEqual({
      matched: true,
      source: 'words',
    });
    expect(outcome.stats).toMatchObject({
      overLimit: 2,
      byWords: 1,
      byFallback: 1,
      byModel: 1,
      wordsRejected: 1,
    });
  });

  test('одно название у разных поставщиков уходит модели один раз', async () => {
    const model = byEtalon();
    const { deps } = depsWith(model);
    await decideOfferKinds(deps, [
      { product: 'кружка с логотипом', offering: offer('Кружки керамические', 'фарфор') },
      { product: 'кружка с логотипом', offering: offer('кружки  керамические') },
    ]);
    expect(model.names).toEqual(['Кружки керамические']);
  });
});

/** Карточка контрактного производства (вымышленная). */
function card(id: string, kinds: string[], offerings: SupplierOffering[]): SupplierCard {
  return { id, name: id, supplierKinds: kinds, offerings } as unknown as SupplierCard;
}

const entry = (supplierId: string): ShortlistEntry =>
  ({ supplierId, name: supplierId, sources: ['knowledge'], score: 1, references: [] }) as
  unknown as ShortlistEntry;

const CARDS = [
  card('c1', ['contract'], [offer('Кружки керамические'), offer('Подставки под кружки')]),
  card('c2', ['contract'], [offer('Кружка')]),
  // Карточка без вида «контрактная»: её предложения не показываются и модели не уходят.
  card('c3', ['stock'], [offer('Кружки эмалированные')]),
];
const WANTED: OfferingRequest = { products: ['кружка с логотипом'], technology: '' };

async function profiles(checker: ContractOfferKindChecker | undefined): Promise<{
  rows: ShortlistEntry[];
  events: Logged[];
}> {
  const { deps, events } = depsWith(checker);
  const suppliers = { getCards: () => Promise.resolve(CARDS) };
  const rows = await withSupplierProfiles(
    { ...deps, suppliers } as unknown as Parameters<typeof withSupplierProfiles>[0],
    CARDS.map((one) => entry(one.id)),
    WANTED,
  );
  return { rows, events };
}

describe('шорт-лист: предложения по виду (patch-145)', () => {
  test('переменная выключена (модели нет) - итог прежний байт в байт, журнал молчит', async () => {
    const { rows, events } = await profiles(undefined);
    const names = rows.map((row) => (row.offerings ?? []).map((one) => one.name));
    expect(names).toEqual([[], ['Кружка'], []]);
    // Прежний подбор: та же функция без совпадения по виду.
    for (const [index, one] of CARDS.entries()) {
      const before = matchOfferings(one.offerings ?? [], WANTED).filter((item) =>
        (one.supplierKinds ?? []).includes(item.kind),
      );
      expect(rows[index]?.offerings ?? []).toEqual(before);
    }
    expect(events).toEqual([]);
  });

  test('модель подбирает тот же вид; чужой вид и карточка не того вида - нет', async () => {
    const model = byEtalon();
    const { rows, events } = await profiles(model);
    const names = rows.map((row) => (row.offerings ?? []).map((one) => one.name));
    expect(names).toEqual([['Кружки керамические'], ['Кружка'], []]);
    // Пара слов («Кружка») тоже уходит модели - на подтверждение.
    expect(model.names.sort()).toEqual(['Кружка', 'Кружки керамические', 'Подставки под кружки']);
    expect(events.map((item) => item.event)).toContain(CONTRACT_OFFER_KIND_EVENT);
  });

  test('модель сняла пару слов - предложения нет в шорт-листе', async () => {
    const model = new FakeKindModel((_product, name) => (name === 'Кружка' ? 'other' : 'same'));
    const { rows, events } = await profiles(model);
    const names = rows.map((row) => (row.offerings ?? []).map((one) => one.name));
    expect(names).toEqual([['Кружки керамические', 'Подставки под кружки'], [], []]);
    const summary = events.find((item) => item.event === CONTRACT_OFFER_KIND_EVENT);
    expect(summary?.fields).toMatchObject({ wordsConfirmed: 0, wordsRejected: 1 });
  });

  test('сбой модели - шорт-лист цел, предложения как по прежнему правилу', async () => {
    const { rows, events } = await profiles({ check: () => Promise.reject(new Error('down')) });
    expect(rows.map((row) => (row.offerings ?? []).map((one) => one.name))).toEqual([
      [],
      ['Кружка'],
      [],
    ]);
    expect(events.map((item) => item.event)).not.toContain('shortlist_profiles_failed');
  });

  test('подбор по виду решает вместо слов, без него - слова; нанесение не затрагивает', () => {
    const offerings = [offer('Кружки керамические'), offer('Кружка')];
    expect(matchOfferings(offerings, WANTED).map((one) => one.name)).toEqual(['Кружка']);
    expect(matchOfferings(offerings, WANTED, () => false)).toEqual([]);
    const all = matchOfferings(offerings, WANTED, () => true).map((one) => one.name);
    expect(all).toEqual(['Кружки керамические', 'Кружка']);
    const branding: SupplierOffering = { kind: 'branding', name: 'Тампопечать' };
    const wanted = { products: ['кружка'], technology: 'шелкография' };
    expect(matchOfferings([branding], wanted, () => true)).toEqual([]);
  });
});

/** Сборка с двойниками основного шлюза и шлюза страниц сайтов. */
function attachRoutes(
  env: Record<string, string>,
  pageRoute: boolean,
  stripMode = 'off',
): {
  orderCalc: Partial<OrderCalcDeps>;
  main: MemoryModelGateway;
  page: MemoryModelGateway;
  logged: string[];
} {
  const answer = JSON.stringify({ results: [{ item: 0, grades: [] }] });
  const main = new MemoryModelGateway(() => answer);
  const page = new MemoryModelGateway(() => answer);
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
      webPagePiiStrip: { mode: stripMode, onReport: () => undefined },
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

const ON = { CONTRACT_OFFER_KIND_MATCH: 'true' };
const signal = (): { signal: AbortSignal } => ({ signal: new AbortController().signal });
const INPUT: PriceRelevanceInput = {
  items: [{ item: 0, position: 'кружка', names: [{ key: 'p1', name: 'Кружки керамические' }] }],
};
const THREAD = { threadId: CONTRACT_OFFER_KIND_THREAD_ID };

describe('сборка и маршрут (patch-145)', () => {
  afterEach(() => setThreadTemperature(CONTRACT_OFFER_KIND_THREAD_ID, undefined));

  test('переменная: по умолчанию false, пусто - false, только true|false', () => {
    const parse = (env: Record<string, string>): unknown =>
      pragmatikaConfigSchema.parse({ ...REQUIRED_ENV, ...env }).CONTRACT_OFFER_KIND_MATCH;
    expect(parse({})).toBe('false');
    expect(parse({ CONTRACT_OFFER_KIND_MATCH: '' })).toBe('false');
    expect(parse(ON)).toBe('true');
    const bad = { ...REQUIRED_ENV, CONTRACT_OFFER_KIND_MATCH: 'yes' };
    expect(pragmatikaConfigSchema.safeParse(bad).success).toBe(false);
  });

  test('выключено - модели нет, температура треду не ставится, событий нет', () => {
    const { orderCalc, logged } = attachRoutes({}, true);
    expect(orderCalc.contractOfferKind).toBeUndefined();
    expect(withThreadTemperature({}, THREAD)).toEqual({});
    expect(logged.filter((event) => event.startsWith('contract_offer_kind'))).toEqual([]);
  });

  test('включено - маршрут страниц, температура 0, основной шлюз не используется', async () => {
    const { orderCalc, main, page, logged } = attachRoutes(ON, true);
    await orderCalc.contractOfferKind?.check(INPUT, signal());
    expect(page.requests).toHaveLength(1);
    expect(main.requests).toHaveLength(0);
    expect(page.requests[0]?.threadId).toBe(CONTRACT_OFFER_KIND_THREAD_ID);
    expect(withThreadTemperature({}, THREAD)).toEqual({ temperature: 0 });
    expect(logged).not.toContain('contract_offer_kind_route_unavailable');
  });

  test('включено без маршрута страниц - только слова и предупреждение, не основной шлюз', () => {
    const { orderCalc, main, logged } = attachRoutes(ON, false);
    expect(orderCalc.contractOfferKind).toBeUndefined();
    expect(main.requests).toHaveLength(0);
    expect(logged).toContain('contract_offer_kind_route_unavailable');
    expect(PROJECT_EVENT_SEVERITY['contract_offer_kind_route_unavailable']).toBe('warning');
  });

  test('очистка от ПДн - enforce, даже если WEB_PAGE_PII_STRIP выключен', async () => {
    const { orderCalc, page } = attachRoutes(ON, true, 'off');
    const input: PriceRelevanceInput = {
      items: [
        {
          item: 0,
          position: 'кружка',
          names: [{ key: 'p1', name: 'Кружки, тел. +7 912 345-67-89, zakaz@example.test' }],
        },
      ],
    };
    await orderCalc.contractOfferKind?.check(input, signal());
    const sent = String(page.requests[0]?.messages[1]?.content);
    expect(sent).not.toContain('345-67-89');
    expect(sent).not.toContain('zakaz@example.test');
    expect(sent).toContain('"key":"p1"');
  });

  test('свой потолок и температура в теле запроса на маршруте страниц', async () => {
    installAnswerLimits();
    expect(CEILED_THREAD_IDS.has(CONTRACT_OFFER_KIND_THREAD_ID)).toBe(true);
    const bodies: string[] = [];
    const fetchFn = (async (_url: unknown, init?: RequestInit) => {
      bodies.push(String(init?.body));
      return Response.json({
        model: 'm',
        content: [{ type: 'text', text: '{"results":[]}' }],
        stop_reason: 'end_turn',
        usage: { input_tokens: 1, output_tokens: 1 },
      });
    }) as unknown as typeof fetch;
    const gateway = new PlatformModelGateway({
      baseUrl: 'http://gateway.test',
      apiKey: 'test-key',
      messagesPath: WEB_PAGE_ROUTE,
      fetchFn,
    });
    const ask = (): Promise<unknown> =>
      gateway.complete({
        model: 'alias',
        threadId: CONTRACT_OFFER_KIND_THREAD_ID,
        maxTokens: 700,
        messages: [{ role: 'user', content: 'q' }],
      });
    await ask();
    attachRoutes(ON, true);
    await ask();
    const [off, on] = bodies.map((body) => JSON.parse(body) as Record<string, unknown>);
    expect(off).toMatchObject({ max_tokens: 700 });
    expect(off?.['temperature']).toBeUndefined();
    expect(on).toMatchObject({ max_tokens: 700, temperature: 0 });
  });

  test('события в таблице важности', () => {
    expect(PROJECT_EVENT_SEVERITY['contract_offer_kind_failed']).toBe('warning');
    expect(PROJECT_EVENT_SEVERITY['contract_offer_kind_echo_mismatch']).toBe('warning');
    expect(PROJECT_EVENT_SEVERITY[CONTRACT_OFFER_KIND_EVENT]).toBe('info');
  });
});

describe('промпт подбора по виду (patch-145)', () => {
  async function prompt(): Promise<{ system: string; models: MemoryModelGateway }> {
    const models = new MemoryModelGateway(() => '{"results":[{"item":0,"grades":[]}]}');
    await new ModelContractOfferKindChecker(models, 'alias').check(INPUT, signal());
    return { system: String(models.requests[0]?.messages[0]?.content), models };
  }

  test('вид по смыслу: форма слова, материал и «с логотипом» не меняют вид', async () => {
    const { system } = await prompt();
    expect(system).toContain('Вид совпадает по смыслу, а не по слову');
    expect(system).toContain('другая форма слова (бутылка, бутылки, бутылок)');
    expect(system).toContain('Материал, цвет, размер, объём, «с логотипом»');
    expect(system).toContain('«изготовление», «пошив» в названии вид не меняют');
  });

  test('другой вид: аксессуар, тара, изображение, услуга, другое значение, категория', async () => {
    const { system } = await prompt();
    expect(system).toContain('принадлежность или аксессуар к товару, его деталь или часть');
    expect(system).toContain('изображение или форма товара');
    expect(system).toContain('услуга или занятие вместо');
    expect(system).toContain('изготовление самого товара - тот же');
    expect(system).toContain('Совпало слово - это ещё не тот же вид');
    expect(system).toContain('тара или упаковка для товара');
    expect(system).toContain('предмет в форме');
    expect(system).toContain('то же слово в другом');
    expect(system).toContain('общая категория без названия этого вида');
  });

  test('эхо начала названия и порядок полей; примеры вымышленные, не про кружки', async () => {
    const { system, models } = await prompt();
    expect(system).toContain('Сразу после key пиши n - первые три');
    expect(system).toContain('Порядок полей: key, n, kind, grade.');
    expect(system).not.toMatch(/кружк/i);
    // Названия из эталона в промпт не попадают ни одно дословно: замер остаётся честным.
    const lower = system.toLowerCase();
    const leaked = SYNTHETIC.filter((pair) => lower.includes(pair.offer.toLowerCase()));
    expect(leaked).toEqual([]);
    const request = models.requests[0];
    expect(request?.threadId).toBe(CONTRACT_OFFER_KIND_THREAD_ID);
    expect(request?.maxTokens).toBe(contractOfferKindAnswerTokens(INPUT));
    expect(String(request?.messages[1]?.content)).toContain('Товары и предложения (JSON):');
  });

  test('потолок вывода растёт с числом предложений', () => {
    const many: PriceRelevanceInput = {
      items: [
        {
          item: 0,
          position: 'кружка',
          names: Array.from({ length: 40 }, (_, i) => ({ key: `p${i + 1}`, name: `Изделие ${i}` })),
        },
      ],
    };
    const small = contractOfferKindAnswerTokens(INPUT);
    expect(contractOfferKindAnswerTokens(many)).toBeGreaterThan(small);
  });
});
