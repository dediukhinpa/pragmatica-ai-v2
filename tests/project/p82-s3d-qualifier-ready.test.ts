import { describe, expect, test } from 'bun:test';
import type { SourceResult, SupplierCandidate } from '../../src/kit/domain/shortlist';
import type { ShortlistEntry } from '../../src/kit/domain/shortlist';
import { arrangeShortlist, planShortlist } from '../../src/kit/domain/shortlist-compare';
import { precisionBandOf } from '../../src/kit/domain/shortlist-compare';
import { refusalScreenOf } from '../../src/agents/order-calc/build-shortlist';
import { readyOnlyGrounds, withoutReadyRows } from '../../src/shortlist-place';
import { withQualifierCheck } from '../../src/web-offer-fit';

/**
 * Пакет .82, запись S6: определения позиции без подтверждения не дают «тот же товар» (R31);
 * цена с пометкой «похожий товар» не стоит в полосе точного; отказ от готового убирает строки
 * прайса у поставщика «склад и изготовление». Синтетика по записи, без данных клиента.
 */
const CALENDARS = 'календари с объемными шапками';
const price = (extra: Record<string, unknown> = {}): never =>
  ({ item: CALENDARS, amount: 5, currency: 'RUB', unit: 'шт', ...extra }) as never;

function candidate(offer: string, extra: Record<string, unknown> = {}): SupplierCandidate {
  return {
    name: offer,
    score: 1,
    webPrices: [price({ offer, ...extra })],
  } as unknown as SupplierCandidate;
}

const items = [{ name: CALENDARS, unit: 'шт' }] as never;
const flags = (list: SupplierCandidate[]) =>
  list.map((c) => ({
    similar: c.webPrices?.[0]?.similar === true,
    approximate: c.webPrices?.[0]?.approximate === true,
    note: c.webPrices?.[0]?.note,
  }));

describe('R31: определения позиции не названы - цена «похожая»', () => {
  test('магнитный календарь без слов про шапку - похожий, с пометкой', () => {
    const out = withQualifierCheck([candidate('Календарь на магните 2027 "Символика РФ"')], items);
    const [mark] = flags(out);
    expect(mark?.similar).toBe(true);
    expect(mark?.approximate).toBe(true);
    expect(mark?.note).toContain('«объемными»');
    expect(mark?.note).toContain('«шапками»');
  });

  test('названо хотя бы одно определение - остаётся точной', () => {
    const named = [
      'Квартальный объемный с вырубкой Серия-Б',
      'Календарь ТРИО с вырубной шапкой',
      'Шапки квартальных календарей',
    ].map((offer) => candidate(offer));
    for (const mark of flags(withQualifierCheck(named, items))) {
      expect(mark.similar).toBe(false);
      expect(mark.approximate).toBe(false);
    }
  });

  test('описание страницы в заметке цены тоже подтверждает', () => {
    const out = withQualifierCheck(
      [candidate('Календарь настольный', { note: 'с объемной шапкой' })],
      items,
    );
    expect(flags(out)[0]?.similar).toBe(false);
  });

  test('граница D30: есть цвет и объём - решает сверка критериев, цена не понижается', () => {
    const criteria = { colors: ['черный'] };
    const mug = [
      { name: 'термокружка металлическая черная 500 мл', unit: 'шт', criteria },
    ] as never;
    const list = [
      {
        name: 'x',
        score: 1,
        webPrices: [
          {
            item: 'термокружка металлическая черная 500 мл',
            offer: 'Термокружка черная 500 мл',
            amount: 5,
            currency: 'RUB',
          },
        ],
      },
    ] as unknown as SupplierCandidate[];
    expect(flags(withQualifierCheck(list, mug))[0]?.similar).toBe(false);
  });

  test('позиция без определений и назначение не считаются', () => {
    const plain = [{ name: 'календари', unit: 'шт' }] as never;
    expect(flags(withQualifierCheck([candidate('Что угодно')], plain))[0]?.similar).toBe(false);
    const purpose = [{ name: 'кружки для чая', unit: 'шт' }] as never;
    const row = { item: 'кружки для чая', offer: 'Кружка Дом', amount: 5, currency: 'RUB' };
    const list = [{ name: 'x', score: 1, webPrices: [row] }] as unknown as SupplierCandidate[];
    expect(flags(withQualifierCheck(list, purpose))[0]?.similar).toBe(false);
  });

  test('уже похожая и приблизительная цена не меняется', () => {
    const already = candidate('Календарь Х', { similar: true, approximate: true, note: 'был' });
    expect(withQualifierCheck([already], items)[0]).toBe(already);
  });
});

describe('S6.1: цена «похожий товар» не стоит в полосе точного', () => {
  function entry(id: string, patch: Partial<ShortlistEntry>): ShortlistEntry {
    const base = { supplierId: id, name: id, sources: ['knowledge'], score: 1, references: [] };
    return { ...base, ...patch } as ShortlistEntry;
  }

  // .83: пометка цены «похожий» (слова, оценка правил) полосу не задаёт - её задаёт вердикт.
  const same = { verdict: 'same', source: 'batch', traits: [] } as const;
  const similar = { verdict: 'similar', source: 'batch', traits: [], differs: 'другой' } as const;

  test('полоса по вердикту: «тот же» - 0, «похожий» - 1; пометка цены её не меняет', () => {
    const analog = entry('analog', { prices: [price({ similar: true })], verdict: similar });
    const web = entry('web', { sources: ['web'], webPrice: price() as never, verdict: same });
    const flagged = entry('flagged', { prices: [price({ similar: true })], verdict: same });
    expect(precisionBandOf(analog)).toBe(1);
    expect(precisionBandOf(web)).toBe(0);
    expect(precisionBandOf(flagged)).toBe(0);
  });

  test('порядок: «тот же» из интернета выше «похожего» из базы', () => {
    const pool = [
      entry('analog-a', { prices: [price()], verdict: similar }),
      entry('analog-b', { prices: [price()], verdict: similar }),
      entry('web-exact', { sources: ['web'], webPrice: price() as never, verdict: same }),
    ];
    const plan = planShortlist(pool, 10, [], undefined, 'contract');
    const order = arrangeShortlist(plan, pool, 10, []).map((e) => e.supplierId);
    expect(order[0]).toBe('web-exact');
  });
});

describe('S6.4: отказ от готового и строки прайса', () => {
  const both = ['stock', 'contract'] as never;
  const priced = { prices: [price()], articles: [price()], name: 'Эксмо', score: 1 };

  test('у «склад + изготовитель» строки прайса снимаются, у остальных - нет', () => {
    const stripped = withoutReadyRows(priced, both);
    expect(stripped.prices).toBeUndefined();
    expect(stripped.articles).toBeUndefined();
    expect(withoutReadyRows(priced, ['contract'] as never)).toBe(priced);
    expect(withoutReadyRows(priced, undefined)).toBe(priced);
  });

  test('без иных оснований - в «готовые не показаны»; категория или сайт держат строку', () => {
    expect(readyOnlyGrounds({}, both)).toBe(true);
    expect(readyOnlyGrounds({ categoryConfirmed: true }, both)).toBe(false);
    expect(readyOnlyGrounds({ siteProof: 'exact' }, both)).toBe(false);
    expect(readyOnlyGrounds({ webPrices: [price()] }, both)).toBe(false);
    expect(readyOnlyGrounds({}, ['contract'] as never)).toBe(false);
  });

  test('refusalScreenOf: строки сняты, поставщик без оснований скрыт и посчитан', async () => {
    const cards: Record<string, string[]> = { eks: ['stock', 'contract'], tip: ['contract'] };
    const deps = {
      suppliers: {
        getCards: async (ids: string[]) =>
          ids.map((id) => ({ id, supplierKinds: cards[id] ?? [] })),
      },
    } as never;
    const request = {
      items: [{ name: CALENDARS, criteria: { madeToOrderOnly: true } }],
    } as never;
    const results = [
      {
        source: 'knowledge',
        status: 'ok',
        candidates: [
          { name: 'Эксмо', supplierId: 'eks', score: 1, prices: [price()] },
          { name: 'Типография', supplierId: 'tip', score: 1, prices: [price()] },
        ],
      },
    ] as unknown as SourceResult[];
    const refusals = await refusalScreenOf(deps, request, undefined, results, new Set());
    const stripped = refusals.strip(results);
    expect(stripped[0]?.candidates[0]?.prices).toBeUndefined();
    expect(stripped[0]?.candidates[1]?.prices).toHaveLength(1);
    const entryOf = (id: string): ShortlistEntry =>
      ({ supplierId: id, name: id, sources: ['knowledge'], score: 1, references: [] }) as never;
    expect(refusals.screen?.(entryOf('eks'))).toBe('ready');
    expect(refusals.screen?.(entryOf('tip'))).toBeUndefined();
    expect(
      refusals.screen?.({ ...entryOf('eks'), categoryConfirmed: true } as ShortlistEntry),
    ).toBeUndefined();
  });
});
