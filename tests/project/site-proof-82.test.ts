import { describe, expect, test } from 'bun:test';

import { rejectedCards } from '../../src/card-fit-check';
import { siteProofOf } from '../../src/site-product-proof';
import { CTX } from '../agents/support';
import { ORDER_REQUEST, buildOrderDeps } from '../agents/order-support';

/**
 * R13 (.82, D22): карточка по одному редкому определению не вычёркивается, если есть сайт, а
 * ждёт подтверждения товара на нём. Страницы синтетические: меню сайта студии объёмной печати
 * и сайта упаковочной фирмы (по составу меню настоящего сайта, без его текстов).
 */

const POSITION = 'календари с объемными шапками';
const STUDIO_MENU =
  'Услуги типографии Портфолио Контакты Календари Календарная продукция Календари с часами ' +
  'Квартальные с постером из объемного пластика Карманные календари Магниты Формовка';
const PACK_MENU =
  'Главная Каталог Пакеты бумажные Коробки Упаковка из полимерных материалов ' +
  'Доставка Оплата Контакты Производство упаковки на заказ';
const CALENDAR_ONLY_MENU = 'Каталог Календари настенные Календари карманные Контакты Доставка';

describe('siteProofOf: что доказывает сайт карточки', () => {
  const cases: Array<[string, string, string, string]> = [
    [POSITION, STUDIO_MENU, 'exact', 'предмет и определение названы'],
    [POSITION, PACK_MENU, 'none', 'предмета на сайте нет'],
    [POSITION, CALENDAR_ONLY_MENU, 'similar', 'предмет есть, определения нет'],
    [
      'кружки с гравировкой',
      'Кружки керамические Гравировка на заказ Контакты',
      'exact',
      'иная позиция',
    ],
    ['кружки с гравировкой', 'Ручки металлические Блокноты Гравировка', 'none', 'иная позиция'],
    ['брелоки из акрила', 'Брелоки металлические Значки Магниты', 'similar', 'иная позиция'],
  ];
  for (const [position, text, proof, why] of cases) {
    test(`«${position}»: ${proof} (${why})`, () => {
      expect(siteProofOf(position, [text])).toBe(proof);
    });
  }

  test('нет текста страниц - none', () => {
    expect(siteProofOf(POSITION, [])).toBe('none');
  });
});

describe('rejectedCards: карточка по определению с сайтом ждёт подтверждения', () => {
  const cards = [
    {
      cardId: 'studio',
      name: 'Студия',
      texts: ['объёмный пластик'],
      website: 'studio.test',
      byDefinition: true as const,
    },
    {
      cardId: 'nosite',
      name: 'Без сайта',
      texts: ['объёмный пластик'],
      byDefinition: true as const,
    },
  ];

  test('с сайтом ждёт, без сайта вычёркнута; без места для ожидающих - как раньше', async () => {
    const deps = await buildOrderDeps({ request: ORDER_REQUEST });
    deps.cardFit = undefined;
    const awaiting = [new Set<string>()];
    const [dropped] = await rejectedCards(
      deps,
      CTX,
      ORDER_REQUEST,
      [{ query: 'Арматура', cards }],
      awaiting,
    );
    expect([...(dropped ?? [])]).toEqual(['nosite']);
    expect([...(awaiting[0] ?? [])]).toEqual(['studio']);
    const [legacy] = await rejectedCards(deps, CTX, ORDER_REQUEST, [{ query: 'Арматура', cards }]);
    expect([...(legacy ?? [])].sort()).toEqual(['nosite', 'studio']);
  });
});
