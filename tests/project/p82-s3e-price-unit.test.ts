import { describe, expect, test } from 'bun:test';
import { webPricesFields } from '../../src/agents/order-calc/web-enrichment';
import { formatPriceWithQualifier } from '../../src/kit/domain/market-price';
import { unitUnclearOnPage } from '../../src/price-unit-evidence';
import { withQualifierCheck } from '../../src/web-offer-fit';
import { unconfirmedNoteOf } from '../../src/web-offer-fit';

/**
 * Пакет .82, запись S6: сумма «от N» без «за шт» рядом - минимальная цена неизвестно за какой
 * тираж; единицу назвала модель. Тексты страниц синтетические, по форме записи.
 */
const LIST =
  'Календарь с логотипом Квартальный на трех пружинах от 17403 руб. ' +
  'Квартальный на одной пружине от 13645 руб. Домик перекидной от 707 руб.';
const WIDGET = 'Дизайн макета Загрузите свой или закажите у нас 17403 руб. 17403 руб. за штуку';

describe('единица у суммы «от N»', () => {
  test('«от 17403 руб.» без «за шт» рядом - единица не ясна, виджет «за штуку» не спасает', () => {
    expect(unitUnclearOnPage(17403, [LIST, WIDGET])).toBe(true);
  });

  test('«от 355 руб/шт» и «от 355 руб. за штуку» - единица названа', () => {
    expect(unitUnclearOnPage(355, ['Календарь ТРИО от 355 руб/шт'])).toBe(false);
    expect(unitUnclearOnPage(355, ['Календарь от 355 ₽ за штуку, срок 15 дней'])).toBe(false);
    expect(unitUnclearOnPage(355, ['Календарь от 355 руб. за единицу'])).toBe(false);
  });

  test('сумма записана с пробелом и неразрывным пробелом', () => {
    expect(unitUnclearOnPage(17403, ['Календарь от 17 403 руб. Другой'])).toBe(true);
    expect(unitUnclearOnPage(17403, ['Календарь от 17&nbsp;403 руб. Другой'])).toBe(true);
  });

  test('«за шт» соседней цены не засчитывается', () => {
    expect(unitUnclearOnPage(17403, ['от 17403 руб. Другой от 500 руб. за шт'])).toBe(true);
  });

  test('сумма без «от» или не найдена - модель не трогаем', () => {
    expect(unitUnclearOnPage(179, ['Квартальный объемный 179 руб.'])).toBe(false);
    expect(unitUnclearOnPage(179, ['Что-то другое'])).toBe(false);
    expect(unitUnclearOnPage(179, [])).toBe(false);
  });
});

describe('webPricesFields: единица не ясна', () => {
  const POSITION = 'календари с объемными шапками';
  const facts = (amount: number): never =>
    ({
      prices: [
        { item: POSITION, offer: 'Календарь с логотипом', amount, currency: 'RUB', unit: 'шт' },
      ],
    }) as never;

  test('цена «от», без единицы, с пометкой; показ как в просьбе', () => {
    const fields = webPricesFields(facts(17403), [POSITION], new Set(), [LIST, WIDGET]);
    const [price] = fields.webPrices ?? [];
    expect(price?.qualifier).toBe('from');
    expect(price?.unit).toBeUndefined();
    expect(price?.note).toContain('за какой тираж, не указано');
    const shown = formatPriceWithQualifier({ ...price!, currency: '₽' } as never);
    expect(shown).toBe('от 17 403 ₽');
  });

  test('единица названа на странице - цена как была', () => {
    const [price] =
      webPricesFields(facts(355), [POSITION], new Set(), ['Календарь от 355 руб/шт']).webPrices ??
      [];
    expect(price?.unit).toBe('шт');
    expect(price?.qualifier).toBeUndefined();
  });

  test('без текстов страницы - как раньше', () => {
    const [price] = webPricesFields(facts(17403), [POSITION]).webPrices ?? [];
    expect(price?.unit).toBe('шт');
  });
});

describe('пометки сверяются с названием товара, а не с сайтом', () => {
  test('R31: пометка цены', () => {
    const list = [
      {
        name: 'x',
        score: 1,
        webPrices: [
          {
            item: 'календари с объемными шапками',
            offer: 'Календарь на магните',
            amount: 5,
            currency: 'RUB',
          },
        ],
      },
    ] as never;
    const items = [{ name: 'календари с объемными шапками', unit: 'шт' }] as never;
    const note = withQualifierCheck(list, items)[0]?.webPrices?.[0]?.note;
    expect(note).toContain('в названии товара не указано');
    expect(note).toContain('проверьте');
    expect(note).not.toContain('на сайте');
  });

  test('D30: пометка «металлическая»', () => {
    const note = unconfirmedNoteOf('металлическая термокружка', 'Термокружка черная');
    expect(note).toBe('в названии товара не указано: «металлическая», проверьте');
  });
});
