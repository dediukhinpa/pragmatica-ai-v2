import { beforeEach, describe, expect, test } from 'bun:test';
import { askManagerToChoose } from '../../src/agents/order-calc/ask-manager-to-choose';
import { buildShortlist } from '../../src/agents/order-calc/build-shortlist';
import { searchKnowledgeSuppliers } from '../../src/agents/order-calc/search-sources';
import { supplyTextOf, withPoolKinds } from '../../src/agents/order-calc/shortlist-profiles';
import { loadProposal } from '../../src/agents/order-calc/state';
import type { SupplierKind } from '../../src/kit/domain/supplier-card-full';
import { CREATED_AT, CTX } from './support';
import { REQUEST_ID, buildOrderDeps, type OrderTestDeps } from './order-support';

/** Шорт-лист по виду запроса (решение владельца 08.12.2026): сборка целиком, синтетика. */

/** Поставщики с ценой на кружку и видами карточки; цена одинаковая - порядок решает вид. */
const SUPPLIERS: ReadonlyArray<readonly [id: string, name: string, kinds: SupplierKind[]]> = [
  ['k-none', 'Без Вида', []],
  ['k-brand', 'Наноситель', ['branding']],
  ['k-prod', 'Склад Кружек', ['stock']],
  ['k-both', 'Кружки и Логотипы', ['stock', 'branding']],
];

async function seed(deps: OrderTestDeps): Promise<void> {
  for (const [id, name, kinds] of SUPPLIERS) {
    await deps.suppliers.upsert({ id, name });
    await deps.prices.saveImport(
      id,
      [{ supplierId: id, productName: 'Кружка керамическая', price: 150, currency: 'RUB', date: CREATED_AT }],
      `seed-${id}`,
    );
    await deps.suppliers.saveCard({
      id,
      name,
      status: 'active',
      contacts: [],
      supplies: { categories: [], brands: [], regions: [] },
      terms: {},
      notes: [],
      supplierKinds: kinds,
    });
  }
}

const MUGS_WITH_LOGO = {
  id: REQUEST_ID,
  dealRef: 'D-1',
  items: [{ name: 'Кружка', quantity: 300, unit: 'шт', requirements: 'с логотипом' }],
  createdAt: CREATED_AT,
};

describe('сборка шорт-листа по виду запроса', () => {
  let deps: OrderTestDeps;
  beforeEach(async () => {
    deps = await buildOrderDeps({ request: MUGS_WITH_LOGO });
    await seed(deps);
  });

  test('«кружки с логотипом»: оба вида, затем товар, нанесение, без вида - в конце', async () => {
    const input = { requestId: REQUEST_ID };
    await searchKnowledgeSuppliers.execute(input, deps, CTX);
    const built = await buildShortlist.execute(input, deps, CTX);
    expect(built.supplyKind).toEqual({ kind: 'stock_branding', basis: 'rule' });
    const saved = await loadProposal(deps, REQUEST_ID);
    expect(saved?.entries.map((entry) => entry.supplierId)).toEqual([
      'k-both',
      'k-prod',
      'k-brand',
      'k-none',
    ]);
    expect(saved?.supplyKind).toEqual({
      kind: 'stock_branding',
      basis: 'rule',
      markers: ['логотип'],
    });
    await askManagerToChoose.execute({ ...input, version: built.version }, deps, CTX);
    expect(JSON.stringify(deps.chat.outbox)).toContain(
      'Подбор по виду поставщика: складская продукция с нанесением (по словам заявки: логотип)',
    );
  });

  test('подсказка модели при найденных кодом словах не берётся', async () => {
    const input = { requestId: REQUEST_ID };
    await searchKnowledgeSuppliers.execute(input, deps, CTX);
    const built = await buildShortlist.execute({ ...input, supplyKindHint: 'branding' }, deps, CTX);
    expect(built.supplyKind).toEqual({ kind: 'stock_branding', basis: 'rule' });
  });

  test('сбой чтения видов: шорт-лист собран, порядок без группировки, событие записано', async () => {
    const input = { requestId: REQUEST_ID };
    await searchKnowledgeSuppliers.execute(input, deps, CTX);
    const events: string[] = [];
    deps.log = (event: string) => void events.push(event);
    const getCards = deps.suppliers.getCards.bind(deps.suppliers);
    let calls = 0;
    deps.suppliers.getCards = (ids: readonly string[]) => {
      calls += 1;
      // Первый вызов сборки - виды пула до отбора; показ читает карточки позже сам.
      return calls === 1 ? Promise.reject(new Error('база недоступна')) : getCards(ids);
    };
    const built = await buildShortlist.execute(input, deps, CTX);
    expect(built.empty).toBe(false);
    expect(events).toContain('shortlist_pool_kinds_failed');
  });
});

describe('текст заявки и виды пула', () => {
  test('товар - из позиций и поля «что нужно», ссылка на задачу не берётся', () => {
    const supply = supplyTextOf(
      { items: [{ name: 'Кружка', quantity: 1, unit: 'шт', requirements: 'белая' }] },
      {
        kind: 'custom_product',
        values: {
          product: 'Кружка 300 мл',
          personalization_tech: 'деколь',
          task_link: 'https://portal.example.test/task/1',
          sample: ' ',
        },
      },
    );
    expect(supply).toEqual({
      products: ['Кружка', 'Кружка 300 мл'],
      details: ['белая', 'деколь'],
      formKind: 'custom_product',
    });
  });

  test('кандидат без карточки получает пустой вид, внешний id карточку не читает', async () => {
    const deps = await buildOrderDeps();
    await seed(deps);
    const asked: string[][] = [];
    const getCards = deps.suppliers.getCards.bind(deps.suppliers);
    deps.suppliers.getCards = (ids: readonly string[]) => {
      asked.push([...ids]);
      return getCards(ids);
    };
    const row = (supplierId: string) => ({
      supplierId,
      name: supplierId,
      sources: ['knowledge' as const],
      score: 1,
      references: [],
    });
    const rows = await withPoolKinds(deps, [row('k-both'), row('s3'), row('ext-abc')]);
    expect(rows.map((entry) => entry.kinds)).toEqual([['stock', 'branding'], [], []]);
    expect(asked).toEqual([['k-both', 's3']]);
  });
});
