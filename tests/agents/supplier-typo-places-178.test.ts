import { beforeEach, describe, expect, test } from 'bun:test';
import { MemoryAccessPolicy, MemoryTableExporter } from '@business-ai/adapters';
import { findCard } from '../../src/agents/order-calc/named-suppliers';
import { searchKnowledgeSuppliers } from '../../src/agents/order-calc/search-sources';
import { exportSuppliers } from '../../src/agents/suppliers/export-suppliers';
import { findSupplierCard } from '../../src/agents/suppliers/supplier-tools';
import { searchSuppliers } from '../../src/kit/application/search-suppliers';
import { ACTION_EXPORT_SUPPLIERS } from '../../src/kit/domain/access.owned';
import type { SupplierCard } from '../../src/kit/domain/supplier-card';
import { CTX } from './support';
import { ORDER_REQUEST, REQUEST_ID, buildOrderDeps } from './order-support';
import { THREAD_A, USER_A, buildSupplierWorld, turnContext } from './suppliers-support';

/*
 * patch-178: подсказка при опечатке в остальных поисках по базе - поставщики по части названия,
 * выгрузка, категория и бренд. Значения берутся только из базы; названия вымышленные.
 */

function card(id: string, name: string, categories: string[], brands: string[] = []): SupplierCard {
  return {
    id,
    name,
    status: 'active',
    contacts: [{ fullName: 'Пётр', email: `${id}@example.test`, isPrimary: true }],
    supplies: { categories, brands, regions: [] },
    terms: {},
    notes: [],
  };
}

const CARDS = [
  card('zar', 'ООО «Фарфор Зареченска»', ['посуда из фарфора', 'вазы'], ['Luminarc']),
  card('mill', 'ООО Кондитерская Мельница', ['мармелад']),
  card('vega', 'АО «Вега Строй»', ['кирпич', 'цемент']),
];

async function worldWith() {
  const world = buildSupplierWorld();
  for (const item of CARDS) await world.suppliers.saveCard(item);
  return world;
}

const ctx = turnContext(USER_A, THREAD_A, 'order-calc');

describe('findSupplierCard: опечатка в категории или бренде', () => {
  let host: Awaited<ReturnType<typeof worldWith>>['host'];
  beforeEach(async () => {
    host = (await worldWith()).host;
  });

  test('категория и бренд с опечаткой - значения базы вопросом, карточек нет', async () => {
    const byCategory = await findSupplierCard.execute({ category: 'мармилад' }, host, ctx);
    expect(byCategory.count).toBe(0);
    expect(byCategory.didYouMeanValues).toEqual(['мармелад']);
    expect(byCategory.message).toContain('вы имели в виду');
    const byBrand = await findSupplierCard.execute({ brand: 'Luminark' }, host, ctx);
    expect(byBrand.didYouMeanValues).toEqual(['Luminarc']);
  });

  test('товара в базе нет или поиск нашёл - подсказки нет', async () => {
    const absent = await findSupplierCard.execute({ category: 'фанера' }, host, ctx);
    expect(absent.didYouMeanValues).toBeUndefined();
    const found = await findSupplierCard.execute({ category: 'кирпич' }, host, ctx);
    expect(found.count).toBe(1);
    expect(found.didYouMeanValues).toBeUndefined();
  });
});

describe('остальные поиски по названию', () => {
  test('searchSuppliers: опечатка - didYouMean, поставщиков в выдаче нет', async () => {
    const { suppliers } = await worldWith();
    const out = await searchSuppliers.execute(
      { query: 'Вегга Строй', limit: 10 },
      { suppliers },
      CTX,
    );
    expect(out.suppliers).toEqual([]);
    expect(out.didYouMean?.map((item) => item.id)).toEqual(['vega']);
    const other = await searchSuppliers.execute(
      { query: 'Мебель Опт', limit: 10 },
      { suppliers },
      CTX,
    );
    expect(other.didYouMean).toBeUndefined();
  });

  test('выгрузка по части названия: в отказе похожие названия вопросом', async () => {
    const world = await worldWith();
    const access = new MemoryAccessPolicy();
    access.allow({ userId: USER_A, botId: 'order-calc', action: ACTION_EXPORT_SUPPLIERS });
    world.deps.access = access;
    world.deps.tableExporter = new MemoryTableExporter();
    const run = exportSuppliers.execute(
      { fields: ['название'], query: 'Кондитерская Мельнеца' },
      world.host,
      ctx,
    );
    const message = await run.then(() => '', (error: Error) => error.message);
    expect(message).toContain('«ООО Кондитерская Мельница»');
    expect(message).toContain('вы имели в виду');
  });

  test('findCard без подсказки: сверка кодом похожее название не получает', async () => {
    const { suppliers } = await worldWith();
    const silent = await findCard({ suppliers }, 'Вегга Строй', { suggest: false });
    expect(silent.kind).toBe('none');
    expect((await findCard({ suppliers }, 'Вегга Строй')).kind).toBe('ambiguous');
  });
});

describe('searchKnowledgeSuppliers: свой запрос с опечаткой', () => {
  test('ничего не найдено - похожие категории карточек; по позициям заявки - нет', async () => {
    // Свой запрос идёт только под заявкой с тем же товаром (16.12: чужой товар - новая заявка).
    const deps = await buildOrderDeps({
      request: { ...ORDER_REQUEST, items: [{ name: 'мармилад', quantity: 1, unit: 'шт' }] },
    });
    for (const item of CARDS) await deps.suppliers.saveCard(item);
    const typo = await searchKnowledgeSuppliers.execute(
      { requestId: REQUEST_ID, query: 'мармилад' },
      deps,
      CTX,
    );
    expect(typo.found).toBe(0);
    expect(typo.didYouMeanValues).toEqual(['мармелад']);
    // Без query (поиск по позиции с опечаткой) подсказка та же.
    const byTypoItem = await searchKnowledgeSuppliers.execute({ requestId: REQUEST_ID }, deps, CTX);
    expect(byTypoItem.didYouMeanValues).toEqual(['мармелад']);
    const exactDeps = await buildOrderDeps();
    for (const item of CARDS) await exactDeps.suppliers.saveCard(item);
    const byItems = await searchKnowledgeSuppliers.execute(
      { requestId: REQUEST_ID },
      exactDeps,
      CTX,
    );
    expect(byItems.didYouMeanValues).toBeUndefined();
  });
});
