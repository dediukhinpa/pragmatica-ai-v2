import { describe, expect, test } from 'bun:test';
import { buildShortlist } from '../../src/agents/order-calc/build-shortlist';
import { searchKnowledgeSuppliers } from '../../src/agents/order-calc/search-sources';
import { loadProposal } from '../../src/agents/order-calc/state';
import { shortlistHeaderLines } from '../../src/agents/order-calc/shortlist-message';
import { webPricesFields } from '../../src/agents/order-calc/web-enrichment';
import type { PurchaseRequest } from '../../src/kit/domain/models';
import type { SupplierCard } from '../../src/kit/domain/supplier-card';
import { cardDomainDoubtful } from '../../src/product-phrase';
import { CTX } from '../agents/support';
import { ORDER_REQUEST, REQUEST_ID, buildOrderDeps } from '../agents/order-support';

/**
 * D35, финальный живой S1 (c424563e): «подвесы и обвесы» в Екатеринбурге. Названия строк и
 * состав шапки взяты из записи S1.1 и S1.2; поставщики названы по записи, данные публичные.
 */

const POSITIONS = ['подвесы', 'обвесы'];
const price = (item: string, offer: string, amount: number) => ({
  item,
  offer,
  amount,
  currency: 'RUB',
});

describe('интернет: омонимы узкой группы не показываются вовсе', () => {
  test('РАДУГА КАМНЯ: «Подвесное кашпо макроме» при «подвесы» - ни цены, ни строки', () => {
    const facts = { prices: [price('подвесы', 'Подвесное кашпо макроме с кольцами, 70см', 414)] };
    const fields = webPricesFields(facts as never, POSITIONS, new Set(), ['Шары из камня']);
    expect(fields).toEqual({});
  });

  test('Сима-Ленд: «Декоративные металлические подвески» (фурнитура) - снята', () => {
    const facts = {
      prices: [price('подвесы', 'Декоративные металлические подвески', 2.2)],
      // Одиночная цена без названия омоним не заменяет.
      price: { amount: 2.2, currency: 'RUB' },
    };
    const fields = webPricesFields(facts as never, POSITIONS, new Set(), ['Фурнитура']);
    expect(fields).toEqual({});
  });

  test('«Брелок-обвес» остаётся с ценой, снятая строка соседа её не отнимает', () => {
    const facts = {
      prices: [
        price('подвесы', 'Подвесное кашпо макроме', 414),
        price('обвесы', 'Брелок-обвес из паракорда', 890),
      ],
    };
    const fields = webPricesFields(facts as never, POSITIONS);
    expect(fields.webPrices).toHaveLength(1);
    expect(fields.webPrices?.[0]?.offer).toBe('Брелок-обвес из паракорда');
    expect(fields.webPrices?.[0]?.similar).toBeUndefined();
  });
});

describe('карточка без цен: «найден по товару заявки» требует признака области', () => {
  test('категории без членов группы - сомнительна, с членом группы - нет', () => {
    expect(cardDomainDoubtful(POSITIONS, ['сувениры', 'корпоративные подарки'])).toBe(true);
    expect(cardDomainDoubtful(POSITIONS, ['кулоны и подвески', 'минералы'])).toBe(true);
    expect(cardDomainDoubtful(POSITIONS, ['брелоки и сувениры'])).toBe(false);
    // Позиция вне узкой группы: правило молчит.
    expect(cardDomainDoubtful(['кружки'], ['сувениры'])).toBe(false);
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
    } as never;
  }

  test('полный путь: карточка с «подвесами» из камня - не «по товару заявки»', async () => {
    const request: PurchaseRequest = {
      ...ORDER_REQUEST,
      items: [{ name: 'подвесы', quantity: 10, unit: 'не указана' }],
    };
    const deps = await buildOrderDeps({ request });
    // Слово «подвесы» в названии, а категории - общие: найдена, но область не подтверждена.
    await deps.suppliers.saveCard(card('stone', 'Подвесы из камня', ['сувениры', 'минералы']));
    await deps.suppliers.saveCard(card('charm', 'Брелочная', ['брелоки', 'подвесы']));
    await searchKnowledgeSuppliers.execute({ requestId: REQUEST_ID }, deps, CTX);
    await buildShortlist.execute({ requestId: REQUEST_ID }, deps, CTX);
    const shown = (await loadProposal(deps, REQUEST_ID))?.entries ?? [];
    const stone = shown.find((item) => item.supplierId === 'stone');
    expect(stone?.goodsUnchecked).toBe(true);
    expect(stone?.reason ?? '').not.toContain('по товару заявки');
    // Карточка с точной категорией «подвесы» остаётся подтверждённой.
    const charm = shown.find((item) => item.supplierId === 'charm');
    expect(charm?.goodsUnchecked).toBeUndefined();
    expect(charm?.categoryConfirmed).toBe(true);
  });
});

describe('шапка S1.1 и S1.2: Екатеринбург', () => {
  const entry = (id: string, extra: Record<string, unknown>) => ({
    supplierId: id,
    name: id,
    sources: ['knowledge'],
    score: 1,
    references: [],
    locationGroup: 'Екатеринбург',
    ...extra,
  });
  const header = (entries: unknown[]): string =>
    shortlistHeaderLines({
      requestId: 'r',
      version: 'v',
      createdAt: '2026-12-21T00:00:00Z',
      placeWhere: 'в Екатеринбурге',
      supplyKind: { kind: 'contract', basis: 'rule', markers: [] },
      compared: entries.length,
      sources: [],
      entries,
    } as never).join('\n');

  test('МОТОР и Сима-Ленд в городе, товар не подтверждён: первая строка R16, без «в в»', () => {
    const text = header([
      entry('motor', { kinds: ['stock'], goodsUnchecked: true }),
      entry('sima', { kinds: ['stock'], goodsUnchecked: true }),
    ]);
    expect(text).toContain('В Екатеринбурге подходящих не нашли');
    expect(text).not.toContain('Изготовителей');
    expect(text).not.toContain('в в');
  });

  test('подходящие в городе - только склады: «Изготовителей в Екатеринбурге», одним «в»', () => {
    const text = header([entry('a', { kinds: ['stock'], categoryConfirmed: true })]);
    expect(text).toContain('Изготовителей в Екатеринбурге не нашли');
    expect(text).not.toContain('в в');
    expect(text).not.toContain('подходящих не нашли');
  });

  test('подходящий есть среди непроверенных: изготовителей смотрим по подходящим', () => {
    const text = header([
      entry('motor', { kinds: ['stock'], goodsUnchecked: true }),
      entry('maker', { kinds: ['contract'], categoryConfirmed: true }),
    ]);
    expect(text).not.toContain('Изготовителей');
    expect(text).not.toContain('подходящих не нашли');
  });
});
