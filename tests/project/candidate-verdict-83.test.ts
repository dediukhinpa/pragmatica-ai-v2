import { describe, expect, test } from 'bun:test';
import {
  DIFFERS_NOT_NAMED,
  candidateVerdictAnswerSchema,
  checkVerdictAnswer,
  verdictRankOf,
  type CandidateVerdict,
} from '../../src/candidate-verdict';

const TEXT = 'Ёмкость Альфа 700 мл,  Чёрная';
const candidates = [
  { key: 'c1', text: TEXT },
  { key: 'c2', text: 'Другой предмет' },
];

function answerOf(results: unknown[]) {
  return candidateVerdictAnswerSchema.parse({ results });
}

describe('проверка ответа оценки кандидата (E1)', () => {
  test('цитата находится после регистра, ё и пробелов', () => {
    const got = checkVerdictAnswer(candidates, ['чёрный цвет'], answerOf([
      { key: 'c1', verdict: 'same', quote: 'альфа 700 МЛ, черная',
        traits: [{ trait: 'Чёрный цвет', state: 'confirmed' }] },
    ]));
    expect(got.get('c1')?.verdict).toBe('same');
    expect(got.get('c1')?.traits).toEqual([{ trait: 'чёрный цвет', state: 'confirmed' }]);
  });

  test('цитаты нет во входе -> unknown', () => {
    const got = checkVerdictAnswer(candidates, [], answerOf([
      { key: 'c1', verdict: 'same', quote: 'такого текста нет' },
    ]));
    expect(got.get('c1')?.verdict).toBe('unknown');
  });

  test('ключ не из входа и кандидат без ответа -> unknown, чужой ключ не попадает', () => {
    const got = checkVerdictAnswer(candidates, [], answerOf([
      { key: 'zz', verdict: 'same', quote: 'альфа' },
    ]));
    expect(got.has('zz')).toBe(false);
    expect(got.get('c1')?.verdict).toBe('unknown');
    expect(got.get('c2')?.verdict).toBe('unknown');
  });

  test('вердикт вне перечня -> unknown; similar без отличия - пометка', () => {
    const got = checkVerdictAnswer(candidates, [], answerOf([
      { key: 'c1', verdict: 'maybe', quote: 'альфа' },
      { key: 'c2', verdict: 'similar', quote: 'предмет' },
    ]));
    expect(got.get('c1')?.verdict).toBe('unknown');
    expect(got.get('c2')?.differs).toBe(DIFFERS_NOT_NAMED);
  });

  test('признак не из входа отбрасывается, не названный - absent', () => {
    const got = checkVerdictAnswer(candidates, ['объём 0,7 л'], answerOf([
      { key: 'c1', verdict: 'same', quote: 'альфа',
        traits: [{ trait: 'выдуманный', state: 'confirmed' }] },
    ]));
    expect(got.get('c1')?.traits).toEqual([{ trait: 'объём 0,7 л', state: 'absent' }]);
  });
});

describe('ранг вердикта (E1)', () => {
  const rank = (verdict: CandidateVerdict | undefined): number => verdictRankOf({ verdict });
  const source = 'batch' as const;
  test('ранги 0-4 и foreign', () => {
    expect(rank({ verdict: 'same', source })).toBe(0);
    expect(rank({ verdict: 'same', source, traits: [{ trait: 'a', state: 'confirmed' }] })).toBe(0);
    expect(rank({ verdict: 'same', source, traits: [{ trait: 'a', state: 'absent' }] })).toBe(1);
    expect(rank({ verdict: 'similar', source, traits: [{ trait: 'a', state: 'absent' }] })).toBe(2);
    expect(rank({ verdict: 'same', source, traits: [{ trait: 'a', state: 'contradicts' }] }))
      .toBe(3);
    expect(rank({ verdict: 'similar', source, traits: [{ trait: 'a', state: 'contradicts' }] }))
      .toBe(3);
    expect(rank({ verdict: 'unknown', source })).toBe(4);
    expect(rank(undefined)).toBe(4);
    expect(rank({ verdict: 'foreign', source })).toBe(5);
  });
});
