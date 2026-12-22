/**
 * Пакет 224: минимальная сумма заказа не цена; одна компания из базы и интернета с разными
 * сайтами - одна строка по точному телефону или почте. Записи обезличены, контакты вымышлены.
 */
import { describe, expect, it } from 'bun:test';

import { snippetPricesOf, webPricesFields } from '../../src/agents/order-calc/web-enrichment';
import { mergeCandidates, type SupplierCandidate } from '../../src/kit/domain/shortlist';
import { minOrderSumsOf, withoutMinOrderPrices } from '../../src/min-order-price';
import { withoutMinOrderWebPrices } from '../../src/shortlist-web-details';

const POSITION = 'квартальные календари';

const price = (amount: number, note?: string) => ({
  item: POSITION,
  offer: 'Календари на 2027 год на заказ',
  amount,
  currency: 'RUB',
  unit: 'шт',
  ...(note === undefined ? {} : { note }),
});

describe('минимальная сумма заказа не цена', () => {
  it.each([
    [100000, 'Минимальная сумма заказа 100 000 руб.'],
    [100000, 'мин. заказ от 100 тыс. руб.'],
    [5000, 'Минимальный заказ на сумму 5 000'],
    [5000, 'Заказ от 5 000 ₽'],
    [3000, 'Мин. сумма — 3000 р.'],
    [3000, 'Заказы принимаем на сумму от 3 000 рублей'],
  ])('цена %d с примечанием «%s» отбрасывается', (amount, note) => {
    expect(withoutMinOrderPrices([price(amount, note)])).toEqual([]);
    expect(webPricesFields({ prices: [price(amount, note)] }, [POSITION])).toEqual({});
  });

  it.each([
    [180, 'заказ от 30 шт.'],
    [420, '420 ₽ при тираже 50 шт.'],
    [2500, '2 500 ₽, минимальный тираж 100 шт'],
    [100, 'Минимальный заказ 100 шт'],
    [250, 'Минимальная сумма заказа 10 000 руб.'],
    [50000, 'Бесплатная доставка при заказе от 50 000 руб.'],
    [1000, '1 000 ₽/шт, минимальная сумма заказа 1 000 руб.'],
  ])('настоящая цена %d («%s») остаётся', (amount, note) => {
    expect(withoutMinOrderPrices([price(amount, note)])).toHaveLength(1);
  });

  it('сумма названа только на странице или в единственной цене', () => {
    const texts = ['Минимальная сумма заказа 100 000 руб.'];
    expect(webPricesFields({ prices: [price(100000)] }, [POSITION], undefined, texts)).toEqual({});
    const single = { amount: 100000, currency: 'RUB' };
    expect(webPricesFields({ price: single }, [POSITION], undefined, texts)).toEqual({});
  });

  it('сводка выдачи: сумма минимального заказа не становится ценой', () => {
    const snippet = 'Минимальный заказ от 5 000 ₽.';
    const found = snippetPricesOf([snippet], [POSITION]);
    expect(withoutMinOrderPrices(found, [snippet])).toEqual([]);
    expect(minOrderSumsOf([snippet])).toContain(5000);
  });

  it('условие «мин. заказ» карточки снимает цену, строка остаётся', () => {
    const entry = {
      supplierId: 'ext-1',
      name: 'Типография',
      sources: ['web' as const],
      score: 1,
      references: [],
      webPrices: [price(100000)],
      webDetails: [
        {
          url: 'https://print.example/delivery/',
          kind: 'minOrder' as const,
          quote: 'Минимальная сумма заказа 100 000 руб.',
          checkedAt: '2026-12-22T00:00:00.000Z',
        },
      ],
    };
    const cleaned = withoutMinOrderWebPrices(entry);
    expect(cleaned.supplierId).toBe('ext-1');
    expect(cleaned.webPrices).toBeUndefined();
    expect(
      withoutMinOrderWebPrices({ ...entry, webPrices: [price(180)] }).webPrices,
    ).toHaveLength(1);
  });
});

const base = (id: string, extra: Partial<SupplierCandidate> = {}): SupplierCandidate => ({
  supplierId: id,
  name: 'Компания «Подарок 00»',
  contacts: '+73430000001, zakaz@podarok00.example',
  website: 'https://old-podarok.example/',
  score: 0.5,
  ...extra,
});

const web = (extra: Partial<SupplierCandidate> = {}): SupplierCandidate => ({
  name: 'Подарок 00',
  contacts: 'тел. +7 (343) 000-00-01, https://podarok00.example/',
  reference: 'https://podarok00.example/',
  webFields: ['contacts', 'site'],
  score: 0.9,
  ...extra,
});

const merge = (cards: SupplierCandidate[], found: SupplierCandidate[]) =>
  mergeCandidates(
    [
      { source: 'knowledge', status: 'ok', candidates: cards },
      { source: 'web', status: 'ok', candidates: found },
    ],
    { limit: 10, externalId: (name) => `ext-${name}` },
  ).entries;

describe('минимальный заказ: замечания ревью', () => {
  it.each([
    'Минимальный заказ отсутствует, цена от 35 руб.',
    'Мин. заказ не ограничен, ручка 35 руб',
    'Без минимального заказа ручка за 35 руб.',
    'Минимальный заказ любой: ручка 35 руб.',
  ])('настоящая цена остаётся: %s', (text) => {
    expect(withoutMinOrderPrices([price(35)], [text])).toHaveLength(1);
  });

  it.each([
    ['Минимальная сумма заказа 5.000 руб.', 5000],
    ['Минимальная сумма первого заказа для юр. лиц составляет 5 000 руб.', 5000],
    ['Минимальный заказ на сумму от 10 тыс. руб.', 10000],
    ['Мин. сумма заказа: 3000 ₽', 3000],
    ['Минимальная сумма одного заказа с НДС 5 000 ₽', 5000],
    ['Минимальная сумма вашего заказа — 5 000 ₽', 5000],
    ['Минимальный заказ у нас от 5 000 ₽', 5000],
    ['Мин. сумма заказа в интернет-магазине 5 000 ₽', 5000],
  ])('сумма заказа снимается: %s', (text, sum) => {
    expect(withoutMinOrderPrices([price(sum)], [text])).toHaveLength(0);
    expect(withoutMinOrderPrices([price(5)], [text])).toHaveLength(1);
  });
});

describe('связь интернета с карточкой базы по контактам', () => {
  it('страница площадки с тем же телефоном к карточке не присоединяется', () => {
    for (const reference of ['https://www.ozon.ru/seller/1/', 'https://pulscen.ru/firms/1']) {
      expect(merge([base('s1')], [web({ name: 'Чужая', reference })])).toHaveLength(2);
    }
  });

  it('телефон в другой записи: одна строка с данными и лучшим вердиктом', () => {
    const verdict = { verdict: 'same' as const, source: 'batch' as const, traits: [] };
    const entries = merge([base('s1')], [web({ verdict, webPrices: [price(180)] })]);
    expect(entries).toHaveLength(1);
    expect(entries[0]?.supplierId).toBe('s1');
    expect(entries[0]?.sources).toEqual(['knowledge', 'web']);
    expect(entries[0]?.website).toBe('https://old-podarok.example/');
    expect(entries[0]?.references).toContain('https://podarok00.example/');
    expect(entries[0]?.webPrices).toHaveLength(1);
    expect(entries[0]?.verdict?.verdict).toBe('same');
  });

  it('связь по почте целиком, в том числе на публичном домене', () => {
    const card = base('s1', { contacts: undefined, email: 'Firma00@mail.ru' });
    const entries = merge([card], [web({ contacts: 'firma00@mail.ru' })]);
    expect(entries).toHaveLength(1);
  });

  it.each([
    ['общий домен', 'other@podarok00.example'],
    ['другой ящик на mail.ru', 'firma01@mail.ru'],
    ['короткий номер', 'тел. 000-00-01'],
    ['неполный номер', 'тел. +7 (343) 000-00'],
    ['чужой номер', 'тел. +7 (343) 000-00-02'],
  ])('не склеивает: %s', (_label, contacts) => {
    const card = base('s1', { contacts: `${String(base('s1').contacts)}, firma00@mail.ru` });
    expect(merge([card], [web({ name: 'Другая фирма', contacts })])).toHaveLength(2);
  });

  it('контакт у нескольких карточек базы или контакты двух карточек - не склеивает', () => {
    const second = base('s2', { name: 'Вторая карточка' });
    expect(merge([base('s1'), second], [web({ name: 'Третья' })])).toHaveLength(3);
    const own = base('s2', { name: 'Вторая карточка', contacts: 'two@two.example' });
    const mixed = web({ name: 'Третья', contacts: '+7 343 000 00 01, two@two.example' });
    expect(merge([base('s1'), own], [mixed])).toHaveLength(3);
  });
});
