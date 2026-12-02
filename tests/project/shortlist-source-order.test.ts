import { describe, expect, test } from 'bun:test';
import { MemoryShortlistComparer } from '../../src/kit/adapters/memory/shortlist-comparer';
import { orderShortlistPool } from '../../src/agents/order-calc/shortlist-compare';
import type { ShortlistCompareFacts } from '../../src/kit/domain/shortlist-compare';
import type { ShortlistEntry, SupplierSource } from '../../src/kit/domain/shortlist';

/**
 * Порядок источников при ранжировании с моделью (решение владельца 01.12.2026): модель
 * упорядочивает только базу, поэтому не может поднять канал или интернет. Только синтетика.
 */

const LIMIT = 10;
const ids = (entries: readonly ShortlistEntry[]): string[] => entries.map((e) => e.supplierId);

function entry(
  id: string,
  source: SupplierSource,
  extra: Partial<ShortlistEntry> = {},
): ShortlistEntry {
  return {
    supplierId: id,
    name: id,
    sources: [source],
    score: 0.5,
    references: [],
    prices: [{ item: 'Арматура', amount: 100, currency: 'RUB' }],
    ...extra,
  };
}

/** Модель, которая разворачивает присланный ей порядок. */
const reversing = (): MemoryShortlistComparer =>
  new MemoryShortlistComparer((facts: ShortlistCompareFacts) => ({
    order: [...facts.candidates].reverse().map((candidate) => ({ id: candidate.id })),
  }));

describe('порядок источников с моделью', () => {
  const pool = (): ShortlistEntry[] => [
    entry('web', 'web', { city: 'Москва' }),
    entry('tg', 'telegram', { prices: [{ item: 'Арматура', amount: 1, currency: 'RUB' }] }),
    entry('tg-msk', 'telegram', { city: 'Москва' }),
    entry('b1', 'knowledge', { city: 'Пермь' }),
    entry('b2', 'knowledge', { city: 'Пермь' }),
  ];

  test('модели уходит только база, канал и интернет встают после неё', async () => {
    const comparer = reversing();
    const ordered = await orderShortlistPool(
      { shortlistCompare: { comparer } },
      pool(),
      LIMIT,
      undefined,
    );
    expect(ordered.method).toBe('model');
    expect(ordered.compared).toBe(2);
    expect(comparer.seen[0]?.candidates).toHaveLength(2);
    expect(ids(ordered.entries).slice(0, 2)).toEqual(['b2', 'b1']);
    expect(ids(ordered.entries).slice(2)).toEqual(['tg', 'tg-msk', 'web']);
  });

  test('названный город сортирует внутри источника и с моделью, и по правилу', async () => {
    const request = { locations: ['Москва'] };
    const withModel = await orderShortlistPool(
      { shortlistCompare: { comparer: reversing() } },
      pool(),
      LIMIT,
      undefined,
      request,
    );
    const byRule = await orderShortlistPool({}, pool(), LIMIT, undefined, request);
    expect(ids(withModel.entries).slice(2)).toEqual(['tg-msk', 'tg', 'web']);
    expect(ids(byRule.entries).slice(2)).toEqual(['tg-msk', 'tg', 'web']);
    expect(ids(byRule.entries).slice(0, 2).sort()).toEqual(['b1', 'b2']);
  });
});
