import { describe, expect, test } from 'bun:test';
import { createToolContext } from '@business-ai/core';
import { buildShortlist } from '../../src/agents/order-calc/build-shortlist';
import { searchKnowledgeSuppliers } from '../../src/agents/order-calc/search-sources';
import { loadProposal } from '../../src/agents/order-calc/state';
import {
  MemoryPriceRepository,
  MemorySupplierRepository,
} from '../../src/kit/adapters/memory/repositories.owned';
import type { PurchaseRequest } from '../../src/kit/domain/models';
import { MAIL_OWNER, REQUEST_ID, buildOrderDeps } from '../agents/order-support';
import { MANAGER_THREAD } from '../agents/support';

/**
 * Разбор order/2466 через настоящие инструменты: поиск по базе берёт карточку по фразе товара
 * целиком, а «обязательно в <город>» из заявки упорядочивает и помечает шорт-лист. Синтетика:
 * вымышленные поставщики; два разных товара и две формулировки требования.
 */

interface CardSeed {
  id: string;
  name: string;
  categories: string[];
  productionCity?: string;
}

async function shortlistFor(item: PurchaseRequest['items'][number], cards: CardSeed[]) {
  const request: PurchaseRequest = {
    id: REQUEST_ID,
    dealRef: 'D-2466',
    items: [item],
    createdAt: '2026-12-01T00:00:00.000Z',
  };
  const base = await buildOrderDeps({ request });
  const deps = {
    ...base,
    suppliers: new MemorySupplierRepository(),
    prices: new MemoryPriceRepository(),
  };
  for (const card of cards) {
    await deps.suppliers.saveCard({
      id: card.id,
      name: card.name,
      status: 'active',
      contacts: [],
      supplies: { categories: card.categories, brands: [], regions: [] },
      terms: {},
      notes: [],
      ...(card.productionCity === undefined ? {} : { productionCity: card.productionCity }),
    });
  }
  const context = createToolContext({
    threadId: MANAGER_THREAD,
    agentId: 'order-calc',
    operationId: 'op-2466',
    initiator: { kind: 'user', userId: MAIL_OWNER },
    turnNumber: 1,
  });
  await searchKnowledgeSuppliers.execute({ requestId: REQUEST_ID }, deps, context);
  const input = { requestId: REQUEST_ID, source: 'base' as const };
  const built = await buildShortlist.execute(input, deps, context);
  const proposal = await loadProposal(deps, REQUEST_ID);
  return { built, entries: proposal?.entries ?? [] };
}

describe('order/2466: товар по фразе и обязательный город в шорт-листе', () => {
  test('наполнитель: чужое назначение отсеяно, город проверен и помечен', async () => {
    const { built, entries } = await shortlistFor(
      {
        name: 'Наполнитель бумажный для упаковки, белый',
        unit: 'кг',
        searchQueries: ['наполнитель'],
        requirements: 'поставщик обязательно в Екатеринбурге',
      },
      [
        {
          id: 'c-candle',
          name: 'Свечная лавка',
          categories: ['свечи', 'наполнители для ароматических диффузоров'],
        },
        { id: 'c-none', name: 'Упаковка без города', categories: ['наполнители'] },
        {
          id: 'c-perm',
          name: 'Пермский упаковщик',
          categories: ['наполнитель для упаковки'],
          productionCity: 'Пермь',
        },
        {
          id: 'c-ekb',
          name: 'Уральская упаковка',
          categories: ['бумажный наполнитель'],
          productionCity: 'Екатеринбург',
        },
      ],
    );
    const ids = entries.map((entry) => entry.supplierId);
    expect(ids).not.toContain('c-candle');
    // .83: у строк пока нет вердикта модели (оценку подключает поток A) - все «не определено»
    // (E10), «тот же/похожий» в городе не подтверждён никто. Порядок: город местный, затем
    // город не подтверждён, затем другой город. Вердикт-версию теста пишет поток A.
    expect(ids).toEqual(['c-ekb', 'c-none', 'c-perm']);
    expect(entries[1]?.placeNote).toBe('город не подтверждён');
    expect(entries[2]?.placeNote).toBe('другой город: Пермь');
    expect(built.placeCheck).toMatchObject({ where: 'в Екатеринбурге', confirmed: 0, shown: 3 });
  });

  test('другой товар и формулировка: «только из Казани» в названии позиции', async () => {
    const { built, entries } = await shortlistFor(
      { name: 'Чехлы из фетра для ноутбуков, только из Казани', unit: 'шт' },
      [
        { id: 'k-car', name: 'Автоателье', categories: ['чехлы для автомобилей'] },
        {
          id: 'k-msk',
          name: 'Фетр-М',
          categories: ['чехлы для ноутбуков'],
          productionCity: 'Москва',
        },
        {
          id: 'k-kzn',
          name: 'Фетр-К',
          categories: ['чехлы из фетра'],
          productionCity: 'Казань',
        },
      ],
    );
    expect(entries.map((entry) => entry.supplierId)).toEqual(['k-kzn', 'k-msk']);
    expect(entries[1]?.placeNote).toBe('другой город: Москва');
    // .83: без вердикта модели (оценку подключает поток A) «тот же/похожий» в городе нет.
    expect(built.placeCheck?.confirmed).toBe(0);
  });

  test('без требования места шорт-лист без пометок и без placeCheck', async () => {
    const { built, entries } = await shortlistFor({ name: 'Чехлы для ноутбуков', unit: 'шт' }, [
      { id: 'n-1', name: 'Фетр-М', categories: ['чехлы для ноутбуков'], productionCity: 'Москва' },
    ]);
    expect(entries.map((entry) => entry.placeNote)).toEqual([undefined]);
    expect(built.placeCheck).toBeUndefined();
  });
});
