import { describe, expect, test } from 'bun:test';
import { withAccuracy } from '../../src/agents/order-calc/request-criteria-update';
import type { PurchaseRequest } from '../../src/kit/domain/models';
import type { ShortlistEntry } from '../../src/kit/domain/shortlist';
import {
  accuracyKeyOf,
  arrangeShortlist,
  planShortlist,
} from '../../src/kit/domain/shortlist-compare';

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
  entry('cat-stock', {
    city: 'Санкт-Петербург',
    categoryConfirmed: true,
    kinds: ['stock', 'contract'],
  }),
  entry('cat-empty', { city: 'Челябинск', categoryConfirmed: true }),
  entry('cat-branding', { city: 'Обнинск', categoryConfirmed: true, kinds: ['branding'] }),
];

describe('полоса пригодности выше вида и города при отборе', () => {
  for (const wish of [undefined, 'contract', 'stock'] as const) {
    test(`вид ${wish ?? 'не задан'}: точные категории в первых ${LIMIT}, выше группы`, () => {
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

/**
 * Город входит в точность находки (D5: поле `accuracy` не меняется), но порядок отбора берёт
 * точность по товару и критериям без города: «другой город» не уводит точную категорию в хвост.
 */
describe('точность без города', () => {
  const placeConflict = (id: string, extra: Partial<ShortlistEntry>): ShortlistEntry =>
    entry(id, { accuracy: 2, accuracyByGoods: 1, ...extra });

  test('accuracyKeyOf берёт ранг без города, когда он известен', () => {
    expect(accuracyKeyOf(placeConflict('a', {}))).toBe(accuracyKeyOf(entry('b', { accuracy: 1 })));
    // Конфликт по самим критериям (нет accuracyByGoods) остаётся конфликтом.
    expect(accuracyKeyOf(entry('c', { accuracy: 2 }))).toBeGreaterThan(
      accuracyKeyOf(entry('d', { accuracy: 1 })),
    );
  });

  test('точная категория из другого города выше карточки по группе с неизвестным городом', () => {
    const pool = [
      ...Array.from({ length: GROUP_ONLY_COUNT }, (_, at) =>
        entry(`group${at}`, { accuracy: 1, cardGroup: GROUP, kinds: ['contract'] }),
      ),
      placeConflict('cat-far', { city: 'Санкт-Петербург', categoryConfirmed: true }),
      placeConflict('cat-branding', { categoryConfirmed: true, kinds: ['branding'] }),
    ];
    const plan = planShortlist(pool, LIMIT, ['Екатеринбург'], undefined, 'contract');
    const shown = arrangeShortlist(plan, pool, LIMIT, ['Екатеринбург']).map((e) => e.supplierId);
    expect(shown.slice(0, 2).sort()).toEqual(['cat-branding', 'cat-far']);
  });

  test('withAccuracy: город поднимает accuracy, но accuracyByGoods остаётся рангом товара', () => {
    const request = {
      id: 'r1',
      items: [{ name: 'обвесы', unit: 'шт', criteria: { city: 'Екатеринбург' } }],
    } as unknown as PurchaseRequest;
    const far = { name: 'Дальний', supplierId: 'far', score: 1, city: 'Пермь' };
    const near = { name: 'Свой', supplierId: 'near', score: 1, city: 'Екатеринбург' };
    const [farOut, nearOut] = withAccuracy(request, [far, near]);
    // D17, ключ 1: критериев товара нет (город - не критерий товара), точная категория - ранг 0.
    expect(farOut?.accuracy).toBe(2);
    expect(farOut?.accuracyByGoods).toBe(0);
    expect(nearOut?.accuracy).toBe(0);
    expect(nearOut?.accuracyByGoods).toBeUndefined();
  });

  test('withAccuracy: цвет назван - ранг товара «неизвестно», город его не меняет', () => {
    const request = {
      id: 'r1',
      items: [
        { name: 'обвесы', unit: 'шт', criteria: { city: 'Екатеринбург', colors: ['красный'] } },
      ],
    } as unknown as PurchaseRequest;
    const far = { name: 'Дальний', supplierId: 'far', score: 1, city: 'Пермь' };
    const near = { name: 'Свой', supplierId: 'near', score: 1, city: 'Екатеринбург' };
    const [farOut, nearOut] = withAccuracy(request, [far, near]);
    expect(farOut?.accuracy).toBe(2);
    expect(farOut?.accuracyByGoods).toBe(1);
    expect(nearOut?.accuracy).toBe(1);
    expect(nearOut?.accuracyByGoods).toBeUndefined();
  });
});
