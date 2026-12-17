import { describe, expect, test } from 'bun:test';
import { MemoryPriceRelevanceChecker } from '../../src/kit/adapters/memory/price-relevance';
import {
  MATERIAL_CONFLICT_REASON,
  MODEL_CONFLICT_REASON,
  exactConflictReason,
  filterRelevantPrices,
} from '../../src/agents/order-calc/price-relevance';
import { buildChoiceMessage } from '../../src/agents/order-calc/ask-manager-to-choose';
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

  test('оценка модели exact понижается кодом до analog с причиной', async () => {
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
    expect(graded?.map((item) => [item.row.productName, item.grade])).toEqual([
      ['Кружка керамическая', 'exact'],
      ['Термокружка стальная', 'analog'],
    ]);
    expect(graded?.[1]?.reason).toBe(MATERIAL_CONFLICT_REASON);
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
