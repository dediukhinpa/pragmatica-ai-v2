import { describe, expect, test } from 'bun:test';
import type { SourceResult, SupplierCandidate } from '../../src/kit/domain/shortlist';
import type { ShortlistEntry } from '../../src/kit/domain/shortlist';
import { arrangeShortlist, planShortlist } from '../../src/kit/domain/shortlist-compare';
import { precisionBandOf } from '../../src/kit/domain/shortlist-compare';
import { refusalScreenOf } from '../../src/agents/order-calc/build-shortlist';
import { readyOnlyGrounds, withoutReadyRows } from '../../src/shortlist-place';

/**
 * Пакет .82, запись S6: определения позиции без подтверждения не дают «тот же товар» (R31);
 * цена с пометкой «похожий товар» не стоит в полосе точного; отказ от готового убирает строки
 * прайса у поставщика «склад и изготовление». Синтетика по записи, без данных клиента.
 */
const CALENDARS = 'календари с объемными шапками';
const price = (extra: Record<string, unknown> = {}): never =>
  ({ item: CALENDARS, amount: 5, currency: 'RUB', unit: 'шт', ...extra }) as never;


describe('S6.1: цена «похожий товар» не стоит в полосе точного', () => {
  function entry(id: string, patch: Partial<ShortlistEntry>): ShortlistEntry {
    const base = { supplierId: id, name: id, sources: ['knowledge'], score: 1, references: [] };
    return { ...base, ...patch } as ShortlistEntry;
  }

  test('база с одной «похожей» ценой - полоса 1, интернет с точной ценой - полоса 0', () => {
    const analog = entry('analog', { prices: [price({ similar: true })] });
    const web = entry('web', { sources: ['web'], webPrice: price() as never });
    expect(precisionBandOf(analog)).toBe(1);
    expect(precisionBandOf(web)).toBe(0);
  });

  test('есть и точная цена - полоса точного', () => {
    const mixed = entry('mixed', { prices: [price({ similar: true }), price()] });
    expect(precisionBandOf(mixed)).toBe(0);
  });

  test('порядок: интернет-точное выше базы с похожей ценой', () => {
    const pool = [
      entry('analog-a', { prices: [price({ similar: true })] }),
      entry('analog-b', { prices: [price({ similar: true })] }),
      entry('web-exact', { sources: ['web'], webPrice: price() as never }),
      entry('web-analog', {
        sources: ['web'],
        webPrice: price({ similar: true, approximate: true }) as never,
      }),
    ];
    const plan = planShortlist(pool, 10, [], undefined, 'contract');
    const order = arrangeShortlist(plan, pool, 10, []).map((e) => e.supplierId);
    expect(order[0]).toBe('web-exact');
    expect(order.indexOf('analog-a')).toBeLessThan(order.indexOf('web-analog'));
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
