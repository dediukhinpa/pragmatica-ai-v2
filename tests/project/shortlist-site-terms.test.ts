import { MemoryWebPageReader } from '@business-ai/adapters';
import { describe, expect, test } from 'bun:test';

import { entryLines, SITE_TERMS_LABEL } from '../../src/agents/order-calc/shortlist-message';
import { leadTimeOrUndefined } from '../../src/kit/domain/lead-time';
import type { ShortlistEntry } from '../../src/kit/domain/shortlist';
import { leadFindingsOf } from '../../src/lead-time-extract';
import { orderTermsOf } from '../../src/order-terms-extract';
import { createShortlistWebDetails } from '../../src/shortlist-web-details';
import { buildDiscoveryWorld, employeeContext } from './supplier-discovery-support';

const NOW = new Date('2026-12-14T09:00:00Z');

const PAGE = [
  'Доставка и оплата',
  'ВИДЫ ОПЛАТЫ',
  'Оплатить можно наличными или по счёту для организаций.',
  'Самовывоз со склада',
  '0 руб',
  'Доставка транспортной компанией',
  'Срок доставки 3-7 рабочих дней.',
  'от 700 руб',
  'Минимальная сумма заказа - 5000 руб.',
  'Оплата стоимости доставки производится при получении.',
];

describe('условия из строк страницы', () => {
  test('доставка по способам с ценами, оплата и минимальный заказ дословно', () => {
    expect(orderTermsOf(PAGE)).toEqual({
      delivery: 'Самовывоз со склада - 0 руб; Доставка транспортной компанией - от 700 руб',
      payment: 'Оплатить можно наличными или по счёту для организаций.',
      minOrder: 'Минимальная сумма заказа - 5000 руб.',
    });
  });

  test('другие формулировки: одна фраза о доставке, предоплата, тираж', () => {
    const terms = orderTermsOf([
      'Отправляем заказы курьером по всему городу.',
      'Оплата: 50% предоплата, остальное перед отгрузкой.',
      'Мы принимаем заказы от 100 штук.',
    ]);
    expect(terms.delivery).toBe('Отправляем заказы курьером по всему городу.');
    expect(terms.payment).toBe('Оплата: 50% предоплата, остальное перед отгрузкой.');
    expect(terms.minOrder).toBe('Мы принимаем заказы от 100 штук.');
  });

  test('меню, политика и фразы с телефоном не берутся', () => {
    const terms = orderTermsOf([
      'Доставка и оплата',
      'Условия оплаты и доставки',
      'Оплата картой: согласно политике обработки персональных данных.',
      'Минимальный заказ обсуждается.',
      'Мобильный менеджера, оплата переводом 100%.',
    ]);
    expect(terms).toEqual({});
  });

  test('«отправлен в течение» - срок отгрузки', () => {
    const [found] = leadFindingsOf(['Товар будет отправлен в течение 3-5 рабочих дней.']);
    expect(found?.stage).toBe('shipping');
  });
});

describe('сезонная заметка в карточке не срок', () => {
  test('привязка к календарю без года не выдаётся за срок', () => {
    for (const note of [
      'все модели успеваем сделать к началу ноября',
      'успеем за 10 дней к Новому году',
      'заказы до 20 декабря, изготовление 2 недели',
    ]) {
      expect(leadTimeOrUndefined(note, NOW)).toBeUndefined();
    }
  });

  test('обычный срок и будущая дата с годом остаются', () => {
    for (const term of ['3-5 рабочих дней', 'от 2 до 4 недель', 'поставка к 1 марта 2027']) {
      expect(leadTimeOrUndefined(term, NOW)).toBe(term);
    }
  });
});

describe('условия сайта в строке', () => {
  // Главная короче порога считается заглушкой, и разделы не читаются.
  const about =
    'Мастерская сувениров: делаем значки и награды для компаний по всей стране. '.repeat(5);
  const home = `<html><body><a href="/dostavka">Доставка и оплата</a><p>${about}</p></body></html>`;
  const section = `<html><body>${[...PAGE].map((line) => `<p>${line}</p>`).join('')}</body></html>`;
  const row: ShortlistEntry = {
    supplierId: 'alpha',
    name: 'ООО «Альфа»',
    sources: ['knowledge'],
    score: 1,
    references: [],
    leadTime: '5 дней',
    kinds: ['stock'],
    website: 'alpha.test',
    articles: [{ amount: 1, currency: 'RUB', description: 'Белая', stockQuantity: 1 }],
  };

  test('срок карточки остаётся, условия сайта показаны с пометкой и ссылкой', async () => {
    const world = await buildDiscoveryWorld({ hitsBySearch: [] });
    world.deps.webPageReader = new MemoryWebPageReader(
      {},
      {
        'https://alpha.test/': { url: 'https://alpha.test/', text: about, html: home },
        'https://alpha.test/dostavka': {
          url: 'https://alpha.test/dostavka',
          text: PAGE.join(' '),
          html: section,
        },
      },
    );
    const details = createShortlistWebDetails(world.deps, {});
    const [result] = await details.add(employeeContext(), [row], {
      products: ['Кружка'],
      technology: '',
    });
    if (result === undefined) throw new Error('строка пропала');
    expect(result.leadTime).toBe('5 дней');
    const text = entryLines(result, 0).join('\n');
    expect(text).toContain('Срок: 5 дней');
    // Условия - пунктами под подписью; для проверки читаются одной строкой.
    expect(text.replace(/:\n\s+• /gu, ': ')).toContain(
      `${SITE_TERMS_LABEL}: срок: «Срок доставки 3-7 рабочих дней.»`,
    );
    expect(text).toContain('оплата: «Оплатить можно наличными или по счёту для организаций.»');
    expect(text).toContain('мин. заказ: «Минимальная сумма заказа - 5000 руб.»');
    expect(text).toContain('ИЗ ИНТЕРНЕТА: alpha.test');
    expect(text).toContain('https://alpha.test/dostavka');
  });
});
