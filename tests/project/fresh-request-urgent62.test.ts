import { describe, expect, test } from 'bun:test';
import { createToolContext, type ToolContext } from '@business-ai/core';
import { activeRequestBlock } from '../../src/agents/order-calc/active-request';
import { buildShortlist } from '../../src/agents/order-calc/build-shortlist';
import { appendClarification } from '../../src/agents/order-calc/request-clarifications';
import { saveIntakeRequest } from '../../src/agents/order-calc/save-intake-request';
import { excludedLine } from '../../src/agents/order-calc/shortlist-message';
import { ORDER_CALC_PROMPT } from '../../src/agents/order-calc/prompt';
import { leadFindingsOf } from '../../src/lead-time-extract';
import { orderTermsOf } from '../../src/order-terms-extract';
import { buildOrderDeps } from '../agents/order-support';

/** Жалоба .60 (urgent-62): самостоятельный запрос - новая заявка, чужие условия не наследуются. */

const DAY_MS = 86_400_000;
const ctx = (turnNumber: number): ToolContext =>
  createToolContext({
    threadId: 'bot/u62',
    agentId: 'test-agent',
    operationId: `op-${turnNumber}`,
    turnNumber,
  });

/** Что модель передаёт по фразе «найди 5 поставщиков <товар>»: только слова сообщения. */
const intakeOf = (name: string) => ({ source: 'text' as const, items: [{ name }] });

describe('самостоятельный поиск - новая заявка', () => {
  for (const phrase of ['найди 5 поставщиков ваз', 'найди 5 поставщиков вязаных изделий']) {
    const product = phrase.replace('найди 5 поставщиков ', '');
    test(`«${phrase}»: повтор в другой реплике - другая заявка без старых условий`, async () => {
      const deps = await buildOrderDeps({ request: null });
      const old = await saveIntakeRequest.execute(intakeOf(product), deps, ctx(1));
      await appendClarification(deps, old.requestId, 'под заказ с логотипом');
      const fresh = await saveIntakeRequest.execute(intakeOf(product), deps, ctx(2));
      expect(fresh.requestId).not.toBe(old.requestId);
      expect(fresh.duplicate).toBe(false);
      const built = await buildShortlist.execute({ requestId: fresh.requestId }, deps, ctx(2));
      expect(built.supplyKind).toEqual({ kind: 'stock', basis: 'default' });
      const block = await activeRequestBlock(deps, 'bot/u62');
      expect(block?.text).toContain(fresh.requestId);
    });

    test(`«${phrase}»: повтор на следующий день - новая заявка (TTL)`, async () => {
      const deps = await buildOrderDeps({ request: null });
      const first = await saveIntakeRequest.execute(intakeOf(product), deps, ctx(1));
      deps.clock.advance(DAY_MS);
      const next = await saveIntakeRequest.execute(intakeOf(product), deps, ctx(1));
      expect(next.requestId).not.toBe(first.requestId);
    });

    test(`«${phrase}»: повтор того же хода остаётся той же заявкой`, async () => {
      const deps = await buildOrderDeps({ request: null });
      const first = await saveIntakeRequest.execute(intakeOf(product), deps, ctx(3));
      const retry = await saveIntakeRequest.execute(intakeOf(product), deps, ctx(3));
      expect(retry.requestId).toBe(first.requestId);
    });
  }

  test('.84i: живой вопрос о строках прайса в том же треде новой заявке не мешает', async () => {
    const deps = await buildOrderDeps({ request: null });
    const question = { turn: 1, file: 'прайс', note: 'чужая запись' };
    await deps.state.put('prices:row-question', 'bot/u62', question);
    const old = await saveIntakeRequest.execute(intakeOf('вазы'), deps, ctx(1));
    const fresh = await saveIntakeRequest.execute(intakeOf('стаканы'), deps, ctx(2));
    expect(fresh.requestId).not.toBe(old.requestId);
    expect(await deps.state.get('prices:row-question', 'bot/u62')).toEqual(question);
  });

  test('«1 и 2 не подходят, найди ещё»: чужих отказов новая заявка не наследует', async () => {
    const deps = await buildOrderDeps({ request: null });
    const old = await saveIntakeRequest.execute(intakeOf('вазы'), deps, ctx(1));
    const feedback = await saveIntakeRequest.execute(
      { source: 'text', requestId: old.requestId, rejectedNumbers: [1, 2] },
      deps,
      ctx(2),
    );
    expect(feedback.requestId).toBe(old.requestId);
    const fresh = await saveIntakeRequest.execute(intakeOf('вазы'), deps, ctx(3));
    expect(fresh.requestId).not.toBe(old.requestId);
    expect(fresh.excluded).toBeUndefined();
  });

  test('промпт: новая заявка, возврат по отсылке, строка-предложение', () => {
    const text = ORDER_CALC_PROMPT;
    expect(text).toContain('ВСЕГДА НОВАЯ заявка');
    expect(text).toContain('вернуться к ней?');
    expect(text).not.toContain('Тот же товар - продолжай её без вопроса');
  });
});

describe('подтверждение отказа', () => {
  test('«Учёл: … исключены»', () => {
    expect(excludedLine(['А', 'Б'])).toBe('Учёл: А, Б исключены.');
    expect(excludedLine(['А'])).toBe('Учёл: А исключён.');
  });
});

describe('мусорные цитаты с сайтов', () => {
  test('залоговый срок - не срок поставки', () => {
    expect(leadFindingsOf(['Залоговый срок 7 дней'])).toEqual([]);
  });
  test('заголовок-вопрос не минимальный заказ', () => {
    expect(orderTermsOf(['2.Какие минимальные тиражи?']).minOrder).toBeUndefined();
  });
  test('порог бесплатной доставки не минимальный заказ', () => {
    const terms = orderTermsOf(['Бесплатная доставка при заказе от 50 000 руб.']);
    expect(terms.minOrder).toBeUndefined();
  });
  test('настоящий минимальный заказ остаётся', () => {
    expect(orderTermsOf(['Минимальная сумма заказа 5000 руб.']).minOrder).toContain('5000');
  });
});
