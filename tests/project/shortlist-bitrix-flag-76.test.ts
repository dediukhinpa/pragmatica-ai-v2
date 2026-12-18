import { describe, expect, test } from 'bun:test';
import { buildShortlist } from '../../src/agents/order-calc/build-shortlist';
import { searchKnowledgeSuppliers } from '../../src/agents/order-calc/search-sources';
import type { PurchaseRequest } from '../../src/kit/domain/models';
import type { SupplierCard } from '../../src/kit/domain/supplier-card';
import { noteReplyWords } from '../../src/reply-grounding';
import { CTX } from '../agents/support';
import { ORDER_REQUEST, REQUEST_ID, buildOrderDeps } from '../agents/order-support';

/**
 * Жалоба 10 (.76): модель передала bitrixOnly=true на «из базы», и из 10 карточек остались 2 с
 * компанией в Битриксе. Флаг без слов сотрудника про Битрикс не принимается. Данные выдуманные.
 */

const CARDS = 10;
const LINKED = 2;

function card(id: string, patch: Partial<SupplierCard> = {}): SupplierCard {
  return {
    id,
    name: `Вязаная Мастерская ${id}`,
    status: 'new',
    contacts: [],
    supplies: { categories: [], brands: [], regions: [] },
    terms: {},
    notes: [],
    ...patch,
  };
}

async function seeded() {
  const request: PurchaseRequest = {
    ...ORDER_REQUEST,
    items: [{ name: 'вязаные изделия', quantity: 30, unit: 'шт', requirements: 'под заказ' }],
  };
  const deps = await buildOrderDeps({ request });
  const events: string[] = [];
  deps.log = (event) => void events.push(event);
  for (let index = 0; index < CARDS; index += 1) {
    const id = `k${index}`;
    await deps.suppliers.saveCard(
      card(id, index < LINKED ? { bitrixCompanyId: String(index + 1) } : {}),
    );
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
  return { deps, events };
}

describe('флаг bitrixOnly от модели без слов сотрудника', () => {
  test('игнорируется: в списке все карточки базы, событие в журнале', async () => {
    const { deps, events } = await seeded();
    const out = await buildShortlist.execute(
      { requestId: REQUEST_ID, bitrixOnly: true },
      deps,
      CTX,
    );
    expect(out.entries).toHaveLength(CARDS);
    expect(events).toContain('shortlist_bitrix_flag_ignored');
  });

  test('сотрудник назвал Битрикс в реплике: фильтр строгий (жалоба 12 цела)', async () => {
    const { deps } = await seeded();
    await noteReplyWords(deps.state, CTX.threadId, 'только из Битрикса', deps.clock.now());
    const out = await buildShortlist.execute(
      { requestId: REQUEST_ID, bitrixOnly: true },
      deps,
      CTX,
    );
    expect(out.entries).toHaveLength(LINKED);
  });
});
