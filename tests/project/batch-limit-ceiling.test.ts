import { describe, expect, test } from 'bun:test';
import { MIN_ANSWER_TOKENS } from '../../src/assembly/answer-limits';
import {
  ANSWER_CEILING_TOKENS,
  BATCH_TOKEN_BUDGET,
} from '../../src/agents/site-export/batch-limit';

/** Потолок порции записи шаблона привязан к потолку ответа сборки (срочно 193). */
describe('порция fillTemplateRows и потолок ответа', () => {
  test('копия потолка в агентах равна потолку сборки', () => {
    expect(ANSWER_CEILING_TOKENS).toBe(MIN_ANSWER_TOKENS);
  });

  test('бюджет вызова не больше половины потолка', () => {
    expect(BATCH_TOKEN_BUDGET).toBeLessThanOrEqual(MIN_ANSWER_TOKENS / 2);
  });
});
