import { describe, expect, test } from 'bun:test';
import { createToolContext } from '@business-ai/core';
import { buildShortlist } from '../../src/agents/order-calc/build-shortlist';
import { searchKnowledgeSuppliers } from '../../src/agents/order-calc/search-sources';
import { loadProposal, loadSourceResult } from '../../src/agents/order-calc/state';
import { entryLines } from '../../src/agents/order-calc/shortlist-message';
import { MAIL_OWNER, ORDER_REQUEST, REQUEST_ID, buildOrderDeps } from '../agents/order-support';
import { MANAGER_THREAD } from '../agents/support';

/**
 * .82, R17 (S8): цена в заголовке - ступень тиража заявки, «цены нет» не пишется при цене.
 * Строки прайса - копии боевых 143918, 143921, 143923, 143931 (товар, цена, ступени).
 */
const SUPPLIER = 'sup-tier';
const ROWS = [
  {
    productName:
      'Связка брелоков: Голо-лента ширина 25 мм, фурнитура паракорд готовый с биркой ' +
      'на кольце-карабине, ' +
      'брелок из двухслойного акрила 3 мм, 4+4; 3х3 см на соединительном колечке',
    price: 1100,
    tiers: [[60, 1100], [100, 985], [200, 950]],
  },
  {
    productName:
      'Связка брелоков: Брелок из флуор акрила 3 мм, печать 4+0 с одной стороны поверх 5х1 см; ' +
      'Брелок из сиреневого акрила 3 мм, сборка на карабин u-образный и колечки 8 мм',
    price: 725,
    tiers: [[50, 725], [100, 590], [300, 555], [500, 530], [800, 460], [1000, 450]],
  },
  {
    productName:
      'Брелок: Брелок из флуор акрила (светится под УФ), печать 4+0 с одной стороны ' +
      'поверх 3,6х7 см; сборка на тросик 2 мм',
    price: 620,
    tiers: [[100, 620], [200, 600], [300, 565], [500, 510], [1000, 465]],
  },
  {
    productName: 'Связка брелоков: Шармы 2х2 см, 5 шт; на нитку толщиной 4 мм, длина 16 см',
    price: 1250,
    tiers: [[100, 1250], [300, 1150], [500, 1120]],
  },
] as const;

async function run(name: string, quantity: number) {
  const items = [{ name, quantity, unit: 'шт' }];
  const base = await buildOrderDeps({ request: { ...ORDER_REQUEST, items } });
  await base.suppliers.saveCard({
    id: SUPPLIER,
    name: 'Поставщик акрила',
    status: 'active',
    contacts: [],
    supplies: { categories: ['брелоки', 'обвесы'], brands: [], regions: [] },
    terms: {},
    notes: [],
  });
  await base.prices.saveImport(
    SUPPLIER,
    ROWS.map((row) => ({
      supplierId: SUPPLIER,
      productName: row.productName,
      price: row.price,
      currency: 'RUB',
      date: '2026-09-25T00:00:00.000Z',
      priceTiers: row.tiers.map(([minQuantity, price]) => ({ minQuantity, price })),
    })),
    'seed-tier',
  );
  const ctx = createToolContext({
    threadId: MANAGER_THREAD,
    agentId: 'order-calc',
    operationId: 'op-tier',
    initiator: { kind: 'user', userId: MAIL_OWNER },
    turnNumber: 1,
  });
  await searchKnowledgeSuppliers.execute({ requestId: REQUEST_ID }, base, ctx);
  const found = await loadSourceResult(base, REQUEST_ID, 'knowledge');
  await buildShortlist.execute({ requestId: REQUEST_ID, source: 'base' }, base, ctx);
  const entry = (await loadProposal(base, REQUEST_ID))?.entries.find(
    (item) => item.supplierId === SUPPLIER,
  );
  return { found: found?.candidates.find((c) => c.supplierId === SUPPLIER), entry };
}

describe('R17: цена ступени тиража заявки', () => {
  test('связка брелоков с паракордом, 100 шт: 985 ₽', async () => {
    const { found, entry } = await run('связка брелоков с паракордом', 100);
    expect(found?.prices?.map((price) => price.amount)).toContain(985);
    const text = entryLines(entry!, 0).join('\n');
    expect(text).toContain('985');
    expect(text).not.toContain('цены нет');
  });

  test('брелок из флуор акрила, 300 шт: 565 ₽ одиночного брелока, не 555 связки', async () => {
    const { found, entry } = await run('брелок из флуор акрила', 300);
    const amounts = found?.prices?.map((price) => price.amount) ?? [];
    expect(amounts).toContain(565);
    const single = found?.prices?.find((price) => price.amount === 565);
    expect(single?.offer ?? '').toContain('Брелок: Брелок из флуор акрила');
    expect(entry).toBeDefined();
    expect(entryLines(entry!, 0).join('\n')).not.toContain('цены нет');
  });
});
