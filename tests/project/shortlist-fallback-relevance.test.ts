import { describe, expect, test } from 'bun:test';

import { searchKnowledgeSuppliers } from '../../src/agents/order-calc/search-sources';
import { loadSourceResult } from '../../src/agents/order-calc/state';
import { MemoryPriceRelevanceChecker } from '../../src/kit/adapters/memory/price-relevance';
import type { SupplierCandidate } from '../../src/kit/domain/shortlist';
import type { PriceRelevanceInput } from '../../src/kit/ports/price-relevance';
import { CTX } from '../agents/support';
import {
  ORDER_REQUEST,
  REQUEST_ID,
  buildOrderDeps,
  type OrderTestDeps,
} from '../agents/order-support';

/**
 * Запасной поиск по началу слов тоже проходит проверку цен моделью (п.3 A142): по слову
 * «гравировка» в заявку на кружки попадала «Гравировка визитки». Сбой проверки - fail closed:
 * строк нет, поставщик с пометкой «товары не проверены». Только синтетика.
 */

/**
 * Ни одна строка не содержит обоих слов позиции: гибридный поиск пуст, работает запасной по
 * началу каждого слова - и находит визитку по слову «гравировка».
 */
const POSITION = 'Кружка гравировка';
const ROWS: ReadonlyArray<readonly [id: string, product: string, price: number]> = [
  ['mugs', 'Кружка керамическая', 150],
  ['cards', 'Гравировка визитки', 50],
];

async function seed(): Promise<OrderTestDeps> {
  const deps = await buildOrderDeps({
    request: { ...ORDER_REQUEST, items: [{ name: POSITION, quantity: 300, unit: 'шт' }] },
  });
  for (const [id, productName, price] of ROWS) {
    await deps.suppliers.saveCard({
      id,
      name: `Поставщик ${id}`,
      status: 'active',
      contacts: [],
      supplies: { categories: [], brands: [], regions: [] },
      terms: {},
      notes: [],
    });
    await deps.prices.saveImport(
      id,
      [{ supplierId: id, productName, price, currency: 'RUB', date: '2026-01-01' }],
      `seed-${id}`,
    );
  }
  return deps;
}

async function candidates(deps: OrderTestDeps): Promise<SupplierCandidate[]> {
  await searchKnowledgeSuppliers.execute({ requestId: REQUEST_ID }, deps, CTX);
  return (await loadSourceResult(deps, REQUEST_ID, 'knowledge'))?.candidates ?? [];
}

/** Названия товаров в ценах и артикулах кандидата. */
function goodsOf(list: readonly SupplierCandidate[], id: string): string[] {
  const found = list.find((candidate) => candidate.supplierId === id);
  return [
    ...(found?.prices ?? []).map((price) => price.offer ?? ''),
    ...(found?.articles ?? []).map((article) => article.offer ?? ''),
  ];
}

/** Модель-двойник: визитка - не тот товар, остальное - тот же. */
function rejectingCards(input: PriceRelevanceInput): unknown {
  return {
    results: input.items.map((item) => ({
      item: item.item,
      grades: item.names.map(({ key, name }) => ({
        key,
        grade: name.startsWith('Гравировка визитки') ? 'wrong' : 'exact',
        reason: 'тест',
      })),
    })),
  };
}

describe('запасной поиск по началу слов проходит проверку цен', () => {
  test('без проверяющего - прежний запасной результат (проверять нечем)', async () => {
    const list = await candidates(await seed());
    expect(goodsOf(list, 'mugs').join(' ')).toContain('Кружка керамическая');
    expect(goodsOf(list, 'cards').join(' ')).toContain('Гравировка визитки');
  });


});
