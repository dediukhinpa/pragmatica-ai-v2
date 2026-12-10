import { describe, expect, test } from 'bun:test';
import { WEB_DETAIL_MAX_CHARS } from '../../src/kit/domain/shortlist-web-details';
import {
  cardSummary,
  findQuotes,
  productHeadName,
  quotableLines,
  type QuoteAspect,
  type QuoteSubject,
} from '../../src/page-quotes';
import { namePattern } from '../../src/supplier-industry-sites';

/**
 * Цитаты о товаре или технологии со страницы (список 01.12.2026, п.9): значение стоит рядом с
 * нужным товаром, иначе цитаты нет. Тексты выдуманные.
 */

const MUG: QuoteSubject = { kind: 'product', name: 'Кружка керамическая' };
const EMBROIDERY: QuoteSubject = { kind: 'technology', ids: new Set(['embroidery']) };
const LIMIT = 2;

function quotes(
  text: string,
  subject: QuoteSubject = MUG,
  aspects: readonly QuoteAspect[] = ['price'],
  joinLines = true,
): string[] {
  return findQuotes(quotableLines(text), [subject], aspects, { joinLines, limit: LIMIT });
}

describe('цена стоит рядом с нужным товаром', () => {
  test('предложение и карточка товара из соседних строк дают дословную цитату', () => {
    for (const [text, quote] of [
      ['Кружки керамические от 150 ₽ за штуку', 'Кружки керамические от 150 ₽ за штуку'],
      ['Наши керамические кружки: 99,50 руб.', 'Наши керамические кружки: 99,50 руб.'],
      ['Меню\nКружка керамическая белая 330 мл\nАрт. 1234\n150 ₽\nФутболка\n500 ₽',
        'Кружка керамическая белая 330 мл Арт. 1234 150 ₽'],
      ['Кружка керамическая «Луна» Classic, 150 ₽', 'Кружка керамическая «Луна» Classic, 150 ₽'],
      ['Кружка керамическая с логотипом из белой глины 150 р.',
        'Кружка керамическая с логотипом из белой глины 150 р.'],
    ] as const) {
      expect(quotes(text)).toEqual([quote]);
    }
  });

  test('цена другого товара цитатой не становится', () => {
    for (const text of [
      'Кружки керамические, футболки от 500 ₽',
      'Кружки керамические и ложки от 500 ₽',
      'Кружка керамическая\nФутболка хлопковая\n500 ₽',
      'Кружка керамическая, Powerbank 500 ₽',
      'Коробка для керамической кружки 50 ₽',
      'Ложка и керамическая кружка 300 ₽',
      'Печать на керамических кружках от 50 ₽',
      'Футболка 500 ₽\nКружка керамическая',
      // Цена стоит до товара, значит, она о предыдущем.
      'Коробка 50 ₽, кружка керамическая',
      'Кружка стеклянная 150 ₽',
      'Кружево керамическое 150 ₽',
      '150 ₽',
    ]) {
      expect(quotes(text)).toEqual([]);
    }
  });

  test('нулевая цена, далёкая цена и слишком длинная цитата не берутся', () => {
    expect(quotes('Кружка керамическая 0,00 ₽')).toEqual([]);
    const far = `Кружка керамическая ${'белая '.repeat(21)}`;
    expect(quotes(`${far}150 ₽`)).toEqual([]);
    expect(quotes(`Кружка керамическая ${'белая '.repeat(15)}150 ₽`)).toHaveLength(1);
    const tail = 'a'.repeat(WEB_DETAIL_MAX_CHARS);
    expect(quotes(`Кружка керамическая 150 ₽ ${tail}`)).toEqual([]);
  });

  test('отрицание в цитате или на соседней строке: цитаты нет', () => {
    for (const text of [
      'Кружки керамические не продаём, 150 ₽',
      'Кружка керамическая\nНет в наличии\n150 ₽',
      'Кружка керамическая\n150 ₽\nНет в наличии',
      'Снято с производства\nКружка керамическая 150 ₽',
      'Кружка керамическая 150 ₽, распродано',
    ]) {
      expect(quotes(text)).toEqual([]);
    }
    // «Не менее» и «НДС не облагается» - обычные условия, а не отрицание.
    expect(quotes('Кружка керамическая 150 ₽, НДС не облагается')).toHaveLength(1);
    const terms = quotes('Кружки керамические, тираж не менее 100 шт', MUG, ['terms']);
    expect(terms).toHaveLength(1);
  });

  test('контакты, ссылки и сведения о людях в цитату не попадают', () => {
    for (const text of [
      'Кружка керамическая 150 ₽, info@example.test',
      'Кружка керамическая 150 ₽, https://example.test/kruzhki',
      'Кружка керамическая 150 ₽, тел. +7 495 123-45-67',
      'Кружка керамическая 150 ₽, менеджер ответит на вопросы',
      // На месте предложения о человеке заслон: строки вокруг него соседними не становятся.
      'Кружка керамическая\nДиректор ответит на вопросы\n150 ₽',
    ]) {
      expect(quotes(text)).toEqual([]);
    }
  });

  test('строки из разных мест страницы не склеиваются', () => {
    const text = 'Кружка керамическая\n150 ₽';
    expect(quotes(text)).toHaveLength(1);
    expect(quotes(text, MUG, ['price'], false)).toEqual([]);
    expect(quotes('Кружки керамические от 150 ₽', MUG, ['price'], false)).toHaveLength(1);
  });

  test('название поставщика перед товаром другим товаром не считается', () => {
    const lines = quotableLines('Ёлка-Опт выпускает керамические кружки от 150 ₽');
    const find = (company: RegExp | null): string[] =>
      findQuotes(lines, [MUG], ['price'], { joinLines: false, limit: LIMIT, company });
    expect(find(null)).toEqual([]);
    expect(find(namePattern('ООО «Ёлка-Опт»'))).toHaveLength(1);
  });

  test('пустое и состоящее из тары название товара ничего не находит', () => {
    for (const name of ['', '500', 'в коробке']) {
      expect(quotes('Коробка 500 150 ₽', { kind: 'product', name })).toEqual([]);
    }
  });
});

describe('остаток, условия, срок и описание', () => {
  test('остаток: число после «в наличии» или единицы на складе, но не цена', () => {
    const quantity = (text: string): number => quotes(text, MUG, ['quantity']).length;
    expect(quantity('Кружка керамическая\nВ наличии 200 шт')).toBe(1);
    expect(quantity('Кружка керамическая, остаток: 1 200')).toBe(1);
    expect(quantity('Кружка керамическая: 200 шт. на складе')).toBe(1);
    expect(quantity('Кружка керамическая в наличии 150 ₽')).toBe(0);
    expect(quantity('Кружка керамическая в наличии')).toBe(0);
    expect(quantity('Футболка: в наличии 200 шт')).toBe(0);
  });

  test('срок: длительность о нужном товаре, но не гарантия, хранение и отсрочка', () => {
    const lead = (text: string): number => quotes(text, MUG, ['leadTime']).length;
    // «Кружек» не начинается с «кружк»: слово не узнано, и лучше «нет данных», чем догадка.
    expect(lead('Срок изготовления керамических кружек - 5-7 рабочих дней')).toBe(0);
    expect(lead('Срок изготовления: керамические кружки, 5-7 рабочих дней')).toBe(1);
    expect(lead('Керамические кружки отгружаем за 2 дня')).toBe(1);
    for (const text of [
      'Срок изготовления 5 дней',
      'Керамические кружки: гарантия 12 месяцев со дня поставки',
      'Керамические кружки: срок хранения заказа 5 дней',
      'Керамические кружки: поставка с отсрочкой 30 дней',
      'Керамические кружки: поставка, 3 части',
      'Футболки отгружаем за 2 дня',
    ]) {
      expect(lead(text)).toBe(0);
    }
  });

  test('условия: число с единицей; описание: целое предложение, а не заголовок', () => {
    const terms = (text: string): number => quotes(text, MUG, ['terms']).length;
    expect(terms('Керамические кружки: минимальный тираж 100 шт')).toBe(1);
    expect(terms('Керамические кружки: заказ 100')).toBe(0);
    const about = (text: string): number => quotes(text, MUG, ['description']).length;
    expect(about('Керамические кружки изготавливаем из белой глины методом литья')).toBe(1);
    expect(about('Технология: керамические кружки')).toBe(0);
    expect(about('Коробки для керамических кружек изготавливаем из картона')).toBe(0);
  });

  test('цитат не больше предела, порядок задают виды сведений, повторов нет', () => {
    const text =
      'Керамические кружки: тираж от 100 шт, цена от 150 ₽\n' +
      'Керамические кружки отгружаем за 2 дня\nКерамические кружки: минимальный заказ 5 шт';
    expect(quotes(text, MUG, ['price', 'terms', 'leadTime'])).toEqual([
      'Керамические кружки: тираж от 100 шт, цена от 150 ₽',
      'Керамические кружки: минимальный заказ 5 шт',
    ]);
    const lines = quotableLines(text);
    expect(findQuotes(lines, [MUG], ['price'], { joinLines: true, limit: 0 })).toEqual([]);
  });
});

describe('нанесение: только нужная технология', () => {
  const price = (text: string): number => quotes(text, EMBROIDERY).length;

  test('прайс на нужную технологию', () => {
    for (const text of [
      'Вышивка от 50 ₽ за штуку',
      'Прайс на вышивку: от 50 ₽',
      'Нанесение методом вышивки от 50 ₽',
      'Вышивка на футболках\nот 50 ₽',
    ]) {
      expect(price(text)).toBe(1);
    }
  });

  test('другая технология, изделие с нанесением и отказ от технологии не подходят', () => {
    for (const text of [
      'Тампопечать от 10 ₽',
      'Вышивка и тампопечать от 10 ₽',
      'Футболка с вышивкой 1500 ₽',
      'Футболка, без вышивки 900 ₽',
      'Вышивка\nШелкография\nот 10 ₽',
      'Нанесение логотипа от 10 ₽',
    ]) {
      expect(price(text)).toBe(0);
    }
  });
  test('patch-160: прайс нескольких технологий - цитата из части нужной технологии', () => {
    expect(quotes('Вышивка от 50 ₽, тампопечать от 10 ₽', EMBROIDERY)).toEqual(['Вышивка от 50 ₽']);
    expect(quotes('Тампопечать от 10 ₽, вышивка от 50 ₽ за изделие', EMBROIDERY)).toEqual([
      'вышивка от 50 ₽ за изделие',
    ]);
    // Цена одна на две технологии - чья она, неизвестно.
    expect(quotes('Вышивка и тампопечать от 10 ₽; шелкография от 20 ₽', EMBROIDERY)).toEqual([]);
  });
});

describe('patch-160: сайт производителя без полного названия позиции', () => {
  const DIARY: QuoteSubject = { kind: 'product', name: 'Ежедневник датированный 2027 А5' };
  const HEAD: QuoteSubject = { kind: 'product', name: 'ежедневник' };
  const own = (
    page: string,
    subjects: readonly QuoteSubject[],
    aspects: readonly QuoteAspect[],
    generalTerms: boolean,
  ): string[] =>
    findQuotes(quotableLines(page), subjects, aspects, {
      joinLines: true,
      limit: LIMIT,
      generalTerms,
    });

  test('главное слово позиции находит цену, код формата «А5» её не прячет', () => {
    const page = 'Производство ежедневников на заказ.\nЕжедневники А5 от 100 шт - цена от 450 руб.';
    expect(productHeadName(DIARY.name)).toBe('ежедневник');
    expect(own(page, [DIARY], ['price'], false)).toEqual([]);
    expect(own(page, [DIARY, HEAD], ['price'], false)).toEqual([
      'Ежедневники А5 от 100 шт - цена от 450 руб.',
    ]);
  });

  test('общие условия - только на странице о предмете и только с флагом', () => {
    const page =
      'Ежедневники на заказ из экокожи.\nДоставка по всей России курьерской службой.\n' +
      'Минимальный тираж 50 шт.';
    expect(own(page, [HEAD], ['terms'], false)).toEqual([]);
    expect(own(page, [HEAD], ['terms'], true)).toEqual(['Минимальный тираж 50 шт.']);
    const other: QuoteSubject = { kind: 'product', name: 'кружка' };
    expect(own(page, [other], ['terms'], true)).toEqual([]);
    // Условия о другом товаре на той же странице (живой сайт: «… заказа чая - 10000 руб.»).
    const otherGoods = page.replace(
      'Минимальный тираж 50 шт.',
      'Минимальная сумма заказа чая 10000 руб.',
    );
    expect(own(otherGoods, [HEAD], ['terms'], true)).toEqual([]);
    // Страница об услуге нанесения: общий тираж к ней не относится.
    const service =
      'Вышивка от 50 ₽ за изделие.\nДоставка курьером по городу.\nМинимальный тираж 50 шт.';
    expect(own(service, [EMBROIDERY], ['terms'], true)).toEqual([]);
    const negated = 'Ежедневники на заказ.\nМинимальный тираж 50 шт, кроме акций.';
    expect(own(negated, [HEAD], ['terms'], true)).toEqual([]);
  });

  test('у однословного названия главного слова сверх него нет', () => {
    expect(productHeadName('Ежедневник')).toBeUndefined();
    expect(productHeadName('Керамическая кружка')).toBe('кружка');
  });
});

describe('patch-160: краткое описание артикула', () => {
  const CLASSIC: QuoteSubject = { kind: 'product', name: 'Кружка Classic' };
  const summary = (text: string): string[] =>
    findQuotes(quotableLines(text), [CLASSIC], ['summary'], { joinLines: true, limit: LIMIT });

  test('предложение о товаре со свойствами - цитата целиком', () => {
    expect(summary('Кружка Classic: объём 330 мл, белая керамика, можно мыть в машине.')).toEqual([
      'Кружка Classic: объём 330 мл, белая керамика, можно мыть в машине.',
    ]);
    const porcelain = 'Кружка Classic из фарфора с золотой каймой и прямыми стенками';
    expect(summary(porcelain)).toHaveLength(1);
  });

  test('без свойств, короткое, о другом товаре или с отрицанием - нет', () => {
    for (const text of [
      'Кружка Classic - хит продаж нашего магазина, покупайте!',
      'Кружка Classic 330 мл',
      'Коробка для кружки Classic из картона плотностью 300 г',
      'Кружка Classic: объём 330 мл, нет в наличии до весны этого года',
    ]) {
      expect(summary(text)).toEqual([]);
    }
  });
});

describe('patch-166 (H): описание с карточки - не обвязка магазина', () => {
  test('призывы интерфейса, корзина, доставка и «из <города>» - не описание', () => {
    for (const line of [
      'Выберите цвет и размер, затем добавьте товар в корзину',
      'Доставка из Москвы по всей России транспортными компаниями',
      'Смартфоны, планшеты и аксессуары: выберите из каталога нужный формат',
      'Укажите объём партии и нажмите «Рассчитать»',
      'Самовывоз со склада, объём заказа от 10 шт',
      'Кружки и термостаканы с логотипом из Китая и Вьетнама',
      'Доставка по России за 3 дня, цвет коробки любой',
    ]) {
      expect(cardSummary([line])).toBeUndefined();
    }
  });

  test('свойства товара другой категории - описание', () => {
    for (const line of [
      'Аккумулятор 5000 мАч, мощность 22,5 Вт, USB Type-C, дисплей, размер 15 см',
      'Плед из овечьей шерсти, размер 140x200 см, цвет графит',
      'Ежедневник из экокожи, формат А5, 176 листов',
    ]) {
      expect(cardSummary([line])).toBe(line);
    }
  });
});
