import { describe, expect, test } from 'bun:test';
import {
  groupByKind,
  orderShortlistByRule,
  regroupByLocation,
} from '../../../src/kit/domain/shortlist-compare';
import type { ShortlistEntry } from '../../../src/kit/domain/shortlist';
import type { SupplierKind } from '../../../src/kit/domain/supplier-card-full';

/**
 * Шорт-лист по видам поставщика (решение владельца 08.12.2026): отбор и показ по виду запроса,
 * «товар + нанесение» - сначала оба вида, затем поровну товар и нанесение, без вида - в конце.
 */

const LIMIT = 10;

/** Поставщик базы с ценой на кружку: чем меньше `amount`, тем выше по правилу цены. */
function base(id: string, kinds: SupplierKind[] | undefined, amount = 100): ShortlistEntry {
  return {
    supplierId: id,
    name: id,
    sources: ['knowledge'],
    score: 0.5,
    references: [],
    prices: [{ item: 'кружка', amount, currency: 'RUB' }],
    ...(kinds === undefined ? {} : { kinds }),
  };
}
const web = (id: string): ShortlistEntry => ({
  supplierId: id,
  name: id,
  sources: ['web'],
  score: 0.5,
  references: [],
  kinds: [],
});
const ids = (entries: readonly ShortlistEntry[]): string[] => entries.map((e) => e.supplierId);
/** `count` поставщиков с префиксом и видами; цена растёт с номером. */
const many = (prefix: string, count: number, kinds: SupplierKind[]): ShortlistEntry[] =>
  Array.from({ length: count }, (_, n) => base(`${prefix}${n + 1}`, kinds, 100 + n));

describe('один вид запроса', () => {
  test('нужный вид первым, другой вид за ним, без вида - в конце, даже самый дешёвый', () => {
    const pool = [
      base('none-cheap', [], 10),
      base('contract', ['contract'], 50),
      base('stock-dear', ['stock'], 300),
      base('stock', ['stock'], 200),
    ];
    expect(ids(orderShortlistByRule(pool, LIMIT, [], undefined, 'stock'))).toEqual([
      'stock',
      'stock-dear',
      'contract',
      'none-cheap',
    ]);
  });

  test('места достаются нужному виду: другой вид и без вида не вытесняют его', () => {
    const pool = [...many('c', 6, ['contract']), ...many('n', 4, []), ...many('s', 6, ['stock'])];
    const shown = orderShortlistByRule(pool, LIMIT, [], 20, 'stock');
    expect(ids(shown)).toEqual([
      's1', 's2', 's3', 's4', 's5', 's6', 'c1', 'c2', 'c3', 'c4',
    ]);
  });

  test('услуги нанесения: исполнители нанесения выше поставщиков товара', () => {
    const pool = [base('stock', ['stock'], 10), base('brand', ['branding'], 500)];
    expect(ids(orderShortlistByRule(pool, LIMIT, [], undefined, 'branding'))).toEqual([
      'brand',
      'stock',
    ]);
  });

  test('без вида базы - перед интернетом: порядок источников прежний', () => {
    const pool = [web('w1'), base('none', []), base('stock', ['stock'])];
    expect(ids(orderShortlistByRule(pool, LIMIT, [], undefined, 'stock'))).toEqual([
      'stock',
      'none',
      'w1',
    ]);
  });

  test('виды не прочитаны (сбой): порядок как раньше, без группировки', () => {
    const pool = [base('a', undefined, 300), base('b', undefined, 100)];
    expect(ids(orderShortlistByRule(pool, LIMIT, [], undefined, 'stock'))).toEqual(
      ids(orderShortlistByRule(pool, LIMIT)),
    );
  });

  test('вид важнее названного города', () => {
    const pool = [
      { ...base('ekb-contract', ['contract']), city: 'Екатеринбург' },
      { ...base('msk-stock', ['stock']), city: 'Москва' },
    ];
    expect(ids(orderShortlistByRule(pool, LIMIT, ['Екатеринбург'], undefined, 'stock'))).toEqual(
      ['msk-stock', 'ekb-contract'],
    );
  });
});

describe('товар + нанесение: деление 10 мест', () => {
  test('2 «и то и другое», много товара и нанесения -> 2 + 4 товара + 4 нанесения', () => {
    const pool = [
      ...many('p', 8, ['stock']),
      ...many('b', 8, ['branding']),
      ...many('x', 2, ['stock', 'branding']),
    ];
    const shown = orderShortlistByRule(pool, LIMIT, [], 20, 'stock_branding');
    expect(ids(shown)).toEqual(['x1', 'x2', 'p1', 'p2', 'p3', 'p4', 'b1', 'b2', 'b3', 'b4']);
  });

  test('нечётное число мест: лишнее место - поставщику товара', () => {
    const pool = [
      ...many('p', 8, ['stock']),
      ...many('b', 8, ['branding']),
      ...many('x', 3, ['stock', 'branding']),
    ];
    const shown = orderShortlistByRule(pool, LIMIT, [], 20, 'stock_branding');
    expect(ids(shown)).toEqual(['x1', 'x2', 'x3', 'p1', 'p2', 'p3', 'p4', 'b1', 'b2', 'b3']);
  });

  test('товара мало - места добирает нанесение; другие виды и без вида - только в остаток', () => {
    const pool = [
      ...many('o', 3, ['contract']),
      ...many('n', 3, []),
      ...many('p', 2, ['stock']),
      ...many('b', 9, ['branding']),
    ];
    const shown = orderShortlistByRule(pool, LIMIT, [], 20, 'stock_branding');
    expect(ids(shown)).toEqual(['p1', 'p2', 'b1', 'b2', 'b3', 'b4', 'b5', 'b6', 'b7', 'b8']);
  });

  test('«и то и другое» больше мест: товар и нанесение отдельно не показываются', () => {
    const pool = [...many('x', 12, ['stock', 'branding']), ...many('p', 3, ['stock'])];
    const shown = orderShortlistByRule(pool, LIMIT, [], 20, 'stock_branding');
    expect(shown).toHaveLength(LIMIT);
    expect(ids(shown).every((id) => id.startsWith('x'))).toBe(true);
  });

  test('всем хватает мест: оба, товар, нанесение, другой вид, без вида', () => {
    const pool = [
      base('none', []),
      base('other', ['contract']),
      base('brand', ['branding']),
      base('prod', ['stock']),
      base('both', ['stock', 'branding']),
    ];
    expect(ids(orderShortlistByRule(pool, LIMIT, [], undefined, 'stock_branding'))).toEqual([
      'both',
      'prod',
      'brand',
      'other',
      'none',
    ]);
  });

  test('группы отбора: лучшие по порядку правила на свои места, остаток - отдельно', () => {
    const groups = groupByKind(
      [...many('p', 6, ['stock']), ...many('b', 6, ['branding']), base('x', ['stock', 'branding'])],
      'stock_branding',
      4,
    );
    expect(groups.map(ids)).toEqual([
      ['x'],
      ['p1', 'p2', 'b1'],
      ['p3', 'p4', 'p5', 'p6', 'b2', 'b3', 'b4', 'b5', 'b6'],
      [],
      [],
    ]);
  });
});

describe('показ после обогащения', () => {
  test('перегруппировка по городу не ломает порядок видов', () => {
    const shown = [
      { ...base('brand', ['branding']), city: 'Екатеринбург' },
      base('both', ['stock', 'branding']),
      web('w1'),
      base('none', []),
    ];
    expect(ids(regroupByLocation(shown, ['Екатеринбург'], 'stock_branding'))).toEqual([
      'both',
      'brand',
      'none',
      'w1',
    ]);
  });
});
