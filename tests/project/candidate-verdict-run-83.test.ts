import { describe, expect, test } from 'bun:test';
import { FixedClock, MemoryWorkflowStateStore } from '@business-ai/adapters';
import {
  VERDICT_MAX_CALLS,
  VERDICT_POSITION_MAX,
  evaluateCandidates,
  evaluateKeyedCandidates,
  normalizeVerdictText,
} from '../../src/candidate-verdict';
import type {
  CandidateVerdictChecker,
  CandidateVerdictInput,
} from '../../src/kit/ports/candidate-verdict';

const DAY_MS = 86_400_000;
const START = new Date('2026-12-21T10:00:00Z');

/** Заглушка модели с записанным ответом: вердикт по слову «чужой» в тексте, цитата - два слова. */
class RecordedChecker implements CandidateVerdictChecker {
  calls: CandidateVerdictInput[] = [];
  failOn: ((call: number) => boolean) | undefined;
  model = 'current';
  modelName(): string {
    return this.model;
  }
  async check(input: CandidateVerdictInput): Promise<unknown> {
    this.calls.push(input);
    if (this.failOn?.(this.calls.length) === true) throw new Error('gateway_down');
    return {
      results: input.positions.flatMap((position) =>
        position.candidates.map((candidate) => ({
          key: candidate.key,
          verdict: candidate.text.includes('чужой') ? 'foreign' : 'same',
          quote: candidate.text.split(' ').slice(0, 2).join(' '),
          traits: position.traits.map((trait) => ({ trait, state: 'confirmed' })),
        })),
      ),
    };
  }
}

function setup(checker: CandidateVerdictChecker | undefined, clock = new FixedClock(START)) {
  const events: Array<{ event: string; fields: Record<string, string | number> }> = [];
  const deps = {
    checker,
    state: new MemoryWorkflowStateStore(),
    clock,
    log: (event: string, fields?: Record<string, string | number>) =>
      events.push({ event, fields: fields ?? {} }),
  };
  return { deps, events };
}

const texts = (count: number, prefix = 'Лампа настольная'): string[] =>
  Array.from({ length: count }, (_, index) => `${prefix} модель ${index}`);

describe('пачечная оценка (E1, Q2)', () => {
  test('один вызов на позицию, уникальные тексты, сводка в журнал', async () => {
    const checker = new RecordedChecker();
    checker.model = 'named-model';
    const { deps, events } = setup(checker);
    const run = await evaluateCandidates(deps, [{
      subject: 'настольная лампа',
      traits: ['белый цвет'],
      texts: ['Лампа настольная белая', 'лампа  НАСТОЛЬНАЯ белая', 'Лампа чужой товар'],
    }]);
    expect(checker.calls.length).toBe(1);
    expect(checker.calls[0]?.positions[0]?.candidates.length).toBe(2);
    expect(run.verdicts[0]?.get(normalizeVerdictText('Лампа настольная белая'))?.verdict)
      .toBe('same');
    expect(run.summary.foreign).toBe(1);
    const summary = events.find((item) => item.event === 'candidate_verdict_summary');
    expect(summary?.fields.calls).toBe(1);
    expect(summary?.fields.candidates).toBe(2);
    // E26: в сводке имя модели оценки.
    expect(summary?.fields.model).toBe('named-model');
  });

  test('память: повтор и уточнение без вызова, срок 30 суток', async () => {
    const checker = new RecordedChecker();
    const clock = new FixedClock(START);
    const { deps } = setup(checker, clock);
    const position = { subject: 'лампа', traits: ['белый цвет'], texts: texts(3) };
    await evaluateCandidates(deps, [position]);
    expect(checker.calls.length).toBe(1);
    const again = await evaluateCandidates(deps, [position]);
    expect(checker.calls.length).toBe(1);
    expect(again.summary.memoryHits).toBe(3);
    expect([...(again.verdicts[0]?.values() ?? [])][0]?.source).toBe('memory');
    // Другие признаки - другая позиция: память не берётся.
    await evaluateCandidates(deps, [{ ...position, traits: ['чёрный цвет'] }]);
    expect(checker.calls.length).toBe(2);
    // Новый текст оценивается, старые - из памяти.
    await evaluateCandidates(deps, [{ ...position, texts: [...position.texts, 'Лампа новая'] }]);
    expect(checker.calls.length).toBe(3);
    expect(checker.calls[2]?.positions[0]?.candidates.length).toBe(1);
    clock.advance(31 * DAY_MS);
    await evaluateCandidates(deps, [position]);
    expect(checker.calls.length).toBe(4);
  });

  test('предел входа: сверх 40 на позицию не оценивается', async () => {
    const checker = new RecordedChecker();
    const { deps } = setup(checker);
    const run = await evaluateCandidates(deps, [
      { subject: 'лампа', traits: [], texts: texts(VERDICT_POSITION_MAX + 25) },
    ]);
    expect(checker.calls.length).toBe(1);
    expect(run.verdicts[0]?.size).toBe(VERDICT_POSITION_MAX);
    expect(run.overflow[0]?.size).toBe(25);
  });

  test('не больше четырёх вызовов: остаток unknown, без same', async () => {
    const checker = new RecordedChecker();
    const { deps } = setup(checker);
    const positions = Array.from({ length: 5 }, (_, index) => ({
      subject: `позиция ${index}`,
      traits: [],
      texts: texts(VERDICT_POSITION_MAX, `Товар ${index}`),
    }));
    const run = await evaluateCandidates(deps, positions);
    expect(checker.calls.length).toBe(VERDICT_MAX_CALLS);
    expect([...(run.verdicts[4]?.values() ?? [])].every((item) => item.verdict === 'unknown'))
      .toBe(true);
    expect(run.summary.unknownByFailure).toBe(VERDICT_POSITION_MAX);
  });

  test('сбой: повтор половинами, потом unknown, в память не идёт', async () => {
    const checker = new RecordedChecker();
    checker.failOn = () => true;
    const { deps } = setup(checker);
    const position = { subject: 'лампа', traits: [], texts: texts(4) };
    const run = await evaluateCandidates(deps, [position]);
    expect(checker.calls.length).toBe(3);
    expect([...(run.verdicts[0]?.values() ?? [])].every((item) => item.verdict === 'unknown'))
      .toBe(true);
    expect(run.summary.unknownByFailure).toBe(4);
    checker.failOn = undefined;
    const retry = await evaluateCandidates(deps, [position]);
    expect(retry.summary.memoryHits).toBe(0);
    expect(retry.summary.unknownByFailure).toBe(0);
  });

  test('первая попытка упала, половины ответили', async () => {
    const checker = new RecordedChecker();
    checker.failOn = (call) => call === 1;
    const { deps } = setup(checker);
    const run = await evaluateCandidates(deps, [
      { subject: 'лампа', traits: [], texts: texts(4) },
    ]);
    expect(checker.calls.length).toBe(3);
    expect(run.summary.unknownByFailure).toBe(0);
  });

  test('оценка выключена: все unknown', async () => {
    const { deps } = setup(undefined);
    const run = await evaluateCandidates(deps, [
      { subject: 'лампа', traits: [], texts: texts(2) },
    ]);
    expect(run.summary.calls).toBe(0);
    expect([...(run.verdicts[0]?.values() ?? [])].every((item) => item.verdict === 'unknown'))
      .toBe(true);
  });

  test('по ключам: общий текст - общий вердикт, сверх предела - overflow', async () => {
    const checker = new RecordedChecker();
    const { deps } = setup(checker);
    const candidates = texts(VERDICT_POSITION_MAX + 1).map((text, index) => ({
      key: `k${index}`,
      text,
    }));
    candidates.push({ key: 'dup', text: candidates[0]?.text ?? '' });
    const run = await evaluateKeyedCandidates(deps, {
      positions: [{ subject: 'лампа', traits: [], candidates }],
    });
    expect(run.verdicts[0]?.get('dup')?.verdict).toBe('same');
    expect(run.overflow[0]?.has(`k${VERDICT_POSITION_MAX}`)).toBe(true);
  });
});

describe('ключ памяти и слияние (G6, G7)', () => {
  test('та же фраза - попадание; другая фраза с тем же предметом - новый вызов', async () => {
    const checker = new RecordedChecker();
    const { deps } = setup(checker);
    const base = { subject: 'лампа', traits: ['белый цвет'], texts: texts(2) };
    await evaluateCandidates(deps, [{ ...base, request: 'нужны лампы белые для офиса' }]);
    expect(checker.calls.length).toBe(1);
    expect(checker.calls[0]?.positions[0]?.request).toBe('нужны лампы белые для офиса');
    await evaluateCandidates(deps, [{ ...base, request: 'Нужны лампы  белые для офиса' }]);
    expect(checker.calls.length).toBe(1);
    await evaluateCandidates(deps, [{ ...base, request: 'ищем лампы для подарков' }]);
    expect(checker.calls.length).toBe(2);
  });

  test('запись памяти сливается: параллельный вердикт не затирается', async () => {
    const checker = new RecordedChecker();
    const { deps } = setup(checker);
    const position = { subject: 'лампа', traits: [], request: 'фраза' };
    await evaluateCandidates(deps, [{ ...position, texts: ['Лампа первая модель'] }]);
    await evaluateCandidates(deps, [{ ...position, texts: ['Лампа вторая модель'] }]);
    const again = await evaluateCandidates(deps, [
      { ...position, texts: ['Лампа первая модель', 'Лампа вторая модель'] },
    ]);
    expect(again.summary.memoryHits).toBe(2);
    expect(checker.calls.length).toBe(2);
  });
});

describe('память для вердиктов страниц сайтов', () => {
  test('rememberVerdict и recallVerdict: запись, чтение, срок, сбой не пишется', async () => {
    const { recallVerdict, rememberVerdict } = await import('../../src/candidate-verdict');
    const { deps } = setup(undefined);
    const position = { subject: 'лампа', traits: ['белый цвет'], request: 'нужны лампы' };
    const text = 'https://example.test/lamp Лампа настольная 5 Вт';
    const verdict = {
      verdict: 'same' as const,
      quote: 'Лампа настольная',
      source: 'site' as const,
    };
    expect(await rememberVerdict(deps.state, position, text, verdict, START)).toBe(true);
    const got = await recallVerdict(deps.state, position, text, START);
    expect(got?.verdict).toBe('same');
    expect(got?.source).toBe('memory');
    expect(await recallVerdict(deps.state, position, text, new Date(START.getTime() + 31 * DAY_MS)))
      .toBeUndefined();
    expect(await rememberVerdict(
      deps.state, position, 'другой', { verdict: 'unknown', source: 'failure' }, START,
    )).toBe(false);
  });
});

/** Ответ записан по ключам; ключи вне `answered` модель пропускает на первом вызове. */
class PartialChecker implements CandidateVerdictChecker {
  calls: CandidateVerdictInput[] = [];
  constructor(
    private readonly quote: (text: string) => string,
    private readonly skipFirst: boolean,
    private readonly sent?: (text: string) => string,
  ) {}
  sentText(text: string): string {
    return this.sent === undefined ? text : this.sent(text);
  }
  async check(input: CandidateVerdictInput): Promise<unknown> {
    this.calls.push(input);
    const first = this.calls.length === 1;
    return {
      results: input.positions.flatMap((position) =>
        position.candidates
          .filter((candidate, at) => !(this.skipFirst && first && at % 2 === 1))
          .map((candidate) => ({
            key: candidate.key,
            verdict: 'same',
            quote: this.quote(candidate.text),
          })),
      ),
    };
  }
}

describe('E16: многоточие, дозапрос, контекст', () => {
  const position = { subject: 'настольная лампа', traits: [] as string[] };

  test('цитата с многоточием: части по порядку проходят, не по порядку - нет', async () => {
    const text = 'Лампа настольная светодиодная с регулировкой яркости белая';
    for (const [quote, verdict] of [
      ['Лампа настольная ... яркости белая', 'same'],
      ['Лампа настольная…яркости белая', 'same'],
      ['яркости белая .. Лампа настольная', 'unknown'],
      ['Лампа настольная ... кабель', 'unknown'],
      ['Лампа ... белая', 'unknown'],
    ] as const) {
      const { deps } = setup(new PartialChecker(() => quote, false));
      const run = await evaluateCandidates(deps, [{ ...position, texts: [text] }]);
      expect(run.verdicts[0]?.get(normalizeVerdictText(text))?.verdict).toBe(verdict);
    }
  });

  test('цитата сверяется с текстом, ушедшим модели (после очистки)', async () => {
    const raw = 'Лампа настольная Иванов Иван Иванович 8 900';
    const sent = (text: string): string => text.replace('Иванов Иван Иванович', '[ФИО]');
    const checker = new PartialChecker(() => 'настольная [ФИО] 8 900', false, sent);
    const { deps } = setup(checker);
    const run = await evaluateCandidates(deps, [{ ...position, texts: [raw] }]);
    expect(run.verdicts[0]?.get(normalizeVerdictText(raw))?.verdict).toBe('same');
  });

  test('ключи без ответа - один дозапрос только их; предел 4 вызовов не нарушается', async () => {
    const checker = new PartialChecker((text) => text.split(' ').slice(0, 2).join(' '), true);
    const { deps, events } = setup(checker);
    const list = texts(4);
    const run = await evaluateCandidates(deps, [{ ...position, texts: list }]);
    expect(checker.calls.length).toBe(2);
    expect(checker.calls[1]?.positions[0]?.candidates.length).toBe(2);
    for (const text of list) {
      expect(run.verdicts[0]?.get(normalizeVerdictText(text))?.verdict).toBe('same');
    }
    expect(events.find((item) => item.event === 'candidate_verdict_summary')?.fields.calls)
      .toBe(2);
  });

  test('предел вызовов исчерпан: ключи без ответа - unknown, пятого вызова нет', async () => {
    const checker = new PartialChecker((text) => text.split(' ').slice(0, 2).join(' '), true);
    const { deps } = setup(checker);
    const many = Array.from({ length: VERDICT_MAX_CALLS * 40 }, (_, at) => `Лампа вид ${at}`);
    await evaluateCandidates(deps, [{ ...position, texts: many }]);
    expect(checker.calls.length).toBeLessThanOrEqual(VERDICT_MAX_CALLS);
  });

  test('ctx и others доходят до входа модели', async () => {
    const checker = new PartialChecker((text) => text.split(' ').slice(0, 2).join(' '), false);
    const { deps } = setup(checker);
    await evaluateCandidates(deps, [{
      ...position,
      texts: ['Лампа настольная белая'],
      contexts: ['Свет и светильники'],
      others: ['кружка'],
    }]);
    const sent = checker.calls[0]?.positions[0];
    expect(sent?.others).toEqual(['кружка']);
    expect(sent?.candidates[0]?.ctx).toBe('Свет и светильники');
  });
});

describe('G8: цитата берётся только из text, не из ctx', () => {
  test('категории поставщика в ctx называют предмет, строка - другой товар: unknown', async () => {
    const row = 'Подставка деревянная малая';
    const checker = new PartialChecker(() => 'настольная лампа светодиодная', false);
    const { deps } = setup(checker);
    const run = await evaluateCandidates(deps, [{
      subject: 'настольная лампа',
      traits: [],
      texts: [row],
      contexts: ['категории: настольная лампа светодиодная; светильники'],
    }]);
    expect(run.verdicts[0]?.get(normalizeVerdictText(row))?.verdict).toBe('unknown');
  });
});

/** Ответ с порядком: ключи в обратном порядке, один ключ лишний, один повторён. */
class OrderChecker implements CandidateVerdictChecker {
  constructor(private readonly order: unknown) {}
  requestChars(): number {
    return 3000;
  }
  async check(input: CandidateVerdictInput): Promise<unknown> {
    return {
      results: input.positions.flatMap((position) =>
        position.candidates.map((candidate) => ({
          key: candidate.key,
          verdict: 'same',
          quote: candidate.text.split(' ').slice(0, 2).join(' '),
        })),
      ),
      order: this.order,
    };
  }
}

describe('E17: порядок ответа и токены', () => {
  const position = { subject: 'настольная лампа', traits: [] as string[] };
  const list = texts(4);
  const markOf = (run: Awaited<ReturnType<typeof evaluateCandidates>>, at: number) =>
    run.order[0]?.get(normalizeVerdictText(list[at] ?? ''));

  test('порядок: ключи из входа, повторы выброшены, пропущенные - в конец', async () => {
    const order = [{ p: 1, keys: ['c3', 'c3', 'zzz', 'c1'], why: { c3: 'точное название' } }];
    const { deps } = setup(new OrderChecker(order));
    const run = await evaluateCandidates(deps, [{ ...position, texts: list }]);
    expect(markOf(run, 2)).toEqual({ batch: 0, order: 0, why: 'точное название' });
    expect(markOf(run, 0)?.order).toBe(1);
    expect(markOf(run, 1)?.order).toBe(2);
    expect(markOf(run, 3)?.order).toBe(3);
  });

  test('мусор вместо порядка: мест нет, вердикты на месте', async () => {
    for (const order of [undefined, 'abc', [{ p: 9, keys: 5 }], [{ p: 1, keys: [] }]]) {
      const { deps } = setup(new OrderChecker(order));
      const run = await evaluateCandidates(deps, [{ ...position, texts: list }]);
      expect(run.order[0]?.size).toBe(0);
      expect(run.verdicts[0]?.size).toBe(4);
    }
  });

  test('токены считаются по всему телу запроса и помечены оценкой', async () => {
    const { deps, events } = setup(new OrderChecker(undefined));
    const run = await evaluateCandidates(deps, [{ ...position, texts: list }]);
    expect(run.summary.inputTokens).toBe(1000);
    expect(run.summary.tokensEstimated).toBe(true);
    expect(events.find((e) => e.event === 'candidate_verdict_summary')?.fields.tokensEstimated)
      .toBe('true');
  });
});

describe('G9: один текст у разных поставщиков - разные ключи', () => {
  const position = { subject: 'подвес', traits: [] as string[] };
  const text = 'Подвес 1';

  test('разные поставщики и категории: два ключа, два вердикта', async () => {
    const checker = new RecordedChecker();
    const { deps } = setup(checker);
    const run = await evaluateCandidates(deps, [{
      ...position,
      texts: [text, text],
      stables: ['прайс|Паракорд|cord|изделия из паракорда', 'прайс|Ёлка|tree|ёлочные игрушки'],
    }]);
    expect(checker.calls[0]?.positions[0]?.candidates.length).toBe(2);
    expect(run.verdicts[0]?.size).toBe(2);
  });

  test('тот же поставщик, новая цена в ctx: попадание в память, без вызова', async () => {
    const checker = new RecordedChecker();
    const { deps } = setup(checker);
    const stables = ['прайс|Паракорд|cord|изделия из паракорда'];
    await evaluateCandidates(deps, [{
      ...position, texts: [text], stables, contexts: ['цена: 100 RUB'],
    }]);
    const again = await evaluateCandidates(deps, [{
      ...position, texts: [text], stables, contexts: ['цена: 120 RUB'],
    }]);
    expect(checker.calls.length).toBe(1);
    expect(again.summary.memoryHits).toBe(1);
  });
});
