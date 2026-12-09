import { describe, expect, test } from 'bun:test';
import { MemoryPriceRelevanceChecker } from '../../src/kit/adapters/memory/price-relevance';
import { buildShortlist } from '../../src/agents/order-calc/build-shortlist';
import { loadSourceResult } from '../../src/agents/order-calc/state';
import { searchKnowledgeSuppliers } from '../../src/agents/order-calc/search-sources';
import {
  PRICE_RELEVANCE_MAX_NAMES,
  filterRelevantPrices,
  splitCall,
  type PriceRowsOfItem,
} from '../../src/agents/order-calc/price-relevance';
import type { PriceItem } from '../../src/kit/domain/models';
import type { PriceRelevanceInput } from '../../src/kit/ports/price-relevance';
import type { PurchaseRequest } from '../../src/kit/domain/models';
import type { SupplierCard } from '../../src/kit/domain/supplier-card';
import type { SupplierCandidate } from '../../src/kit/domain/shortlist';
import { CTX } from './support';
import { ORDER_REQUEST, REQUEST_ID, buildOrderDeps, type OrderTestDeps } from './order-support';

/** Этап 121: проверка релевантности строк прайсов моделью и слова упаковки. Синтетика. */

const REQUEST: PurchaseRequest = {
  ...ORDER_REQUEST,
  items: [
    { name: 'Мёд в стеклянных банках', quantity: 30, unit: 'шт' },
    { name: 'Орехи в стеклянных банках', quantity: 30, unit: 'шт' },
  ],
};

function card(id: string, name: string): SupplierCard {
  return {
    id,
    name,
    status: 'new',
    contacts: [{ fullName: 'Иван', email: `${id}@example.test`, isPrimary: true }],
    supplies: { categories: [], brands: [], regions: [] },
    terms: {},
    notes: [],
  };
}

const ROWS: ReadonlyArray<readonly [string, string, string, number]> = [
  ['honey', 'Пасека', 'Мёд цветочный 250 г в стеклянной банке', 400],
  ['nuts', 'Кедровый бор', 'Орехи кедровые очищенные', 900],
  ['tea', 'Чайный двор', 'Сокочай Имбирь, Апельсин и Мёд', 150],
  ['tea', 'Чайный двор', 'Сокочай Грецкий орех', 160],
  ['medal', 'Сувениры', 'Стеклянный медальон 90мм', 100],
  ['ball', 'Стекло', 'Стеклянный шар', 80],
];

async function seed(): Promise<OrderTestDeps> {
  const deps = await buildOrderDeps({ request: REQUEST });
  for (const [id, name] of ROWS.map(([id, name]) => [id, name] as const)) {
    await deps.suppliers.saveCard(card(id, name));
  }
  for (const [supplierId, , productName, price] of ROWS) {
    await deps.prices.saveImport(
      supplierId,
      [
        ...(await deps.prices.listBySupplier(supplierId)),
        { supplierId, productName, price, currency: 'RUB', date: '2026-01-01' },
      ],
      `seed-${supplierId}-${productName}`,
    );
  }
  return deps;
}

async function knowledgeCandidates(deps: OrderTestDeps): Promise<SupplierCandidate[]> {
  await searchKnowledgeSuppliers.execute({ requestId: REQUEST_ID }, deps, CTX);
  return (await loadSourceResult(deps, REQUEST_ID, 'knowledge'))?.candidates ?? [];
}

async function foundIds(deps: OrderTestDeps): Promise<string[]> {
  await searchKnowledgeSuppliers.execute({ requestId: REQUEST_ID }, deps, CTX);
  const result = await loadSourceResult(deps, REQUEST_ID, 'knowledge');
  return (result?.candidates ?? []).map((c) => c.supplierId ?? '').sort();
}

/** Ответ-двойник: оценка по правилу от названия, ключи берутся из входа. */
function gradedBy(
  grade: (name: string) => 'exact' | 'analog' | 'wrong',
): (input: PriceRelevanceInput) => unknown {
  return (input) => ({
    results: input.items.map((item) => ({
      item: item.item,
      grades: item.names.map(({ key, name }) => ({ key, grade: grade(name), reason: 'тест' })),
    })),
  });
}

/** Модель-двойник: чай и всё с «Соко» - не тот товар, остальное - тот же. */
const teaRejecting = gradedBy((name) => (name.startsWith('Сокочай') ? 'wrong' : 'exact'));

describe('слова упаковки не становятся признаками товара', () => {
  test('позиции с тарой без модели: мёд и орехи найдены, медальон и шар - нет', async () => {
    const ids = await foundIds(await seed());
    expect(ids).toContain('honey');
    expect(ids).toContain('nuts');
    expect(ids).not.toContain('medal');
    expect(ids).not.toContain('ball');
  });
});

describe('проверка релевантности строк прайсов моделью', () => {
  test('классификатор отсеивает чай; поставщик без строк выпадает из кандидатов', async () => {
    const deps = await seed();
    deps.priceRelevance = new MemoryPriceRelevanceChecker(teaRejecting);
    const ids = await foundIds(deps);
    expect(ids).toContain('honey');
    expect(ids).toContain('nuts');
    expect(ids).not.toContain('tea');
    expect(ids).not.toContain('medal');
    expect(ids).not.toContain('ball');
  });

  test('один вызов на сборку; модели уходят только позиции и названия товаров', async () => {
    const deps = await seed();
    const checker = new MemoryPriceRelevanceChecker(teaRejecting);
    deps.priceRelevance = checker;
    await foundIds(deps);
    expect(checker.seen.length).toBe(1);
    const payload = JSON.stringify(checker.seen[0]);
    for (const secret of ['honey', 'Пасека', '400', 'tea@', 'Чайный двор', '900', 'RUB']) {
      expect(payload).not.toContain(secret);
    }
    const items = checker.seen[0]?.items ?? [];
    expect(items.map((item) => item.position)).toEqual([
      'Мёд в стеклянных банках',
      'Орехи в стеклянных банках',
    ]);
    // Тара в позиции не мешает находить; в названиях только названия строк.
    expect(items[0]?.names.map((n) => n.name)).toContain('Сокочай Имбирь, Апельсин и Мёд');
  });

  test('отсеянная строка не даёт цену в шорт-лист', async () => {
    const deps = await seed();
    deps.priceRelevance = new MemoryPriceRelevanceChecker(teaRejecting);
    await searchKnowledgeSuppliers.execute({ requestId: REQUEST_ID }, deps, CTX);
    const out = await buildShortlist.execute({ requestId: REQUEST_ID }, deps, CTX);
    expect(JSON.stringify(out)).not.toContain('Чайный двор');
  });

  test('сбой модели: цен нет, поставщик с пометкой «товары не проверены»', async () => {
    const deps = await seed();
    const events: string[] = [];
    deps.log = (event) => void events.push(event);
    deps.priceRelevance = new MemoryPriceRelevanceChecker(() => {
      throw new Error('модель недоступна');
    });
    const candidates = await knowledgeCandidates(deps);
    const tea = candidates.find((candidate) => candidate.supplierId === 'tea');
    expect(tea?.goodsUnchecked).toBe(true);
    // Ни одна строка без проверки не стала ценой («тот же товар») или артикулом.
    for (const candidate of candidates) {
      expect(candidate.prices ?? []).toEqual([]);
      expect(candidate.articles ?? []).toEqual([]);
    }
    expect(events).toContain('price_relevance_failed');
    expect(events).toContain('price_relevance_batches');
  });

  test('ответ не по схеме: то же - цен нет, пометка есть', async () => {
    const deps = await seed();
    deps.priceRelevance = new MemoryPriceRelevanceChecker(() => ({ results: 'нет' }));
    const candidates = await knowledgeCandidates(deps);
    expect(candidates.find((c) => c.supplierId === 'tea')?.goodsUnchecked).toBe(true);
    expect(candidates.flatMap((candidate) => candidate.prices ?? [])).toEqual([]);
  });

  test('отсеяно больше 80%: решение модели принимается, отката нет (бой 29.10)', async () => {
    const deps = await seed();
    const events: string[] = [];
    deps.log = (event) => void events.push(event);
    // Набираем выборку: в «мёде» окажется не меньше пяти названий.
    const extra = ['Мёд липовый', 'Мёд гречишный', 'Мёд акациевый', 'Мёд в сотах'];
    for (const [index, productName] of extra.entries()) {
      const supplierId = `extra-${index}`;
      const date = '2026-01-01';
      await deps.prices.saveImport(
        supplierId,
        [{ supplierId, productName, price: 300, currency: 'RUB', date }],
        supplierId,
      );
    }
    deps.priceRelevance = new MemoryPriceRelevanceChecker(gradedBy(() => 'wrong'));
    const ids = await foundIds(deps);
    expect(ids).not.toContain('tea');
    expect(events).toContain('price_relevance_check');
    expect(events).not.toContain('price_relevance_implausible');
  });

  test('честный полный отказ на малой выборке принимается', async () => {
    const deps = await buildOrderDeps({
      request: { ...ORDER_REQUEST, items: [{ name: 'Мёд', quantity: 1, unit: 'шт' }] },
    });
    await deps.suppliers.saveCard(card('tea', 'Чайный двор'));
    await deps.prices.saveImport(
      'tea',
      [{ supplierId: 'tea', productName: 'Сокочай Имбирь и Мёд', price: 150, currency: 'RUB',
        date: '2026-01-01' }],
      'seed-tea',
    );
    deps.priceRelevance = new MemoryPriceRelevanceChecker(gradedBy(() => 'wrong'));
    expect(await foundIds(deps)).not.toContain('tea');
  });
});

/** Строка прайса для проверки пачек: поставщик на каждое название (по 1 названию на него). */
function rowOf(index: number, productName: string): PriceItem {
  return { supplierId: `s${index}`, productName, price: 100, currency: 'RUB', date: '2026-01-01' };
}

/** Позиция «кружки» из живого хода 08.12 в синтетике: 136 строк, кружки, визитки и ленты. */
function mugsGroup(): PriceRowsOfItem {
  const kinds = ['Кружка керамическая', 'Визитка с гравировкой', 'Лента атласная'];
  const rows = Array.from({ length: OWNER_REQUEST_ROWS }, (_, index) =>
    rowOf(index, `${kinds[index % kinds.length] ?? ''} ${index}`),
  );
  return { position: 'Кружки с логотипом', rows };
}

/** Модель-двойник шлюза: пачку больше `limit` названий не выдерживает (цикл до потолка). */
function failingAbove(limit: number): (input: PriceRelevanceInput) => unknown {
  const graded = gradedBy((name) => (name.startsWith('Кружка') ? 'exact' : 'wrong'));
  return (input) => {
    const names = input.items.reduce((sum, item) => sum + item.names.length, 0);
    if (names > limit) throw new Error('answer_repetitive');
    return graded(input);
  };
}

/** Сколько названий ушло в каждом вызове. */
function sentNames(checker: MemoryPriceRelevanceChecker): number[] {
  return checker.seen.map((input) => input.items.reduce((sum, item) => sum + item.names.length, 0));
}

const OWNER_REQUEST_ROWS = 136;
/** Предел пачки на бою до patch-142 (окружение app). */
const LIVE_MAX_NAMES = 150;

describe('пачки проверки цен: всегда проходит (patch-142)', () => {
  test('пачка не больше 40 названий даже при пределе 150 из окружения', async () => {
    const deps = await buildOrderDeps({ request: REQUEST });
    deps.priceRelevanceMaxNames = LIVE_MAX_NAMES;
    const checker = new MemoryPriceRelevanceChecker(failingAbove(PRICE_RELEVANCE_MAX_NAMES));
    deps.priceRelevance = checker;
    const [graded = []] = await filterRelevantPrices(deps, CTX, [mugsGroup()]);
    expect(Math.max(...sentNames(checker))).toBeLessThanOrEqual(PRICE_RELEVANCE_MAX_NAMES);
    expect(sentNames(checker).reduce((a, b) => a + b, 0)).toBe(OWNER_REQUEST_ROWS);
    // Визитки и ленты отсеяны, кружки остались и проверены; непроверенных нет.
    expect(graded.every(({ row }) => row.productName.startsWith('Кружка'))).toBe(true);
    expect(graded).toHaveLength(Math.ceil(OWNER_REQUEST_ROWS / 3));
    expect(graded.every((entry) => entry.checked === true && entry.unverified !== true)).toBe(true);
  });

  test('сбойная пачка делится пополам, половины проходят - ни одной непроверенной', async () => {
    const deps = await buildOrderDeps({ request: REQUEST });
    const events: Array<[string, Record<string, unknown>]> = [];
    deps.log = (event, fields) => void events.push([event, fields ?? {}]);
    const half = PRICE_RELEVANCE_MAX_NAMES / 2;
    const checker = new MemoryPriceRelevanceChecker(failingAbove(half));
    deps.priceRelevance = checker;
    const [graded = []] = await filterRelevantPrices(deps, CTX, [mugsGroup()]);
    expect(graded.some((entry) => entry.unverified === true)).toBe(false);
    expect(graded.every(({ row }) => row.productName.startsWith('Кружка'))).toBe(true);
    expect(Math.max(...sentNames(checker))).toBe(PRICE_RELEVANCE_MAX_NAMES);
    const summary = events.find(([event]) => event === 'price_relevance_batches')?.[1];
    expect(summary).toMatchObject({ failed: 0, unverifiedRows: 0 });
    expect(Number(summary?.['splits'])).toBeGreaterThan(0);
  });

  test('не ответила и четвертинка: её строки - unverified, остальные проверены', async () => {
    const deps = await buildOrderDeps({ request: REQUEST });
    const graded0 = gradedBy((name) => (name.startsWith('Кружка') ? 'exact' : 'wrong'));
    const poisoned = 'Кружка керамическая 0';
    deps.priceRelevance = new MemoryPriceRelevanceChecker((input) => {
      const names = input.items.flatMap((item) => item.names.map((entry) => entry.name));
      if (names.includes(poisoned)) throw new Error('timeout');
      return graded0(input);
    });
    const [graded = []] = await filterRelevantPrices(deps, CTX, [mugsGroup()]);
    const unverified = graded.filter((entry) => entry.unverified === true);
    expect(unverified.length).toBeGreaterThan(0);
    // Глубина деления 2: непроверенной остаётся не больше четверти пачки.
    expect(unverified.length).toBeLessThanOrEqual(PRICE_RELEVANCE_MAX_NAMES / 4);
    expect(unverified.map(({ row }) => row.productName)).toContain(poisoned);
    expect(unverified.every((entry) => entry.grade === 'analog')).toBe(true);
    expect(graded.filter((entry) => entry.checked === true).length).toBeGreaterThan(0);
  });

  test('деление пополам сохраняет все названия и части позиций', () => {
    const piece = (groupIndex: number, count: number) => ({
      groupIndex,
      position: `p${groupIndex}`,
      entries: Array.from({ length: count }, (_, index) => ({
        key: `p${index + 1}`,
        name: `n${groupIndex}-${index}`,
        nameKey: `n${groupIndex}-${index}`,
      })),
    });
    const [first, second] = splitCall([piece(0, 3), piece(1, 4)]);
    const count = (call: typeof first): number =>
      call.reduce((sum, part) => sum + part.entries.length, 0);
    expect(count(first)).toBe(4);
    expect(count(second)).toBe(3);
    expect(first.map((part) => part.groupIndex)).toEqual([0, 1]);
    expect(second.map((part) => part.groupIndex)).toEqual([1]);
  });
});
