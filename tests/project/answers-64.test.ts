import { describe, expect, test } from 'bun:test';
import { MemoryPriceRelevanceChecker } from '../../src/kit/adapters/memory/price-relevance';
import {
  MATERIAL_CONFLICT_REASON,
  MODEL_CONFLICT_REASON,
  exactConflictReason,
  filterRelevantPrices,
} from '../../src/agents/order-calc/price-relevance';
import { otherMaterial } from '../../src/kit/domain/product-related';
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

  test('другая модель при названной серии - не «тот же товар»', () => {
    const position = 'Клатч Multitask 2';
    expect(exactConflictReason(position, undefined, 'Клатч KT-275 чёрный')).toBe(
      MODEL_CONFLICT_REASON,
    );
    expect(exactConflictReason(position, undefined, 'Клатч KT-290')).toBe(MODEL_CONFLICT_REASON);
    expect(exactConflictReason(position, undefined, 'Клатч Multitask 2 чёрный')).toBeNull();
    expect(exactConflictReason(position, undefined, 'Клатч Multitask KT-275')).toBeNull();
    // Строка без модели не понижается; позиция без серии - тоже.
    expect(exactConflictReason(position, undefined, 'Клатч дорожный')).toBeNull();
    expect(exactConflictReason('Клатч', undefined, 'Клатч KT-275')).toBeNull();
  });

  test('названная в позиции модель должна совпасть с моделью строки', () => {
    expect(exactConflictReason('Сумка WB-100', undefined, 'Сумка WB-100 серая')).toBeNull();
    expect(exactConflictReason('Сумка WB-100', undefined, 'Сумка WB-200')).toBe(
      MODEL_CONFLICT_REASON,
    );
  });

  test('материал из запроса: другой материал строки - не «тот же товар»', () => {
    const steel = 'Термокружка из нержавеющей стали';
    expect(exactConflictReason('керамические кружки', undefined, steel)).toBe(
      MATERIAL_CONFLICT_REASON,
    );
    expect(exactConflictReason('кружки', 'материал: керамика', 'Кружка эмалированная')).toBe(
      MATERIAL_CONFLICT_REASON,
    );
    const same = 'Кружка керамическая 350';
    expect(exactConflictReason('керамические кружки', undefined, same)).toBeNull();
    // Материал строки не назван или не назван в запросе - не конфликт.
    expect(exactConflictReason('керамические кружки', undefined, 'Кружка 350 мл')).toBeNull();
    expect(exactConflictReason('кружки', undefined, 'Кружка стальная')).toBeNull();
  });

  test('другой материал: строка с оценкой модели exact не остаётся в выдаче', async () => {
    const deps = await buildOrderDeps({ request: null });
    deps.priceRelevance = new MemoryPriceRelevanceChecker((input) => ({
      results: input.items.map((item) => ({
        item: item.item,
        grades: item.names.map(({ key }) => ({ key, grade: 'exact', reason: 'модель сказала' })),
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
        rows: [row('Кружка керамическая'), row('Термокружка стальная')],
      },
    ]);
    // Другой материал - строка не показывается вовсе (ни «тот же», ни «похожий товар»).
    expect(graded?.map((item) => [item.row.productName, item.grade])).toEqual([
      ['Кружка керамическая', 'exact'],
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

describe('эмалированная посуда для «керамических кружек» (п. 2 срочной 66)', () => {
  test('эмаль не керамика: строка отсеивается и как analog', async () => {
    const deps = await buildOrderDeps({ request: null });
    deps.priceRelevance = new MemoryPriceRelevanceChecker((input) => ({
      results: input.items.map((item) => ({
        item: item.item,
        grades: item.names.map(({ key }) => ({ key, grade: 'analog', reason: 'модель' })),
      })),
    }));
    const row = (productName: string) => ({
      supplierId: 's1',
      productName,
      price: 213.72,
      currency: 'RUB',
      date: '2026-01-01',
    });
    const [graded] = await filterRelevantPrices(deps, CTX, [
      {
        position: 'керамические кружки',
        rows: [row('Кружка эмалированная 400 мл'), row('Кружка фарфоровая 350 мл')],
      },
    ]);
    expect(graded?.map((item) => item.row.productName)).toEqual(['Кружка фарфоровая 350 мл']);
  });

  test('отсев по справочнику вида товара знает эмаль и сталь', () => {
    expect(otherMaterial('керамические кружки', 'Кружка эмалированная')).toBe(true);
    expect(otherMaterial('керамические кружки', 'Термокружка стальная')).toBe(true);
    expect(otherMaterial('керамические кружки', 'Кружка фарфоровая')).toBe(false);
  });
});
