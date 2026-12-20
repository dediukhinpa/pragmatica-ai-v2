import { describe, expect, test } from 'bun:test';
import { categoryGroupOf } from '../../src/kit/domain/category-groups';
import { loadSourceResult } from '../../src/agents/order-calc/state';
import { searchKnowledgeSuppliers } from '../../src/agents/order-calc/search-sources';
import type { PurchaseRequest } from '../../src/kit/domain/models';
import type { SupplierCard } from '../../src/kit/domain/supplier-card';
import { CTX } from '../agents/support';
import { ORDER_REQUEST, REQUEST_ID, buildOrderDeps } from '../agents/order-support';

/**
 * Близкие товары без цены: поставщик брелоков и шармов попадает в подбор «обвесов» и «связок»
 * по общему словарю групп, ниже карточек с точной категорией. Данные синтетические.
 */

describe('группа обвесов, подвесов и брелоков', () => {
  test('голые слова группы и перечень узнаются', () => {
    for (const query of ['обвесы', 'связки', 'брелоки', 'подвесы и обвесы', 'шармы']) {
      expect(categoryGroupOf(query)?.id).toBe('bag_charms');
    }
  });

  test('чужие значения слов группу не расширяют', () => {
    for (const query of [
      'подвесы для телефона',
      'ёлочные подвески',
      'подвесной светильник',
      'связка шаров',
      'связка ключей',
      'шарм-браслет из серебра',
    ]) {
      expect(categoryGroupOf(query)?.id).not.toBe('bag_charms');
    }
  });
});

function card(id: string, name: string, categories: string[]): SupplierCard {
  return {
    id,
    name,
    status: 'new',
    contacts: [{ fullName: 'Иван', email: `${id}@example.test`, isPrimary: true }],
    supplies: { categories, brands: [], regions: [] },
    terms: {},
    notes: [],
  };
}

const CHARMS = card('charms', 'Акрил-студия', [
  'акриловые изделия', 'шармы', 'брелоки', 'фурнитура', 'паракорд', 'мерч',
]);
const EXACT = card('exact', 'Верёвки', ['верёвки', 'обвесы', 'паракорд']);
const BALLS = card('balls', 'Праздник', ['связки шаров', 'воздушные шары']);
const LAMPS = card('lamps', 'Свет', ['подвесные светильники']);

async function found(name: string): Promise<Map<string, { score: number; group?: string }>> {
  const request: PurchaseRequest = {
    ...ORDER_REQUEST,
    items: [{ name, quantity: 10, unit: 'не указана' }],
  };
  const deps = await buildOrderDeps({ request });
  for (const own of [CHARMS, EXACT, BALLS, LAMPS]) await deps.suppliers.saveCard(own);
  await searchKnowledgeSuppliers.execute({ requestId: REQUEST_ID }, deps, CTX);
  const result = await loadSourceResult(deps, REQUEST_ID, 'knowledge');
  return new Map(
    (result?.candidates ?? []).map((c) => [
      c.supplierId ?? '',
      { score: c.score, ...(c.cardGroup === undefined ? {} : { group: c.cardGroup }) },
    ]),
  );
}

describe('поиск карточек без цены по группе', () => {
  test('«обвесы»: точная категория выше, поставщик брелоков ниже и с подписью группы', async () => {
    const ids = await found('обвесы');
    expect(ids.get('exact')?.score).toBeGreaterThan(ids.get('charms')?.score ?? 1);
    expect(ids.get('charms')?.group).toContain('обвесы');
    expect(ids.has('balls')).toBe(false);
    expect(ids.has('lamps')).toBe(false);
  });

  test('«связки» и «брелоки»: поставщик брелоков в списке, связки шаров не тянутся', async () => {
    for (const query of ['связки', 'брелоки']) {
      const ids = await found(query);
      expect(ids.has('charms')).toBe(true);
      expect(ids.has('lamps')).toBe(false);
    }
    expect((await found('связки')).has('balls')).toBe(true);
  });

  test('«подвесной светильник» и «подвесы для телефона» чужих карточек не получают', async () => {
    const lamp = await found('подвесной светильник');
    expect(lamp.has('charms')).toBe(false);
    expect(lamp.has('lamps')).toBe(true);
    expect((await found('подвесы для телефона')).has('charms')).toBe(false);
  });
});
