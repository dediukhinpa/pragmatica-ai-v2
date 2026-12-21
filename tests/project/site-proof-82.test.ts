import { describe, expect, test } from 'bun:test';

import { rejectedCards } from '../../src/card-fit-check';
import { siteProofOf, type SiteProof } from '../../src/site-product-proof';
import { CTX } from '../agents/support';
import { ORDER_REQUEST, buildOrderDeps } from '../agents/order-support';

/**
 * R13 (.82, D22): карточка по одному редкому определению не вычёркивается, если есть сайт, а
 * ждёт подтверждения товара на нём. Страницы синтетические: меню сайта студии объёмной печати
 * и сайта упаковочной фирмы (по составу меню настоящего сайта, без его текстов).
 */

const POSITION = 'календари с объемными шапками';
const STUDIO_MENU = [
  'Услуги типографии',
  'Календари с часами',
  'Квартальные календари с постером из объемного пластика',
  'Карманные календари',
  'Магниты Формовка',
].join('\n');
/** Типография: календари в одном пункте меню, объёмные буквы - в другом. */
const PRINT_SHOP_MENU = [
  'Календари квартальные',
  'Визитки и листовки',
  'Баннеры и вывески',
  'Объемные буквы для вывесок',
].join('\n');
const PACK_MENU =
  'Главная Каталог Пакеты бумажные Коробки Упаковка из полимерных материалов ' +
  'Доставка Оплата Контакты Производство упаковки на заказ';
const CALENDAR_ONLY_MENU = 'Каталог Календари настенные Календари карманные Контакты Доставка';

describe('siteProofOf: что доказывает сайт карточки', () => {
  const cases: Array<[string, string, SiteProof, string]> = [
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

  test('календари в одном пункте, «объёмные» в другом - только similar', () => {
    expect(siteProofOf(POSITION, [PRINT_SHOP_MENU])).toBe('similar');
  });

  test('боевая фраза: предмет и определение в одном длинном предложении - exact', () => {
    const page =
      'На нашем производстве собираются различные виды календарей, по большей части ' +
      'квартальные и карманные со стерео-варио, настенные и настольные с постерами из ' +
      'объемного пластика, металлизированные и обычные картонные разных размеров.';
    expect(siteProofOf(POSITION, [page])).toBe('exact');
  });

  test('запятая: чужое определение - similar, часть с предлогом - exact', () => {
    const proof = (text: string) => siteProofOf(POSITION, [text]);
    expect(proof('Печатаем календари, визитки, объемные буквы и стенды')).toBe('similar');
    expect(proof('Выпускаем календари, объемные наклейки')).toBe('similar');
    expect(proof('Выпускаем объемные календари и визитки')).toBe('exact');
    expect(proof('Выпускаем календари, визитки с объемной печатью')).toBe('exact');
  });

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
