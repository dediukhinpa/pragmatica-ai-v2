import { describe, expect, test } from 'bun:test';
import type { ConversationHistoryHit, HistoryMessage } from '@business-ai/core';
import { SEAL_HISTORY_QUERY, readSealConfirmations } from '../../src/seal-confirmations';
import {
  sealConfirmation,
  sealProposal,
  sealReplyKey,
  sealRequestDecision,
  sellerSealRemovalRequested,
} from '../../src/seal-request-intent';
import type { TurnCaptionSource } from '../../src/turn-captions';

/**
 * Ответ «да» на вопрос агента «Убрать «М.П.» у поставщика?» засчитывается как просьба (раньше
 * отклонялся - агент спрашивал снова). Пара «вопрос - ответ» - соседние реплики истории треда.
 */

const NOW = new Date('2026-12-11T08:00:00Z');
const QUESTION = 'В шаблоне у поставщика стоит «М.П.». Убрать «М.П.» у поставщика?';

function at(minutesAgo: number): Date {
  return new Date(NOW.getTime() - minutesAgo * 60_000);
}
function agent(text: string, minutesAgo: number): HistoryMessage {
  return { role: 'agent', text, at: at(minutesAgo) };
}
function user(text: string, minutesAgo: number): HistoryMessage {
  return { role: 'user', text, at: at(minutesAgo) };
}
/** Источник истории: заданные находки; запросы запоминаются. */
function source(hits: ConversationHistoryHit[], queries: string[] = []): TurnCaptionSource {
  return {
    clock: { now: () => NOW },
    history: {
      async search(query) {
        queries.push(query.query);
        return hits;
      },
    },
  };
}
const hit = (
  message: HistoryMessage,
  before: HistoryMessage[] = [],
  after: HistoryMessage[] = [],
): ConversationHistoryHit => ({ message, before, after, score: 1 });

describe('sealProposal: вопрос агента', () => {
  test.each([
    [QUESTION, 'remove'],
    ['Можно подготовить договор без «М.П.» поставщика?', 'remove'],
    ['Удалить отметку М.П. на стороне поставщика в спецификации?', 'remove'],
    ['Вернуть «М.П.» поставщика?', 'keep'],
    ['Убрать «М.П.» у поставщика или оставить?', undefined],
    ['Убрать «М.П.» у нас?', undefined],
    ['Почему вы убрали «М.П.»?', undefined],
    ['Убрала «М.П.» у поставщика.', undefined],
    ['Отправить договор на согласование?', undefined],
  ] as const)('%s -> %s', (text, expected) => {
    expect(sealProposal(text)).toBe(expected);
  });
});

describe('sealConfirmation: ответ сотрудника', () => {
  test.each([
    ['да', 'remove'],
    ['Да, убери', 'remove'],
    ['убирай', 'remove'],
    ['убери её', 'remove'],
    ['да, пожалуйста', 'remove'],
    ['ок', 'remove'],
    ['нет', 'keep'],
    ['не убирай', 'keep'],
    ['нет, оставь', 'keep'],
    ['да, но сначала поменяй цену', undefined],
    ['давай завтра', undefined],
    ['да, у нас', undefined],
    ['что?', undefined],
  ] as const)('%s -> %s', (reply, expected) => {
    expect(sealConfirmation(reply, 'remove')).toBe(expected);
  });

  test('без вопроса-предложения ответ ничего не решает', () => {
    expect(sealConfirmation('да', undefined)).toBeUndefined();
    expect(sealConfirmation('да', 'unclear')).toBeUndefined();
    expect(sealConfirmation('да', 'keep')).toBe('keep');
  });
});

describe('readSealConfirmations', () => {
  test('вопрос агента и следующая реплика сотрудника - пара', async () => {
    const queries: string[] = [];
    const found = await readSealConfirmations(
      source([hit(agent(QUESTION, 3), [], [user('Да, убери', 2)])], queries),
      'bot/u-1',
    );
    expect(found.get(sealReplyKey('да, убери'))).toBe('remove');
    expect(queries).toEqual([SEAL_HISTORY_QUERY]);
  });

  test('найдена реплика сотрудника: вопрос - предыдущая реплика агента', async () => {
    const found = await readSealConfirmations(
      source([hit(user('убирай', 2), [user('собери договор', 9), agent(QUESTION, 3)])]),
      'bot/u-1',
    );
    expect(found.get('убирай')).toBe('remove');
  });

  test('реплика после чужого вопроса, перед ответом - сотрудник: не пара', async () => {
    const found = await readSealConfirmations(
      source([
        hit(agent('Отправить договор на согласование?', 5), [], [user('да', 4)]),
        hit(user('да', 4), [user('убери М.П.?', 6)]),
      ]),
      'bot/u-1',
    );
    expect(found.has('да')).toBe(false);
  });

  test('после вопроса агента снова агент - ответа нет', async () => {
    const found = await readSealConfirmations(
      source([hit(agent(QUESTION, 5), [], [agent('Да.', 4)])]),
      'bot/u-1',
    );
    expect(found.size).toBe(0);
  });

  test('одинаковый ответ на разные вопросы: решает более поздний', async () => {
    const found = await readSealConfirmations(
      source([
        hit(agent('Отправить договор на согласование?', 5), [], [user('да', 4)]),
        hit(agent(QUESTION, 30), [], [user('да', 29)]),
      ]),
      'bot/u-1',
    );
    expect(found.has('да')).toBe(false);
  });

  test('нет истории, нет треда, сбой поиска - пусто', async () => {
    expect((await readSealConfirmations(undefined, 'bot/u-1')).size).toBe(0);
    expect((await readSealConfirmations(source([]), undefined)).size).toBe(0);
    const failing: TurnCaptionSource = {
      clock: { now: () => NOW },
      history: {
        async search() {
          throw new Error('нет базы');
        },
      },
    };
    expect((await readSealConfirmations(failing, 'bot/u-1')).size).toBe(0);
  });
});

describe('sellerSealRemovalRequested с ответами на вопрос агента', () => {
  const yes = new Map([[sealReplyKey('да'), 'remove' as const]]);

  test('«да» на вопрос агента - просьба; без вопроса - нет (замкнутого круга нет)', () => {
    expect(sellerSealRemovalRequested(['а можно без печати?', 'да'], yes)).toBe(true);
    expect(sellerSealRemovalRequested(['а можно без печати?', 'да'])).toBe(false);
  });

  test('решает последняя реплика: «верни» после «да» отменяет, «да» после «верни» - нет', () => {
    expect(sellerSealRemovalRequested(['да', 'верни М.П.', 'да'], yes)).toBe(true);
    expect(sellerSealRemovalRequested(['да', 'верни М.П. поставщику'], yes)).toBe(false);
  });

  test('неясная реплика про М.П. и «верни как было» сбрасывают прежнюю просьбу', () => {
    expect(sellerSealRemovalRequested(['убери М.П. у поставщика', 'верни как было'])).toBe(false);
    expect(
      sellerSealRemovalRequested(['убери М.П. у поставщика', 'у них печать есть, оказывается']),
    ).toBe(false);
    expect(sellerSealRemovalRequested(['убери М.П. у поставщика', 'и дату поставь'])).toBe(true);
    expect(sealRequestDecision('у поставщика нет печати')).toBe('unclear');
  });
});
