import { describe, expect, test } from 'bun:test';
import { MemoryPriceRelevanceChecker } from '../../src/kit/adapters/memory/price-relevance';
import { buildShortlist } from '../../src/agents/order-calc/build-shortlist';
import { loadProposal } from '../../src/agents/order-calc/state';
import { searchKnowledgeSuppliers } from '../../src/agents/order-calc/search-sources';
import type { PurchaseRequest } from '../../src/kit/domain/models';
import type { SupplierCard } from '../../src/kit/domain/supplier-card';
import { CTX } from '../agents/support';
import { ORDER_REQUEST, REQUEST_ID, buildOrderDeps } from '../agents/order-support';

/**
 * R27 и R15 (.82): слова папки или файла-источника - тоже слова прайса. Позиция названа словом,
 * которого нет в названиях строк, но есть в пути файла. Данные синтетические.
 */
const DATE = '2026-01-01';
const ROW = { supplierId: 'mk', currency: 'RUB', date: DATE };
const card = (id: string, name: string): SupplierCard => ({
  id,
  name,
  status: 'new',
  contacts: [{ fullName: 'Иван', email: `${id}@example.test`, isPrimary: true }],
  supplies: { categories: [], brands: [], regions: [] },
  terms: {},
  notes: [],
});
const request = (name: string): PurchaseRequest => ({
  ...ORDER_REQUEST,
  items: [{ name, quantity: 100, unit: 'не указана' }],
});

async function shown(name: string, sourceFile: string): Promise<string[]> {
  const deps = await buildOrderDeps({ request: request(name) });
  // Проверяющий считает строку подходящей: путь файла и есть подтверждение вида изделия.
  deps.priceRelevance = new MemoryPriceRelevanceChecker((input) => ({
    results: input.items.map((item) => ({
      item: item.item,
      grades: item.names.map(({ key }) => ({ key, grade: 'exact', reason: 'тест' })),
    })),
  }));
  await deps.suppliers.saveCard(card('mk', 'Мастерская'));
  await deps.prices.saveImport(
    'mk',
    [
      { ...ROW, productName: 'Связка брелоков с паракордом', price: 985 },
      { ...ROW, productName: 'Брелок из флуор акрила', price: 565 },
    ] as never,
    'seed-mk',
    { sourceFile } as never,
  );
  await deps.suppliers.saveCard(card('other', 'Другая'));
  await deps.prices.saveImport(
    'other',
    [{ ...ROW, supplierId: 'other', productName: 'Кружка', price: 100 }] as never,
    'seed-other',
    { sourceFile: 'produkciya/Посуда/Прайс.xlsx' } as never,
  );
  await searchKnowledgeSuppliers.execute({ requestId: REQUEST_ID }, deps, CTX);
  await buildShortlist.execute({ requestId: REQUEST_ID }, deps, CTX);
  return (await loadProposal(deps, REQUEST_ID))?.entries.map((e) => e.supplierId) ?? [];
}

describe('R27: слово папки находит прайс', () => {
  const folderPath = 'produkciya/7 Промо/Паракорды обвесы/Прайс на связки_25.09.2026.xlsx';
  for (const word of ['обвесы', 'нужны обвесы', 'обвес', 'прайс на связки']) {
    test(`«${word}»: поставщик найден по папке или имени файла`, async () => {
      const ids = await shown(word, folderPath);
      expect(ids).toContain('mk');
      if (word !== 'прайс на связки') expect(ids).not.toContain('other');
    });
  }

  test('слово есть только в чужом пути: поставщик не находится', async () => {
    expect(await shown('обвесы', 'produkciya/Посуда/Прайс.xlsx')).not.toContain('mk');
  });
});
