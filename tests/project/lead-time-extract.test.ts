import { describe, expect, test } from 'bun:test';
import {
  durationsOf,
  leadFindingsOf,
  normalizeLeadText,
  pickLeadFindings,
  type LeadFinding,
} from '../../src/lead-time-extract';

/**
 * Срок со страницы сайта (177). Тексты выдуманные, разных отраслей и формулировок: правила не
 * должны зависеть от товара или поставщика.
 */

const only = (lines: readonly string[]): LeadFinding => {
  const found = leadFindingsOf(lines);
  expect(found).toHaveLength(1);
  const [first] = found;
  if (first === undefined) throw new Error('срока нет');
  return first;
};

describe('приведение текста', () => {
  test('nbsp, знак минуса, «в течении», склейка ячеек, «2-х», числа словами', () => {
    expect(normalizeLeadText('Пошив 7 − 10 дней')).toBe('Пошив 7-10 дней');
    expect(normalizeLeadText('отправка в течении 3 дней')).toBe('отправка в течение 3 дней');
    expect(normalizeLeadText('Доставка по Казани1–3 рабочих дня')).toBe(
      'Доставка по Казани 1-3 рабочих дня',
    );
    expect(normalizeLeadText('в течение 3-х рабочих дней')).toBe('в течение 3 рабочих дней');
    expect(normalizeLeadText('за двух рабочих дней')).toBe('за 2 рабочих дней');
    expect(normalizeLeadText('привезём за сутки-двое')).toBe('привезём за 1-2 суток');
    // Число словами не у срока не трогается.
    expect(normalizeLeadText('два цвета на выбор')).toBe('два цвета на выбор');
  });

  test('длительности: диапазоны, «от N до M», часы; частота и «на N дней» - не срок', () => {
    const days = (text: string): Array<[number, number]> =>
      durationsOf(normalizeLeadText(text)).map((item) => [item.minDays, item.maxDays]);
    expect(days('от 1 до 2 Дней')).toEqual([[1, 2]]);
    expect(days('5-7 рабочих дней')).toEqual([[5, 7]]);
    expect(days('2 недели')).toEqual([[14, 14]]);
    expect(days('48 часов')).toEqual([[2, 2]]);
    expect(days('на следующий рабочий день')).toEqual([[1, 1]]);
    expect(days('работаем 7 дней в неделю')).toEqual([]);
    expect(days('аренда стенда на 3 дня')).toEqual([]);
    // Банковские дни - срок оплаты; сотни дней - не срок заказа.
    expect(days('5 банковских дней')).toEqual([]);
    expect(days('365 дней')).toEqual([]);
  });
});

describe('срок без слов «срок поставки»', () => {
  test('«сошьём от 5 дней», «выполним за 48 часов», «отгрузим на следующий день»', () => {
    expect(only(['Футболки с принтом от 50 шт, сошьём от 5 дней'])).toMatchObject({
      stage: 'production',
      negotiable: false,
      minDays: 5,
    });
    expect(only(['Выполним заказ мебели за 48 часов.']).stage).toBe('production');
    expect(only(['Отгрузим со склада на следующий рабочий день']).stage).toBe('shipping');
  });

  test('условие и регион - отдельно; доставка по городу не общий срок', () => {
    const made = only(['Изготовление занимает от 4 рабочих дней после утверждения эскиза.']);
    expect(made.stage).toBe('production');
    expect(made.condition).toBe('после утверждения эскиза');
    const city = only(['Курьерская доставка по Самаре 1-2 дня']);
    expect(city).toMatchObject({ stage: 'delivery', region: 'по Самаре' });
    // Общий срок выбирается раньше доставки по городу, хотя на странице она первая.
    const picked = pickLeadFindings(
      leadFindingsOf([
        'Курьерская доставка по Самаре 1-2 дня',
        'Срок изготовления тиража от 6 дней',
      ]),
      2,
    );
    expect(picked.map((item) => item.stage)).toEqual(['production', 'delivery']);
  });

  test('общий «срок» уточняется единственным действием в предложении', () => {
    expect(only(['Курьером до двери: срок от 3 рабочих дней']).stage).toBe('delivery');
    expect(only(['Минимальный срок заказа - 2 дня']).stage).toBe('supply');
  });
});

describe('условие относится к своей части предложения', () => {
  test('общий срок по одному городу - с регионом, не общий срок поставщика', () => {
    const [found] = leadFindingsOf(['По Казани в срок от 2 часов']);
    expect(found).toMatchObject({ stage: 'supply', region: 'По Казани' });
  });

  test('«за 4-7 дней или отгрузка со склада при наличии» - у изготовления условия нет', () => {
    const [found] = leadFindingsOf(['Пошив за 4-7 дней или отгрузка со склада при наличии']);
    expect(found?.stage).toBe('production');
    expect(found?.condition).toBeUndefined();
  });

  test('текст прописными: условие целиком, «&minus;» между числами - дефис', () => {
    const [caps] = leadFindingsOf(['ЗАКАЗ ПРИВОЗИМ НА СЛЕДУЮЩИЙ ДЕНЬ ПРИ НАЛИЧИИ НА СКЛАДЕ']);
    expect(caps?.condition).toBe('ПРИ НАЛИЧИИ НА СКЛАДЕ');
    const [city] = leadFindingsOf(['ДОСТАВКА ПО КАЗАНИ НА СЛЕДУЮЩИЙ ДЕНЬ']);
    expect(city?.region).toBe('ПО КАЗАНИ');
    const [same] = leadFindingsOf(['СРОЧНАЯ ДОСТАВКА КУРЬЕРОМ (В ДЕНЬ ЗАКАЗА)']);
    expect(same?.region).toBeUndefined();
    const [entity] = leadFindingsOf(['Срок изготовления 3&minus;5 дней']);
    expect([entity?.minDays, entity?.maxDays]).toEqual([3, 5]);
  });
});

describe('цифра и подпись в разных блоках', () => {
  test('цифра первой, подпись следующей строкой', () => {
    const found = only(['500+ клиентов', '3 дня', 'Срок пошива', 'Гарантия качества']);
    expect(found).toMatchObject({ quote: '3 дня Срок пошива', stage: 'production' });
  });

  test('подпись первой, цифра следующей строкой', () => {
    expect(only(['Отгрузка', 'от 2 дней', 'Оплата', 'по счёту']).quote).toBe('Отгрузка от 2 дней');
  });

  test('у цифры две подписи - цитаты нет', () => {
    expect(leadFindingsOf(['Доставка', '2 дня', 'Изготовление'])).toEqual([]);
  });

  test('подпись после цифры в одной строке-полосе', () => {
    const found = only(['1 200 заказов в год 24 часа минимальный срок заказа 15 цветов']);
    expect(found.quote).toBe('24 часа минимальный срок заказа');
  });
});

describe('без цифры', () => {
  test('«сроки по согласованию» - с цитатой; «условия доставки согласуем» - нет', () => {
    const found = only(['Сроки изготовления крупных партий - по согласованию.']);
    expect(found).toMatchObject({ negotiable: true, stage: 'production' });
    expect(leadFindingsOf(['Условия доставки согласуем отдельно.'])).toEqual([]);
    // Цифра есть - согласование не выбирается.
    const both = leadFindingsOf(['Сроки поставки обсуждаются индивидуально.', 'Отгрузка 2 дня']);
    expect(pickLeadFindings(both, 2).map((item) => item.negotiable)).toEqual([false]);
  });
});

describe('ложные сроки отсеиваются', () => {
  test.each([
    'Срок годности продукции 12 месяцев',
    'Гарантия на изделия 6 месяцев',
    'Оплата счёта в течение 5 дней',
    'Возврат товара в течение 14 дней',
    'Перезвоним в течение 15 минут',
    'Ответим на заявку в течение 1 рабочего дня',
    'Отправьте заявку и получите расчёт в течение 1 часа',
    'Доставка работает 7 дней в неделю',
    'Новости 12.03.2021: теперь отгрузка за 1 день',
    'Скидка действует 3 дня',
    'Доставляете ли вы за 1 день?',
    'Покупайте кофе на небольшой срок - 2-3 недели',
    'Интервал доставки в будни - 3 часа',
    'Курьеры привозят заказы с 10 до 19 часов',
    'Срок доработки макета - от 1 до 2 рабочих дней',
    '5-7 дней Изготовление пробного экземпляра',
    'Готовый заказ нужно забрать со склада в течение 3 дней',
    '«Сделали тираж за 2 дня, спасибо!» © Ирина П.',
  ])('%s', (line) => {
    expect(leadFindingsOf([line])).toEqual([]);
  });

  test('отзыв покупателя рядом со сроком - не срок поставщика', () => {
    expect(
      leadFindingsOf(['Отзывы клиентов', '★★★★★', 'Всё отлично, отгрузка в день оплаты.']),
    ).toEqual([]);
  });

  test('телефон и почта в цитате - цитаты нет', () => {
    expect(leadFindingsOf(['Доставка 1 день, звоните info@example.test'])).toEqual([]);
  });
});
