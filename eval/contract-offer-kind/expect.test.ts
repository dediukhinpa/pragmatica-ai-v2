import { describe, expect, test } from 'bun:test';

import type { OfferKindStats } from '../../src/agents/order-calc/contract-offer-kind';
import {
  compareKinds,
  kindErrorRates,
  kindErrorsTsv,
  pairHash,
  pairKeyOf,
  parseKindExpect,
  runErrorIds,
} from './expect';
import {
  KindRecorder,
  expectPairs,
  kindSummary,
  requestTsv,
  statsLine,
  type KindRun,
} from './measure';

/*
 * Эталон и итог замера подбора по виду (patch-145) на синтетике: разбор файла, ошибки по
 * прогонам, доли решённых словами / моделью / откатом, учёт ответов шлюза без тел.
 */

const TSV = [
  '# комментарий',
  'match\tкружка с логотипом\tКружки керамические',
  'nomatch\tкружка с логотипом\tПодставки под кружки',
  '',
  'MATCH\tКружка  с логотипом\tкружки керамические',
].join('\n');

const stats = (extra: Partial<OfferKindStats> = {}): OfferKindStats => ({
  byWords: 0,
  byModel: 0,
  byFallback: 0,
  modelMatched: 0,
  wordsConfirmed: 0,
  wordsRejected: 0,
  overLimit: 0,
  calls: 0,
  failedCalls: 0,
  echoMismatch: 0,
  echoRetryCalls: 0,
  ...extra,
});

describe('эталон пар (patch-145)', () => {
  test('разбор: комментарии и пустые строки пропущены, повтор пары - одна пара', () => {
    const pairs = parseKindExpect(TSV);
    expect(pairs).toHaveLength(2);
    expect(pairs[0]).toEqual({
      outcome: 'match',
      product: 'Кружка  с логотипом',
      offer: 'кружки керамические',
    });
    expect(expectPairs(pairs)[1]?.offering).toEqual({
      kind: 'contract',
      name: 'Подставки под кружки',
    });
  });

  test('неверная строка и конфликт исходов - ошибка с номером строки, без текста', () => {
    expect(() => parseKindExpect('keep\tтовар\tпредложение')).toThrow('expect_line_1');
    expect(() => parseKindExpect('match\tтовар')).toThrow('expect_line_1');
    expect(() => parseKindExpect('match\tа\tб\tв')).toThrow('expect_line_1');
    expect(() => parseKindExpect('match\tа\tб\nnomatch\tА\tБ')).toThrow('expect_conflict_line_2');
  });

  test('сверка: ложные совпадения и несовпадения, хэши пар и файл частот', () => {
    const pairs = parseKindExpect(TSV);
    const all = compareKinds(pairs, () => true);
    const none = compareKinds(pairs, () => false);
    expect(all.falseMatches).toEqual([pairKeyOf('кружка с логотипом', 'Подставки под кружки')]);
    expect(all.falseNomatches).toEqual([]);
    expect(none.falseNomatches).toHaveLength(1);
    expect(runErrorIds(all)).toEqual([pairHash('кружка с логотипом', 'Подставки под кружки')]);
    const tsv = kindErrorsTsv(kindErrorRates(pairs, [all, none, all]));
    const lines = tsv.trim().split('\n');
    expect(lines[0]).toBe('expected\terrors\truns\tproduct\toffer');
    expect(lines[1]).toBe('nomatch\t2\t3\tкружка с логотипом\tПодставки под кружки');
  });
});

describe('итог замера (patch-145)', () => {
  test('доли словами / моделью / откатом и ошибки по эталону', () => {
    const runs: KindRun[] = [
      { run: 1, stats: stats({ byWords: 2, byModel: 6 }), falseMatches: 0, falseNomatches: 1 },
      {
        run: 2,
        stats: stats({ byWords: 2, byModel: 4, byFallback: 2 }),
        falseMatches: 0,
        falseNomatches: 0,
      },
    ];
    const summary = kindSummary([], runs);
    expect(summary).toMatchObject({
      runs: 2,
      shareWords: 0.25,
      shareModel: 0.625,
      shareFallback: 0.125,
      falseMatches: 0,
      falseNomatches: 1,
      expectFailedRuns: 1,
      route: '-',
      answers: 0,
    });
  });

  test('подтверждение пар слов моделью - в строке прогона и в сумме итога', () => {
    const one = stats({ byModel: 5, wordsConfirmed: 3, wordsRejected: 2 });
    const line = statsLine(one);
    expect(line).toContain('wordsConfirmed=3 wordsRejected=2');
    expect(line.startsWith('byWords=0 byModel=5 ')).toBe(true);
    const summary = kindSummary([], [
      { run: 1, stats: one },
      { run: 2, stats: stats({ byModel: 5, wordsConfirmed: 4, wordsRejected: 1 }) },
    ]);
    expect(summary).toMatchObject({ wordsConfirmed: 7, wordsRejected: 3, shareModel: 1 });
  });

  test('файл режима запроса: кем решено и в скольких прогонах подобрано', () => {
    const tsv = requestTsv([{ name: 'Кружки\tкерамические', matched: 3, source: 'model' }], 3);
    expect(tsv).toBe('source\tmatchedRuns\truns\tname\nmodel\t3\t3\tКружки керамические\n');
  });

  test('учёт ответов шлюза: маршрут, температура, стоимость; прочие запросы мимо', async () => {
    const answer = JSON.stringify({
      content: [{ type: 'text', text: '{"results":[{"item":0,"grades":[]}]}' }],
      stop_reason: 'end_turn',
      usage: { input_tokens: 100, output_tokens: 10 },
    });
    let other = 0;
    const recorder = new KindRecorder(async (input) => {
      if (!input.endsWith('/messages')) other += 1;
      return new Response(answer, { headers: { 'x-litellm-response-cost': '0.001' } });
    });
    const write = process.stdout.write.bind(process.stdout);
    const printed: string[] = [];
    process.stdout.write = ((chunk: string): boolean => {
      printed.push(String(chunk));
      return true;
    }) as typeof write;
    try {
      const body = JSON.stringify({
        max_tokens: 500,
        temperature: 0,
        messages: [{ content: 'Кружки' }],
      });
      await recorder.fetch('http://gw.test/webpage/v1/messages', { method: 'POST', body });
      await recorder.fetch('http://gw.test/health', { method: 'GET' });
    } finally {
      process.stdout.write = write;
    }
    expect(other).toBe(1);
    expect(recorder.answers).toHaveLength(1);
    expect(recorder.answers[0]).toMatchObject({ route: 'webpage', ok: true, maxTokens: 500 });
    expect(recorder.temperatureBodies).toBe(1);
    expect(recorder.spentUsd).toBe(0.001);
    // В stdout - только числа и коды: названий нет.
    expect(printed.join('')).not.toContain('Кружки');
    expect(kindSummary(recorder.answers, [])).toMatchObject({ route: 'webpage', okShare: 1 });
  });
});
