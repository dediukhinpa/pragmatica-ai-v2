import { describe, expect, test } from 'bun:test';
import { MemoryPriceRelevanceChecker } from '../../src/kit/adapters/memory/price-relevance';
import { kindVerdict } from '../../src/kit/domain/product-related';
import { buildShortlist } from '../../src/agents/order-calc/build-shortlist';
import { loadProposal } from '../../src/agents/order-calc/state';
import { searchKnowledgeSuppliers } from '../../src/agents/order-calc/search-sources';
import {
  SHORTLIST_TIERS,
  groupByKind,
  selectByTiers,
  shortlistTierOf,
} from '../../src/kit/domain/shortlist-compare';
import type { ShortlistEntry } from '../../src/kit/domain/shortlist';
import type { PurchaseRequest } from '../../src/kit/domain/models';
import type { SupplierCard } from '../../src/kit/domain/supplier-card';
import type { PriceRelevanceInput } from '../../src/kit/ports/price-relevance';
import { CTX } from '../agents/support';
import { ORDER_REQUEST, REQUEST_ID, buildOrderDeps } from '../agents/order-support';

/**
 * Порядок (жалоба 23.12): карточка, чья категория называет предмет, стоит выше случайного
 * совпадения слова в строке прайса; пустой вид поставщика её не отсеивает и пределом не режет.
 * Данные синтетические.
 */

function entry(id: string, patch: Partial<ShortlistEntry> = {}): ShortlistEntry {
  return {
    supplierId: id,
    name: id,
    sources: ['knowledge'],
    score: 1,
    ...patch,
  } as ShortlistEntry;
}

const approx = (id: string): ShortlistEntry =>
  entry(id, {
    prices: [
      { item: 'x', amount: 5, currency: 'RUB', approximate: true } as never,
    ],
  });
const exactPriced = (id: string): ShortlistEntry =>
  entry(id, { prices: [{ item: 'x', amount: 5, currency: 'RUB' } as never] });

describe('сверка вида по категориям с группой обвесов', () => {
  test('слова группы - конкретные товары: категория «обвесы» подтверждает предмет', () => {
    expect(kindVerdict('подвесы и обвесы', ['верёвки', 'обвесы'])).toBe('confirmed');
    expect(kindVerdict('обвесы', ['брелоки', 'шармы'])).toBe('unknown');
    expect(kindVerdict('подвесной светильник', ['брелоки', 'шармы'])).toBe('contradicts');
  });
});

describe('ярус «категория называет предмет»', () => {
  test('ярус - только про цену: категория карточки предмет не подтверждает (.83)', () => {
    const cat = entry('cat', { categoryConfirmed: true });
    expect(shortlistTierOf(cat)).toBe(SHORTLIST_TIERS.none);
    expect(shortlistTierOf(approx('a'))).toBe(SHORTLIST_TIERS.approximate);
    const both = { ...approx('b'), categoryConfirmed: true as const };
    expect(shortlistTierOf(both)).toBe(SHORTLIST_TIERS.approximate);
    const ordered = [exactPriced('p'), approx('a1'), cat, entry('none'), approx('a2')];
    const picked = selectByTiers(ordered, 10).required.map((item) => item.supplierId);
    expect(picked).toEqual(['p', 'a1', 'a2', 'cat', 'none']);
  });

  test('пустой вид с подтверждённой категорией - в группе «подходит», без неё - в хвосте', () => {
    const stock = entry('s', { kinds: ['stock'] });
    const confirmed = entry('c', { categoryConfirmed: true });
    const empty = entry('e');
    const groups = groupByKind([stock, empty, confirmed], 'contract', 10);
    const names = groups.map((group) => group.map((item) => item.supplierId));
    expect(names).toEqual([['c'], ['s'], ['e']]);
  });
});

function card(id: string, name: string, categories: string[], kinds?: string[]): SupplierCard {
  return {
    id,
    name,
    status: 'new',
    contacts: [{ fullName: 'Иван', email: `${id}@example.test`, isPrimary: true }],
    supplies: { categories, brands: [], regions: [] },
    terms: {},
    notes: [],
    ...(kinds === undefined ? {} : { supplierKinds: kinds as never }),
  };
}

const allExact = (input: PriceRelevanceInput): unknown => ({
  results: input.items.map((item) => ({
    item: item.item,
    grades: item.names.map(({ key }) => ({ key, grade: 'exact', reason: 'тест' })),
  })),
});

describe('полный путь: список длиннее предела', () => {
  test('карточка с точной категорией и пустым видом в списке, «уточните цену»', async () => {
    const request: PurchaseRequest = {
      ...ORDER_REQUEST,
      items: [{ name: 'подвесы и обвесы', quantity: 10, unit: 'не указана' }],
    };
    const deps = await buildOrderDeps({ request });
    deps.priceRelevance = new MemoryPriceRelevanceChecker(allExact);
    await deps.suppliers.saveCard(card('rope', 'Верёвочная мастерская', ['верёвки', 'обвесы']));
    for (let at = 0; at < 12; at += 1) {
      const id = `st${at}`;
      await deps.suppliers.saveCard(card(id, `Склад ${at}`, ['игрушки'], ['stock']));
      await deps.prices.saveImport(
        id,
        [
          {
            supplierId: id,
            productName: `Подвеска ёлочная ${at}`,
            price: 100,
            currency: 'RUB',
            date: '2026-01-01',
          },
        ],
        `seed-${id}`,
      );
    }
    await searchKnowledgeSuppliers.execute({ requestId: REQUEST_ID }, deps, CTX);
    await buildShortlist.execute({ requestId: REQUEST_ID, supplyKindHint: 'contract' }, deps, CTX);
    const proposal = await loadProposal(deps, REQUEST_ID);
    const shown = proposal?.entries ?? [];
    const rope = shown.find((item) => item.supplierId === 'rope');
    expect(rope).toBeDefined();
    expect(rope?.reason).toContain('уточните цену');
    // .83: категория карточки порядок по предмету больше не задаёт, это дело вердикта модели;
    // без вердикта строка - «не определено» (E10), и об этом сказано словами владельца.
    expect(rope?.reason?.toLowerCase()).toContain('модель не смогла определить');
  });
});
