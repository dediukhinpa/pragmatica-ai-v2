import { describe, expect, test } from 'bun:test';
import type { ShortlistEntry } from '../../src/kit/domain/shortlist';
import {
  arrangeShortlist,
  planShortlist,
  regroupByLocation,
} from '../../src/kit/domain/shortlist-compare';
import { mergeCandidates } from '../../src/kit/domain/shortlist';
import { arrangeByRequiredPlace } from '../../src/shortlist-place';
import { requiredPlaceOf } from '../../src/shortlist-place';

/**
 * Пакет .82, D17: первый ключ порядка - полоса точности (0 подтверждённое точное, 1 подтверждённое
 * похожее, 2 непроверенное); город и вид - внутри полосы. Синтетика, названий поставщиков нет.
 */
const LIMIT = 10;
const price = (extra: Record<string, unknown> = {}): never =>
  ({ item: 'x', amount: 5, currency: 'RUB', ...extra }) as never;

function entry(id: string, patch: Partial<ShortlistEntry>): ShortlistEntry {
  const base = { supplierId: id, name: id, sources: ['knowledge'], score: 1, references: [] };
  return { ...base, ...patch } as ShortlistEntry;
}

const exactPriced = (id: string, extra: Partial<ShortlistEntry> = {}): ShortlistEntry =>
  entry(id, { prices: [price()], accuracy: 0, accuracyByGoods: 0, ...extra });
const conflictPriced = (id: string, extra: Partial<ShortlistEntry> = {}): ShortlistEntry =>
  entry(id, { prices: [price()], accuracy: 2, accuracyByGoods: 2, accuracyGap: 0.14, ...extra });
const unknownCriterion = (id: string, extra: Partial<ShortlistEntry> = {}): ShortlistEntry =>
  entry(id, { prices: [price()], accuracy: 1, accuracyByGoods: 1, ...extra });
const webExact = (id: string, extra: Partial<ShortlistEntry> = {}): ShortlistEntry =>
  entry(id, {
    sources: ['web'],
    webPrice: price() as never,
    accuracy: 0,
    accuracyByGoods: 0,
    ...extra,
  });

function shown(
  pool: ShortlistEntry[],
  kind?: 'contract' | 'stock',
  locations: string[] = [],
): string[] {
  const plan = planShortlist(pool, LIMIT, locations, undefined, kind);
  return arrangeShortlist(plan, pool, LIMIT, locations).map((e) => e.supplierId);
}

describe('D17: полоса точности выше города, вида и источника', () => {
  test('подтверждённое точное из интернета выше непроверенных карточек базы', () => {
    const unchecked = Array.from({ length: 12 }, (_, at) =>
      entry(`unchecked${at}`, { accuracy: 1, accuracyByGoods: 1, categoryConfirmed: true }),
    );
    const out = shown([...unchecked, webExact('web-exact')]);
    expect(out[0]).toBe('web-exact');
  });

  test('порядок полос (D30): точное, непроверенное, известное расхождение последним', () => {
    const pool = [
      unknownCriterion('unknown'),
      conflictPriced('conflict'),
      exactPriced('exact', { sources: ['web'], webPrice: price() as never, prices: undefined }),
    ];
    expect(shown(pool)).toEqual(['exact', 'unknown', 'conflict']);
  });

  test('город не поднимает менее точное над более точным', () => {
    const near = unknownCriterion('near', { city: 'Екатеринбург' });
    const far = exactPriced('far', { city: 'Пермь' });
    expect(shown([near, far], undefined, ['Екатеринбург'])).toEqual(['far', 'near']);
  });

  test('без критериев: точная категория - точное, карточка по группе - непроверенное', () => {
    const cat = entry('cat', { categoryConfirmed: true, city: 'Пермь' });
    const group = entry('group', { cardGroup: 'группа', city: 'Екатеринбург' });
    expect(shown([group, cat], undefined, ['Екатеринбург'])).toEqual(['cat', 'group']);
  });

  test('непроверенные товары - в последней полосе даже с точной ценой', () => {
    const pool = [exactPriced('checked-far'), entry('u', { goodsUnchecked: true, accuracy: 0 })];
    expect(shown(pool)).toEqual(['checked-far', 'u']);
  });
});

describe('D17: показ по требованию места', () => {
  test('арранжировка: точность раньше статуса города', () => {
    const required = requiredPlaceOf(['только в Екатеринбурге']);
    if (required === undefined) throw new Error('нет места');
    const out = arrangeByRequiredPlace(
      [
        unknownCriterion('local-unknown', { city: 'Екатеринбург' }),
        exactPriced('other-exact', { city: 'Пермь' }),
      ],
      required,
    ).map((e) => e.supplierId);
    expect(out).toEqual(['other-exact', 'local-unknown']);
  });

  test('вид сотрудника: магазин на «кто делает» не выше полосы 1', () => {
    const required = requiredPlaceOf(['только в Екатеринбурге']);
    if (required === undefined) throw new Error('нет места');
    const out = arrangeByRequiredPlace(
      [
        exactPriced('shop', { city: 'Екатеринбург', kinds: ['stock'] }),
        conflictPriced('maker', { city: 'Екатеринбург', kinds: ['contract'] }),
      ],
      required,
      { kind: 'contract', basis: 'rule' },
    ).map((e) => e.supplierId);
    // Магазин из полосы 0 опущен в полосу 1; изготовитель с известным расхождением (D30) -
    // последний при любом виде поставщика.
    expect(out).toEqual(['shop', 'maker']);
  });

  test('regroupByLocation сохраняет порядок полос', () => {
    const out = regroupByLocation(
      [unknownCriterion('u', { city: 'Екатеринбург' }), exactPriced('e')],
      ['Екатеринбург'],
    ).map((x) => x.supplierId);
    expect(out).toEqual(['e', 'u']);
  });
});

describe('D17: полоса одного кандидата одна в наборе пула и при показе', () => {
  const sample = { item: 'x', amount: 5, currency: 'RUB' };
  const candidate = (name: string, supplierId: string, patch: Record<string, unknown>) =>
    ({ name, supplierId, score: 1, prices: [sample], ...patch }) as never;

  test('при обрезке пула остаётся подтверждённое точное, а не расходящееся', () => {
    const merged = mergeCandidates(
      [
        {
          source: 'knowledge',
          status: 'ok',
          candidates: [
            candidate('conflict', 'c', { accuracy: 2, accuracyByGoods: 2, accuracyGap: 0.14 }),
            candidate('exact', 'e', { accuracy: 0, accuracyByGoods: 0 }),
          ],
        },
      ],
      { limit: 1, externalId: (name: string) => `external:${name}` },
    );
    expect(merged.entries.map((e) => e.supplierId)).toEqual(['e']);
  });

  test('порядок набора совпадает с порядком показа', () => {
    const merged = mergeCandidates(
      [
        {
          source: 'knowledge',
          status: 'ok',
          candidates: [
            candidate('unknown', 'u', { accuracy: 1, accuracyByGoods: 1 }),
            candidate('conflict', 'c', { accuracy: 2, accuracyByGoods: 2, accuracyGap: 0.14 }),
            candidate('exact', 'e', { accuracy: 0, accuracyByGoods: 0 }),
          ],
        },
      ],
      { limit: LIMIT, externalId: (name: string) => `external:${name}` },
    );
    const pool = merged.entries;
    // D30: расхождение по названному критерию - после «критерий не указан».
    expect(shown(pool)).toEqual(['e', 'u', 'c']);
    expect(pool.map((e) => e.supplierId)).toEqual(['e', 'u', 'c']);
  });
});
