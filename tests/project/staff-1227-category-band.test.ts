import { describe, expect, test } from 'bun:test';
import type { ShortlistEntry } from '../../src/kit/domain/shortlist';
import { confirmedCount, placeArranged, shortlistPlaceOf } from '../../src/shortlist-place';

/**
 * .82, приёмка D2: точная категория карточки - отдельный ярус пригодности, город сортирует
 * внутри яруса, а не поверх него. Порядок: точный товар с ценой, точная категория, похожее,
 * карточка только по товарной группе. Синтетика.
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

const required = shortlistPlaceOf(
  { items: [{ name: 'подвесы и обвесы', criteria: { city: 'Екатеринбург' } }] },
  undefined,
  undefined,
  [],
).required;
const GROUP = '«обвесы, подвесы и брелоки»: брелоки';
const priced = [{ origin: 'base', exact: true, price: 100 }] as never;
const similar = [{ origin: 'base', approximate: true, price: 50 }] as never;

const groupInCity = entry('group-city', { city: 'Екатеринбург', cardGroup: GROUP });
const categoryElsewhere = entry('category', {
  city: 'Санкт-Петербург',
  categoryConfirmed: true,
  kinds: ['stock'],
});
const categoryEmptyKind = entry('category-empty', { city: 'Челябинск', categoryConfirmed: true });
const similarInCity = entry('similar-city', { city: 'Екатеринбург', prices: similar });
const exactElsewhere = entry('exact', { city: 'Пермь', prices: priced });
const groupUnknownCity = entry('group-unknown', { cardGroup: GROUP });

describe('ярусы пригодности и город', () => {
  const ids = (list: ReadonlyArray<{ supplierId: string }>) => list.map((item) => item.supplierId);

  test('точная категория из другого города выше карточки по группе из нужного города', () => {
    const arranged = placeArranged(
      [groupInCity, groupUnknownCity, categoryElsewhere, categoryEmptyKind],
      0,
      required,
      { kind: 'contract', basis: 'rule' },
    );
    expect(ids(arranged).slice(0, 2).sort()).toEqual(['category', 'category-empty']);
    expect(ids(arranged).slice(2)).toEqual(['group-city', 'group-unknown']);
  });

  test('общий порядок: точная цена, точная категория, похожее, только группа', () => {
    for (const wish of [undefined, { kind: 'stock', basis: 'default' } as const]) {
      const arranged = placeArranged(
        [groupInCity, similarInCity, categoryElsewhere, exactElsewhere],
        0,
        required,
        wish,
      );
      expect(ids(arranged)).toEqual(['exact', 'category', 'similar-city', 'group-city']);
    }
  });

  test('внутри яруса город сортирует: свой город выше, затем вид по словам сотрудника', () => {
    const near = entry('near', { city: 'Екатеринбург', categoryConfirmed: true, kinds: ['stock'] });
    const far = entry('far', { city: 'Пермь', categoryConfirmed: true, kinds: ['contract'] });
    expect(ids(placeArranged([far, near], 0, required))).toEqual(['near', 'far']);
    // R16 (.82): подходящий по предмету из города стоит первым и при виде по словам сотрудника;
    // вид сортирует внутри группы города (S1.1: склад из города выше изготовителя из другого).
    const wish = { kind: 'contract', basis: 'rule' } as const;
    expect(ids(placeArranged([near, far], 0, required, wish))).toEqual(['near', 'far']);
  });

  test('в городе для шапки не считается карточка, найденная лишь по группе', () => {
    if (required === undefined) throw new Error('нет места');
    expect(confirmedCount([groupInCity, similarInCity], required)).toBe(1);
  });
});
