import { describe, expect, test } from 'bun:test';
import { MemoryPriceRelevanceChecker } from '../../src/kit/adapters/memory/price-relevance';
import { buildShortlist } from '../../src/agents/order-calc/build-shortlist';
import { loadProposal } from '../../src/agents/order-calc/state';
import { searchKnowledgeSuppliers } from '../../src/agents/order-calc/search-sources';
import type { ShortlistEntry } from '../../src/kit/domain/shortlist';
import {
  SHORTLIST_TIERS,
  selectByTiers,
  shortlistTierOf,
} from '../../src/kit/domain/shortlist-compare';
import type { PurchaseRequest } from '../../src/kit/domain/models';
import type { SupplierCard } from '../../src/kit/domain/supplier-card';
import type { PriceRelevanceInput } from '../../src/kit/ports/price-relevance';
import {
  ADJECTIVE_SUBJECT_MARK,
  rowSubjectOf,
  withSubjectChecked,
} from '../../src/product-phrase';
import { CTX } from '../agents/support';
import { ORDER_REQUEST, REQUEST_ID, buildOrderDeps } from '../agents/order-support';

/**
 * Приёмка .82, D4: прилагательное вместо предмета не удаляется, а понижается до «похожего» с
 * подписью и идёт после всех прочих; слитные названия правило не трогает; составное через дефис с
 * другим существительным впереди - «похожее». Данные синтетические.
 */
describe('rowSubjectOf: составные и слитные названия', () => {
  const kind = (position: string, name: string): string => rowSubjectOf(position, name).kind;

  test('«Фильтр-пакеты» при «пакеты» - близкое, не тот же товар', () => {
    expect(rowSubjectOf('пакеты', 'Фильтр-пакеты одноразовые')).toEqual({
      kind: 'close',
      word: 'фильтр-пакеты',
    });
  });

  test('«брелок-обвес» и «подвес-обвес» остаются тем же товаром', () => {
    expect(kind('подвесы и обвесы', 'Брелок-обвес белый')).toBe('same');
    expect(kind('подвесы и обвесы', 'Подвес-обвес для сумки')).toBe('same');
  });

  test('слитное длинное название правилом не разбирается', () => {
    expect(kind('наушники', 'НаушникибеспроводныеJBLTUNE125BTчерные')).toBe('unrelated');
  });
});

describe('withSubjectChecked: прилагательное остаётся строкой «похожего»', () => {
  const row = (productName: string, grade: 'exact' | 'analog' = 'exact') => ({
    grade,
    row: { productName },
    reason: undefined as string | undefined,
  });

  test('«Магнитная рамка» при «магниты» не удаляется', () => {
    const [kept] = withSubjectChecked('магниты', [row('Магнитная рамка для фотографий')]);
    expect(kept?.grade).toBe('analog');
    expect(kept?.reason).toContain(ADJECTIVE_SUBJECT_MARK);
  });

  test('уже «похожий» тоже получает подпись, предмет строки не меняется', () => {
    const [kept] = withSubjectChecked('подвесы', [row('Фонарь подвесной', 'analog')]);
    expect(kept?.reason).toContain(ADJECTIVE_SUBJECT_MARK);
    const [same] = withSubjectChecked('подвесы', [row('Подвес стеклянный')]);
    expect(same?.grade).toBe('exact');
  });
});

describe('ярус: цены только по прилагательному - ниже карточки по группе', () => {
  const weakPrice = {
    item: 'x',
    amount: 5,
    currency: 'RUB',
    approximate: true,
    similar: true,
    gradeReason: `${ADJECTIVE_SUBJECT_MARK} «подвесной», предмет заявки не назван`,
  } as never;
  const entry = (id: string, patch: Partial<ShortlistEntry>): ShortlistEntry =>
    ({ supplierId: id, name: id, sources: ['knowledge'], score: 1, ...patch }) as ShortlistEntry;

  test('selectByTiers: ярус только про цену, слова «прилагательное» ярус не меняют (.83)', () => {
    const weak = entry('weak', { prices: [weakPrice] });
    const similar = entry('similar', {
      prices: [{ item: 'x', amount: 5, currency: 'RUB', approximate: true } as never],
    });
    const group = entry('group', { cardGroup: '«g»: брелоки' });
    expect(shortlistTierOf(weak)).toBe(SHORTLIST_TIERS.approximate);
    expect(shortlistTierOf(group)).toBe(SHORTLIST_TIERS.none);
    const picked = selectByTiers([weak, similar, group], 10).required.map((e) => e.supplierId);
    expect(picked).toEqual(['weak', 'similar', 'group']);
  });
});

const DATE = '2026-01-01';
const card = (id: string, categories: string[]): SupplierCard => ({
  id,
  name: id,
  status: 'new',
  contacts: [{ fullName: 'Иван', email: `${id}@example.test`, isPrimary: true }],
  supplies: { categories, brands: [], regions: [] },
  terms: {},
  notes: [],
});
const allExact = (input: PriceRelevanceInput): unknown => ({
  results: input.items.map((item) => ({
    item: item.item,
    grades: item.names.map(({ key }) => ({ key, grade: 'exact', reason: 'тест' })),
  })),
});

describe('полный путь: подвесной фонарь при «подвесы»', () => {
  async function run(goodCount: number) {
    const request: PurchaseRequest = {
      ...ORDER_REQUEST,
      items: [{ name: 'подвесы', quantity: 10, unit: 'не указана' }],
    };
    const deps = await buildOrderDeps({ request });
    deps.priceRelevance = new MemoryPriceRelevanceChecker(allExact);
    const rows: Array<[string, string, number]> = [['lamp', 'Фонарь подвесной', 10]];
    for (let at = 0; at < goodCount; at += 1) {
      rows.push([`good${at}`, 'Подвес стеклянный', 50 + at]);
    }
    for (const [id, name, price] of rows) {
      // D35: общее «сувениры» область не подтверждает; поставщик называет группу через брелоки.
      await deps.suppliers.saveCard(card(id, ['брелоки']));
      await deps.prices.saveImport(
        id,
        [{ supplierId: id, productName: name, price, currency: 'RUB', date: DATE }] as never,
        `seed-${id}`,
      );
    }
    const all = (await Promise.all(rows.map(([id]) => deps.prices.listBySupplier(id)))).flat();
    deps.prices.searchRankedProducts = async () => all;
    await searchKnowledgeSuppliers.execute({ requestId: REQUEST_ID }, deps, CTX);
    await buildShortlist.execute({ requestId: REQUEST_ID }, deps, CTX);
    return ((await loadProposal(deps, REQUEST_ID))?.entries ?? []).map((item) => item.supplierId);
  }

  test('есть лучшие: фонарь за пределом списка', async () => {
    const ids = await run(12);
    expect(ids).not.toContain('lamp');
  });

  test('лучших нет: фонарь остаётся последним, а не удалён', async () => {
    const ids = await run(2);
    expect(ids).toContain('lamp');
    expect(ids[ids.length - 1]).toBe('lamp');
  });
});
