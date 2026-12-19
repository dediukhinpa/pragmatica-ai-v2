import { describe, expect, test } from 'bun:test';

import { searchKnowledgeSuppliers } from '../../src/agents/order-calc/search-sources';
import { loadSourceResult } from '../../src/agents/order-calc/state';
import { CTX } from '../agents/support';
import { REQUEST_ID, buildOrderDeps } from '../agents/order-support';

/**
 * Разбор 13.12 (поток 78-C): на .76 поиск карточек брал первые 10 по алфавиту, и поставщик с
 * названием на поздней букве выпадал, хотя его категория совпадала с товаром. Тест красный на
 * 95a03432 и зелёный сейчас (`CARD_SEARCH_LIMIT`). Данные выдуманные.
 */

const EARLIER_CARDS = 12;

describe('поиск карточек не режет выдачу по алфавиту', () => {
  test('карточка с поздней буквой названия и категорией товара попадает в кандидаты', async () => {
    const deps = await buildOrderDeps({
      request: {
        id: REQUEST_ID,
        dealRef: 'D-1',
        createdAt: '2026-11-01T00:00:00.000Z',
        items: [{ name: 'термокружки', quantity: 10, unit: 'шт' }],
      },
    });
    const card = async (id: string, name: string): Promise<void> => {
      await deps.suppliers.saveCard({
        id,
        name,
        status: 'active',
        contacts: [],
        supplies: { categories: ['термосы и термокружки'], brands: [], regions: [] },
        terms: {},
        notes: [],
      });
    };
    for (let index = 0; index < EARLIER_CARDS; index += 1) {
      await card(`a${index}`, `Альфа ${String.fromCharCode(1040 + index)}`);
    }
    await card('late', 'Япония Склад');
    await searchKnowledgeSuppliers.execute({ requestId: REQUEST_ID }, deps, CTX);
    const names = (await loadSourceResult(deps, REQUEST_ID, 'knowledge'))?.candidates.map(
      (candidate) => candidate.name,
    );
    expect(names).toContain('Япония Склад');
  });
});
