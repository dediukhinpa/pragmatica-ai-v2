import { describe, expect, test } from 'bun:test';
import { z } from 'zod';
import {
  ANSWER_REASONING_RESERVE_TOKENS,
  LOOP_MIN_CHARS,
  ModelAnswerError,
  answerLoop,
  answerTokenCeiling,
  checkModelAnswer,
  extractModelJson,
  modelAnswerLogFields,
  parseJsonTolerant,
  repetitiveTail,
  retryHint,
} from '../../../src/kit/domain/model-answer';

/**
 * Контрактные формы ответов (patch-142): формы модели шлюза со сбоев 08.12 (цикл до потолка,
 * рассуждение съело предел) и синтетические формы других моделей (обёртка, текст вокруг, обрыв,
 * строка вместо числа, лишние и не те ключи, кавычка из восстановления псевдонимизатора).
 */

const relevanceSchema = z.object({
  results: z.array(
    z.object({
      item: z.coerce.number().int().nonnegative(),
      grades: z.array(z.object({ key: z.string(), grade: z.string() })),
    }),
  ),
});
const ratingSchema = z.object({ score: z.number().int(), rationale: z.string() });

const GOOD =
  '{"results":[{"item":0,"grades":[{"key":"p1","grade":"exact"},{"key":"p2","grade":"wrong"}]}]}';

/** Ответ из `count` однотипных оценок `wrong` с ключами по порядку (честный длинный ответ). */
function honestList(count: number): string {
  const grades = Array.from(
    { length: count },
    (_, index) => `{"key":"p${index + 1}","grade":"wrong"}`,
  );
  return `{"results":[{"item":0,"grades":[${grades.join(',')}]}]}`;
}

describe('формы ответов модели шлюза со сбоев 08.12', () => {
  test('дословный цикл до потолка - answer_repetitive, а не обрыв', () => {
    const loop = '{"key":"p7","grade":"exact","reason":"тот же товар"},'.repeat(200);
    const text = `{"results":[{"item":0,"grades":[${loop}`;
    const checked = checkModelAnswer(text, 'max_tokens', relevanceSchema);
    expect(checked.ok).toBe(false);
    if (checked.ok) return;
    expect(checked.failure.code).toBe('answer_repetitive');
    expect(checked.failure.loopChars).toBeGreaterThanOrEqual(LOOP_MIN_CHARS);
    expect(checked.failure.stopReason).toBe('max_tokens');
    expect(checked.failure.length).toBe(text.length);
  });

  test('тысячи пробелов после JSON - цикл даже при обычной остановке', () => {
    const text = `${GOOD}${' '.repeat(LOOP_MIN_CHARS * 2)}`;
    const checked = checkModelAnswer(text, 'end_turn', relevanceSchema);
    expect(checked.ok).toBe(false);
    if (!checked.ok) expect(checked.failure.code).toBe('answer_repetitive');
  });

  test('ключи сверх входа по счётчику до потолка - цикл; законченный список - не цикл', () => {
    const counting = honestList(400).slice(0, -4);
    expect(answerLoop(counting, 'max_tokens')).not.toBeNull();
    // Честный ответ на 40 строк, закончившийся сам, не считается циклом.
    expect(answerLoop(honestList(40), 'end_turn')).toBeNull();
    expect(checkModelAnswer(honestList(40), 'end_turn', relevanceSchema).ok).toBe(true);
  });

  test('рассуждение съело предел: короткий текст и max_tokens - truncated с длиной', () => {
    const checked = checkModelAnswer('{"results":[{"item":0,"gra', 'max_tokens', relevanceSchema);
    expect(checked.ok).toBe(false);
    if (checked.ok) return;
    expect(checked.failure.code).toBe('truncated');
    expect(checked.failure.length).toBe(26);
  });

  test('ответ с разборчивым куском, оборванный пределом, не принимается', () => {
    const checked = checkModelAnswer(`${GOOD} и ещё`, 'max_tokens', relevanceSchema);
    expect(checked.ok).toBe(false);
    if (!checked.ok) expect(checked.failure.code).toBe('truncated');
  });
});

describe('синтетические формы других моделей', () => {
  test('блок кода ```json', () => {
    const checked = checkModelAnswer(`\`\`\`json\n${GOOD}\n\`\`\``, 'end_turn', relevanceSchema);
    expect(checked.ok).toBe(true);
  });

  test('текст до и после JSON, в том числе с пометками в квадратных скобках', () => {
    const text = `Вот оценка для [PERSON_1] и [ФИО]:\n${GOOD}\nНадеюсь, помог {если что}.`;
    expect(checkModelAnswer(text, 'end_turn', relevanceSchema).ok).toBe(true);
  });

  test('обрыв посреди JSON без max_tokens - json_syntax', () => {
    const checked = checkModelAnswer(GOOD.slice(0, 40), 'end_turn', relevanceSchema);
    expect(checked.ok).toBe(false);
    if (!checked.ok) expect(checked.failure.code).toBe('json_syntax');
  });

  test('нет JSON вовсе - no_json', () => {
    const checked = checkModelAnswer('Не могу оценить эти товары.', 'end_turn', relevanceSchema);
    expect(checked.ok).toBe(false);
    if (!checked.ok) expect(checked.failure.code).toBe('no_json');
  });

  test('строка вместо числа там, где схема приводит, проходит; где нет - путь ошибки', () => {
    const coerced = GOOD.replace('"item":0', '"item":"0"');
    expect(checkModelAnswer(coerced, 'end_turn', relevanceSchema).ok).toBe(true);
    const checked = checkModelAnswer('{"score":"4","rationale":"ок"}', 'end_turn', ratingSchema);
    expect(checked.ok).toBe(false);
    if (checked.ok) return;
    expect(checked.failure).toMatchObject({ code: 'schema', path: 'score', issue: 'invalid_type' });
  });

  test('лишние ключи не мешают; не те ключи - путь первой ошибки', () => {
    const extra = GOOD.replace('"item":0,', '"item":0,"confidence":0.9,');
    expect(checkModelAnswer(extra, 'end_turn', relevanceSchema).ok).toBe(true);
    const wrong = '{"results":[{"item":0,"grades":{"p1":"exact","p2":"wrong"}}]}';
    const checked = checkModelAnswer(wrong, 'end_turn', relevanceSchema);
    expect(checked.ok).toBe(false);
    if (checked.ok) return;
    expect(checked.failure.path).toBe('results.0.grades');
    const flat = checkModelAnswer('{"p1":"exact"}', 'end_turn', relevanceSchema);
    expect(flat.ok).toBe(false);
    if (!flat.ok) expect(flat.failure.path).toBe('results');
  });

  test('кавычка и косая черта из восстановления псевдонимизатора внутри строки чинятся', () => {
    const restored =
      '{"results":[{"item":0,"grades":[{"key":"p1","grade":"exact",' +
      '"reason":"кружка ООО "Ромашка" и папка C:\\docs"}]}]}';
    expect(() => JSON.parse(restored)).toThrow();
    const parsed = parseJsonTolerant(restored);
    expect(parsed.ok).toBe(true);
    const checked = checkModelAnswer(restored, 'end_turn', relevanceSchema);
    expect(checked.ok).toBe(true);
    if (checked.ok) expect(checked.value.results[0]?.grades[0]?.key).toBe('p1');
  });

  test('extractModelJson: объект или null', () => {
    expect(extractModelJson('ответ: {"site":null}')).toEqual({ site: null });
    expect(extractModelJson('нет ответа')).toBeNull();
  });
});

describe('повтор, журнал и потолок', () => {
  test('указание повтора содержит путь схемы, но не текст ответа', () => {
    const answer = '{"score":"секрет","rationale":"x"}';
    const checked = checkModelAnswer(answer, 'end_turn', ratingSchema);
    expect(checked.ok).toBe(false);
    if (checked.ok) return;
    const hint = retryHint(checked.failure);
    expect(hint).toContain('score');
    expect(hint).not.toContain('секрет');
    for (const code of ['answer_repetitive', 'truncated', 'no_json', 'json_syntax'] as const) {
      expect(retryHint({ code, stopReason: 'end_turn', length: 1 })).toContain('JSON');
    }
  });

  test('поля журнала: код последней попытки, первая, число попыток, без текста', () => {
    const error = new ModelAnswerError([
      { code: 'answer_repetitive', stopReason: 'max_tokens', length: 900, loopChars: 600 },
      {
        code: 'schema',
        stopReason: 'end_turn',
        length: 40,
        path: 'results',
        issue: 'invalid_type',
      },
    ]);
    expect(error.message).toBe('schema');
    expect(modelAnswerLogFields(error)).toEqual({
      code: 'schema',
      stopReason: 'end_turn',
      length: 40,
      attempts: 2,
      first: 'answer_repetitive',
      path: 'results',
      issue: 'invalid_type',
    });
  });

  test('потолок вывода растёт с оценкой ответа и не меньше запаса на рассуждение', () => {
    expect(answerTokenCeiling(0)).toBe(ANSWER_REASONING_RESERVE_TOKENS);
    expect(answerTokenCeiling(1000)).toBeGreaterThan(answerTokenCeiling(500));
    expect(answerTokenCeiling(-5)).toBe(ANSWER_REASONING_RESERVE_TOKENS);
  });

  test('короткий текст без повторов - не цикл', () => {
    expect(repetitiveTail('abcabc')).toBeNull();
    expect(repetitiveTail('')).toBeNull();
  });
});
