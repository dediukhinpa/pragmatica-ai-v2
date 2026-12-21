import { describe, expect, test } from 'bun:test';
import {
  SHORTLIST_TIERS,
  groupByKind,
  selectByTiers,
  shortlistTierOf,
} from '../../src/kit/domain/shortlist-compare';
import type { ShortlistEntry } from '../../src/kit/domain/shortlist';

/**
 * Порядок по ярусам (жалоба 23.12): запись с флагом `categoryConfirmed` стоит выше «похожего».
 * .83: флаг кодом больше не ставится (`kindVerdict` удалён), тесты на ярусы остались для
 * `shortlist-compare`, который переписывает поток C на ранг вердикта модели; проверки «категория
 * карточки подтверждает предмет» и полный путь по ним удалены вместе с кодовым вердиктом.
 * Данные синтетические.
 */

function entry(id: string, patch: Partial<ShortlistEntry> = {}): ShortlistEntry {
  return {
    supplierId: id,
    name: id,
    sources: ['knowledge'],
    score: 1,
    ...patch,
  } as ShortlistEntry;
}

const approx = (id: string): ShortlistEntry =>
  entry(id, {
    prices: [
      { item: 'x', amount: 5, currency: 'RUB', approximate: true } as never,
    ],
  });
const exactPriced = (id: string): ShortlistEntry =>
  entry(id, { prices: [{ item: 'x', amount: 5, currency: 'RUB' } as never] });

describe('ярус «категория называет предмет»', () => {
  test('выше «похожего» и пустой карточки, ниже точной цены', () => {
    const cat = entry('cat', { categoryConfirmed: true });
    expect(shortlistTierOf(cat)).toBe(SHORTLIST_TIERS.categoryOnly);
    expect(shortlistTierOf(approx('a'))).toBe(SHORTLIST_TIERS.approximate);
    // Строка без точной цены, но с категорией - тоже выше «похожего» товара.
    const both = { ...approx('b'), categoryConfirmed: true as const };
    expect(shortlistTierOf(both)).toBe(SHORTLIST_TIERS.categoryOnly);
    const ordered = [exactPriced('p'), approx('a1'), cat, entry('none'), approx('a2')];
    const picked = selectByTiers(ordered, 10).required.map((item) => item.supplierId);
    expect(picked).toEqual(['p', 'cat', 'a1', 'a2', 'none']);
  });

  test('пустой вид с подтверждённой категорией - в группе «подходит», без неё - в хвосте', () => {
    const stock = entry('s', { kinds: ['stock'] });
    const confirmed = entry('c', { categoryConfirmed: true });
    const empty = entry('e');
    const groups = groupByKind([stock, empty, confirmed], 'contract', 10);
    const names = groups.map((group) => group.map((item) => item.supplierId));
    expect(names).toEqual([['c'], ['s'], ['e']]);
  });
});
