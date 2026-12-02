import { describe, expect, test } from 'bun:test';
import { orderShortlistByRule } from '../../../src/kit/domain/shortlist-compare';
import { type ShortlistEntry } from '../../../src/kit/domain/shortlist';

/**
 * Порядок источников важнее локации (решение владельца 01.12.2026, отменяет этап 169): база,
 * Telegram-канал, интернет; город упорядочивает только внутри источника. Синтетика.
 */

const ids = (entries: readonly ShortlistEntry[]): string[] => entries.map((e) => e.supplierId);

function entry(id: string, extra: Partial<ShortlistEntry> = {}): ShortlistEntry {
  return {
    supplierId: id,
    name: id,
    sources: ['knowledge'],
    score: 0.5,
    references: [],
    prices: [{ amount: 100, currency: 'RUB', vat: 'included' }],
    ...extra,
  };
}

const web = (id: string, city?: string): ShortlistEntry =>
  entry(id, { sources: ['web'], ...(city === undefined ? {} : { city }) });

const channel = (id: string, city?: string): ShortlistEntry =>
  entry(id, { sources: ['telegram'], ...(city === undefined ? {} : { city }) });

describe('источник важнее локации, локация действует внутри источника', () => {
  test('Москва названа: база, канал, интернет; внутри каждого Москва первой', () => {
    const pool = [
      web('wk', 'Казань'),
      web('wm', 'Москва'),
      channel('cn'),
      channel('cm', 'Москва'),
      entry('perm', { city: 'Пермь' }),
      entry('bm', { city: 'Москва' }),
    ];
    expect(ids(orderShortlistByRule(pool, 6, ['Москва']))).toEqual([
      'bm',
      'perm',
      'cm',
      'cn',
      'wm',
      'wk',
    ]);
  });

  test('при нехватке мест канал из названной локации занимает их первым', () => {
    const pool = [entry('b1'), channel('c1'), channel('c2'), channel('cm', 'Москва'), web('w1')];
    expect(ids(orderShortlistByRule(pool, 2, ['Москва']))).toEqual(['b1', 'cm']);
  });

  test('Москва из интернета ниже базы из другого города и без города', () => {
    const pool = [
      entry('spb', { city: 'Санкт-Петербург' }),
      entry('n1'),
      entry('m1', { city: 'Москва' }),
      entry('n2'),
      entry('m2', { city: 'Москва' }),
      web('wm', 'Москва'),
    ];
    expect(ids(orderShortlistByRule(pool, 6, ['Москва']))).toEqual([
      'm1',
      'm2',
      'spb',
      'n1',
      'n2',
      'wm',
    ]);
  });

  test('две локации: в базе и в интернете сначала Екатеринбург, затем Москва', () => {
    const pool = [
      entry('m1', { city: 'Москва' }),
      web('wm', 'Москва'),
      entry('e1', { city: 'Екатеринбург' }),
      web('we', 'Екатеринбург'),
      entry('n1'),
    ];
    expect(ids(orderShortlistByRule(pool, 5, ['Екатеринбург', 'Москва']))).toEqual([
      'e1',
      'm1',
      'n1',
      'we',
      'wm',
    ]);
  });

  test('без локаций порядок прежний: база, затем интернет', () => {
    const pool = [web('wm', 'Москва'), entry('a'), entry('b', { city: 'Москва' })];
    const order = ids(orderShortlistByRule(pool, 3, []));
    expect(order.slice(0, 2).sort()).toEqual(['a', 'b']);
    expect(order[2]).toBe('wm');
  });

  test('состав не меняется: интернет добирает только недостающие места', () => {
    const pool = [
      entry('m1', { city: 'Москва' }),
      entry('n1'),
      web('wm', 'Москва'),
      web('wx'),
    ];
    const withLoc = ids(orderShortlistByRule(pool, 3, ['Москва']));
    const without = ids(orderShortlistByRule(pool, 3, []));
    expect([...withLoc].sort()).toEqual([...without].sort());
  });
});
