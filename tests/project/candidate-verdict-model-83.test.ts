import { describe, expect, test } from 'bun:test';
import {
  ModelCandidateVerdictChecker,
} from '../../src/kit/adapters/litellm/candidate-verdict-model';

/** Слова жалоб не должны попадать в подсказку оценки как примеры (Q4). */
const COMPLAINT_WORDS = [
  'обвес', 'подвес', 'термокруж', 'ежедневник', 'календар', 'ленты', 'брелок', 'брелк',
  'кружк', 'кашпо', 'кулон', 'паракорд',
];

describe('подсказка и вход оценки кандидата', () => {
  test('вход несёт фразу сотрудника; в подсказке область работы и нет слов жалоб', async () => {
    const seen: Array<{ role: string; content: string }> = [];
    const gateway = {
      complete: async (request: { messages: Array<{ role: string; content: string }> }) => {
        seen.push(...request.messages);
        return { content: '{"results":[]}', stopReason: 'end_turn' };
      },
    };
    const checker = new ModelCandidateVerdictChecker(gateway as never, 'm');
    await checker.check(
      { positions: [{ p: 1, subject: 'лампа', request: 'нужны лампы для офиса', traits: [],
        candidates: [{ key: 'c1', text: 'Лампа настольная' }] }] },
      { signal: new AbortController().signal },
    );
    const system = seen.find((item) => item.role === 'system')?.content ?? '';
    const user = seen.find((item) => item.role === 'user')?.content ?? '';
    expect(user).toContain('нужны лампы для офиса');
    expect(system).toContain('рекламно-сувенирной продукции');
    expect(system).toContain('символ в');
    // Правило E18 (шаги meaning и is) и многоточия в цитате запрещены.
    expect(system).toContain('Шаг 1. Для каждой позиции сначала напиши meaning');
    expect(system).toContain('Разное назначение в is и meaning - foreign');
    expect(system).toContain('без многоточий');
    expect(user).not.toContain('usage');
    for (const word of COMPLAINT_WORDS) expect(system.toLowerCase()).not.toContain(word);
  });
});
