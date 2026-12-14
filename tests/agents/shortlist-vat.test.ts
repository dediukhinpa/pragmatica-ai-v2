import { describe, expect, test } from 'bun:test';
import { buildShortlistSheets } from '../../src/agents/order-calc/shortlist-xlsx';
import {
  entryCardBlocks,
  entryLines,
  vatNote,
} from '../../src/agents/order-calc/shortlist-message';
import type { MarketPriceSample } from '../../src/kit/domain/market-price';
import type { ShortlistEntry, ShortlistProposal } from '../../src/kit/domain/shortlist';
import type { TableSheet } from '@business-ai/core';
import { PostgresPriceRepository } from '../../src/kit/adapters/postgres/price-repository';
import type { PgClient } from '@business-ai/adapters';

/** НДС в строках шорт-листа: по полю price_vat, неизвестное не угадывается. */

function entryWith(price: MarketPriceSample): ShortlistEntry {
  return {
    supplierId: 's-1',
    name: 'ТЕСТ Поставщик',
    sources: ['knowledge'],
    score: 1,
    references: [],
    prices: [price],
  };
}

function priceLine(price: MarketPriceSample): string {
  // Части артикула стоят пунктами: проверки читают их подряд.
  return entryLines(entryWith(price), 0).join('\n').replace(/\n\s+• /gu, '; ');
}

describe('НДС в строке шорт-листа (артикул: цена с НДС и без НДС, п.9)', () => {
  test('цена с НДС: рядом расчётная без НДС по ставке на дату прайса', () => {
    const text = priceLine({ item: 'ручка', amount: 122, currency: 'RUB', vat: 'included' });
    expect(text).toContain('122 ₽, с НДС / 100 ₽ без НДС (расчёт по ставке 22 %)');
    // Прайс 2025 года - ставка 20 %.
    const old = priceLine({
      amount: 120,
      currency: 'RUB',
      vat: 'included',
      priceDate: '2025-03-31',
    });
    expect(old).toContain('с НДС / 100 ₽ без НДС (расчёт по ставке 20 %)');
  });

  test('налог сверху и «не облагается» подписаны по-разному', () => {
    const excluded = priceLine({ amount: 100, currency: 'RUB', vat: 'excluded' });
    expect(excluded).toContain('100 ₽, без НДС / 122 ₽ с НДС (расчёт по ставке 22 %)');
    expect(excluded).not.toContain('не облагается');
    // Решение владельца 02.12: «без НДС» с уточнением, что налога нет совсем; второй цены нет.
    const none = priceLine({ amount: 54.4, currency: 'RUB', vat: 'none' });
    expect(none).toContain('54,40 ₽, без НДС (НДС не облагается);');
    expect(none).not.toContain('расчёт');
  });

  test('признак неизвестен или не размечен: «НДС: нет данных», налог не угадывается', () => {
    const unknown = priceLine({ amount: 54.4, currency: 'RUB', vat: 'unknown' });
    expect(unknown).toContain(', НДС: нет данных;');
    expect(unknown).not.toContain('расчёт');
    expect(priceLine({ amount: 54.4, currency: 'RUB' })).toContain(', НДС: нет данных;');
    expect(vatNote(undefined)).toBe('НДС: нет данных');
  });

  test('цена «от» и диапазон: расчётная цена с тем же признаком', () => {
    const from = priceLine({
      amount: 122,
      currency: 'RUB',
      vat: 'included',
      qualifier: 'from',
    });
    expect(from).toContain('от 122 ₽, с НДС / от 100 ₽ без НДС');
  });
});

describe('все значения НДС одинаковы в чате и Excel', () => {
  const VALUES = [
    ['included', 'с НДС'],
    ['excluded', 'без НДС'],
    ['none', 'без НДС (НДС не облагается)'],
    ['unknown', 'НДС: нет данных'],
    [undefined, 'НДС: нет данных'],
  ] as const;
  const cellOf = (entry: ShortlistEntry, name: string): string => {
    const [main] = buildShortlistSheets(proposalOf(entry)) as [TableSheet, TableSheet];
    return String(main.rows[0]?.[(main.columns as readonly string[]).indexOf(name)]);
  };

  for (const [vat, label] of VALUES) {
    test(`${vat ?? 'поля нет'}: ${label}`, () => {
      const price: MarketPriceSample = {
        item: 'ручка',
        sku: 'R-1',
        amount: 10,
        currency: 'RUB',
        ...(vat === undefined ? {} : { vat }),
      };
      const entry: ShortlistEntry = {
        ...entryWith(price),
        kinds: ['stock'],
        articles: [price],
      };
      const chat = entryLines(entry, 0);
      const card = JSON.stringify(entryCardBlocks(entry, 0));
      // «Стоимости» в строке больше нет (п.9, patch-142): цена с НДС - в артикуле.
      expect(chat.some((line) => line.includes('Стоимость'))).toBe(false);
      expect(chat.find((line) => line.includes('Артикул 1:'))).toContain(`, ${label}`);
      expect(card).toContain(`, ${label}`);
      expect(cellOf(entry, 'Артикулы')).toContain(label);
    });
  }
});

describe('price_vat доходит из базы до цены шорт-листа', () => {
  function clientWith(rows: Record<string, unknown>[]): PgClient {
    const db: PgClient = {
      query: async () => rows,
      transaction: async (run) => run(db),
      close: async () => undefined,
    };
    return db;
  }
  const row = {
    supplier_id: 's-1',
    product_name: 'ТЕСТ Ручка',
    sku: null,
    price: '10',
    currency: 'RUB',
    price_date: '2026-10-01T00:00:00.000Z',
  };

  test('известное значение читается, NULL опускается', async () => {
    const repo = new PostgresPriceRepository(
      clientWith([
        { ...row, price_vat: 'excluded' },
        { ...row, price_vat: null },
      ]),
    );
    const [withVat, withoutVat] = await repo.searchSuppliersByProduct('ручка', 10);
    expect(withVat?.priceVat).toBe('excluded');
    expect(withoutVat?.priceVat).toBeUndefined();
  });

  test('непонятное значение не принимается молча', async () => {
    const repo = new PostgresPriceRepository(clientWith([{ ...row, price_vat: '20%' }]));
    await expect(repo.searchSuppliersByProduct('ручка', 10)).rejects.toThrow();
  });
});

/** Любая из четырёх пометок НДС: у цены должна быть ровно одна. */
// Полная подпись `none` стоит первой: иначе её «без НДС» посчиталось бы второй пометкой.
const VAT_MARK = /без НДС \(НДС не облагается\)|с НДС|без НДС|НДС: нет данных/gu;

function proposalOf(entry: ShortlistEntry): ShortlistProposal {
  return {
    requestId: 'REQ-1',
    version: 'v1',
    createdAt: '2026-11-08T00:00:00.000Z',
    managerThreadId: 'mgr',
    entries: [entry],
    truncated: 0,
    sources: [],
  };
}

/** Артикулы поставщика (цены после п.9) в трёх видах: текст чата, карточка, ячейка xlsx. */
function costViews(entry: ShortlistEntry): { text: string; card: string; xlsx: string } {
  const prefix = /^ {3}Артикул \d+: /u;
  const lines = entryLines(entry, 0).filter((item) => prefix.test(item));
  const grid = entryCardBlocks(entry, 0).find((block) => block.kind === 'grid');
  const rows = grid?.kind === 'grid' ? grid.rows : [];
  const cards = rows.filter((item) => /^Артикул \d+$/u.test(item.name));
  const [main] = buildShortlistSheets(proposalOf(entry)) as [TableSheet, TableSheet];
  const index = (main.columns as readonly string[]).indexOf('Артикулы');
  return {
    text: lines.map((line) => line.replace(prefix, '')).join('\n'),
    card: cards.map((row) => row.value).join('\n'),
    xlsx: String(main.rows[0]?.[index] ?? ''),
  };
}

/** Пометок НДС у одной цены: у цены с НДС и без НДС - две (вторая - расчётная), иначе одна. */
function marksOf(price: MarketPriceSample): number {
  return price.vat === 'included' || price.vat === 'excluded' ? 2 : 1;
}

function count(text: string): number {
  return text.match(VAT_MARK)?.length ?? 0;
}

describe('п.2: пометка НДС у каждой цены поставщика (чат, карточка, xlsx)', () => {
  const base = { currency: 'RUB', item: 'Мёд' };
  const variants: Array<[string, MarketPriceSample]> = [
    ['обычная цена с НДС', { ...base, amount: 100, vat: 'included' }],
    ['цена без НДС', { ...base, amount: 100, vat: 'excluded' }],
    ['поставщик без НДС (УСН)', { ...base, amount: 100, vat: 'none' }],
    ['признак неизвестен', { ...base, amount: 100, vat: 'unknown' }],
    ['нет разметки', { ...base, amount: 100 }],
    ['цена «от»', { ...base, amount: 100, qualifier: 'from' }],
    [
      'тиражи',
      {
        ...base,
        amount: 100,
        tiers: [
          { minQuantity: 100, price: 90 },
          { minQuantity: 500, price: 80 },
        ],
      },
    ],
    ['один тираж', { ...base, amount: 100, tiers: [{ minQuantity: 100, price: 90 }] }],
    ['приблизительная', { ...base, amount: 100, approximate: true }],
    ['похожий товар', { ...base, amount: 100, similar: true }],
    ['неподтверждённая', { ...base, amount: 100, unconfirmed: 'нет на диске' }],
    ['с условиями', { ...base, amount: 100, note: 'от 32 кг' }],
  ];

  for (const [title, price] of variants) {
    test(`база: ${title}`, () => {
      const views = costViews(entryWith(price));
      expect(count(views.text)).toBe(marksOf(price));
      expect(count(views.card)).toBe(marksOf(price));
      expect(count(views.xlsx)).toBe(marksOf(price));
    });
  }

  test('условия цены и справка о неподтверждённой остаются в артикуле', () => {
    const terms = costViews(entryWith({ ...base, amount: 100, note: 'от 32 кг' }));
    expect(terms.text).toContain('(от 32 кг)');
    const unconfirmed = costViews(entryWith({ ...base, amount: 100, unconfirmed: 'нет на диске' }));
    expect(unconfirmed.text).toContain('(нет на диске)');
  });

  test('несколько цен: пометка у каждой показанной (в xlsx - у всех)', () => {
    const prices: MarketPriceSample[] = ['а', 'б', 'в', 'г', 'д'].map((item, index) => ({
      item,
      amount: 10 + index,
      currency: 'RUB',
      vat: index % 2 === 0 ? 'included' : 'excluded',
    }));
    const views = costViews({ ...entryWith(prices[0] as MarketPriceSample), prices });
    // В чате три артикула и «Ещё артикулов: 2»; полный список - в xlsx. У каждой цены пара.
    expect(count(views.text)).toBe(3 * 2);
    expect(count(views.card)).toBe(3 * 2);
    expect(count(views.xlsx)).toBe(5 * 2);
    expect(views.xlsx.split('\n')).toHaveLength(5);
  });

  describe('цены из интернета', () => {
    const web = (webPrices: MarketPriceSample[]): ShortlistEntry => ({
      supplierId: 's-2',
      name: 'ТЕСТ Сайт',
      sources: ['web'],
      score: 1,
      references: [],
      webPrices,
    });

    test('страница НДС не назвала: «НДС: нет данных»', () => {
      const views = costViews(web([{ ...base, amount: 1305, unit: 'уп' }]));
      for (const value of [views.text, views.card, views.xlsx]) {
        expect(value).toContain('НДС: нет данных');
        expect(count(value)).toBe(1);
      }
    });

    test('страница назвала НДС: пометка по данным страницы', () => {
      const included = costViews(web([{ ...base, amount: 1305, vat: 'included' }]));
      const excluded = costViews(web([{ ...base, amount: 1305, vat: 'excluded' }]));
      for (const value of [included.text, included.card, included.xlsx]) {
        expect(value).toContain('с НДС');
        expect(value).toContain('ИЗ ИНТЕРНЕТА');
        expect(value).not.toContain('НДС: нет данных');
      }
      for (const value of [excluded.text, excluded.card, excluded.xlsx]) {
        expect(value).toContain('без НДС');
      }
    });

    test('несколько позиций, похожий товар и условия: у каждой цены своя пометка', () => {
      const views = costViews(
        web([
          { item: 'мёд', amount: 100, currency: 'RUB', vat: 'included' },
          { item: 'орех', amount: 200, currency: 'RUB', approximate: true },
          { item: 'чай', amount: 300, currency: 'RUB', note: 'от 10 кг' },
        ]),
      );
      // У первой цены пара (с НДС и расчётная без), у остальных по одной пометке.
      expect(count(views.text)).toBe(2 + 1 + 1);
      expect(count(views.card)).toBe(2 + 1 + 1);
      expect(count(views.xlsx)).toBe(2 + 1 + 1);
    });

    test('прежняя запись с одной ценой (webPrice)', () => {
      const legacy: ShortlistEntry = {
        ...web([]),
        webPrices: undefined,
        webPrice: { amount: 61800, currency: 'RUB', unit: 'т' },
      };
      const views = costViews(legacy);
      expect(count(views.text)).toBe(1);
      expect(count(views.xlsx)).toBe(1);
    });
  });
});
