import { beforeEach, describe, expect, test } from 'bun:test';
import { MemoryAuditRepository, MemoryWebPageReader } from '@business-ai/adapters';
import type { ToolContext } from '@business-ai/core';

import { recordManagerChoice } from '../../src/agents/order-calc/ask-manager-to-choose';
import { askManagerToChoose } from '../../src/agents/order-calc/ask-manager-to-choose';
import { buildShortlist } from '../../src/agents/order-calc/build-shortlist';
import { searchKnowledgeSuppliers, searchWeb } from '../../src/agents/order-calc/search-sources';
import { loadProposal } from '../../src/agents/order-calc/state';
import { recordSupplierCardDecision } from '../../src/agents/order-calc/supplier-card-offer';
import { withSupplierProfiles } from '../../src/agents/order-calc/shortlist-profiles';
import { MemoryWebCandidateEnricher } from '../../src/kit/adapters/memory/web-candidate-model';
import type { PriceItem } from '../../src/kit/domain/models';
import type { SupplierCard } from '../../src/kit/domain/supplier-card';
import type { SupplierKind } from '../../src/kit/domain/supplier-card-full';
import {
  SHORTLIST_KIND_ACTOR,
  SUPPLIER_AUDIT_SHORTLIST_KIND,
  detectShortlistKinds,
  shortlistRowKinds,
} from '../../src/shortlist-supplier-kinds';
import {
  STOCK_SKU_MIN_ROWS,
  confidentSupplierKinds,
  type SupplierKindFacts,
} from '../../src/supplier-kinds-backfill';
import { CREATED_AT, CTX } from '../agents/support';
import { REQUEST_ID, buildOrderDeps, type OrderTestDeps } from '../agents/order-support';

/**
 * Вид поставщика при составлении шорт-листа (patch-143, Z6): карточка без вида получает вид по
 * правилам эвристики 08.12, уверенный сразу пишется (только в пустое поле), сомнение - нет.
 * Только синтетика: вымышленные поставщики, адреса в зоне .test.
 */

const MANAGER = 'manager-1';
const employee: ToolContext = { ...CTX, initiator: { kind: 'user', userId: MANAGER } };
const MUG = 'Кружка керамическая';
const MUG_PRICE = 150;

/** Факты для правил без единого признака. */
function facts(extra: Partial<SupplierKindFacts> = {}): SupplierKindFacts {
  return {
    id: 'f1',
    kinds: [],
    categories: [],
    personalizationTypes: [],
    website: null,
    offeringKinds: [],
    priceFiles: [],
    ...extra,
  };
}

describe('уверенные признаки вида', () => {
  test('артикулы с остатками - складская, уверенно', () => {
    const verdict = confidentSupplierKinds(
      facts({ priceFiles: [{ sourceFile: 'прайс.xlsx', skuRows: 3, skuStockRows: 3 }] }),
    );
    expect(verdict).toEqual({ kinds: ['stock'], rules: ['prices_sku_stock'], doubtful: [] });
  });

  test('артикулы без остатков и «завод» в адресе сайта - сомнение, вид не даётся', () => {
    const skuOnly = facts({
      priceFiles: [{ sourceFile: 'прайс.xlsx', skuRows: STOCK_SKU_MIN_ROWS, skuStockRows: 0 }],
    });
    expect(confidentSupplierKinds(skuOnly)).toEqual({ kinds: [], rules: [], doubtful: ['stock'] });
    const factory = facts({ website: 'https://zavod-primer.test' });
    expect(confidentSupplierKinds(factory)).toEqual({
      kinds: [],
      rules: [],
      doubtful: ['contract'],
    });
  });

  test('товарные группы, поля карточки и технология в адресе сайта - уверенно', () => {
    expect(confidentSupplierKinds(facts({ categories: ['Нанесение логотипа'] })).kinds).toEqual([
      'branding',
    ]);
    expect(confidentSupplierKinds(facts({ categories: ['Пошив под заказ'] })).kinds).toEqual([
      'contract',
    ]);
    expect(confidentSupplierKinds(facts({ offeringKinds: ['contract'] })).kinds).toEqual([
      'contract',
    ]);
    expect(confidentSupplierKinds(facts({ website: 'https://gravirovka.test' })).kinds).toEqual([
      'branding',
    ]);
  });

  test('уверенный и слабый признак вместе: пишется только уверенный вид', () => {
    const verdict = confidentSupplierKinds(
      facts({ categories: ['Нанесение логотипа'], website: 'https://zavod-primer.test' }),
    );
    expect(verdict).toEqual({
      kinds: ['branding'],
      rules: ['categories_branding'],
      doubtful: ['contract'],
    });
  });
});

/** Карточка поставщика для сборки: цена на кружку, вид и товарные группы - по аргументам. */
async function seedSupplier(
  deps: OrderTestDeps,
  id: string,
  kinds: SupplierKind[],
  items: Array<Partial<PriceItem>> = [{}],
): Promise<void> {
  await deps.suppliers.upsert({ id, name: `Поставщик ${id}` });
  await deps.prices.saveImport(
    id,
    items.map((item) => ({
      supplierId: id,
      productName: MUG,
      price: MUG_PRICE,
      currency: 'RUB',
      date: CREATED_AT,
      ...item,
    })),
    `seed-${id}`,
  );
  await deps.suppliers.saveCard({
    id,
    name: `Поставщик ${id}`,
    status: 'active',
    contacts: [],
    supplies: { categories: [], brands: [], regions: [] },
    terms: {},
    notes: [],
    supplierKinds: kinds,
  });
}

/** Строки складского прайса: артикул и остаток (уверенный признак складской продукции). */
const STOCK_ROWS: Array<Partial<PriceItem>> = [
  { sku: 'A-1', stockQuantity: 40 },
  { sku: 'A-2', stockQuantity: 0 },
];
/** Артикулы без остатков: слабый признак, только сомнение. */
const SKU_ONLY_ROWS: Array<Partial<PriceItem>> = Array.from(
  { length: STOCK_SKU_MIN_ROWS },
  (_, index) => ({ sku: `B-${index}` }),
);

const MUGS = {
  id: REQUEST_ID,
  dealRef: 'D-1',
  items: [{ name: 'Кружка', quantity: 300, unit: 'шт' }],
  createdAt: CREATED_AT,
};

describe('шорт-лист определяет вид карточек без вида', () => {
  let deps: OrderTestDeps;
  let events: Array<{ event: string; fields?: Record<string, string | number | boolean> }>;
  beforeEach(async () => {
    deps = await buildOrderDeps({ request: MUGS });
    await seedSupplier(deps, 'k-brand', ['branding']);
    await seedSupplier(deps, 'k-auto', [], STOCK_ROWS);
    await seedSupplier(deps, 'k-doubt', [], SKU_ONLY_ROWS);
    events = [];
    deps.log = (event, fields) => void events.push({ event, ...(fields ? { fields } : {}) });
  });

  async function build(beforeBuild: () => void = () => undefined): Promise<string[]> {
    const input = { requestId: REQUEST_ID };
    await searchKnowledgeSuppliers.execute(input, deps, CTX);
    beforeBuild();
    await buildShortlist.execute(input, deps, CTX);
    const saved = await loadProposal(deps, REQUEST_ID);
    return saved?.entries.map((entry) => entry.supplierId) ?? [];
  }

  test('без вида -> после шорт-листа вид в базе, источник - агент, учтён в порядке', async () => {
    const order = await build();
    const card = await deps.suppliers.getCard('k-auto');
    expect(card?.supplierKinds).toEqual(['stock']);
    expect(card?.updatedBy).toBe(SHORTLIST_KIND_ACTOR);
    const note = card?.notes.at(-1);
    expect(note?.authorId).toBe(SHORTLIST_KIND_ACTOR);
    expect(note?.text).toContain('Вид поставщика: готовая складская продукция.');
    expect(note?.text).toContain('агент при составлении шорт-листа');
    // Запрос - готовый товар: найденный вид поднимает поставщика выше другого вида и без вида.
    expect(order).toEqual(['k-auto', 'k-brand', 'k-doubt']);
    const saved = await loadProposal(deps, REQUEST_ID);
    const auto = saved?.entries.find((entry) => entry.supplierId === 'k-auto');
    expect(auto?.kinds).toEqual(['stock']);
    expect(auto?.kindUndetermined).toBeUndefined();
  });

  test('запись вида - в журнал аудита карточек: id и виды, без названий', async () => {
    const audit = new MemoryAuditRepository();
    const card = await deps.suppliers.getCard('k-auto');
    if (card === null) throw new Error('нет карточки');
    await detectShortlistKinds({ ...deps, supplierCards: { audit } }, [card]);
    const entries = await audit.list();
    expect(entries.map((entry) => [entry.action, entry.actor, entry.details])).toEqual([
      [SUPPLIER_AUDIT_SHORTLIST_KIND, SHORTLIST_KIND_ACTOR, 'supplier=k-auto kinds=stock'],
    ]);
  });

  test('сомнение -> вид не записан, строка с пометкой «вид не определён», в конце', async () => {
    const order = await build();
    const card = await deps.suppliers.getCard('k-doubt');
    expect(card?.supplierKinds ?? []).toEqual([]);
    expect(card?.notes ?? []).toHaveLength(0);
    expect(order.at(-1)).toBe('k-doubt');
    const saved = await loadProposal(deps, REQUEST_ID);
    const doubt = saved?.entries.find((entry) => entry.supplierId === 'k-doubt');
    expect(doubt?.kinds).toEqual([]);
    expect(doubt?.kindUndetermined).toBe(true);
    const summary = events.find((item) => item.event === 'shortlist_kind_detect');
    expect(summary?.fields).toMatchObject({ checked: 2, written: 1, doubtful: 1, failed: 0 });
  });

  test('занятое поле не перезаписывается: карточка с видом не трогается', async () => {
    const before = await deps.suppliers.getCard('k-brand');
    await build();
    const after = await deps.suppliers.getCard('k-brand');
    expect(after?.supplierKinds).toEqual(['branding']);
    expect(after?.updatedAt).toBe(before?.updatedAt);
    expect(after?.notes).toEqual(before?.notes ?? []);
  });

  test('вид внесли вручную, пока агент определял: запись пропущена, вид человека', async () => {
    const snapshot = await deps.suppliers.getCard('k-auto');
    if (snapshot === null) throw new Error('нет карточки');
    // Человек ставит вид «контрактная» между чтением пула и записью агента.
    await deps.suppliers.saveCard({ ...snapshot, supplierKinds: ['contract'] });
    const saves: string[] = [];
    const saveCard = deps.suppliers.saveCard.bind(deps.suppliers);
    deps.suppliers.saveCard = (card: SupplierCard, options) => {
      saves.push(card.id);
      return saveCard(card, options);
    };
    const found = await detectShortlistKinds(deps, [snapshot]);
    expect(found.get('k-auto')).toEqual({ status: 'known', kinds: ['contract'] });
    expect(saves).toEqual([]);
    expect((await deps.suppliers.getCard('k-auto'))?.supplierKinds).toEqual(['contract']);
  });

  test('сбой чтения прайса: шорт-лист собран, вид не записан, событие сбоя', async () => {
    const order = await build(() => {
      deps.prices.listBySupplier = () => Promise.reject(new Error('база недоступна'));
    });
    expect(order).toHaveLength(3);
    expect((await deps.suppliers.getCard('k-auto'))?.supplierKinds ?? []).toEqual([]);
    expect(events.map((item) => item.event)).toContain('shortlist_kind_detect_failed');
    const saved = await loadProposal(deps, REQUEST_ID);
    // Не определяли - пометки «не определён» нет: показ напишет прежнее «вид не указан».
    expect(saved?.entries.some((entry) => entry.kindUndetermined === true)).toBe(false);
  });

  test('названный вне пула: вид определяется при показе, пометка пула сохраняется', async () => {
    const auto = await deps.suppliers.getCard('k-auto');
    if (auto === null) throw new Error('нет карточки');
    const row = (supplierId: string, extra: object = {}) => ({
      supplierId,
      name: supplierId,
      sources: ['knowledge' as const],
      score: 1,
      references: [],
      ...extra,
    });
    const rows = await withSupplierProfiles(
      deps,
      [row('k-auto'), row('k-doubt', { kinds: [], kindUndetermined: true })],
      { products: [], technology: '' },
    );
    expect(rows.map((entry) => entry.kinds)).toEqual([['stock'], []]);
    expect(rows.map((entry) => entry.kindUndetermined)).toEqual([undefined, true]);
    expect((await deps.suppliers.getCard('k-auto'))?.supplierKinds).toEqual(['stock']);
  });
});

describe('вид строки шорт-листа', () => {
  test('вид карточки главнее пометки и найденного раньше', () => {
    expect(
      shortlistRowKinds({ supplierKinds: ['stock'] }, undefined, {
        kinds: [],
        kindUndetermined: true,
      }),
    ).toEqual({ kinds: ['stock'] });
    expect(
      shortlistRowKinds({ supplierKinds: [] }, { status: 'undetermined', reason: 'doubtful' }),
    ).toEqual({ kinds: [], kindUndetermined: true });
    expect(
      shortlistRowKinds({}, { status: 'detected', kinds: ['branding'], written: false }),
    ).toEqual({ kinds: ['branding'] });
    expect(shortlistRowKinds({}, undefined)).toEqual({ kinds: [] });
  });
});

describe('веб-кандидат с новой карточкой', () => {
  let deps: OrderTestDeps;
  const site = (host: string): string => `https://${host}`;

  async function createFrom(host: string): Promise<SupplierCard> {
    deps = await buildOrderDeps();
    deps.webPageReader = new MemoryWebPageReader({
      [host]: [{ url: `${site(host)}/`, text: 'Главная. Пермь, тел. +7 342 555-00-11' }],
    });
    deps.webEnricher = new MemoryWebCandidateEnricher(() => ({ city: 'Пермь' }));
    const input = { requestId: REQUEST_ID };
    await searchKnowledgeSuppliers.execute(input, deps, CTX);
    await searchWeb.execute(input, deps, CTX);
    const { version } = await buildShortlist.execute(input, deps, CTX);
    await askManagerToChoose.execute({ requestId: REQUEST_ID, version }, deps, CTX);
    const asked = await recordManagerChoice.execute(
      { requestId: REQUEST_ID, decision: 'picked', picks: [`${site(host)}/catalog`] },
      deps,
      { ...employee, holdTurn: () => undefined },
    );
    expect(asked.status).toBe('card_missing');
    const out = await recordSupplierCardDecision.execute({ decision: 'create' }, deps, employee);
    expect(out.status).toBe('created');
    const id = out.cards?.[0]?.supplierId ?? '';
    const card = await deps.suppliers.getCard(id);
    if (card === null) throw new Error('карточка не заведена');
    return card;
  }

  test('технология нанесения в адресе сайта: вид записан в новую карточку', async () => {
    const card = await createFrom('gravirovka-primer.test');
    expect(card.supplierKinds).toEqual(['branding']);
    expect(card.notes.at(-1)?.text).toContain('адрес сайта о нанесении');
  });

  test('«завод» в адресе сайта - сомнение: вид не записан', async () => {
    const card = await createFrom('zavod-primer.test');
    expect(card.supplierKinds ?? []).toEqual([]);
  });
});
