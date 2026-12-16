import { beforeEach, describe, expect, test } from 'bun:test';
import type { GradedPriceRow } from '../../src/agents/order-calc/price-relevance';
import { confirmRowKinds } from '../../src/agents/order-calc/row-kind-confirm';
import type { OrderCalcDeps } from '../../src/agents/order-calc/deps';
import type { PriceItem } from '../../src/kit/domain/models';
import type { SupplierCard } from '../../src/kit/domain/supplier-card';
import { CREATED_AT, CTX } from './support';
import { ORDER_REQUEST, buildOrderDeps, type OrderTestDeps } from './order-support';

/**
 * Подтверждение вида изделия у строк прайса (жалоба order/60, «вязаные изделия»): строка по
 * одному общему слову проходит, только если категории поставщика или судья её подтвердили.
 * Данные синтетические, судья - двойник.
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

const row = (
  supplierId: string,
  productName: string,
  grade: 'exact' | 'analog' = 'exact',
): GradedPriceRow => ({
  row: { supplierId, productName, price: 100, currency: 'RUB', date: CREATED_AT } as PriceItem,
  grade,
  checked: true,
});

type CardFitChecker = NonNullable<OrderCalcDeps['cardFit']>;
type CardFitPair = Parameters<CardFitChecker['check']>[0][number];

/** Судья-двойник: «другой товар» для названий со словами из `others`; пары запоминает. */
function judge(others: readonly string[]): { checker: CardFitChecker; asked: CardFitPair[] } {
  const asked: CardFitPair[] = [];
  const checker: CardFitChecker = {
    check: async (pairs) => {
      asked.push(...pairs);
      return {
        rejected: pairs.map((pair) =>
          others.some((word) => pair.texts.join(' ').toLowerCase().includes(word)),
        ),
        sent: pairs.length,
        cached: 0,
      };
    },
  };
  return { checker, asked };
}

describe('подтверждение вида изделия у строк прайса', () => {
  let deps: OrderTestDeps;
  beforeEach(async () => {
    deps = await buildOrderDeps({
      request: { ...ORDER_REQUEST, items: [{ name: POSITION, quantity: 50, unit: 'шт' }] },
    });
    await deps.suppliers.saveCard(card('s-knit', 'Вязальня', ['Вязаные изделия']));
    await deps.suppliers.saveCard(card('s-toys', 'Ёлочка', ['Новогодние украшения']));
    await deps.suppliers.saveCard(card('s-wear', 'Одежда Плюс', ['Одежда', 'Спецодежда']));
    await deps.suppliers.saveCard(card('s-print', 'Печатник', ['Нанесение логотипа']));
  });

  const run = (rows: GradedPriceRow[]) =>
    confirmRowKinds(deps, CTX, ORDER_REQUEST, [POSITION], [rows]).then(([kept]) => kept ?? []);

  test('одно слово названия, чужой раздел и судья «другой товар» - строка убирается', async () => {
    const { checker, asked } = judge(['шар']);
    deps.cardFit = checker;
    const kept = await run([row('s-toys', 'Носочки Вязаные (ёлочный шар)')]);
    expect(kept).toEqual([]);
    // Решает код по профилю поставщика, судью не спрашиваем (16.12, order/2508).
    expect(asked).toHaveLength(0);
  });

  test('категории поставщика называют изделие - судья не нужен, строка остаётся', async () => {
    const { checker, asked } = judge(['шар']);
    deps.cardFit = checker;
    const kept = await run([row('s-knit', 'Безрукавки белые', 'analog')]);
    expect(kept).toHaveLength(1);
    expect(asked).toHaveLength(0);
  });

  test('два слова позиции в названии - строка подтверждена без категории и судьи', async () => {
    const { checker, asked } = judge(['шар']);
    deps.cardFit = checker;
    const kept = await run([row('s-toys', 'Изделия вязаные детские')]);
    expect(kept).toHaveLength(1);
    expect(asked).toHaveLength(0);
  });

  test('судья «тот же товар» строку не спасает: профиль поставщика её не подтверждает', async () => {
    deps.cardFit = judge([]).checker;
    expect(await run([row('s-toys', 'Носочки Вязаные')])).toHaveLength(0);
  });

  test('нет судьи или сбой судьи на результат не влияют: решает профиль поставщика', async () => {
    deps.cardFit = undefined;
    expect(await run([row('s-toys', 'Носочки Вязаные')])).toHaveLength(0);
    deps.cardFit = {
      check: async () => {
        throw new Error('model down');
      },
    };
    expect(await run([row('s-toys', 'Носочки Вязаные')])).toHaveLength(0);
    expect(await run([row('s-knit', 'Безрукавки белые')])).toHaveLength(1);
  });

  test('позиция из одного слова решается прежними правилами: проверки нет', async () => {
    const { checker, asked } = judge(['шар']);
    deps.cardFit = checker;
    const kept = await confirmRowKinds(
      deps,
      CTX,
      ORDER_REQUEST,
      ['носки'],
      [[row('s-toys', 'Носочки Вязаные')]],
    );
    expect(kept[0]).toHaveLength(1);
    expect(asked).toHaveLength(0);
  });

  test('строка с названием-существительным позиции не сомнительна (регрессия «фарфоровые вазы»)', async () => {
    const { checker, asked } = judge(['шар']);
    deps.cardFit = checker;
    const kept = await confirmRowKinds(
      deps,
      CTX,
      ORDER_REQUEST,
      ['фарфоровые вазы'],
      [[row('s-toys', 'Ваза керамическая напольная'), row('s-toys', 'Вазочка декоративная')]],
    );
    expect(kept[0]).toHaveLength(2);
    expect(asked).toHaveLength(0);
  });

  test('«похожий» без подтверждения: противоречащая категория убирает, общая оставляет в конце', async () => {
    const { checker, asked } = judge([]);
    deps.cardFit = checker;
    // Обобщённые случаи жалобы order/60 (названия компаний - синтетика): игрушка с одним
    // общим словом, одежда другого вида, «изделие» как единственное общее слово.
    const kept = await run([
      row('s-toys', 'Носочки Вязаные цветочки', 'analog'),
      row('s-wear', 'Безрукавки белые', 'analog'),
      row('s-print', 'На изделие L', 'analog'),
    ]);
    // Игрушки (категории про другое) исключены; одежда и нанесение - общие категории: остаются
    // без «тот же товар» (analog, товары не проверены), судья не нужен.
    expect(kept.map((entry) => [entry.row.supplierId, entry.grade, entry.unverified])).toEqual([
      ['s-wear', 'analog', true],
      ['s-print', 'analog', true],
    ]);
    expect(asked).toHaveLength(0);
  });

  test('«похожий» остаётся, если категория поставщика называет вид изделия', async () => {
    deps.cardFit = judge(['шар']).checker;
    const kept = await run([
      row('s-knit', 'Безрукавки белые', 'analog'),
      row('s-knit', 'На изделие L', 'analog'),
    ]);
    expect(kept).toHaveLength(2);
  });

  test('точный товар с одним словом: профиль не подтверждает - убирается, подтверждает - остаётся', async () => {
    deps.cardFit = judge([]).checker;
    const kept = await run([
      row('s-toys', 'Носочки Вязаные цветочки'),
      row('s-wear', 'Безрукавки белые'),
      row('s-knit', 'Безрукавки белые'),
    ]);
    expect(kept.map((entry) => [entry.row.supplierId, entry.grade])).toEqual([
      ['s-wear', 'analog'],
      ['s-knit', 'exact'],
    ]);
  });
});
