import { describe, expect, test } from 'bun:test';
import type { ShortlistEntry } from '../../src/kit/domain/shortlist';
import {
  SHORTLIST_TIERS,
  selectByTiers,
  shortlistTierOf,
} from '../../src/kit/domain/shortlist-compare';
import { ADJECTIVE_SUBJECT_MARK, rowSubjectOf } from '../../src/product-phrase';

/**
 * Приёмка .82, D4. С .83 понижение строки «только прилагательное» кодом (`withSubjectChecked`)
 * удалено: «тот же / похожий / чужой» решает модель. Остались проверки порядка входа
 * (`rowSubjectOf` - составные и слитные названия) и яруса `shortlist-compare` с меткой в причине
 * (его переписывает поток C на ранг вердикта). Данные синтетические.
 */
describe('rowSubjectOf: составные и слитные названия (порядок входа)', () => {
  const kind = (position: string, name: string): string => rowSubjectOf(position, name).kind;

  test('«Фильтр-пакеты» при «пакеты» - близкое, не тот же товар', () => {
    expect(rowSubjectOf('пакеты', 'Фильтр-пакеты одноразовые')).toEqual({
      kind: 'close',
      word: 'фильтр-пакеты',
    });
  });

  // Группа «обвесы, подвесы и брелоки» удалена (.83): «брелок-обвес» теперь - другое
  // существительное впереди, то есть «близкое» (порядок входа), а не «тот же товар» по группе.
  test('«подвес-обвес» остаётся тем же товаром, «брелок-обвес» - близкое', () => {
    expect(kind('подвесы и обвесы', 'Подвес-обвес для сумки')).toBe('same');
    expect(kind('подвесы и обвесы', 'Брелок-обвес белый')).toBe('close');
  });

  test('слитное длинное название правилом не разбирается', () => {
    expect(kind('наушники', 'НаушникибеспроводныеJBLTUNE125BTчерные')).toBe('unrelated');
  });
});

describe('ярус: цены только по прилагательному - ниже карточки по группе', () => {
  const weakPrice = {
    item: 'x',
    amount: 5,
    currency: 'RUB',
    approximate: true,
    similar: true,
    gradeReason: `${ADJECTIVE_SUBJECT_MARK} «подвесной», предмет заявки не назван`,
  } as never;
  const entry = (id: string, patch: Partial<ShortlistEntry>): ShortlistEntry =>
    ({ supplierId: id, name: id, sources: ['knowledge'], score: 1, ...patch }) as ShortlistEntry;

  test('selectByTiers: ярус только про цену, слова «прилагательное» ярус не меняют (.83)', () => {
    const weak = entry('weak', { prices: [weakPrice] });
    const similar = entry('similar', {
      prices: [{ item: 'x', amount: 5, currency: 'RUB', approximate: true } as never],
    });
    const group = entry('group', { cardGroup: '«g»: брелоки' });
    expect(shortlistTierOf(weak)).toBe(SHORTLIST_TIERS.approximate);
    expect(shortlistTierOf(group)).toBe(SHORTLIST_TIERS.none);
    const picked = selectByTiers([weak, similar, group], 10).required.map((e) => e.supplierId);
    expect(picked).toEqual(['weak', 'similar', 'group']);
  });
});
