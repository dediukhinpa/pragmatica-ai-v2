import { describe, expect, test } from 'bun:test';

import { buildShortlist } from '../../src/agents/order-calc/build-shortlist';
import { searchKnowledgeSuppliers } from '../../src/agents/order-calc/search-sources';
import { loadProposal, loadSourceResult } from '../../src/agents/order-calc/state';
import { entryLines } from '../../src/agents/order-calc/shortlist-message';
import type { PurchaseRequest } from '../../src/kit/domain/models';
import type { SupplierCard } from '../../src/kit/domain/supplier-card';
import { saveFileSupplier } from '../../src/price-file-supplier';
import { CTX } from '../agents/support';
import { ORDER_REQUEST, REQUEST_ID, buildOrderDeps } from '../agents/order-support';

/**
 * R18 (.82, D23), весь путь: поиск по базе -> происхождение строки из карточки-раздела диска К ->
 * шорт-лист и текст. Синтетика: названия разделов и поставщиков выдуманные.
 */

const DATE = '2026-01-01T00:00:00.000Z';
const FILE_A = 'produkciya/2_Раздел/5 Изделия_Куратор/Шнуры/Прайс_шнуры_01.02.2026.xlsx';
const FILE_B = 'produkciya/2_Раздел/5 Изделия_Куратор/Ленты/Прайс_ленты_01.02.2026.xlsx';

function card(id: string, name: string, extra: Partial<SupplierCard> = {}): SupplierCard {
  return {
    id,
    name,
    status: 'new',
    contacts: [],
    supplies: { categories: [], brands: [], regions: [] },
    terms: {},
    notes: [],
    source: 'file',
    ...extra,
  };
}

async function world(itemName: string, more: string[] = []) {
  const request: PurchaseRequest = {
    ...ORDER_REQUEST,
    items: [itemName, ...more].map((name) => ({ name, quantity: 10, unit: 'шт' })),
  };
  const deps = await buildOrderDeps({ request });
  const price = (supplierId: string, productName: string, sourceFile: string) => ({
    supplierId,
    productName,
    price: 50,
    currency: 'RUB',
    date: DATE,
    sourceFile,
  });
  // Раздел: из файла, без следов компании, цены из двух файлов.
  await deps.suppliers.saveCard(card('sec', 'Плетёные изделия'));
  await deps.prices.saveImport('sec', [price('sec', 'Шнур плетёный 4 мм', FILE_A)], 'seed-a', {
    sourceFile: FILE_A,
  });
  await deps.prices.saveImport('sec', [price('sec', 'Лента атласная 20 мм', FILE_B)], 'seed-b', {
    sourceFile: FILE_B,
  });
  // Настоящий поставщик: из файла, но есть почта, сайт и ИНН.
  await deps.suppliers.saveCard(
    card('real', 'Шнуры и Ко', {
      website: 'shnury.example.test',
      inn: '7707083893',
      contacts: [{ fullName: 'Иван', email: 'real@example.test', isPrimary: true }],
    }),
  );
  await deps.prices.saveImport(
    'real',
    [price('real', 'Шнур плетёный 6 мм', 'produkciya/real/Прайс.xlsx')],
    'seed-real',
    { sourceFile: 'produkciya/real/Прайс.xlsx' },
  );
  return deps;
}

async function candidatesOf(deps: Awaited<ReturnType<typeof world>>) {
  await searchKnowledgeSuppliers.execute({ requestId: REQUEST_ID }, deps, CTX);
  const result = await loadSourceResult(deps, REQUEST_ID, 'knowledge');
  return new Map((result?.candidates ?? []).map((c) => [c.supplierId ?? '', c]));
}

describe('R18: происхождение строки из карточки-раздела', () => {
  test('нет записи: файл и раздел без папки куратора, поставщика нет', async () => {
    const deps = await world('шнур плетёный');
    const found = await candidatesOf(deps);
    expect(found.get('sec')?.fileOrigin).toEqual({ file: FILE_A, section: 'Шнуры' });
  });

  test('настоящий поставщик (почта, сайт, ИНН) происхождения не получает', async () => {
    const deps = await world('шнур плетёный');
    const found = await candidatesOf(deps);
    expect(found.has('real')).toBe(true);
    expect(found.get('real')?.fileOrigin).toBeUndefined();
  });

  test('запись по файлу high: поставщик в происхождении, имя без «не указан»', async () => {
    const deps = await world('шнур плетёный');
    await saveFileSupplier(deps.state, FILE_A, {
      name: 'Плетёная Фабрика',
      confidence: 'high',
      basis: 'имя в папке',
      cardId: 'real',
    });
    const found = await candidatesOf(deps);
    expect(found.get('sec')?.fileOrigin?.supplier).toEqual({
      name: 'Плетёная Фабрика',
      confidence: 'high',
      basis: 'имя в папке',
      cardId: 'real',
    });
  });

  test('в карточке файлы разных поставщиков: берётся файл найденной строки', async () => {
    const deps = await world('лента атласная');
    await saveFileSupplier(deps.state, FILE_A, { name: 'Первый', confidence: 'high', basis: 'а' });
    await saveFileSupplier(deps.state, FILE_B, {
      name: 'Второй',
      confidence: 'medium',
      basis: 'б',
    });
    const found = await candidatesOf(deps);
    const origin = found.get('sec')?.fileOrigin;
    expect(origin?.file).toBe(FILE_B);
    expect(origin?.supplier?.name).toBe('Второй');
  });

  test('запрос по двум файлам: чужая цена под именем другого поставщика не показывается', async () => {
    const deps = await world('шнур плетёный', ['лента атласная']);
    await saveFileSupplier(deps.state, FILE_A, { name: 'Первый', confidence: 'high', basis: 'а' });
    await saveFileSupplier(deps.state, FILE_B, { name: 'Второй', confidence: 'high', basis: 'б' });
    const found = await candidatesOf(deps);
    const secondary = found.get('sec');
    const origin = secondary?.fileOrigin;
    expect(origin).toBeDefined();
    const shown = (secondary?.prices ?? []).map((price) => price.offer ?? '');
    expect(shown.length).toBeGreaterThan(0);
    // Все показанные цены лежат в файле, чьё имя поставщика в заголовке.
    const own = origin?.file === FILE_A ? 'Шнур' : 'Лента';
    for (const offer of shown) expect(offer).toContain(own);
  });

  test('в шорт-листе и тексте: «вероятно» с основанием; без записи - «не указан»', async () => {
    const deps = await world('шнур плетёный');
    const input = { requestId: REQUEST_ID };
    await searchKnowledgeSuppliers.execute(input, deps, CTX);
    await buildShortlist.execute(input, deps, CTX);
    const first = await loadProposal(deps, REQUEST_ID);
    const entry = first?.entries.find((e) => e.supplierId === 'sec');
    expect(entry?.fileOrigin?.section).toBe('Шнуры');
    const plain = entryLines(entry as never, 0).join('\n');
    expect(plain).toContain('прайс с диска К, раздел Шнуры, поставщик не указан');
    expect(plain).not.toContain('Плетёные изделия');

    await saveFileSupplier(deps.state, FILE_A, {
      name: 'Плетёная Фабрика',
      confidence: 'medium',
      basis: 'в файле картинки с сайта фабрики',
    });
    await searchKnowledgeSuppliers.execute(input, deps, CTX);
    await buildShortlist.execute(input, deps, CTX);
    const second = await loadProposal(deps, REQUEST_ID);
    const again = second?.entries.find((e) => e.supplierId === 'sec');
    const text = entryLines(again as never, 0).join('\n');
    expect(text).toContain('вероятно, Плетёная Фабрика');
    expect(text).toContain('в файле картинки с сайта фабрики');
  });
});
