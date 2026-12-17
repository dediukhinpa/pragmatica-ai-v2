import { afterEach, describe, expect, test } from 'bun:test';
import { MemoryWorkflowStateStore } from '@business-ai/adapters';
import type { AgentEvent, AgentRunResult } from '@business-ai/core';
import type { SiteExportDeps } from '../../src/agents/site-export/deps';
import { markFillAttempt, markFillWrote } from '../../src/agents/site-export/photo-rows';
import { recordSend } from '../../src/agents/site-export/send-ledger';
import { rememberLastWorkbook } from '../../src/agents/site-export/template-store';
import {
  SITE_FALSE_DONE_EVENT,
  SITE_NOT_SENT_REASONS,
  beginSiteTurn,
  configureSiteFalseDone,
  correctFalseDone,
  guardSiteEvents,
} from '../../src/assembly/site-false-done-guard';

/**
 * Ложный успех (.71): ответы бота со стенда b5 (shifted_columns, send_after_refusal) -
 * «Готово. Файл отправлен.», а книги нет. Состояние - те же записи, что пишут инструменты
 * агента сайта (отметка попытки заполнения, журнал выдач, указатель последней книги).
 */

const SITE = 'site-export';
const THREAD = 'thread-1';
const BOOK = 'book-1';
const LIE = 'Готово. Файл отправлен.';
const FIRST_TURN = 1;
const SECOND_TURN = 2;

let deps = { state: new MemoryWorkflowStateStore() } as unknown as SiteExportDeps;
const events: string[] = [];
const result = (output: string): AgentRunResult => ({
  threadId: THREAD,
  status: 'completed',
  output,
});

function setup(): void {
  deps = { state: new MemoryWorkflowStateStore() } as unknown as SiteExportDeps;
  events.length = 0;
  configureSiteFalseDone({ agentId: SITE, deps, log: (event) => void events.push(event) });
}

afterEach(() => configureSiteFalseDone(undefined));

/** Ход: снимок на входе, действия хода, поправка итога. */
async function turn(
  act: () => Promise<void>,
  output: string,
  spec: { id: string } = { id: SITE },
): Promise<string> {
  const start = await beginSiteTurn(spec, THREAD, undefined);
  await act();
  return (await correctFalseDone(result(output), start, THREAD)).output;
}

const attempt = async (turnNumber: number, wrote = false): Promise<void> => {
  await rememberLastWorkbook(deps, THREAD, BOOK);
  await markFillAttempt(deps, BOOK, turnNumber);
  if (wrote) await markFillWrote(deps, BOOK, turnNumber);
};

describe('слова об успехе без выданного файла', () => {
  test('отказ отправки защитой (ответ стенда b5): «Готово» заменено причиной', async () => {
    setup();
    const output = await turn(() => attempt(FIRST_TURN), LIE);
    expect(output).toBe(`Файл не отправлен: ${SITE_NOT_SENT_REASONS.wroteNothing}`);
    expect(events).toEqual([SITE_FALSE_DONE_EVENT]);
  });

  test('заполнено, но файл не ушёл: причина - отправка не выполнена', async () => {
    setup();
    const output = await turn(
      () => attempt(FIRST_TURN, true),
      'Записал 20 позиций. Готово! Файл отправлен.',
    );
    expect(output).toContain(`Файл не отправлен: ${SITE_NOT_SENT_REASONS.notSent}`);
    expect(output).toContain('Записал 20 позиций.');
    expect(output).not.toMatch(/Готово|отправлен\./u);
  });

  test('файл выдан в этом ходе: ответ не меняется', async () => {
    setup();
    const output = await turn(async () => {
      await attempt(FIRST_TURN, true);
      await recordSend(deps, BOOK, { turnNumber: FIRST_TURN, revision: 1, sends: 1 });
    }, LIE);
    expect(output).toBe(LIE);
    expect(events).toEqual([]);
  });

  test('попытки заполнения в этом ходе не было (прошлый ход): ответ не меняется', async () => {
    setup();
    await attempt(FIRST_TURN);
    const output = await turn(async () => undefined, LIE);
    expect(output).toBe(LIE);
  });

  test('новая попытка во втором ходе снова проверяется', async () => {
    setup();
    await attempt(FIRST_TURN, true);
    const output = await turn(() => attempt(SECOND_TURN), LIE);
    expect(output).toContain('Файл не отправлен');
  });

  test('модель уже честно сказала, что файла нет: ответ не меняется', async () => {
    setup();
    const honest = 'Файл не отправлен: отправка отклонена, книга не заполнена.';
    expect(await turn(() => attempt(FIRST_TURN), honest)).toBe(honest);
  });

  test('ответ без заявки на успех не меняется', async () => {
    setup();
    const question = 'Какой столбец считать ценой?';
    expect(await turn(() => attempt(FIRST_TURN), question)).toBe(question);
  });

  test('другой агент или чужой ход: проверка не вмешивается', async () => {
    setup();
    expect(await turn(() => attempt(FIRST_TURN), LIE, { id: 'order-calc' })).toBe(LIE);
  });

  test('проверка выключена: ответ как есть', async () => {
    setup();
    configureSiteFalseDone(undefined);
    expect(await turn(() => attempt(FIRST_TURN), LIE)).toBe(LIE);
  });

  test('смешанный ответ: «не удалось» не прячет ложное «отправлен»', async () => {
    setup();
    const output = await turn(
      () => attempt(FIRST_TURN, true),
      '5 строк не удалось перенести. Готово, файл отправлен.',
    );
    expect(output).toContain(`Файл не отправлен: ${SITE_NOT_SENT_REASONS.notSent}`);
    expect(output).toContain('5 строк не удалось перенести.');
    expect(output).not.toContain('Готово');
  });

  test('«подготовил таблицу, но отправить не удалось»: не трогается', async () => {
    setup();
    const honest = 'Подготовил таблицу, но отправить не удалось.';
    expect(await turn(() => attempt(FIRST_TURN, true), honest)).toBe(honest);
  });

  test('честное «Файл не отправлен: …» остаётся, ложное «Готово» убирается', async () => {
    setup();
    const output = await turn(
      () => attempt(FIRST_TURN),
      'Файл не отправлен: нет цен. Готово, файл отправлен.',
    );
    expect(output).toContain('Файл не отправлен: нет цен.');
    expect(output).not.toContain('Готово');
    expect(output).toContain(SITE_NOT_SENT_REASONS.wroteNothing);
  });

  test('файл выдан в этом ходе, в ответе «Готово»: ответ не меняется', async () => {
    setup();
    const said = 'Подготовил книгу. Готово, файл отправлен.';
    const output = await turn(async () => {
      await attempt(FIRST_TURN, true);
      await recordSend(deps, BOOK, { turnNumber: FIRST_TURN, revision: 1, sends: 1 });
    }, said);
    expect(output).toBe(said);
  });

  async function streamed(act: () => Promise<void>, text: string): Promise<AgentEvent[]> {
    const start = beginSiteTurn({ id: SITE }, THREAD, undefined);
    async function* source(): AsyncGenerator<AgentEvent> {
      await act();
      yield { type: 'tool_end', toolCallId: 't1', name: 'send', ok: false, summary: '' };
      yield { type: 'text_delta', text };
      yield { type: 'done', result: result(text) };
    }
    const seen: AgentEvent[] = [];
    for await (const event of guardSiteEvents(source(), start, THREAD)) seen.push(event);
    return seen;
  }

  test('поток: ложная фраза не уходит ни в дельтах, ни в итоге', async () => {
    setup();
    const seen = await streamed(() => attempt(FIRST_TURN), LIE);
    expect(seen.some((event) => event.type === 'text_delta')).toBe(false);
    const done = seen.at(-1);
    expect(done?.type === 'done' ? done.result.output : '').toContain('Файл не отправлен');
  });

  test('поток: честный ход выдаёт удержанные куски как есть', async () => {
    setup();
    const seen = await streamed(async () => {
      await attempt(FIRST_TURN, true);
      await recordSend(deps, BOOK, { turnNumber: FIRST_TURN, revision: 1, sends: 1 });
    }, LIE);
    expect(seen.filter((event) => event.type === 'text_delta')).toHaveLength(1);
  });
});
