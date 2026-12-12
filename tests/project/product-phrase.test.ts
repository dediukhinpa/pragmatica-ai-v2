import { describe, expect, test } from 'bun:test';
import { cardFitsItem, cardFitsPhrase, productPhrase } from '../../src/product-phrase';

/**
 * Совпадение товара карточки по фразе целиком (разбор order/2466): предмет с определениями, а
 * не одно общее слово. Синтетика: товары, категории и названия вымышлены, разные категории и
 * формулировки.
 */

function card(name: string, categories: string[], brands: string[] = []) {
  return { name, supplies: { categories, brands } };
}

describe('productPhrase: предмет и определения', () => {
  test('слова заявки и место не товар, предмет - после них', () => {
    const phrase = productPhrase(
      'поставщик бумажного наполнителя для упаковки, белого, обязательно в Екатеринбурге',
    );
    expect(phrase.head).toBe('наполнител');
    expect(phrase.qualifiers).toEqual(['бумажн', 'упаковк', 'бел']);
    expect(phrase.purposes).toEqual(['упаковк']);
  });

  test('другая формулировка и категория: материал и назначение', () => {
    const phrase = productPhrase('Нужны чехлы из фетра под планшет, только из Казани');
    expect(phrase.head).toBe('чехл');
    expect(phrase.materials).toEqual(['фетр']);
    expect(phrase.purposes).toEqual(['планшет']);
    expect(phrase.qualifiers).not.toContain('казан');
  });

  test('тара после «в» и нанесение - не определения', () => {
    expect(productPhrase('Мёд в стеклянных банках 0,5 л').qualifiers).toEqual([]);
    expect(productPhrase('Кружка керамическая с логотипом').qualifiers).toEqual(['керамическ']);
  });

  test('общий предмет: «изделия из кожи», «набор конфитюров»', () => {
    expect(productPhrase('изделия из кожи')).toMatchObject({ generic: true, qualifiers: ['кож'] });
    expect(productPhrase('Набор конфитюров').generic).toBe(true);
  });

  test('прилагательное множественного числа не предмет, «изделие» - не прилагательное', () => {
    expect(productPhrase('внешние аккумуляторы').head).toBe('аккумулятор');
    expect(productPhrase('домашние тапочки').head).toBe('тапочк');
    expect(productPhrase('украшение ёлочное').head).toBe('украшен');
  });

  test('без кириллического предмета (бренд, артикул) - правило не применяется', () => {
    expect(productPhrase('Hoco J153 White').head).toBeUndefined();
    expect(cardFitsPhrase(productPhrase('Hoco J153'), ['что угодно'])).toBeUndefined();
  });
});

describe('cardFitsPhrase / cardFitsItem: карточка базы', () => {
  const item = 'Наполнитель бумажный для упаковки, белый, обязательно в Екатеринбурге';

  test('чужое назначение того же предмета - не подходит', () => {
    const other = card('Свечная лавка', ['свечи', 'наполнители для ароматических диффузоров']);
    expect(cardFitsItem(other, item)).toBe(false);
  });

  test('голый предмет, то же назначение, общий признак - подходят', () => {
    expect(cardFitsItem(card('Альфа', ['наполнители']), item)).toBe(true);
    expect(cardFitsItem(card('Бета', ['наполнитель для упаковки']), item)).toBe(true);
    expect(cardFitsItem(card('Гамма', ['бумажный наполнитель']), item)).toBe(true);
    expect(cardFitsItem(card('Дельта', ['упаковочные материалы', 'наполнители']), item)).toBe(
      true,
    );
  });

  test('предмет позиции лишь определением записи - другой товар', () => {
    expect(cardFitsItem(card('Эпсилон', ['коробки для наполнителя']), item)).toBe(false);
  });

  test('перечень в категории делится: «тапочки и обувь», «посуда и ножи»', () => {
    const slippers = 'Тапочки войлочные детские';
    expect(cardFitsItem(card('Войлок', ['тапочки и обувь']), slippers)).toBe(true);
    expect(cardFitsItem(card('Сталь', ['посуда и ножи']), 'Нож канцелярский')).toBe(true);
    expect(cardFitsItem(card('Сталь', ['посуда и ножи']), 'Вилка столовая')).toBe(false);
  });

  test('работа над товаром: «производство чехлов» подходит к чехлам', () => {
    const covers = 'Чехлы для планшетов';
    expect(cardFitsItem(card('Шов', ['производство чехлов']), covers)).toBe(true);
    expect(cardFitsItem(card('Шов', ['производство чехлов для автомобилей']), covers)).toBe(false);
  });

  test('материал противоречит - не подходит; прилагательные не противоречат', () => {
    const bags = 'Сумка из кожи';
    expect(cardFitsItem(card('Лён', ['сумки из льна']), bags)).toBe(false);
    expect(cardFitsItem(card('Кожа', ['сумки из натуральной кожи']), bags)).toBe(true);
    expect(cardFitsItem(card('Дом', ['домашние тапочки']), 'Тапочки войлочные')).toBe(true);
  });

  test('запись без своего предмета («нанесение логотипа на кружки») и название фирмы', () => {
    const branding = card('Нанесение', ['Нанесение логотипа на кружки']);
    expect(cardFitsItem(branding, 'Кружка с логотипом')).toBe(true);
    expect(cardFitsItem(card('Медовый дом', []), 'Мёд в банках')).toBe(true);
    expect(cardFitsItem(card('Посуда', [], ['термокружка стальная']), 'Термокружка')).toBe(true);
  });

  test('различие только в прилагательных не отсекает запись (разбор 87a6214)', () => {
    // Узкая запись без общего прилагательного остаётся в выдаче: правило её отсечения теряло 9 из
    // 13 настоящих пар, лишняя запись - меньший вред.
    expect(cardFitsItem(card('Ф', ['футболки из хлопка']), 'футболки мужские')).toBe(true);
    expect(cardFitsItem(card('К', ['кружки для сублимации']), 'кружки белые')).toBe(true);
    expect(cardFitsItem(card('П', ['пакеты из крафт-бумаги']), 'пакеты крафтовые')).toBe(true);
    // Назначение при этом по-прежнему различает товары: у позиции и записи оно разное.
    const diffusers = card('Аромат', ['наполнители для ароматических диффузоров']);
    expect(cardFitsItem(diffusers, 'наполнитель для упаковки')).toBe(false);
    // Узкая запись с общим определением и голая запись - подходят.
    const boxes = card('Пак', ['наполнитель бумажный для коробок']);
    expect(cardFitsItem(boxes, 'белый бумажный наполнитель')).toBe(true);
    expect(cardFitsItem(card('Пак', ['наполнители']), 'белый бумажный наполнитель')).toBe(true);
  });

  test('синонимы из запросов поиска: другой предмет запроса сверяется сам', () => {
    expect(cardFitsItem(card('Ф', ['худи', 'футболки']), 'толстовки с капюшоном', ['худи'])).toBe(
      true,
    );
    expect(cardFitsItem(card('Ф', ['кепки, панамы']), 'бейсболки', ['кепки'])).toBe(true);
    const shavings = card('Упак', ['упаковка', 'бумажная стружка']);
    expect(cardFitsItem(shavings, 'белый бумажный наполнитель', ['бумажная стружка'])).toBe(true);
    const diffusers = card('Аромат', ['наполнители для ароматических диффузоров']);
    // Запрос с тем же предметом ничего не добавляет: назначение позиции не меняется.
    const sameHead = ['наполнитель для диффузоров'];
    expect(cardFitsItem(diffusers, 'наполнитель для упаковки', sameHead)).toBe(false);
  });

  test('бренд позиции совпал с брендом карточки - подходит без категории', () => {
    const gadget = card('Гаджеты', ['электроника'], ['Hoco']);
    expect(cardFitsItem(gadget, 'Аккумулятор внешний Hoco J153')).toBe(true);
  });

  test('беглая гласная и падеж предмета: «подарок» - «подарки»', () => {
    expect(cardFitsItem(card('П', ['корпоративные подарки']), 'Подарок корпоративный')).toBe(true);
  });
});
