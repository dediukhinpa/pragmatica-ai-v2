import { describe, expect, test } from 'bun:test';
import type { ShortlistEntry } from '../../src/kit/domain/shortlist';
import {
  cityOnlyOf,
  noPlaceMatchText,
  NOT_CONFIRMED_SUBJECT_NOTE,
  otherPlacesLine,
  placeArranged,
  shortlistPlaceOf,
  splitByRequiredCity,
} from '../../src/shortlist-place';

/**
 * .82 R16 (поток 1): город «подтверждён» только для подходящих по предмету; отказ от других
 * регионов оставляет в списке подтверждённых в городе, остальных считает в строку «ещё N».
 * Синтетика.
 */
function entry(id: string, extra: Partial<ShortlistEntry> = {}): ShortlistEntry {
  return {
    supplierId: id,
    name: `Поставщик ${id}`,
    sources: ['knowledge'],
    score: 1,
    references: [],
    ...extra,
  };
}
const request = {
  items: [{ name: 'подвесы', criteria: { city: 'Екатеринбург', cityOnly: true as const } }],
};
const required = shortlistPlaceOf(request, undefined, undefined, []).required!;

describe('город подтверждён только для подходящих по предмету', () => {
  test('строка в городе без вердикта «тот же/похожий» местной не считается', () => {
    const groupOnly = entry('group', { city: 'Екатеринбург', cardGroup: 'брелоки' });
    const [shown] = placeArranged([groupOnly], 0, required);
    expect(shown?.locationGroup).toBeUndefined();
    expect(shown?.placeNote).toBe(NOT_CONFIRMED_SUBJECT_NOTE);
  });

  test('категория карточки подтверждением не служит: «не определено» - не местная', () => {
    const exact = entry('exact', { city: 'Екатеринбург', categoryConfirmed: true });
    const [shown] = placeArranged([exact], 0, required);
    expect(shown?.locationGroup).toBeUndefined();
  });

  test('вердикт «тот же» в городе - местная, «похожий» - тоже', () => {
    for (const kind of ['same', 'similar'] as const) {
      const judged = entry('judged', {
        city: 'Екатеринбург',
        verdict: { verdict: kind, source: 'batch', traits: [] },
      });
      const [shown] = placeArranged([judged], 0, required);
      expect(shown?.locationGroup).toBe('Екатеринбург');
      expect(shown?.placeNote).toBeUndefined();
    }
  });
});

describe('отказ от других регионов: фильтр до сортировки', () => {
  const pool = [
    entry('perm', { city: 'Пермь', categoryConfirmed: true }),
    entry('here', { city: 'Екатеринбург', categoryConfirmed: true }),
    entry('nocity', { categoryConfirmed: true }),
    entry('group', { city: 'Екатеринбург', cardGroup: 'брелоки' }),
    entry('omsk', { city: 'Омск' }),
  ];

  test('разбор: местные, другие города, город не подтверждён (до оценки модели - только место)', () => {
    const split = splitByRequiredCity(pool, required);
    expect(split.local.map((item) => item.supplierId)).toEqual(['here', 'group']);
    expect(split.other.map((item) => item.supplierId)).toEqual(['perm', 'omsk']);
    expect(split.unknown.map((item) => item.supplierId)).toEqual(['nocity']);
  });

  test('признак читается из критериев заявки; без него - нет', () => {
    expect(cityOnlyOf(request)).toBe(true);
    expect(cityOnlyOf({ items: [{ name: 'подвесы', criteria: { city: 'Омск' } }] })).toBe(false);
    expect(cityOnlyOf(null)).toBe(false);
  });

  test('строка «ещё N»: число других городов и фраза для снятия', () => {
    expect(otherPlacesLine({ other: 7, unknown: 0 })).toBe(
      'в других городах есть ещё 7, напишите «покажи другие города».',
    );
    expect(otherPlacesLine({ other: 0, unknown: 0 })).toBeUndefined();
    expect(otherPlacesLine({ other: 2, unknown: 3 })).toContain('есть ещё 2');
  });

  test('первая строка, когда в городе подходящих нет', () => {
    expect(noPlaceMatchText('в Екатеринбурге', false)).toBe('В Екатеринбурге подходящих не нашли.');
    expect(noPlaceMatchText('в Екатеринбурге', true)).toContain(
      'В Екатеринбурге подходящих не нашли',
    );
  });
});
