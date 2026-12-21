import { describe, expect, test } from 'bun:test';
import { noMakerInPlaceLines, orderRuleLines } from '../../src/agents/order-calc/shortlist-message';
import type {
  ShortlistEntry,
  ShortlistProposal,
  ShortlistVerdict,
} from '../../src/kit/domain/shortlist';
import { placeArranged, shortlistPlaceOf } from '../../src/shortlist-place';

/**
 * Пакет .82, R16 и R12 по живому S1.1 (a41428d3): подходящие по товару из названного города -
 * первыми, затем остальные; внутри групп точность (D30), затем вид. Известное расхождение по
 * названному критерию - последним. Состав строк - как в записи, имена синтетические.
 */
const price = (extra: Record<string, unknown> = {}): never =>
  ({ item: 'x', amount: 5, currency: 'RUB', ...extra }) as never;

function entry(id: string, patch: Partial<ShortlistEntry>): ShortlistEntry {
  const base = { supplierId: id, name: id, sources: ['knowledge'], score: 1, references: [] };
  return { ...base, ...patch } as ShortlistEntry;
}

const required = shortlistPlaceOf(
  { items: [{ name: 'подвесы и обвесы', criteria: { city: 'Екатеринбург' } }] },
  undefined,
  undefined,
  [],
).required;
const MAKER = { kind: 'contract', basis: 'rule' } as const;

function order(entries: ShortlistEntry[], wish: typeof MAKER | undefined = MAKER): string[] {
  return placeArranged(entries, 0, required, wish).map((item) => item.supplierId);
}

// .83: порядок задаёт вердикт модели (записанный ответ), а не флаги правил.
const SAME: ShortlistVerdict = { verdict: 'same', source: 'batch', traits: [] };
const CONTRADICTS: ShortlistVerdict = {
  verdict: 'same',
  source: 'batch',
  traits: [{ trait: 'цвет', state: 'contradicts' }],
};
const elsewhere = (id: string, city: string, kinds: ShortlistEntry['kinds'] = ['contract']) =>
  entry(id, { city, kinds, prices: [price()], verdict: SAME });

describe('R16: подходящие из города первыми (состав S1.1)', () => {
  const others = [
    elsewhere('spb', 'Санкт-Петербург', ['stock', 'contract']),
    elsewhere('msk', 'Москва'),
    elsewhere('arh', 'Архангельск'),
    elsewhere('yar', 'Ярославль', ['stock', 'contract']),
    elsewhere('sar', 'Саранск'),
    elsewhere('adv', 'Москва', []),
    entry('chel', { city: 'Челябинск', categoryConfirmed: true }),
  ];
  // Склад из Екатеринбурга: предмет тот же, вид не изготовитель (в записи был 9-м).
  const stockLocal = entry('sima', {
    city: 'Екатеринбург',
    kinds: ['stock'],
    prices: [price()],
    verdict: SAME,
  });
  const makerLocal = entry('logo', {
    city: 'Екатеринбург',
    sources: ['web'],
    webPrice: price() as never,
    verdict: SAME,
  });

  test('оба из Екатеринбурга выше всех из других городов; изготовитель раньше склада', () => {
    const out = order([...others, stockLocal, makerLocal]);
    expect(out.slice(0, 2)).toEqual(['logo', 'sima']);
  });

  test('без города порядок прежний (S2): новое правило не действует', () => {
    const arranged = placeArranged([...others, stockLocal], 0, undefined, MAKER);
    const input = [...others, stockLocal];
    expect(arranged.map((item) => item.supplierId)).toEqual(input.map((e) => e.supplierId));
  });

  test('из города без вердикта «тот же/похожий» не поднимается', () => {
    const groupOnly = entry('group', { city: 'Екатеринбург', cardGroup: 'bag_charms' });
    const out = order([...others, groupOnly, stockLocal]);
    expect(out[0]).toBe('sima');
    expect(out.indexOf('group')).toBeGreaterThan(out.indexOf('spb'));
  });

  test('известное расхождение по названному критерию - последним, даже из города', () => {
    const conflict = entry('wrong', {
      city: 'Екатеринбург',
      prices: [price()],
      verdict: CONTRADICTS,
    });
    const out = order([conflict, ...others, stockLocal]);
    // Противоречие названному признаку - после всех «тот же»; ниже него только «не определено».
    const same = out.filter((id) => id !== 'wrong' && id !== 'chel');
    expect(out.indexOf('wrong')).toBe(same.length);
    expect(out[out.length - 1]).toBe('chel');
    expect(out[0]).toBe('sima');
  });
});

describe('шапка: строка порядка и пометка об изготовителях (R12)', () => {
  const proposal = (patch: Partial<ShortlistProposal>): ShortlistProposal =>
    ({
      entries: [
        { supplierId: 'a', name: 'a', sources: ['knowledge'], score: 1, references: [] },
        { supplierId: 'b', name: 'b', sources: ['knowledge'], score: 1, references: [] },
      ],
      ...patch,
    }) as never;

  test('с городом строка начинается с группы города и говорит о внутренней точности', () => {
    const [line] = orderRuleLines(proposal({ placeWhere: 'Екатеринбург' } as never));
    expect(line?.indexOf('из названного города')).toBeLessThan(
      line?.indexOf('точность совпадения') ?? -1,
    );
    const [plain] = orderRuleLines(proposal({}));
    expect(plain).not.toContain('города');
  });

  const decision = { kind: 'contract', basis: 'rule', markers: [] } as never;
  const local = (id: string, kinds: string[]) =>
    ({
      supplierId: id,
      name: id,
      sources: ['knowledge'],
      score: 1,
      references: [],
      locationGroup: 'Екатеринбург',
      kinds,
      verdict: SAME,
    }) as never;

  test('в городе только склады - строка «изготовителей не нашли»', () => {
    const lines = noMakerInPlaceLines({
      entries: [local('a', ['stock']), local('b', ['stock'])],
      placeWhere: 'в Екатеринбурге',
      supplyKind: decision,
    } as never);
    // `placeWhere` уже с предлогом: «в в» не бывает.
    expect(lines[0]).toContain('Изготовителей в Екатеринбурге не нашли');
    expect(lines[0]).not.toContain('в в');
  });

  test('есть изготовитель или вид неизвестен - строки нет', () => {
    for (const entries of [
      [local('a', ['stock']), local('b', ['contract'])],
      [local('a', ['stock']), local('b', [])],
    ]) {
      expect(
        noMakerInPlaceLines({
          entries,
          placeWhere: 'в Екатеринбурге',
          supplyKind: decision,
        } as never),
      ).toEqual([]);
    }
  });
});
