import { beforeEach, describe, expect, test } from 'bun:test';
import type { GradedPriceRow } from '../../src/agents/order-calc/price-relevance';
import { confirmRowKinds } from '../../src/agents/order-calc/row-kind-confirm';
import type { PriceItem } from '../../src/kit/domain/models';
import type { SupplierCard } from '../../src/kit/domain/supplier-card';
import { CREATED_AT, CTX } from './support';
import { ORDER_REQUEST, buildOrderDeps, type OrderTestDeps } from './order-support';

/**
 * Бой 16.12 (order/2508, «найди 5 поставщиков вязаных изделий из базы»): модель оценила строки
 * `exact`, и в ответе все пять поставщиков стояли как «тот же товар, что в заявке», хотя
 * «Носочки Вязаные цветочки» - ёлочные игрушки. Формы строк и профиль поставщика те же, что в
 * бою (синтетика): exact допустим только при подтверждении профилем поставщика.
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

describe('exact только при совместимом профиле поставщика', () => {
  let deps: OrderTestDeps;
  beforeEach(async () => {
    deps = await buildOrderDeps({
      request: { ...ORDER_REQUEST, items: [{ name: POSITION, quantity: 50, unit: 'шт' }] },
    });
    await deps.suppliers.saveCard(
      card('wooden', 'Wooden Christmas & Interior Toys', ['Ёлочные игрушки', 'Интерьерные игрушки']),
    );
    await deps.suppliers.saveCard(card('modern', 'Модерн', ['Рабочая одежда']));
    await deps.suppliers.saveCard(card('gifts', 'Gifts.ru', []));
    await deps.suppliers.saveCard(card('knit', 'Вязальня', ['Вязаные изделия']));
  });

  const run = (rows: GradedPriceRow[]) =>
    confirmRowKinds(deps, CTX, ORDER_REQUEST, [POSITION], [rows]).then(([kept]) => kept ?? []);

  test('реальные строки боя с оценкой exact не остаются «тем же товаром»', async () => {
    const kept = await run([
      exact('modern', 'Безрукавки белые'),
      exact('wooden', 'Носочки Вязаные цветочки'),
      exact('wooden', 'Рукавички Вязаные цветочки'),
      exact('gifts', 'Безрукавки белые'),
    ]);
    expect(kept.filter((entry) => entry.grade === 'exact')).toEqual([]);
    expect(kept).toEqual([]);
  });

  test('профиль поставщика называет изделие - строка остаётся точной', async () => {
    const kept = await run([exact('knit', 'Безрукавки белые'), exact('wooden', 'Носочки Вязаные')]);
    expect(kept.map((entry) => [entry.row.supplierId, entry.grade])).toEqual([['knit', 'exact']]);
  });

  test('вид поставщика неизвестен (категорий нет) - не exact', async () => {
    const kept = await run([exact('gifts', 'Носочки Вязаные цветочки')]);
    expect(kept.some((entry) => entry.grade === 'exact')).toBe(false);
  });

  test('сбой чтения карточек: поставщик остаётся, но как «похожий», не «тот же товар»', async () => {
    deps.suppliers.getCards = async () => {
      throw new Error('db down');
    };
    const kept = await run([exact('wooden', 'Носочки Вязаные цветочки')]);
    expect(kept.map((entry) => entry.grade)).toEqual(['analog']);
  });
});
