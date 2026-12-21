import { describe, expect, test } from 'bun:test';
import { COMPANY_CONTEXT } from '../../src/kit/domain/company-context';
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
    // .84 F2: строку области работы заменило описание компании.
    expect(system).toContain(COMPANY_CONTEXT);
    expect(system).toContain('символ в');
    // Правило E18 (шаги meaning и is) и многоточия в цитате запрещены.
    expect(system).toContain('Шаг 1. Для каждой позиции сначала напиши meaning');
    expect(system).toContain('Разное назначение в is и meaning - foreign');
    expect(system).toContain('без многоточий');
    // v8 (E26): is называет назначение, нет назначения в text - берётся из ctx.
    expect(system).toContain('is ОБЯЗАТЕЛЬНО называет назначение');
    expect(system).toContain('возьми его из ctx');
    expect(system).toContain('общее назначение - куда их крепят');
    expect(user).not.toContain('usage');
    // Слова самого описания владельца не проверяем: только остальной текст подсказки.
    const rest = system.replace(COMPANY_CONTEXT, '').toLowerCase();
    for (const word of COMPLAINT_WORDS) expect(rest).not.toContain(word);
  });

  /** Шлюз-заглушка: запоминает модель каждого вызова. */
  function setup(value: unknown, options: { fail?: boolean; now?: () => number } = {}) {
    const models: string[] = [];
    const events: string[] = [];
    let reads = 0;
    const gateway = {
      complete: async (request: { model: string }) => {
        models.push(request.model);
        return { content: '{"results":[]}', stopReason: 'end_turn' };
      },
    };
    const state = {
      get: async (): Promise<unknown> => {
        reads += 1;
        if (options.fail === true) throw new Error('state down');
        return value;
      },
    };
    const checker = new ModelCandidateVerdictChecker(gateway as never, 'current', {
      setting: { state, log: (event) => events.push(event), now: options.now },
    });
    const run = () =>
      checker.check(
        {
          positions: [
            { p: 1, subject: 'лампа', traits: [], candidates: [{ key: 'c1', text: 'a' }] },
          ],
        },
        { signal: new AbortController().signal },
      );
    return { checker, run, models, events, reads: () => reads };
  }

  test('E26: нет записи - нынешняя модель, события нет', async () => {
    const t = setup(undefined);
    await t.run();
    expect(t.models).toEqual(['current']);
    expect(t.checker.modelName()).toBe('current');
    expect(t.events).toEqual([]);
  });

  test('E26: запись есть - уходит указанная модель; читается не чаще раза в 5 минут', async () => {
    let clock = 1_000;
    const t = setup({ model: 'chosen-model' }, { now: () => clock });
    await t.run();
    await t.run();
    expect(t.models).toEqual(['chosen-model', 'chosen-model']);
    expect(t.reads()).toBe(1);
    expect(t.checker.modelName()).toBe('chosen-model');
    clock += 5 * 60 * 1000;
    await t.run();
    expect(t.reads()).toBe(2);
  });

  test('E26: кривая запись - нынешняя модель и событие info', async () => {
    const bad = setup({ model: '' });
    await bad.run();
    const other = setup('chosen-model');
    await other.run();
    expect(bad.models).toEqual(['current']);
    expect(other.models).toEqual(['current']);
    expect(bad.events).toEqual(['candidate_verdict_model_invalid']);
  });

  test('E26: сбой чтения настройки - нынешняя модель, без события', async () => {
    const t = setup(undefined, { fail: true });
    await t.run();
    expect(t.models).toEqual(['current']);
    expect(t.events).toEqual([]);
  });
});
