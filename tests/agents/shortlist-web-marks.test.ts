import { describe, expect, test } from 'bun:test';
import { buildShortlistSheets } from '../../src/agents/order-calc/shortlist-xlsx';
import { entryCardBlocks, entryLines } from '../../src/agents/order-calc/shortlist-message';
import { WEB_SOURCE_MARK } from '../../src/kit/domain/supplier-enrichment';
import { type ShortlistProposal, type WebField } from '../../src/kit/domain/shortlist';
import type { TableSheet } from '@business-ai/core';

/**
 * Пометка «ИЗ ИНТЕРНЕТА» у каждого параметра шорт-листа, взятого из интернета (п.6 доработок
 * 08.11): в тексте чата, в карточках и в xlsx. Происхождение хранится по полю (`webFields`),
 * форматтер его не угадывает.
 */

type Entry = ShortlistProposal['entries'][number];

function entry(extra: Partial<Entry> = {}): Entry {
  return {
    supplierId: 's1',
    name: 'Ромашка',
    sources: ['knowledge'],
    score: 1,
    references: [],
    ...extra,
  };
}

function proposal(entries: Entry[], extra: Partial<ShortlistProposal> = {}): ShortlistProposal {
  return {
    requestId: 'REQ-1',
    version: 'v1',
    createdAt: '2026-11-08T00:00:00.000Z',
    managerThreadId: 'mgr',
    entries,
    truncated: 0,
    sources: [],
    ...extra,
  };
}

/** Значение поля `label` в тексте чата (строка «   Подпись: значение»). */
function textValue(target: Entry, label: string): string {
  const prefix = `   ${label}: `;
  const line = entryLines(target, 0).find((item) => item.startsWith(prefix));
  return line === undefined ? '' : line.slice(prefix.length);
}

/** Значение строки карточки `label`. */
function cardValue(target: Entry, label: string): string {
  const grid = entryCardBlocks(target, 0).find((block) => block.kind === 'grid');
  const row = grid?.kind === 'grid' ? grid.rows.find((item) => item.name === label) : undefined;
  return row?.value ?? '';
}

/** Значение ячейки xlsx. */
function xlsxValue(target: Entry, column: string): string {
  const [main] = buildShortlistSheets(proposal([target])) as [TableSheet, TableSheet];
  const index = (main.columns as readonly string[]).indexOf(column);
  return String(main.rows[0]?.[index] ?? '');
}

const MARK = `(${WEB_SOURCE_MARK})`;

/** Поле шорт-листа, его данные, подписи в чате/карточке/xlsx. */
interface FieldCase {
  field: WebField;
  data: Partial<Entry>;
  label: string;
  column: string;
  /** Что видно в значении без пометки. */
  shown: string;
}

// «Город» из строки шорт-листа убран (п.9, patch-142): город и адрес - только в карточке.
const FIELD_CASES: FieldCase[] = [
  {
    field: 'contacts',
    data: { contacts: 'тел. +70000000004' },
    label: 'Контакты',
    column: 'Контакты',
    shown: 'тел. +70000000004',
  },
  {
    field: 'email',
    data: { email: 'zakaz@romashka.test' },
    label: 'Контакты',
    column: 'Контакты',
    shown: 'zakaz@romashka.test',
  },
  { field: 'leadTime', data: { leadTime: '5 дней' }, label: 'Срок', column: 'Срок', shown: '5 дней' },
  {
    field: 'site',
    data: { references: ['https://romashka.test/price'] },
    label: 'Сайт',
    column: 'Сайт',
    shown: 'https://romashka.test/price',
  },
];

describe('параметры веб-кандидата помечены «ИЗ ИНТЕРНЕТА»', () => {
  for (const item of FIELD_CASES) {
    describe(`поле ${item.field}`, () => {
      const web = entry({ sources: ['web'], ...item.data, webFields: [item.field] });
      const own = entry(item.data);

      test('чат (текст): значение с пометкой', () => {
        expect(textValue(web, item.label)).toBe(`${item.shown} ${MARK}`);
      });

      test('карточка: значение с пометкой', () => {
        expect(cardValue(web, item.label)).toBe(`${item.shown} ${MARK}`);
      });

      test('xlsx: значение с пометкой', () => {
        expect(xlsxValue(web, item.column)).toBe(`${item.shown} ${MARK}`);
      });

      test('то же значение из карточки базы - без пометки', () => {
        expect(textValue(own, item.label)).toBe(item.shown);
        expect(cardValue(own, item.label)).toBe(item.shown);
        expect(xlsxValue(own, item.column)).toBe(item.shown);
      });
    });
  }

  test('город и адрес (свои и из интернета) в строке не показываются: «Город» убран', () => {
    const both = entry({ city: 'Пермь', address: 'ул. Заводская, 1', webFields: ['city', 'address'] });
    expect(entryLines(both, 0).join('\n')).not.toContain('Пермь');
    expect(entryLines(both, 0).join('\n')).not.toContain('Город');
    expect(JSON.stringify(entryCardBlocks(both, 0))).not.toContain('Пермь');
    const [main] = buildShortlistSheets(proposal([both])) as [TableSheet, TableSheet];
    expect(main.columns).not.toContain('Город/адрес');
  });

  test('ссылка сайта из интернета остаётся кликабельной без пометки в самой ссылке', () => {
    const web = entry({
      sources: ['web'],
      references: ['https://romashka.test/price'],
      webFields: ['site'],
    });
    const grid = entryCardBlocks(web, 0).find((block) => block.kind === 'grid');
    const row = grid?.kind === 'grid' ? grid.rows.find((r) => r.name === 'Сайт') : undefined;
    expect(row?.link).toBe('https://romashka.test/price');
  });
});

describe('цена из интернета', () => {
  const webPrices = [{ item: 'Мёд', amount: 1305, currency: 'RUB', unit: 'уп', offer: 'Крем-мёд' }];

  // Цена со страницы после п.9 - артикул (в Excel - столбец «Артикулы»), с той же пометкой.
  test('чат, карточка, xlsx: пометка вместо прежней «по данным сайта»', () => {
    const web = entry({ sources: ['web'], webPrices });
    for (const value of [
      textValue(web, 'Артикул 1'),
      cardValue(web, 'Артикул 1'),
      xlsxValue(web, 'Артикулы'),
    ]) {
      expect(value).toContain('Крем-мёд');
      expect(value).toContain(MARK);
      expect(value).not.toContain('по данным сайта');
    }
  });

  test('прежняя запись с одной ценой (webPrice) помечена так же', () => {
    const web = entry({ sources: ['web'], webPrice: { amount: 61800, currency: 'RUB', unit: 'т' } });
    expect(textValue(web, 'Артикул 1')).toContain(MARK);
    expect(xlsxValue(web, 'Артикулы')).toContain(MARK);
  });

  test('цена из прайса базы без пометки', () => {
    const own = entry({ prices: [{ item: 'Мёд', amount: 100, currency: 'RUB', unit: 'кг' }] });
    expect(textValue(own, 'Артикул 1')).toContain('100 ₽/кг');
    expect(textValue(own, 'Артикул 1')).not.toContain(WEB_SOURCE_MARK);
    expect(cardValue(own, 'Артикул 1')).not.toContain(WEB_SOURCE_MARK);
    expect(xlsxValue(own, 'Артикулы')).not.toContain(WEB_SOURCE_MARK);
  });

  test('«Стоимости» и «Минимальной цены» в шорт-листе нет (п.9, patch-142)', () => {
    const web = entry({ sources: ['web'], webPrices });
    expect(textValue(web, 'Стоимость')).toBe('');
    const [main] = buildShortlistSheets(proposal([web])) as [TableSheet, TableSheet];
    expect(main.columns).not.toContain('Стоимость');
    expect(main.columns).not.toContain('Минимальная цена');
  });

});

describe('обогащение карточки базы из интернета', () => {
  const enriched = entry({
    webEnrichment: {
      match: 'inn',
      city: 'Казань',
      phone: '+78435550101',
      email: 'sales@luna.example',
      site: 'https://luna.example',
    },
  });

  test('контакты и сайт - с той же константой, в чате, карточках и xlsx', () => {
    expect(textValue(enriched, 'Контакты')).toBe(`+78435550101, sales@luna.example ${MARK}`);
    expect(xlsxValue(enriched, 'Контакты')).toBe(`+78435550101, sales@luna.example ${MARK}`);
    expect(textValue(enriched, 'Сайт')).toBe(`https://luna.example ${MARK}`);
    expect(cardValue(enriched, 'Сайт')).toBe(`https://luna.example ${MARK}`);
    expect(xlsxValue(enriched, 'Сайт')).toBe(`https://luna.example ${MARK}`);
  });
});

describe('источник строки', () => {
  test('поставщик, найденный в интернете: заголовок с константой везде', () => {
    const web = entry({ sources: ['web'] });
    expect(entryLines(web, 0)[0]).toContain(`(${WEB_SOURCE_MARK})`);
    const message = entryCardBlocks(web, 0)[0];
    expect(message?.kind === 'message' ? message.text : '').toContain(WEB_SOURCE_MARK);
    expect(xlsxValue(web, 'Источник')).toBe(WEB_SOURCE_MARK);
  });

  test('база и интернет вместе: оба источника в заголовке', () => {
    const both = entry({ sources: ['knowledge', 'web'] });
    expect(entryLines(both, 0)[0]).toContain(`(база знаний, ${WEB_SOURCE_MARK})`);
    expect(xlsxValue(both, 'Источник')).toBe(`база знаний, ${WEB_SOURCE_MARK}`);
  });

  test('поставщик только из базы: пометки нет нигде', () => {
    const own = entry({
      city: 'Казань',
      contacts: 'info@romashka.test',
      leadTime: '3 дня',
      prices: [{ amount: 10, currency: 'RUB' }],
    });
    const dump = JSON.stringify([
      entryLines(own, 0),
      entryCardBlocks(own, 0),
      buildShortlistSheets(proposal([own])),
    ]);
    expect(dump).not.toContain(WEB_SOURCE_MARK);
  });
});
