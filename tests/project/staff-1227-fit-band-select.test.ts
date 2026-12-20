import { describe, expect, test } from 'bun:test';
import type { ShortlistEntry } from '../../src/kit/domain/shortlist';
import { arrangeShortlist, planShortlist } from '../../src/kit/domain/shortlist-compare';

/**
 * Приёмка .82, D2: полоса пригодности (точная цена, точная категория, похожее, только группа) -
 * главный ключ отбора; вид и город сортируют внутри полосы. Синтетика.
 */
function entry(id: string, patch: Partial<ShortlistEntry>): ShortlistEntry {
  return {
    supplierId: id,
    name: id,
    sources: ['knowledge'],
    score: 1,
    references: [],
    ...patch,
  } as ShortlistEntry;
}

const GROUP = '«обвесы, подвесы и брелоки»: брелоки';
const LIMIT = 10;
const GROUP_ONLY_COUNT = 12;

function groupOnly(): ShortlistEntry[] {
  return Array.from({ length: GROUP_ONLY_COUNT }, (_, at) =>
    entry(`group${at}`, {
      cardGroup: GROUP,
      city: at < 2 ? 'Екатеринбург' : 'Тула',
      kinds: ['contract'],
    }),
  );
}
const exactCategory = [
  // Другой город и вид «нанесение» / пустой вид: прежде уходили за карточки по группе.
  entry('cat-stock', { city: 'Санкт-Петербург', categoryConfirmed: true, kinds: ['stock', 'contract'] }),
  entry('cat-empty', { city: 'Челябинск', categoryConfirmed: true }),
  entry('cat-branding', { city: 'Обнинск', categoryConfirmed: true, kinds: ['branding'] }),
];

describe('полоса пригодности выше вида и города при отборе', () => {
  for (const wish of [undefined, 'contract', 'stock'] as const) {
    test(`вид ${wish ?? 'не задан'}: точные категории в первых ${LIMIT}, выше карточек по группе`, () => {
      const pool = [...groupOnly(), ...exactCategory];
      const plan = planShortlist(pool, LIMIT, ['Екатеринбург'], undefined, wish);
      const shown = arrangeShortlist(plan, pool, LIMIT, ['Екатеринбург']).map((e) => e.supplierId);
      for (const id of ['cat-stock', 'cat-empty', 'cat-branding']) {
        expect(shown.slice(0, 3)).toContain(id);
      }
      // Местные карточки по группе идут следом, не выше.
      expect(shown.slice(3, 5)).toEqual(['group0', 'group1']);
    });
  }

  test('точная цена выше точной категории, а та выше похожего', () => {
    const priced = entry('priced', {
      city: 'Пермь',
      kinds: ['branding'],
      prices: [{ item: 'x', amount: 5, currency: 'RUB' } as never],
    });
    const similar = entry('similar', {
      city: 'Екатеринбург',
      kinds: ['contract'],
      prices: [{ item: 'x', amount: 5, currency: 'RUB', approximate: true } as never],
    });
    const pool = [similar, ...groupOnly(), ...exactCategory, priced];
    const plan = planShortlist(pool, LIMIT, ['Екатеринбург'], undefined, 'contract');
    const shown = arrangeShortlist(plan, pool, LIMIT, ['Екатеринбург']).map((e) => e.supplierId);
    expect(shown[0]).toBe('priced');
    expect(shown.indexOf('similar')).toBeGreaterThan(shown.indexOf('cat-branding'));
    expect(shown.indexOf('similar')).toBeLessThan(shown.indexOf('group0'));
  });
});
