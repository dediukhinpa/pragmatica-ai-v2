import { describe, expect, test } from 'bun:test';
import type { ConversationHistoryHit, HistoryMessage } from '@business-ai/core';
import { SEAL_HISTORY_QUERY, readSealConfirmations } from '../../src/seal-confirmations';
import {
  sealConfirmation,
  sealProposal,
  sealReplyKey,
  sealRequestDecision,
  sellerSealRemovalRequested,
  type SealConfirmation,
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

/** Решения найденных ответов по тексту ответа (для проверок). */
function decisionsOf(found: readonly SealConfirmation[], reply: string): unknown[] {
  return found.filter((c) => c.reply === sealReplyKey(reply)).map((c) => c.decision);
}

/** Служебная строка хода с файлом (синтетика). */
const FILE_LINE = 'Сотрудник прислал файл «шаблон.docx», путь intake/шаблон.docx';

describe('readSealConfirmations', () => {
  test('перед вопросом ход с файлом: привязка к подписи, «да» засчитывается', async () => {
    const before = user(`Собери NDA по шаблону\n\n${FILE_LINE}`, 4);
    const found = await readSealConfirmations(
      source([hit(agent(QUESTION, 3), [before], [user('да', 2)])]),
      'bot/u-1',
    );
    expect(found).toEqual([
      { reply: 'да', previous: sealReplyKey('Собери NDA по шаблону'), decision: 'remove' },
    ]);
    // Строки текста сотрудника: подпись файла, затем ответ.
    expect(sellerSealRemovalRequested(['собери nda по шаблону', 'да'], found)).toBe(true);
  });

  test('перед вопросом файл без подписи: без привязки, только последний ответ', async () => {
    const found = await readSealConfirmations(
      source([hit(agent(QUESTION, 3), [user(FILE_LINE, 4)], [user('да', 2)])]),
      'bot/u-1',
    );
    expect(found).toEqual([{ reply: 'да', previous: undefined, decision: 'remove' }]);
    expect(sellerSealRemovalRequested(['собери договор', 'да'], found)).toBe(true);
    expect(sellerSealRemovalRequested(['да', 'верни М.П.', 'спасибо'], found)).toBe(false);
  });

  test('ответ - ход с файлом: решает подпись; файл без подписи ответом не считается', async () => {
    const withCaption = await readSealConfirmations(
      source([hit(agent(QUESTION, 3), [user('собери договор', 4)], [user(`да\n${FILE_LINE}`, 2)])]),
      'bot/u-1',
    );
    expect(withCaption).toEqual([{ reply: 'да', previous: 'собери договор', decision: 'remove' }]);
    const bare = await readSealConfirmations(
      source([hit(agent(QUESTION, 3), [user('собери договор', 4)], [user(FILE_LINE, 2)])]),
      'bot/u-1',
    );
    expect(bare).toEqual([]);
  });

  test('вопрос и ответ - пара, привязанная к реплике перед вопросом', async () => {
    const queries: string[] = [];
    const found = await readSealConfirmations(
      source(
        [hit(agent(QUESTION, 3), [user('Собери договор', 4)], [user('Да, убери', 2)])],
        queries,
      ),
      'bot/u-1',
    );
    expect(found).toEqual([
      { reply: sealReplyKey('да, убери'), previous: 'собери договор', decision: 'remove' },
    ]);
    expect(queries).toEqual([SEAL_HISTORY_QUERY]);
  });

  test('найдена реплика сотрудника: вопрос - предыдущая реплика агента', async () => {
    const found = await readSealConfirmations(
      source([hit(user('убирай', 2), [agent(QUESTION, 3)])]),
      'bot/u-1',
    );
    expect(found).toEqual([{ reply: 'убирай', previous: undefined, decision: 'remove' }]);
  });

  test('одна пара из двух находок: берётся та, где есть реплика перед вопросом', async () => {
    const found = await readSealConfirmations(
      source([
        hit(user('да', 2), [agent(QUESTION, 3)]),
        hit(agent(QUESTION, 3), [user('собери нда', 4)], [user('да', 2)]),
      ]),
      'bot/u-1',
    );
    expect(found).toEqual([{ reply: 'да', previous: 'собери нда', decision: 'remove' }]);
  });

  test('ответ без привязки, после которого сотрудник ещё писал, не засчитывается', async () => {
    const found = await readSealConfirmations(
      source([
        hit(user('да', 9), [agent(QUESTION, 10)], [agent('Убрала.', 8)]),
        hit(user('верни М.П.', 5), [agent('Убрала.', 8)]),
      ]),
      'bot/u-1',
    );
    expect(decisionsOf(found, 'да')).toEqual([]);
  });

  test('«да» после «да» хранится одной строкой: без привязки, только последний', async () => {
    const thread = [user('да', 5), agent(QUESTION, 4), user('да', 3)];
    const latest = await readSealConfirmations(
      source([hit(agent(QUESTION, 4), [thread[0]!], [thread[2]!])]),
      'bot/u-1',
    );
    expect(latest).toEqual([{ reply: 'да', previous: undefined, decision: 'remove' }]);
    const older = await readSealConfirmations(
      source([
        hit(agent(QUESTION, 4), [thread[0]!], [thread[2]!]),
        hit(user('верни М.П.', 1), [agent('Убрала.', 2)]),
      ]),
      'bot/u-1',
    );
    expect(older).toEqual([]);
  });

  test('реплика после чужого вопроса, перед ответом - сотрудник: не пара', async () => {
    const found = await readSealConfirmations(
      source([
        hit(agent('Отправить договор на согласование?', 5), [], [user('да', 4)]),
        hit(user('да', 4), [user('убери М.П.?', 6)]),
      ]),
      'bot/u-1',
    );
    expect(decisionsOf(found, 'да')).toEqual([]);
  });

  test('после вопроса агента снова агент - ответа нет', async () => {
    const found = await readSealConfirmations(
      source([hit(agent(QUESTION, 5), [], [agent('Да.', 4)])]),
      'bot/u-1',
    );
    expect(found).toEqual([]);
  });

  test('нет истории, нет треда, сбой поиска - пусто', async () => {
    expect(await readSealConfirmations(undefined, 'bot/u-1')).toEqual([]);
    expect(await readSealConfirmations(source([]), undefined)).toEqual([]);
    const failing: TurnCaptionSource = {
      clock: { now: () => NOW },
      history: {
        async search() {
          throw new Error('нет базы');
        },
      },
    };
    expect(await readSealConfirmations(failing, 'bot/u-1')).toEqual([]);
  });
});

describe('sellerSealRemovalRequested с ответами на вопрос агента', () => {
  const after = (previous: string | undefined): SealConfirmation[] => [
    { reply: 'да', previous, decision: 'remove' },
  ];

  test('«да» на вопрос агента - просьба; без вопроса - нет (замкнутого круга нет)', () => {
    const lines = ['а можно без печати?', 'да'];
    expect(sellerSealRemovalRequested(lines, after('а можно без печати?'))).toBe(true);
    expect(sellerSealRemovalRequested(lines, after(undefined))).toBe(true);
    expect(sellerSealRemovalRequested(lines)).toBe(false);
  });

  test('ответ привязан к своей реплике: такое же «да» в другом месте - не ответ', () => {
    const lines = ['собери договор', 'да', 'верни М.П.', 'да'];
    // Ответ - «да» после «собери договор»; последнее «да» - на другой вопрос.
    expect(sellerSealRemovalRequested(lines, after('собери договор'))).toBe(false);
    // Без привязки - только последняя строка.
    expect(sellerSealRemovalRequested(['да', 'спасибо'], after(undefined))).toBe(false);
    expect(sellerSealRemovalRequested(['да', 'верни М.П.', 'спасибо'], after(undefined))).toBe(
      false,
    );
    expect(sellerSealRemovalRequested(['да', 'верни М.П. поставщику'], after(undefined))).toBe(
      false,
    );
  });

  test('ответ «нет» на «убрать?» - оставить; «да» на «вернуть?» после просьбы - отмена', () => {
    const keep: SealConfirmation[] = [{ reply: 'да', previous: 'ок', decision: 'keep' }];
    expect(sellerSealRemovalRequested(['убери М.П. у поставщика', 'ок', 'да'], keep)).toBe(false);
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
