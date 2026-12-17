import { describe, expect, test } from 'bun:test';
import { buildShortlist } from '../../src/agents/order-calc/build-shortlist';
import { searchKnowledgeSuppliers } from '../../src/agents/order-calc/search-sources';
import type { PurchaseRequest } from '../../src/kit/domain/models';
import type { SupplierCard } from '../../src/kit/domain/supplier-card';
import { CTX } from '../agents/support';
import { ORDER_REQUEST, REQUEST_ID, buildOrderDeps } from '../agents/order-support';

/**
 * Жалоба 12 (order/60, 16.12 05:00): «сделай шорт лист поставщиков вязаных изделий из Битрикса
 * привет. спасибо» - фильтр Битрикса не сработал, потому что флаг bitrixOnly ставила только
 * модель. Теперь «из Битрикса» в заявке включает фильтр кодом. Данные выдуманные.
 */

function card(id: string, name: string, patch: Partial<SupplierCard> = {}): SupplierCard {
  return {
    id,
    name,
    status: 'new',
    contacts: [],
    supplies: { categories: [], brands: [], regions: [] },
    terms: {},
    notes: [],
    ...patch,
  };
}

async function seeded(requirements: string) {
  const request: PurchaseRequest = {
    ...ORDER_REQUEST,
    items: [{ name: 'вязаные изделия', quantity: 30, unit: 'шт', requirements }],
  };
  const deps = await buildOrderDeps({ request });
  await deps.suppliers.saveCard(card('knit-a', 'Вязаная Мастерская', { bitrixCompanyId: '55' }));
  await deps.suppliers.saveCard(card('knit-b', 'Вязаный Двор'));
  for (const id of ['knit-a', 'knit-b']) {
    await deps.prices.saveImport(
      id,
      [
        {
          supplierId: id,
          productName: 'Вязаные изделия шапка',
          price: 400,
          currency: 'RUB',
          date: '2026-01-01',
        },
      ],
      `seed-${id}`,
    );
  }
  await searchKnowledgeSuppliers.execute({ requestId: REQUEST_ID }, deps, CTX);
  return deps;
}

describe('«из Битрикса» в заявке включает фильтр без флага модели', () => {
  test('дословно: шорт лист поставщиков вязаных изделий из Битрикса', async () => {
    const deps = await seeded(
      'сделай шорт лист поставщиков вязаных изделий из Битрикса привет. спасибо',
    );
    const out = await buildShortlist.execute({ requestId: REQUEST_ID }, deps, CTX);
    expect(out.entries.map((item) => item.supplierId)).toEqual(['knit-a']);
    expect(out.warnings?.join('|')).toContain('Только из Битрикса');
  });

  test('без слов про Битрикс в заявке фильтра нет', async () => {
    const deps = await seeded('под заказ');
    const out = await buildShortlist.execute({ requestId: REQUEST_ID }, deps, CTX);
    expect(out.entries.map((item) => item.supplierId).sort()).toEqual(['knit-a', 'knit-b']);
  });
});
