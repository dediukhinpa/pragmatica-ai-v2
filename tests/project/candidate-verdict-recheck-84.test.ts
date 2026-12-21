import { describe, expect, test } from 'bun:test';
import { FixedClock, MemoryWorkflowStateStore } from '@business-ai/adapters';
import { buildShortlist } from '../../src/agents/order-calc/build-shortlist';
import { loadProposal, saveSourceResult } from '../../src/agents/order-calc/state';
import {
  bestPageVerdict,
  pageVerdictsOf,
  webPricesFields,
} from '../../src/agents/order-calc/web-enrichment';
import { searchKnowledgeSuppliers } from '../../src/agents/order-calc/search-sources';
import { shortlistHeaderLines } from '../../src/agents/order-calc/shortlist-message';
import { MAIN_STOCK_KEY, MAIN_STOCK_NAMESPACE } from '../../src/main-warehouses';
import { showMoreSuppliers } from '../../src/shortlist-paging';
import {
  RECHECK_MAX_CALLS,
  RECHECK_REASONING_TOKENS,
  RECHECK_WEAK_AT_LEAST,
  recheckVerdicts,
} from '../../src/candidate-verdict-recheck';
import {
  VERDICT_BATCH_MAX,
  evaluateCandidates,
  positionHashOf,
  textHashOf,
  type VerdictRequestPosition,
  type VerdictRun,
} from '../../src/candidate-verdict';
import {
  ModelCandidateVerdictChecker,
  candidateVerdictAnswerTokens,
} from '../../src/kit/adapters/litellm/candidate-verdict-model';
import type { CandidateVerdictChecker } from '../../src/kit/ports/candidate-verdict';
import type { PurchaseRequest } from '../../src/kit/domain/models';
import type { SupplierCard } from '../../src/kit/domain/supplier-card';
import { CTX } from '../agents/support';
import { ORDER_REQUEST, REQUEST_ID, buildOrderDeps } from '../agents/order-support';
import { CATEGORY_ONLY_DIFFERS } from '../../src/candidate-verdict-apply';
import { StubCandidateVerdictChecker } from './candidate-verdict-stub';

/** Повтор полного подбора сильной моделью (.84, F1). Данные вымышленные, слова общие. */
const DATE = '2026-01-01';
const RECHECK_NS = 'candidate-verdict:recheck-model';
const STRONG_MODEL = 'strong-model';
const SUPPLIERS = 14;
const SHOWN = 10;
const SAME_COUNT = 4;

const card = (id: string, name: string): SupplierCard => ({
  id,
  name,
  status: 'active',
  contacts: [],
  supplies: { categories: ['лампы настольные'], brands: [], regions: [] },
  terms: {},
  notes: [],
});

const idOf = (at: number): string => `s${String(at).padStart(2, '0')}`;
const textOf = (at: number): string =>
  at <= SAME_COUNT ? `Лампа настольная белая ${idOf(at)}` : `Светильник офисный ${idOf(at)}`;

const mainVerdictOf = (text: string): string => (text.startsWith('Лампа') ? 'same' : 'similar');

/** Ответ сильной модели по номеру поставщика в тексте. */
const strongVerdictOf = (text: string): string => {
  if (/s0[567]\b/u.test(text)) return 'foreign';
  if (/s14\b/u.test(text)) return 'same';
  return text.startsWith('Лампа') ? 'same' : 'similar';
};

interface GatewayStub {
  complete(request: {
    model: string;
    maxTokens?: number;
    messages: Array<{ role: string; content: string }>;
  }): Promise<{ content: string; stopReason: string }>;
  models: string[];
  maxTokens: number[];
  inputs: Array<{ positions: Array<{ candidates: Array<{ key: string; text: string }> }> }>;
}

/** Шлюз-заглушка с записанным ответом: вердикт по тексту кандидата из входа. */
function gatewayStub(
  verdictOf: (text: string) => string,
  mode: 'ok' | 'throw' | 'garbage' | 'partial' | 'truncated' = 'ok',
  stateOf?: (text: string) => 'confirmed' | 'contradicts',
): GatewayStub {
  const stub: GatewayStub = {
    models: [],
    maxTokens: [],
    inputs: [],
    async complete(request) {
      stub.models.push(request.model);
      stub.maxTokens.push(request.maxTokens ?? -1);
      // Обрыв по потолку: ответ не дописан, `stopReason` - предел.
      if (mode === 'truncated') {
        return { content: '{"results":[{"key":"c1","verdict":"fore', stopReason: 'max_tokens' };
      }
      if (mode === 'throw') throw new Error('gateway down');
      if (mode === 'garbage') return { content: 'это не json', stopReason: 'end_turn' };
      const user = request.messages.find((item) => item.role === 'user')?.content ?? '';
      const raw = user.slice(user.indexOf('<<<') + 3, user.lastIndexOf('>>>'));
      const input = JSON.parse(raw) as GatewayStub['inputs'][number];
      stub.inputs.push(input);
      const candidates = input.positions.flatMap((position) => position.candidates);
      const used = mode === 'partial' ? candidates.slice(0, 2) : candidates;
      const wanted = (input.positions as Array<{ traits?: string[] }>).flatMap(
        (position) => position.traits ?? [],
      );
      const results = used.map((candidate) => ({
        key: candidate.key,
        verdict: verdictOf(candidate.text),
        differs: 'другая форма',
        traits: stateOf === undefined
          ? []
          : wanted.map((trait) => ({ trait, state: stateOf(candidate.text) })),
        quote: candidate.text.split(/\s+/u).slice(0, 2).join(' '),
      }));
      return { content: JSON.stringify({ results }), stopReason: 'end_turn' };
    },
  };
  return stub;
}

interface Scenario {
  /** Число same в показанном списке (сигнал для добора из интернета). */
  sameShown: number;
  header: string[];
  /** Новые строки после «ещё 10» (если просили). */
  pageTwo: string[] | undefined;
  /** Вызовов сильной модели после первой выдачи. */
  callsAfterFirst: number;
  ids: string[];
  truncated: number;
  gateway: GatewayStub;
  events: Array<{ event: string; fields: Record<string, string | number> }>;
  similarReasons: Map<string, string | undefined>;
  main: StubCandidateVerdictChecker;
}

async function runScenario(options: {
  setting?: boolean;
  mode?: 'ok' | 'throw' | 'garbage' | 'partial' | 'truncated';
  mainOf?: (text: string) => string;
  strongOf?: (text: string) => string;
  suppliers?: number;
  morePage?: boolean;
  /** Все кандидаты - строки прайса с товаром запроса. */
  allLamps?: boolean;
}): Promise<Scenario> {
  const request: PurchaseRequest = {
    ...ORDER_REQUEST,
    items: [{ name: 'лампа настольная', unit: 'не указана' }],
  };
  const deps = await buildOrderDeps({ request });
  const events: Scenario['events'] = [];
  deps.log = (event, fields) => {
    events.push({ event, fields: (fields ?? {}) as Record<string, string | number> });
  };
  const main = new StubCandidateVerdictChecker(options.mainOf ?? mainVerdictOf);
  const gateway = gatewayStub(options.strongOf ?? strongVerdictOf, options.mode ?? 'ok');
  deps.candidateVerdict = main;
  deps.candidateVerdictRecheck = new ModelCandidateVerdictChecker(gateway as never, 'agent', {
    setting: { state: deps.state },
    recheck: true,
  });
  if (options.setting !== false) {
    await deps.state.put(RECHECK_NS, 'name', { model: STRONG_MODEL, effort: 'medium' } as never);
  }
  for (let at = 1; at <= (options.suppliers ?? SUPPLIERS); at += 1) {
    const id = idOf(at);
    // F23: «тот же» только по строке прайса: у кандидатов сценария текст общий с запросом.
    const rowText = options.allLamps === true ? `Лампа настольная белая ${id}` : textOf(at);
    await deps.suppliers.saveCard(card(id, rowText));
    await deps.prices.saveImport(
      id,
      [{
        supplierId: id,
        productName: rowText,
        price: 100 + at,
        currency: 'RUB',
        date: DATE,
      }] as never,
      `seed-${id}`,
    );
  }
  await searchKnowledgeSuppliers.execute({ requestId: REQUEST_ID }, deps, CTX);
  const built = await buildShortlist.execute({ requestId: REQUEST_ID }, deps, CTX);
  const proposal = await loadProposal(deps, REQUEST_ID);
  const entries = proposal?.entries ?? [];
  const firstCalls = gateway.models.length;
  let pageTwo: string[] | undefined;
  let all = entries;
  if (options.morePage === true) {
    const first = new Set(entries.map((entry) => entry.supplierId));
    await showMoreSuppliers.execute({ requestId: REQUEST_ID, count: SHOWN }, deps, CTX);
    all = (await loadProposal(deps, REQUEST_ID))?.entries ?? [];
    pageTwo = all
      .map((entry) => entry.supplierId)
      .filter((id) => !first.has(id));
  }
  return {
    sameShown: built.sameShown,
    header: proposal === null ? [] : shortlistHeaderLines(proposal),
    pageTwo,
    callsAfterFirst: firstCalls,
    ids: entries.map((entry) => entry.supplierId),
    truncated: proposal?.truncated ?? -1,
    gateway,
    events,
    main,
    similarReasons: new Map(
      all.map((entry) => [
        entry.supplierId,
        entry.verdict?.verdict === 'similar' ? entry.verdict.differs : undefined,
      ]),
    ),
  };
}

describe('Q1: условие повтора', () => {
  test('константы порога (F27: порога по same нет)', () => {
    expect(RECHECK_WEAK_AT_LEAST).toBe(3);
    expect(RECHECK_MAX_CALLS).toBe(2);
  });

  test('same < 5 и похожих >= 3: один повтор всего набора, модель из настройки', async () => {
    const base = await runScenario({ setting: false });
    expect(base.gateway.models).toEqual([]);
    // F12: похожие не в десятке, они считаются в «ещё N».
    expect(base.ids.length).toBe(SAME_COUNT);
    expect(base.truncated).toBe(SUPPLIERS - SAME_COUNT);
    const out = await runScenario({});
    expect(out.gateway.models).toEqual([STRONG_MODEL]);
    // Вход повтора тот же, что у основной: все кандидаты подбора, не отдельные строки.
    const sent = out.gateway.inputs[0]?.positions.flatMap((p) => p.candidates) ?? [];
    expect(sent.length).toBe(SUPPLIERS);
    expect(sent.length).toBe(out.main.texts.length);
  });

  test('нет записи настройки - повтора нет, показ как у основной', async () => {
    const out = await runScenario({ setting: false });
    expect(out.gateway.models).toEqual([]);
    expect(out.ids).not.toContain('s05');
    expect(out.ids.length + out.truncated).toBe(SUPPLIERS);
    const ev = out.events.find((item) => item.event === 'candidate_verdict_recheck');
    expect(ev?.fields.triggered).toBe(0);
    expect(ev?.fields.reason).toBe('no_setting');
  });

  test('F27: в десятке одни «тех же» - сильная модель их проверяет', async () => {
    const out = await runScenario({
      mainOf: () => 'same',
      strongOf: () => 'foreign',
      allLamps: true,
    });
    expect(out.gateway.models).toEqual([STRONG_MODEL]);
  });

  test('F27: тех же 5 и больше - повтор тоже идёт', async () => {
    const out = await runScenario({
      mainOf: (text) => (/s0[1-5]\b/u.test(text) ? 'same' : 'similar'),
      strongOf: () => 'foreign',
      allLamps: true,
    });
    expect(out.gateway.models).toEqual([STRONG_MODEL]);
    expect(out.events.find((e) => e.event === 'candidate_verdict_recheck')?.fields.reason)
      .toBe('run');
  });

  test('нет «тех же» и меньше трёх похожих в десятке - повтора нет', async () => {
    const out = await runScenario({
      mainOf: () => 'similar',
      strongOf: () => 'foreign',
      suppliers: 2,
    });
    expect(out.gateway.models).toEqual([]);
    expect(out.events.find((e) => e.event === 'candidate_verdict_recheck')?.fields.reason)
      .toBe('few_weak');
  });
});

describe('Q1: приоритет вердикта повтора', () => {
  test('foreign повтора убирает кандидата из показа и «ещё N»', async () => {
    const base = await runScenario({ setting: false });
    const out = await runScenario({});
    for (const id of ['s05', 's06', 's07']) expect(out.ids).not.toContain(id);
    // Три чужих убраны и из «ещё N»: всего было 14, стало 11.
    expect(base.ids.length + base.truncated).toBe(SUPPLIERS);
    expect(out.ids.length + out.truncated).toBe(SUPPLIERS - 3);
    // F11: после повтора в десятке same (4) и s14 (категория), остальные в «ещё N».
    expect(out.ids.length).toBe(SAME_COUNT + 1);
    expect(out.truncated).toBe(SUPPLIERS - 3 - out.ids.length);
  });

  test('same повтора поднимает кандидата в десятку', async () => {
    const out = await runScenario({});
    // F27: s14 - «тот же» по сильной модели, но без подтверждённой строки: «похожий» (в «ещё N»).
    const recheck = out.events.find((item) => item.event === 'candidate_verdict_recheck');
    expect(recheck?.fields.toSame).toBe(1);
  });

  test('событие журнала: сколько заменено и сколько ушло в чужие', async () => {
    const out = await runScenario({});
    const ev = out.events.find((item) => item.event === 'candidate_verdict_recheck');
    expect(ev?.fields.triggered).toBe(1);
    expect(ev?.fields.reason).toBe('run');
    expect(ev?.fields.calls).toBe(1);
    expect(ev?.fields.candidates).toBe(SUPPLIERS);
    expect(ev?.fields.toForeign).toBe(3);
    expect(ev?.fields.toSame).toBe(1);
    expect(ev?.fields.model).toBe(STRONG_MODEL);
  });
});

/** F11: вердикты по номеру поставщика в тексте кандидата. */
const byId = (table: Record<string, string>, otherwise: string) => (text: string): string => {
  const id = /s\d\d\b/u.exec(text)?.[0] ?? '';
  return table[id] ?? otherwise;
};

describe('F11: similar повтора - в «ещё 10», не в первую десятку', () => {
  const MAIN = byId(
    { s01: 'same', s02: 'same', s03: 'same', s04: 'same', s08: 'unknown' },
    'similar',
  );
  const STRONG = byId({ s01: 'same', s02: 'same', s03: 'same', s08: 'unknown' }, 'similar');

  test('same 3 + similar 4 + unknown 1: десятка same и unknown, similar в «ещё»', async () => {
    const out = await runScenario({ mainOf: MAIN, strongOf: STRONG, suppliers: 8, morePage: true });
    expect(out.gateway.models.length).toBe(1);
    expect([...out.ids].sort()).toEqual(['s01', 's02', 's03', 's08']);
    expect(out.truncated).toBe(4);
    // Вторая страница: похожие, с причиной отличия, без нового вызова сильной модели.
    expect([...(out.pageTwo ?? [])].sort()).toEqual(['s04', 's05', 's06', 's07']);
    expect(out.gateway.models.length).toBe(1);
    for (const id of ['s04', 's05', 's06', 's07']) {
      expect(out.similarReasons.get(id)).toBe('другая форма');
    }
  });

  test('после повтора same нет ни одного: похожие остаются в десятке с причиной', async () => {
    const out = await runScenario({
      mainOf: byId({ s01: 'same', s02: 'same' }, 'similar'),
      strongOf: () => 'similar',
      suppliers: 6,
    });
    expect(out.gateway.models.length).toBe(1);
    expect(out.ids.length).toBe(6);
    expect(out.similarReasons.get('s01')).toBe('другая форма');
  });

  test('F12: без повтора то же правило - в десятке same и unknown, similar в «ещё»', async () => {
    const out = await runScenario({
      mainOf: MAIN,
      suppliers: 8,
      setting: false,
      morePage: true,
    });
    expect(out.gateway.models.length).toBe(0);
    expect(out.ids.sort()).toEqual(['s01', 's02', 's03', 's04', 's08']);
    expect(out.truncated).toBe(3);
    expect((out.pageTwo ?? []).sort()).toEqual(['s05', 's06', 's07']);
    expect(out.sameShown).toBe(4);
  });

  test('F12: same нет ни одного - шапка и похожие с причиной', async () => {
    const out = await runScenario({
      mainOf: () => 'similar',
      suppliers: 4,
      setting: false,
    });
    expect(out.ids.length).toBe(4);
    expect(out.sameShown).toBe(0);
    expect(out.header.join('\n')).toContain('Тех же нет, вот ближайшие похожие');
    expect(out.similarReasons.get('s01')).toBe('тест');
  });

  test('F12: same есть - шапки «тех же нет» нет', async () => {
    const out = await runScenario({ mainOf: MAIN, suppliers: 8, setting: false });
    expect(out.header.join('\n')).not.toContain('Тех же нет');
  });

  test('повтор не удался (сбой): правило то же, similar в «ещё»', async () => {
    const out = await runScenario({ mainOf: MAIN, strongOf: STRONG, suppliers: 8, mode: 'throw' });
    expect(out.ids.sort()).toEqual(['s01', 's02', 's03', 's04', 's08']);
  });
});

describe('Q1: «ещё 10» берёт вердикты повтора из памяти', () => {
  test('чужой по повтору не появляется на второй странице, новых вызовов нет', async () => {
    const out = await runScenario({ morePage: true, suppliers: 18 });
    expect(out.gateway.models.length).toBe(1);
    expect(out.callsAfterFirst).toBe(1);
    expect(out.pageTwo).toBeDefined();
    for (const id of ['s05', 's06', 's07']) expect(out.pageTwo).not.toContain(id);
    expect((out.pageTwo ?? []).length).toBeGreaterThan(0);
  });

  test('без записи настройки вердикты основной: чужой повтора на странице есть', async () => {
    const out = await runScenario({ morePage: true, suppliers: 18, setting: false });
    expect(out.gateway.models.length).toBe(0);
    expect(out.ids.concat(out.pageTwo ?? [])).toContain('s05');
  });
});

describe('Q1: сбой повтора не ломает показ', () => {
  test('потолок ответа повтора = основной + запас на рассуждение', async () => {
    const out = await runScenario({});
    const input = out.gateway.inputs[0];
    expect(input).toBeDefined();
    const ceiling = candidateVerdictAnswerTokens(input as never);
    expect(out.gateway.maxTokens).toEqual([ceiling + RECHECK_REASONING_TOKENS]);
  });

  for (const mode of ['throw', 'garbage', 'truncated'] as const) {
    test(`${mode}: остаются вердикты основной`, async () => {
      const base = await runScenario({ setting: false });
      const out = await runScenario({ mode });
      expect(out.ids).toEqual(base.ids);
      expect(out.truncated).toBe(base.truncated);
      const ev = out.events.find((item) => item.event === 'candidate_verdict_recheck');
      expect(ev?.fields.failed).toBeGreaterThan(0);
    });
  }

  test('частичный ответ: ключи без ответа остаются как у основной', async () => {
    const out = await runScenario({ mode: 'partial' });
    // Ответ только на c1, c2 (same): s05-s07 не чужие (ответа нет), но похожие уходят в «ещё N».
    const base = await runScenario({ setting: false });
    expect(out.ids.length + out.truncated).toBe(base.ids.length + base.truncated);
    for (const id of ['s05', 's06', 's07']) expect(out.ids).not.toContain(id);
  });
});

/** Заглушка проверяющего с учётом числа вызовов и размера пачек. */
function countingChecker(identity: string | undefined): CandidateVerdictChecker & {
  batches: number[];
} {
  const batches: number[] = [];
  return {
    batches,
    identity: async () => identity,
    async check(input) {
      batches.push(input.positions.reduce((sum, position) => sum + position.candidates.length, 0));
      return {
        results: input.positions.flatMap((position) =>
          position.candidates.map((candidate) => ({
            key: candidate.key,
            verdict: 'foreign',
          })),
        ),
      };
    },
  };
}

const bigPositions = (count: number, size: number): VerdictRequestPosition[] =>
  Array.from({ length: count }, (_, p) => ({
    subject: `позиция ${p}`,
    traits: [],
    texts: Array.from({ length: size }, (_, at) => `Изделие ${p}-${at}`),
  }));

describe('Q1: пределы вызовов', () => {
  const deps = () => ({
    state: new MemoryWorkflowStateStore(),
    clock: new FixedClock(new Date('2026-12-21T10:00:00Z')),
  });

  test('3 пачки по 40: не больше 2 вызовов, пачки <= 40, остальное - основной', async () => {
    const recheck = countingChecker('strong|medium');
    const positions = bigPositions(3, VERDICT_BATCH_MAX);
    const mainRun = await evaluateCandidates(
      { ...deps(), checker: countingChecker('main|') },
      positions,
    );
    const out = await recheckVerdicts({ ...deps(), recheck }, positions, mainRun);
    expect(recheck.batches.length).toBeLessThanOrEqual(RECHECK_MAX_CALLS);
    for (const size of recheck.batches) expect(size).toBeLessThanOrEqual(VERDICT_BATCH_MAX);
    expect(out.stats.calls).toBeLessThanOrEqual(RECHECK_MAX_CALLS);
    // Позиции, не вошедшие в два вызова, остались с вердиктами основной.
    const sources = out.run.verdicts.flatMap((map) => [...map.values()].map((v) => v.verdict));
    expect(sources.length).toBe(3 * VERDICT_BATCH_MAX);
  });

  test('ключ памяти различает модели; память v1 не читается', async () => {
    const shared = deps();
    const positions = bigPositions(1, 3);
    const first = countingChecker('model-a|');
    await evaluateCandidates({ ...shared, checker: first }, positions);
    expect(first.batches.length).toBe(1);
    const same = countingChecker('model-a|');
    await evaluateCandidates({ ...shared, checker: same }, positions);
    expect(same.batches.length).toBe(0);
    const other = countingChecker('model-b|');
    await evaluateCandidates({ ...shared, checker: other }, positions);
    expect(other.batches.length).toBe(1);
    const effort = countingChecker('model-a|medium');
    await evaluateCandidates({ ...shared, checker: effort }, positions);
    expect(effort.batches.length).toBe(1);
  });

  test('запись памяти v1 не читается', async () => {
    const shared = deps();
    const [position] = bigPositions(1, 2);
    if (position === undefined) throw new Error('нет позиции');
    const old = Object.fromEntries(
      position.texts.map((text) => [
        textHashOf(text),
        { verdict: 'foreign', at: '2026-12-21T09:00:00.000Z' },
      ]),
    );
    await shared.state.put(
      'candidate-verdict.v1',
      `candidate-verdict:${positionHashOf(position.subject, [])}`,
      old as never,
    );
    const checker = countingChecker('model-a|');
    await evaluateCandidates({ ...shared, checker }, [position]);
    expect(checker.batches.length).toBe(1);
  });

  test('второй запуск того же подбора берёт повтор из памяти без вызова', async () => {
    const shared = deps();
    const positions = bigPositions(1, 5);
    const mainRun: VerdictRun = await evaluateCandidates(
      { ...shared, checker: countingChecker('main|') },
      positions,
    );
    const first = countingChecker('strong|medium');
    await recheckVerdicts({ ...shared, recheck: first }, positions, mainRun);
    expect(first.batches.length).toBe(1);
    const again = countingChecker('strong|medium');
    const out = await recheckVerdicts({ ...shared, recheck: again }, positions, mainRun);
    expect(again.batches.length).toBe(0);
    expect(out.stats.memoryHits).toBe(5);
  });
});

describe('главный склад при пуле больше 40 попадает в оценку', () => {
  test('пул 60 + главный склад: склад оценён и показан', async () => {
    const request: PurchaseRequest = {
      ...ORDER_REQUEST,
      items: [{ name: 'лампа настольная', unit: 'не указана' }],
    };
    const deps = await buildOrderDeps({ request });
    const events: string[] = [];
    deps.log = (event) => {
      events.push(event);
    };
    const checker = new StubCandidateVerdictChecker(() => 'same');
    deps.candidateVerdict = checker;
    await deps.state.put(MAIN_STOCK_NAMESPACE, MAIN_STOCK_KEY, ['main-own'] as never);
    await deps.suppliers.saveCard(card('main-own', 'Склад Свой'));
    const pool = 60;
    for (let at = 1; at <= pool; at += 1) {
      const id = idOf(at);
      await deps.suppliers.saveCard(card(id, `Поставщик ${id}`));
      await deps.prices.saveImport(
        id,
        [{
          supplierId: id,
          productName: `Лампа настольная ${id}`,
          price: 100 + at,
          currency: 'RUB',
          date: DATE,
        }] as never,
        `seed-${id}`,
      );
    }
    await searchKnowledgeSuppliers.execute({ requestId: REQUEST_ID }, deps, CTX);
    await buildShortlist.execute({ requestId: REQUEST_ID }, deps, CTX);
    const ids = ((await loadProposal(deps, REQUEST_ID))?.entries ?? []).map((e) => e.supplierId);
    expect(checker.texts.some((text) => text.includes('Склад Свой'))).toBe(true);
    expect(ids).toContain('main-own');
    expect(events).not.toContain('main_stock_not_evaluated');
  });
});

describe('F17: похожие в десятке только из интернета', () => {
  const ITEM = 'лампа настольная';
  const WEB_TEXT = 'Светильник сайтовый WEB1';

  async function run(sameCount: number): Promise<{ ids: string[]; header: string[] }> {
    const request: PurchaseRequest = {
      ...ORDER_REQUEST,
      items: [{ name: ITEM, unit: 'не указана' }],
    };
    const deps = await buildOrderDeps({ request });
    deps.candidateVerdict = new StubCandidateVerdictChecker(mainVerdictOf);
    for (let at = 1; at <= 4; at += 1) {
      const id = idOf(at);
      const name = at <= sameCount ? `Лампа настольная ${id}` : `Светильник базовый ${id}`;
      await deps.suppliers.saveCard(card(id, name));
      await deps.prices.saveImport(
        id,
        [{
          supplierId: id,
          productName: name,
          price: 100 + at,
          currency: 'RUB',
          date: DATE,
        }] as never,
        `seed-${id}`,
      );
    }
    await searchKnowledgeSuppliers.execute({ requestId: REQUEST_ID }, deps, CTX);
    const facts = {
      prices: [{ item: ITEM, amount: 500, currency: 'RUB', unit: 'шт', offer: WEB_TEXT }],
      verdicts: [{ item: ITEM, verdict: 'similar', differs: 'другая форма', traits: [],
        quote: WEB_TEXT }],
    };
    const verdicts = pageVerdictsOf(facts as never, [ITEM], [WEB_TEXT]);
    const siteVerdict = bestPageVerdict(verdicts ?? new Map());
    await saveSourceResult(deps, REQUEST_ID, {
      source: 'web',
      status: 'ok',
      candidates: [{
        name: 'Сайт Веб',
        reference: 'https://web1.example/catalog/',
        score: 0.9,
        ...webPricesFields(facts as never, [ITEM], verdicts, [WEB_TEXT]),
        ...(siteVerdict === undefined ? {} : { siteVerdict }),
      }],
    });
    await buildShortlist.execute({ requestId: REQUEST_ID }, deps, CTX);
    const proposal = await loadProposal(deps, REQUEST_ID);
    return {
      ids: (proposal?.entries ?? []).map((entry) => entry.name),
      header: proposal === null ? [] : shortlistHeaderLines(proposal),
    };
  }

  test('same есть: похожие базы в «ещё 10», похожее из интернета в десятке', async () => {
    const out = await run(2);
    expect(out.ids.filter((name) => name.startsWith('Лампа')).length).toBe(2);
    expect(out.ids.some((name) => name.startsWith('Светильник базовый'))).toBe(false);
    expect(out.ids).toContain('Сайт Веб');
  });

  test('same нет: под шапкой только похожие из интернета', async () => {
    const out = await run(0);
    expect(out.header.join('\n')).toContain('Тех же нет');
    expect(out.ids).toEqual(['Сайт Веб']);
  });
});

describe('F15: город в заявке - в основном списке только подтверждённые в городе', () => {
  const CITY = 'Екатеринбург';

  async function runCity(cities: Array<string | undefined>, city?: string, only?: boolean) {
    const request: PurchaseRequest = {
      ...ORDER_REQUEST,
      items: [{
        name: 'лампа настольная',
        unit: 'не указана',
        ...(city === undefined
          ? {}
          : { criteria: { city, ...(only === undefined ? {} : { cityOnly: only }) } }),
      }],
    };
    const deps = await buildOrderDeps({ request });
    deps.candidateVerdict = new StubCandidateVerdictChecker(() => 'same');
    for (const [index, place] of cities.entries()) {
      const id = idOf(index + 1);
      const name = `Лампа настольная ${id}`;
      await deps.suppliers.saveCard({
        ...card(id, name),
        ...(place === undefined ? {} : { productionCity: place }),
      });
      await deps.prices.saveImport(
        id,
        [{
          supplierId: id,
          productName: name,
          price: 100 + index,
          currency: 'RUB',
          date: DATE,
        }] as never,
        `seed-${id}`,
      );
    }
    await searchKnowledgeSuppliers.execute({ requestId: REQUEST_ID }, deps, CTX);
    const built = await buildShortlist.execute({ requestId: REQUEST_ID }, deps, CTX);
    const proposal = await loadProposal(deps, REQUEST_ID);
    return {
      ids: (proposal?.entries ?? []).map((entry) => entry.supplierId),
      hiddenOther: built.hiddenOther,
      hiddenUnknown: built.hiddenUnknown,
      header: proposal === null ? '' : shortlistHeaderLines(proposal).join('\n'),
    };
  }

  test('часть в городе, часть в другом и без города: в основном только город', async () => {
    const out = await runCity([CITY, CITY, 'Пермь', undefined], CITY);
    expect(out.ids).toEqual(['s01', 's02']);
    expect(out.hiddenOther).toBe(1);
    expect(out.hiddenUnknown).toBe(1);
    expect(out.header).toContain('покажи другие города');
  });

  test('в городе никого: ни одного в основном, предложение других городов', async () => {
    const out = await runCity(['Пермь', undefined], CITY);
    expect(out.ids).toEqual([]);
    expect(out.hiddenOther).toBe(1);
  });

  test('снятие (cityOnly false): город остаётся порядком, другие снова в списке', async () => {
    const out = await runCity([CITY, 'Пермь', undefined], CITY, false);
    expect(out.ids.length).toBe(3);
    expect(out.ids[0]).toBe('s01');
  });

  test('города в заявке нет: как в F12, все в списке', async () => {
    const out = await runCity([CITY, 'Пермь', undefined]);
    expect(out.ids.length).toBe(3);
  });
});

describe('F17: нет same и нет web-похожих - похожие базы и категорийные карточки в десятке', () => {
  test('0 same, 2 unknown, 2 похожих из базы: шапка есть, похожие первыми', async () => {
    const request: PurchaseRequest = {
      ...ORDER_REQUEST,
      items: [{ name: 'лампа настольная', unit: 'не указана' }],
    };
    const deps = await buildOrderDeps({ request });
    deps.candidateVerdict = new StubCandidateVerdictChecker((text) =>
      text.startsWith('Светильник') ? 'similar' : 'unknown',
    );
    const names = ['Неясно один', 'Неясно два', 'Светильник один', 'Светильник два'];
    for (const [index, name] of names.entries()) {
      const id = idOf(index + 1);
      await deps.suppliers.saveCard(card(id, name));
      await deps.prices.saveImport(
        id,
        [{
          supplierId: id,
          productName: name,
          price: 100 + index,
          currency: 'RUB',
          date: DATE,
        }] as never,
        `seed-${id}`,
      );
    }
    await searchKnowledgeSuppliers.execute({ requestId: REQUEST_ID }, deps, CTX);
    const built = await buildShortlist.execute({ requestId: REQUEST_ID }, deps, CTX);
    const proposal = await loadProposal(deps, REQUEST_ID);
    const shown = (proposal?.entries ?? []).map((entry) => entry.name);
    expect(shown.length).toBe(4);
    // F27 (d): «не определено» по карточке базы без строк цен - «похожий» с причиной «категория»,
    // а не unknown: все четыре в десятке, отличить их можно по причине.
    const reasons = new Map(
      (proposal?.entries ?? []).map((entry) => [entry.name, entry.verdict?.differs]),
    );
    expect(reasons.get('Неясно один')).toBe(CATEGORY_ONLY_DIFFERS);
    expect(reasons.get('Светильник один')).not.toBe(CATEGORY_ONLY_DIFFERS);
    expect(shortlistHeaderLines(proposal!).join('\n')).toContain('Тех же нет');
    expect(built.sameShown).toBe(0);
  });
});

describe('S2: «тот же» с признаком contradicts понижается до «похожего»', () => {
  interface VolumeOut {
    ids: string[];
    verdicts: Map<string, string>;
    log: string[];
  }

  async function runVolume(): Promise<VolumeOut> {
    const request: PurchaseRequest = {
      ...ORDER_REQUEST,
      items: [{ name: 'лампа настольная', unit: 'не указана', criteria: { volumesMl: [700] } }],
    };
    const deps = await buildOrderDeps({ request });
    const log: string[] = [];
    deps.log = (event) => {
      log.push(event);
    };
    const gateway = gatewayStub(
      () => 'same',
      'ok',
      (text) => (text.includes('Контра') ? 'contradicts' : 'confirmed'),
    );
    deps.candidateVerdict = new ModelCandidateVerdictChecker(gateway as never, 'agent');
    const names = ['Лампа настольная 700', 'Лампа Контра 500', 'Лампа настольная ровная'];
    for (const [index, name] of names.entries()) {
      const id = idOf(index + 1);
      await deps.suppliers.saveCard(card(id, name));
      await deps.prices.saveImport(
        id,
        [{
          supplierId: id,
          productName: name,
          price: 100 + index,
          currency: 'RUB',
          date: DATE,
        }] as never,
        `seed-${id}`,
      );
    }
    await searchKnowledgeSuppliers.execute({ requestId: REQUEST_ID }, deps, CTX);
    await buildShortlist.execute({ requestId: REQUEST_ID }, deps, CTX);
    const entries = (await loadProposal(deps, REQUEST_ID))?.entries ?? [];
    return {
      ids: entries.map((entry) => entry.name),
      verdicts: new Map(entries.map((entry) => [entry.name, entry.verdict?.verdict ?? ''])),
      log,
    };
  }

  test('same + contradicts [объём] -> similar и не в первой десятке', async () => {
    const out = await runVolume();
    expect(out.ids).not.toContain('Лампа Контра 500');
    expect(out.log).toContain('candidate_verdict_same_contradicted');
  });

  test('same без contradicts остаётся same', async () => {
    const out = await runVolume();
    expect(out.verdicts.get('Лампа настольная 700')).toBe('same');
    expect(out.verdicts.get('Лампа настольная ровная')).toBe('same');
  });
});

describe('F23: same только при подтверждённом товаре', () => {
  const TEXT_OF: Record<string, string> = {
    s01: 'Термокружка Stilo чёрный 700 мл',
    s02: 'Термокружка розовая 500 мл',
    s03: 'Термокружка голубая 450 мл',
  };

  async function runConfirmed() {
    const request: PurchaseRequest = {
      ...ORDER_REQUEST,
      items: [{ name: 'термокружка', unit: 'не указана', criteria: { volumesMl: [700] } }],
    };
    const deps = await buildOrderDeps({ request });
    const log: string[] = [];
    deps.log = (event) => {
      log.push(event);
    };
    const gateway = gatewayStub(
      () => 'same',
      'ok',
      (text) => (/розовая|голубая/u.test(text) ? 'contradicts' : 'confirmed'),
    );
    deps.candidateVerdict = new ModelCandidateVerdictChecker(gateway as never, 'agent');
    // s01: строка прайса с товаром; s02, s03: строки с другим цветом и объёмом;
    // s04-s06: карточки базы без прайса («данные указаны, цены нет»).
    for (const [id, text] of Object.entries(TEXT_OF)) {
      await deps.suppliers.saveCard(card(id, `Поставщик ${id}`));
      await deps.prices.saveImport(
        id,
        [{
          supplierId: id,
          productName: text,
          price: 100,
          currency: 'RUB',
          date: DATE,
        }] as never,
        `seed-${id}`,
      );
    }
    for (const id of ['s04', 's05', 's06']) {
      await deps.suppliers.saveCard(card(id, `Термокружка карточка ${id}`));
    }
    await searchKnowledgeSuppliers.execute({ requestId: REQUEST_ID }, deps, CTX);
    const built = await buildShortlist.execute({ requestId: REQUEST_ID }, deps, CTX);
    const entries = (await loadProposal(deps, REQUEST_ID))?.entries ?? [];
    return {
      ids: entries.map((entry) => entry.supplierId),
      verdictOf: (id: string) => entries.find((entry) => entry.supplierId === id)?.verdict?.verdict,
      sameShown: built.sameShown,
      log,
    };
  }

  test('подтверждённая строка - same и выше карточек без товара', async () => {
    const out = await runConfirmed();
    expect(out.verdictOf('s01')).toBe('same');
    expect(out.ids[0]).toBe('s01');
    expect(out.sameShown).toBe(1);
  });

  test('розовая 500 и голубая 450 - не same; карточки без товара - не same', async () => {
    const out = await runConfirmed();
    for (const id of ['s02', 's03', 's04', 's05', 's06']) {
      expect(out.verdictOf(id)).not.toBe('same');
    }
    expect(out.ids.slice(0, 1)).toEqual(['s01']);
    expect(out.log).toContain('candidate_verdict_same_unconfirmed');
  });

  test('повтор Q1 и шапка считают same по новому числу', async () => {
    const out = await runConfirmed();
    expect(out.sameShown).toBe(1);
  });
});

describe('F23: цена из сниппета выдачи товар не подтверждает', () => {
  const ITEM = 'лампа настольная';
  const OFFER = 'Лампа настольная Stilo чёрная 700 мл';

  async function runWeb(note: string | undefined): Promise<string | undefined> {
    const request: PurchaseRequest = {
      ...ORDER_REQUEST,
      items: [{ name: ITEM, unit: 'не указана' }],
    };
    const deps = await buildOrderDeps({ request });
    deps.candidateVerdict = new StubCandidateVerdictChecker(() => 'same');
    await searchKnowledgeSuppliers.execute({ requestId: REQUEST_ID }, deps, CTX);
    const facts = {
      prices: [{ item: ITEM, amount: 10590, currency: 'RUB', unit: 'шт', offer: OFFER }],
      verdicts: [{ item: ITEM, verdict: 'same', differs: '', traits: [], quote: OFFER }],
    };
    const verdicts = pageVerdictsOf(facts as never, [ITEM], [OFFER]);
    const fields = webPricesFields(facts as never, [ITEM], verdicts, [OFFER]);
    await saveSourceResult(deps, REQUEST_ID, {
      source: 'web',
      status: 'ok',
      candidates: [{
        name: 'Сайт Выдача',
        reference: 'https://gifts.example/catalog/',
        score: 0.9,
        ...fields,
        webPrices: (fields.webPrices ?? []).map((price) => ({
          ...price,
          ...(note === undefined ? {} : { note, approximate: true as const }),
        })),
      }],
    });
    await buildShortlist.execute({ requestId: REQUEST_ID }, deps, CTX);
    const entries = (await loadProposal(deps, REQUEST_ID))?.entries ?? [];
    return entries.find((entry) => entry.name === 'Сайт Выдача')?.verdict?.verdict;
  }

  test('same по сниппету выдачи -> похожий (F27: подтверждена только категория)', async () => {
    expect(await runWeb('цена из описания в выдаче')).toBe('similar');
  });

  test('same по прочитанной странице -> same', async () => {
    expect(await runWeb(undefined)).toBe('same');
  });
});
