import { describe, expect, test } from 'bun:test';
import { MemoryPriceRelevanceChecker } from '../../src/kit/adapters/memory/price-relevance';
import { filterRelevantPrices } from '../../src/agents/order-calc/price-relevance';
import {
  UNCHECKED_BLOCK_TITLE,
  buildChoiceMessage,
} from '../../src/agents/order-calc/ask-manager-to-choose';
import { appendClarification } from '../../src/agents/order-calc/request-clarifications';
import { saveIntakeRequest } from '../../src/agents/order-calc/save-intake-request';
import { createToolContext } from '@business-ai/core';
import { ORDER_CALC_MAIL_PROMPT, ORDER_CALC_PROMPT } from '../../src/agents/order-calc/prompt';
import type { ShortlistProposal } from '../../src/kit/domain/shortlist';
import { CTX } from '../agents/support';
import { buildOrderDeps } from '../agents/order-support';

/** Срочная правка 64: ответы бота заявок на живой переписке. Все названия синтетические. */

describe('цена конкретного товара и «тот же товар» (пп. 1-2, 5)', () => {
  test('промпт: вопрос о цене - короткий ответ, шорт-лист только по просьбе', () => {
    for (const prompt of [ORDER_CALC_PROMPT, ORDER_CALC_MAIL_PROMPT]) {
      expect(prompt).toContain('Прямой вопрос о цене конкретного товара');
      expect(prompt).toContain('цена, тираж, источник');
      expect(prompt).toContain('в источниках цены на <товар> нет');
      expect(prompt).toContain('«похожий товар»');
    }
  });

  // .83: проверок «другая модель / другой материал» кодом (`exactConflictReason`) нет: модель и
  // материал - признаки позиции, их оценивает модель. Ответ модели код не перебивает.
  test('ответ модели не перебивается кодом: exact остаётся, wrong уходит', async () => {
    const deps = await buildOrderDeps({ request: null });
    deps.priceRelevance = new MemoryPriceRelevanceChecker((input) => ({
      results: input.items.map((item) => ({
        item: item.item,
        grades: item.names.map(({ key, name }) => ({
          key,
          grade: name.includes('Пакет') ? 'wrong' : 'exact',
          reason: 'модель сказала',
        })),
      })),
    }));
    const row = (productName: string) => ({
      supplierId: 's1',
      productName,
      price: 100,
      currency: 'RUB',
      date: '2026-01-01',
    });
    const [graded] = await filterRelevantPrices(deps, CTX, [
      {
        position: 'керамические кружки',
        rows: [row('Кружка керамическая'), row('Кружка стальная'), row('Пакет бумажный')],
      },
    ]);
    // Материал строки кодом не сверяется: стальная остаётся с оценкой модели, `wrong` уходит.
    expect(graded?.map((item) => [item.row.productName, item.grade])).toEqual([
      ['Кружка керамическая', 'exact'],
      ['Кружка стальная', 'exact'],
    ]);
  });
});

describe('«Учёл: ... исключены» (п. 4)', () => {
  test('пустая выдача после отказов тоже называет исключённых', () => {
    const proposal: ShortlistProposal = {
      requestId: 'req-1',
      version: 'v1',
      createdAt: '2026-12-17T10:00:00.000Z',
      managerThreadId: 'bot/u1',
      entries: [],
      truncated: 0,
      sources: [],
      excludedNames: ['Поставщик А', 'Поставщик Б'],
    };
    const text = buildChoiceMessage(proposal).text;
    expect(text).toContain('Учёл: Поставщик А, Поставщик Б исключены.');
  });
});

describe('номера отказов относятся к активной заявке (п. 3)', () => {
  test('промпт не отсылает «не подходят» к прежней заявке', () => {
    for (const prompt of [ORDER_CALC_PROMPT, ORDER_CALC_MAIL_PROMPT]) {
      expect(prompt).not.toContain('«по той заявке», «ещё», «не подходят»');
      expect(prompt).toContain('Какая заявка -\n  не спрашивай');
    }
  });
});

const ctxOf = (turn: number) =>
  createToolContext({
    threadId: 'bot/u64',
    agentId: 'test-agent',
    operationId: `op-${turn}`,
    turnNumber: turn,
  });

describe('самостоятельный запрос не продолжает прежнюю заявку', () => {
  test('requestId вместе с позициями - новая заявка без старых условий и отказов', async () => {
    const deps = await buildOrderDeps({ request: null });
    const intake = (extra: object, turn: number) =>
      saveIntakeRequest.execute({ source: 'text', ...extra }, deps, ctxOf(turn));
    const old = await intake({ items: [{ name: 'вязаные изделия с логотипом' }] }, 1);
    await appendClarification(deps, old.requestId, 'под заказ, логотип');
    await intake({ requestId: old.requestId, rejectedNumbers: [1] }, 2);
    // «сделай шорт-лист поставщиков вязаных изделий из Битрикса»: модель ошиблась с requestId.
    const next = await intake(
      { requestId: old.requestId, items: [{ name: 'вязаные изделия' }] },
      3,
    );
    expect(next.requestId).not.toBe(old.requestId);
    expect(next.duplicate).toBe(false);
    expect(next.excluded).toBeUndefined();
  });

  test('промпт: признак самостоятельного запроса шире «найди/подбери»', () => {
    for (const prompt of [ORDER_CALC_PROMPT, ORDER_CALC_MAIL_PROMPT]) {
      for (const word of ['«сделай»', '«собери»', '«составь»', '«нужен»']) {
        expect(prompt).toContain(word);
      }
      expect(prompt).toContain('в новую не переноси');
    }
  });
});

describe('поставщики с непроверенными товарами - отдельный блок', () => {
  const entry = (n: number, unchecked: boolean) => ({
    supplierId: `s${n}`,
    name: `Поставщик ${n}`,
    sources: ['knowledge' as const],
    score: 1,
    references: [],
    ...(unchecked ? { goodsUnchecked: true as const } : {}),
  });
  const proposalOf = (entries: ShortlistProposal['entries']): ShortlistProposal => ({
    requestId: 'req-1',
    version: 'v1',
    createdAt: '2026-12-17T10:00:00.000Z',
    managerThreadId: 'bot/u64',
    entries,
    truncated: 0,
    sources: [],
  });

  test('проверенные первыми, непроверенные под заголовком, нумерация сквозная', () => {
    const text = buildChoiceMessage(
      proposalOf([entry(1, false), entry(2, true), entry(3, true)]),
      false,
    ).text;
    const title = text.indexOf(UNCHECKED_BLOCK_TITLE);
    expect(title).toBeGreaterThan(text.indexOf('1. Поставщик: Поставщик 1'));
    expect(title).toBeLessThan(text.indexOf('2. Поставщик: Поставщик 2'));
    expect(text.indexOf('3. Поставщик: Поставщик 3')).toBeGreaterThan(title);
  });

  test('без непроверенных заголовка нет', () => {
    const text = buildChoiceMessage(proposalOf([entry(1, false), entry(2, false)]), false).text;
    expect(text).not.toContain(UNCHECKED_BLOCK_TITLE);
  });
});
