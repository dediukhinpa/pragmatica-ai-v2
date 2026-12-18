import { describe, expect, test } from 'bun:test';
import { buildShortlist } from '../../src/agents/order-calc/build-shortlist';
import { searchKnowledgeSuppliers } from '../../src/agents/order-calc/search-sources';
import type { PurchaseRequest } from '../../src/kit/domain/models';
import type { SupplierCard } from '../../src/kit/domain/supplier-card';
import { noteReplyWords } from '../../src/reply-grounding';
import { CTX } from '../agents/support';
import { ORDER_REQUEST, REQUEST_ID, buildOrderDeps } from '../agents/order-support';

/**
 * Жалоба 10 (.76): одинаковый запрос давал compared 2 против 10. Событие `shortlist_ranked` теперь
 * несёт числа стадий отбора, по ним видно, где список сузился. Данные выдуманные.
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

async function ranked(bitrixOnly: boolean): Promise<Record<string, unknown>> {
  const request: PurchaseRequest = {
    ...ORDER_REQUEST,
    items: [{ name: 'вязаные изделия', quantity: 30, unit: 'шт', requirements: 'под заказ' }],
  };
  const deps = await buildOrderDeps({ request });
  const events: Array<Record<string, unknown>> = [];
  deps.log = (event, fields) => {
    if (event === 'shortlist_ranked') events.push({ ...fields });
  };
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
  if (bitrixOnly) await noteReplyWords(deps.state, CTX.threadId, 'из Битрикса', deps.clock.now());
  await buildShortlist.execute({ requestId: REQUEST_ID, bitrixOnly }, deps, CTX);
  return events[0] ?? {};
}

describe('shortlist_ranked: числа стадий отбора', () => {
  test('без фильтра Битрикса: найдено, в пуле и в базе поровну', async () => {
    const event = await ranked(false);
    expect(event).toMatchObject({ found: 2, scoped: 2, allowed: 2, pool: 2, bitrixOnly: false });
    expect(event.baseInPool).toBe(2);
  });

  test('флаг модели «только Битрикс» сужает пул - это видно по событию', async () => {
    const event = await ranked(true);
    expect(event).toMatchObject({ found: 2, scoped: 1, pool: 1, bitrixOnly: true });
  });
});
