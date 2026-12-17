import { beforeEach, describe, expect, test } from 'bun:test';
import type { GradedPriceRow } from '../../src/agents/order-calc/price-relevance';
import { confirmRowKinds } from '../../src/agents/order-calc/row-kind-confirm';
import { searchKnowledgeSuppliers } from '../../src/agents/order-calc/search-sources';
import { loadSourceResult } from '../../src/agents/order-calc/state';
import { kindVerdict } from '../../src/kit/domain/product-related';
import type { PriceItem } from '../../src/kit/domain/models';
import type { SupplierCard } from '../../src/kit/domain/supplier-card';
import { CREATED_AT, CTX } from './support';
import { ORDER_REQUEST, REQUEST_ID, buildOrderDeps, type OrderTestDeps } from './order-support';

/**
 * Бой 16.12 (order/2508, «найди 5 поставщиков вязаных изделий из базы»): модель оценила строки
 * `exact`, и все пять поставщиков стояли как «тот же товар, что в заявке», хотя «Носочки
 * Вязаные цветочки» - ёлочные игрушки. Три исхода по категориям поставщика: подтверждено - в
 * списке; противоречит - исключён; неизвестно (категорий нет) - в конце, «товары не проверены».
 * Формы строк и профили - как в бою (синтетика), слов в коде нет.
 */
const POSITION = 'вязаные изделия';

const card = (id: string, name: string, categories: string[]): SupplierCard => ({
  id,
  name,
  status: 'active',
  contacts: [],
  supplies: { categories, brands: [], regions: [] },
  terms: {},
  notes: [],
});

/** Строка так, как её отдаёт проверка моделью в бою: `exact`, `checked`. */
const exact = (supplierId: string, productName: string): GradedPriceRow => ({
  row: { supplierId, productName, price: 100, currency: 'RUB', date: CREATED_AT } as PriceItem,
  grade: 'exact',
  checked: true,
});

describe('kindVerdict: чистая проверка «предмет - категории»', () => {
  test('три исхода и слова из любых запросов', () => {
    expect(kindVerdict(POSITION, ['Вязаные изделия'])).toBe('confirmed');
    expect(kindVerdict(POSITION, ['Новогодние игрушки', 'Ёлочные украшения'])).toBe('contradicts');
    // Общие категории («одежда», «пошив») предмет не опровергают: неизвестно, не противоречие.
    expect(kindVerdict(POSITION, ['Трикотаж', 'Футболки', 'Поло', 'Пошив'])).toBe('unknown');
    expect(kindVerdict(POSITION, ['сувенирная продукция', 'корпоративные подарки'])).toBe('unknown');
    expect(kindVerdict(POSITION, [])).toBe('unknown');
    expect(kindVerdict(POSITION, [' ', ''])).toBe('unknown');
    // Частичное совпадение («изделия» из кожи): правило не решает - неизвестно, не противоречие.
    expect(kindVerdict(POSITION, ['Изделия из кожи'])).toBe('unknown');
    // Главное существительное названо - уточнения (материал, «с логотипом») не обязательны.
    expect(kindVerdict('ваза керамическая', ['вазы'])).toBe('confirmed');
    expect(kindVerdict('ручка шариковая с логотипом', ['ручки', 'канцелярия'])).toBe('confirmed');
    // Другой запрос - тот же механизм, без зашитых слов.
    expect(kindVerdict('фарфоровые вазы', ['Вазы фарфоровые', 'Посуда'])).toBe('confirmed');
    expect(kindVerdict('фарфоровые вазы', ['Спецодежда'])).toBe('contradicts');
  });

  test('справочник связей (данные) переводит «противоречит» в «неизвестно»', () => {
    const related = new Map([['шапк', ['колпак']]]);
    expect(kindVerdict('шапка вязаная', ['Колпаки'], { related })).toBe('confirmed');
    expect(kindVerdict('шапка вязаная', ['Колпаки'])).toBe('contradicts');
  });
});

describe('строки прайса: подтверждено / противоречит / неизвестно', () => {
  let deps: OrderTestDeps;
  beforeEach(async () => {
    deps = await buildOrderDeps({
      request: { ...ORDER_REQUEST, items: [{ name: POSITION, quantity: 50, unit: 'шт' }] },
    });
    await deps.suppliers.saveCard(
      card('anna', 'ANNA WENGE', ['Новогодние игрушки', 'Ёлочные украшения', 'Интерьерные игрушки']),
    );
    await deps.suppliers.saveCard(
      card('modern', 'Модерн', ['Трикотаж', 'Футболки', 'Поло', 'Пошив']),
    );
    await deps.suppliers.saveCard(card('gifts', 'Gifts.ru', []));
    for (const [id, name] of [
      ['three', 'Три Сезона'],
      ['winta', 'WINTA'],
      ['first', 'Первая вязальная'],
      ['pled', '1001PLED'],
    ] as const) {
      await deps.suppliers.saveCard(card(id, name, ['Вязаные изделия']));
    }
  });

  const run = (rows: GradedPriceRow[]) =>
    confirmRowKinds(deps, CTX, ORDER_REQUEST, [POSITION], [rows]).then(([kept]) => kept ?? []);

  test('противоречащие категории исключены, общие остаются в конце; событие без текста карточки', async () => {
    const logged: Array<[string, unknown]> = [];
    deps.log = (event, fields) => logged.push([event, fields]);
    const kept = await run([
      exact('anna', 'Носочки Вязаные цветочки'),
      exact('anna', 'Рукавички Вязаные цветочки'),
      exact('modern', 'Безрукавки белые'),
    ]);
    // Игрушки исключены; «Модерн» (трикотаж, пошив - общие категории) остаётся без «тот же товар».
    expect(kept.map((entry) => [entry.row.supplierId, entry.grade, entry.unverified])).toEqual([
      ['modern', 'analog', true],
    ]);
    // Причина «не проверен» названа кодом и поставщиком: категории общие («трикотаж»), не пустые.
    expect(logged).toEqual([
      ['row_kind_verdicts', { contradicted: 2, unknown: 1 }],
      ['row_kind_unknown', { supplierId: 'modern', reason: 'categories_unrelated' }],
    ]);
  });

  test('категория называет изделие: «тот же товар» остаётся у четырёх поставщиков', async () => {
    const kept = await run(
      ['three', 'winta', 'first', 'pled'].map((id) => exact(id, 'Безрукавки белые')),
    );
    expect(kept.map((entry) => [entry.row.supplierId, entry.grade])).toEqual([
      ['three', 'exact'],
      ['winta', 'exact'],
      ['first', 'exact'],
      ['pled', 'exact'],
    ]);
  });

  test('категорий нет: поставщик остаётся, но не «тот же товар» и не «похожий»', async () => {
    const kept = await run([exact('gifts', 'Безрукавки белые')]);
    expect(kept).toHaveLength(1);
    expect(kept[0]).toMatchObject({ grade: 'analog', unverified: true });
  });

  test('список не пустеет из-за пустых категорий; противоречащие уходят', async () => {
    const kept = await run([
      exact('anna', 'Носочки Вязаные цветочки'),
      exact('gifts', 'Безрукавки белые'),
      exact('pled', 'Безрукавки белые'),
    ]);
    expect(kept.map((entry) => entry.row.supplierId)).toEqual(['gifts', 'pled']);
  });

  test('сбой чтения карточек: неизвестно, поставщик остаётся без метки «тот же товар»', async () => {
    deps.suppliers.getCards = async () => {
      throw new Error('db down');
    };
    const kept = await run([exact('anna', 'Носочки Вязаные цветочки')]);
    expect(kept[0]).toMatchObject({ grade: 'analog', unverified: true });
  });
});

describe('поиск по категориям карточки', () => {
  test('карточка с категорией запроса идёт выше кандидата по слову в строке прайса', async () => {
    const deps = await buildOrderDeps({
      request: { ...ORDER_REQUEST, items: [{ name: POSITION, quantity: 10, unit: 'шт' }] },
    });
    await deps.suppliers.saveCard(card('bycat', 'Три Сезона', ['Вязаные изделия']));
    await deps.suppliers.saveCard(card('byrow', 'Склад', ['Хозтовары']));
    await deps.prices.saveImport(
      'byrow',
      [{ supplierId: 'byrow', productName: 'Мешок вязаный', price: 5, currency: 'RUB', date: '2026-01-01' }],
      'seed-byrow',
    );
    await searchKnowledgeSuppliers.execute({ requestId: REQUEST_ID }, deps, CTX);
    const found = (await loadSourceResult(deps, REQUEST_ID, 'knowledge'))?.candidates ?? [];
    const score = (id: string): number => found.find((item) => item.supplierId === id)?.score ?? -1;
    expect(score('bycat')).toBeGreaterThan(0);
    expect(score('bycat')).toBeGreaterThanOrEqual(score('byrow'));
  });
});
