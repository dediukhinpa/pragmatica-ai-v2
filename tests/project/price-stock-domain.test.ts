import { describe, expect, test } from 'bun:test';
import {
  MAX_STOCK_QUANTITY,
  PRICE_DESCRIPTION_MAX_CHARS,
  cleanPriceDescription,
  emptyStockReport,
  hasOtherStockUnit,
  isNotStockDateHeader,
  isNotStockHeader,
  isStockHeader,
  parseStockCell,
  parseStockDate,
  sameDescription,
  sameStock,
  stockDateInHeader,
  stockFieldsOf,
  stockOfNumber,
  stockToday,
  stockWarnings,
  type StockReading,
} from '../../src/kit/domain/price-stock';
import { priceItemSchema } from '../../src/kit/domain/models';

const ok = (value: number) => ({ kind: 'ok', value }) as const;
const UNREAD = { kind: 'unread' } as const;
const EMPTY = { kind: 'empty' } as const;
const TODAY = '2026-12-01';

describe('остаток из ячейки', () => {
  test('число и штуки читаются, ноль - это остаток, а не отсутствие данных', () => {
    const cells: Array<[string, number]> = [
      ['12', 12],
      ['0', 0],
      ['0 шт', 0],
      ['-0', 0],
      ['12 шт', 12],
      ['12шт.', 12],
      ['5 штук', 5],
      ['7 pcs', 7],
      ['3 ед.', 3],
      ['1 250', 1250],
      ['1 250 шт', 1250],
      ['12,5', 12.5],
      ['0,5', 0.5],
      ['1.5', 1.5],
      ['0,125', 0.125],
      ['1.234.567', 1_234_567],
    ];
    for (const [cell, value] of cells) {
      expect([cell, parseStockCell(cell)]).toEqual([cell, ok(value)]);
    }
    expect(Object.is(parseStockCell('-0').kind === 'ok' && stockOfNumber(-0), -0)).toBe(false);
    expect(Object.is((stockOfNumber(-0) as { value: number }).value, 0)).toBe(true);
  });

  test('пустая ячейка - нет данных без замечания', () => {
    for (const cell of ['', '   ', ' ']) expect(parseStockCell(cell)).toEqual(EMPTY);
  });

  test('слова, сравнения, диапазоны и другие единицы числом не становятся', () => {
    const cells = [
      'в наличии', 'есть', 'много', 'мало', 'под заказ', 'нет в наличии', 'нет', '-', '—', '+',
      '>100', '> 100', '<10', '100+', '≥100', 'более 100', 'от 100', 'до 50', '~50', '10-20',
      '12 кор.', '5 упак', '10 кг', '3 м', '5 тыс', '5 тыс. шт', '50%', 'True', '12 руб.',
      'ждём 15.12', '15.12', '25.11.2026', '1e3', '10 20', '12 шт 5 шт', '00012', '1,234', '1.125',
    ];
    for (const cell of cells) expect([cell, parseStockCell(cell)]).toEqual([cell, UNREAD]);
  });

  test('отрицательный и слишком большой остаток, телефон и длинный текст не берутся', () => {
    for (const cell of ['-5', '-0,5', '79001234567', '7701234567', '1000000000']) {
      expect([cell, parseStockCell(cell)]).toEqual([cell, UNREAD]);
    }
    expect(parseStockCell(String(MAX_STOCK_QUANTITY))).toEqual(ok(MAX_STOCK_QUANTITY));
    expect(stockOfNumber(MAX_STOCK_QUANTITY + 0.001)).toEqual(UNREAD);
    // Граница длины: 64 знака ещё ячейка с числом, 65 - уже нет.
    expect(parseStockCell(`12,${'0'.repeat(61)}`)).toEqual(ok(12));
    expect(parseStockCell(`12,${'0'.repeat(62)}`)).toEqual(UNREAD);
    // Предел держит время разбора: ячейка Excel бывает в 32 767 знаков.
    const started = performance.now();
    expect(parseStockCell('1 '.repeat(16_000))).toEqual(UNREAD);
    expect(parseStockCell(`${'1'.repeat(40)} ${'шт '.repeat(20)}`)).toEqual(UNREAD);
    expect(performance.now() - started).toBeLessThan(1000);
  });

  test('дробь округляется до трёх знаков, но малый остаток не становится нулём', () => {
    expect(stockOfNumber(2.00049)).toEqual(ok(2));
    expect(stockOfNumber(2.0005)).toEqual(ok(2.001));
    expect(parseStockCell('0,0004')).toEqual(UNREAD);
    expect(stockOfNumber(0.0005)).toEqual(ok(0.001));
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, -1]) {
      expect(stockOfNumber(bad)).toEqual(UNREAD);
    }
  });
});

describe('дата остатка', () => {
  test('читаются ISO, дд.мм.гггг, дд.мм.гг и дата словами, с временем и без', () => {
    const cells: Array<[string, string]> = [
      ['2026-11-25', '2026-11-25'],
      ['2026-11-25 00:00:00', '2026-11-25'],
      ['2026-11-25T18:30:00', '2026-11-25'],
      ['25.11.2026', '2026-11-25'],
      ['5.1.2026 18:30', '2026-01-05'],
      ['25.11.26', '2026-11-25'],
      ['25.11.2026 г.', '2026-11-25'],
      ['25 ноября 2026', '2026-11-25'],
      ['29.02.2028', '2028-02-29'],
    ];
    for (const [cell, day] of cells) {
      expect([cell, parseStockDate(cell)]).toEqual([cell, { kind: 'ok', day }]);
    }
    expect(parseStockDate('  ')).toEqual(EMPTY);
  });

  test('несуществующая, неполная и двусмысленная дата не угадывается', () => {
    const cells = [
      '31.02.2026', '29.02.2026', '32.01.2026', '01.13.2026', '01.01.0001', '2026-02-30',
      '0001-01-01 00:00:00', '25.11', '11.2026', 'ноябрь 2026', '05/06/2026', '45986', 'вчера',
      'сегодня', '25 числа 2026', '01.11.2026 - 25.11.2026',
      `25.11.2026 ${'x'.repeat(80)}`,
    ];
    for (const cell of cells) expect([cell, parseStockDate(cell)]).toEqual([cell, UNREAD]);
  });

  test('дата из заголовка берётся, только если она одна', () => {
    expect(stockDateInHeader('Остаток на 25.11.2026')).toBe('2026-11-25');
    expect(stockDateInHeader('Остаток\nна  25 ноября 2026 г., шт')).toBe('2026-11-25');
    expect(stockDateInHeader('Остаток (2026-11-25)')).toBe('2026-11-25');
    expect(stockDateInHeader('Остаток')).toBeUndefined();
    expect(stockDateInHeader('Остаток с 01.11.2026 по 25.11.2026')).toBeUndefined();
    expect(stockDateInHeader('Остаток на 31.02.2026')).toBeUndefined();
    expect(stockDateInHeader('Остаток на 25.11')).toBeUndefined();
  });

  test('сегодня считается по поясу бизнеса, а не по поясу сервера', () => {
    // 22:30 UTC - в Москве уже следующий день.
    expect(stockToday(new Date('2026-11-30T22:30:00.000Z'))).toBe('2026-12-01');
    expect(stockToday(new Date('2026-11-30T20:30:00.000Z'))).toBe('2026-11-30');
  });
});

describe('заголовки столбцов', () => {
  test('не штуки: тысячи, упаковки, вес, длина', () => {
    const other = [
      'Остаток, тыс. шт', 'Остаток (тыс.шт.)', 'Кол-во в упаковке', 'Остаток, кор.', 'Остаток, кг',
      'Остаток (м)', 'Остаток, пог. м', 'Остаток, уп.', 'Остаток, л',
    ];
    for (const header of other) expect([header, hasOtherStockUnit(header)]).toEqual([header, true]);
    const pieces = [
      '', 'Остаток', 'Остаток, шт', 'Остаток (шт.)', 'Остаток, г. Москва', 'Наличие на складе',
      'Остаток, штук', 'Свободно',
    ];
    for (const header of pieces) {
      expect([header, hasOtherStockUnit(header)]).toEqual([header, false]);
    }
  });

  test('не остаток: в пути, минимальная партия, план поступления', () => {
    for (const header of ['Товар в пути', 'Ожидается', 'Мин. партия', 'Поступление', 'Кратность']) {
      const verdict = [header, isNotStockHeader(header), isStockHeader(header)];
      expect(verdict).toEqual([header, true, false]);
    }
    for (const header of ['Остаток', 'Доступно для заказа', 'Наличие', 'Stock', 'Кол-во, шт']) {
      const verdict = [header, isNotStockHeader(header), isStockHeader(header)];
      expect(verdict).toEqual([header, false, true]);
    }
    for (const header of ['', '№', 'Цена', 'Вес', 'Остаток, кг', 'Кол-во в упаковке']) {
      expect([header, isStockHeader(header)]).toEqual([header, false]);
    }
  });

  test('дата цены, прайса, прихода и производства - не дата остатка', () => {
    const other = [
      'Дата прайса', 'Дата цены', 'Дата поступления', 'Дата поставки', 'Ожидаемая дата',
      'Дата изготовления', 'Годен до', 'Срок',
    ];
    for (const header of other) {
      expect([header, isNotStockDateHeader(header)]).toEqual([header, true]);
    }
    for (const header of ['', 'Дата', 'Дата остатка', 'Обновлено', 'Актуально на']) {
      expect([header, isNotStockDateHeader(header)]).toEqual([header, false]);
    }
  });
});

describe('описание', () => {
  test('схлопываются пробелы и управляющие знаки, пустое и одни знаки - нет описания', () => {
    expect(cleanPriceDescription('  Ручка\n\tсиняя\u0000\u0007 0,7 мм ')).toEqual({
      text: 'Ручка синяя 0,7 мм',
      trimmed: false,
    });
    for (const raw of ['', ' \n ', '\u0000', '-', '—', '...', '***']) {
      expect([raw, cleanPriceDescription(raw)]).toEqual([raw, undefined]);
    }
  });

  test('ровно предел остаётся, больше - обрезается, пара суррогатов не рвётся', () => {
    const exact = 'я'.repeat(PRICE_DESCRIPTION_MAX_CHARS);
    expect(cleanPriceDescription(exact)).toEqual({ text: exact, trimmed: false });
    expect(cleanPriceDescription(`${exact}я`)).toEqual({ text: exact, trimmed: true });
    const emoji = `${'я'.repeat(PRICE_DESCRIPTION_MAX_CHARS - 1)}\u{1F600}хвост`;
    const cut = cleanPriceDescription(emoji);
    expect(cut).toEqual({ text: 'я'.repeat(PRICE_DESCRIPTION_MAX_CHARS - 1), trimmed: true });
    // Непарный суррогат при переводе в UTF-8 и обратно превратился бы в U+FFFD.
    expect(new TextDecoder().decode(new TextEncoder().encode(cut?.text))).toBe(cut?.text ?? '');
  });
});

describe('поля строки вместе', () => {
  const reading = (over: Partial<StockReading> = {}): StockReading => ({
    quantity: ok(5),
    date: { kind: 'ok', day: '2026-11-25' },
    description: 'Синяя',
    ...over,
  });

  test('все три поля; сегодняшняя дата ещё не будущая', () => {
    const report = emptyStockReport();
    expect(stockFieldsOf(reading({ date: { kind: 'ok', day: TODAY } }), TODAY, report)).toEqual({
      stockQuantity: 5,
      stockDate: TODAY,
      description: 'Синяя',
    });
    expect(report).toEqual(emptyStockReport());
    expect(stockWarnings(report)).toEqual([]);
  });

  test('будущая дата снимает и дату, и остаток; описание остаётся', () => {
    const report = emptyStockReport();
    const future = reading({ date: { kind: 'ok', day: '2026-12-02' } });
    expect(stockFieldsOf(future, TODAY, report)).toEqual({ description: 'Синяя' });
    expect(report).toEqual({ ...emptyStockReport(), future: 1 });
  });

  test('нечитаемая дата снимает только дату; даты без остатка не бывает', () => {
    const report = emptyStockReport();
    expect(stockFieldsOf(reading({ date: UNREAD, description: '' }), TODAY, report)).toEqual({
      stockQuantity: 5,
    });
    expect(stockFieldsOf(reading({ quantity: EMPTY, description: '' }), TODAY, report)).toEqual({});
    expect(stockFieldsOf(reading({ quantity: UNREAD, date: UNREAD }), TODAY, report)).toEqual({
      description: 'Синяя',
    });
    expect(report).toEqual({ ...emptyStockReport(), dateUnread: 1, unread: 1 });
  });

  test('нет ячеек - нет полей и нет замечаний', () => {
    const report = emptyStockReport();
    const none = reading({ quantity: EMPTY, date: EMPTY, description: '' });
    expect(stockFieldsOf(none, TODAY, report)).toEqual({});
    expect(report).toEqual(emptyStockReport());
  });

  test('в предупреждениях только причины и числа строк, без текста ячеек', () => {
    const report = { unread: 1, dateUnread: 2, future: 3, conflicts: 4, trimmed: 5 };
    const lines = stockWarnings(report);
    expect(lines.map((line) => line.match(/Строк: (\d+)\./)?.[1])).toEqual([
      '1', '3', '2', '4', '5',
    ]);
  });

  test('сравнение дублей: остаток вместе с датой, описание без учёта пробелов', () => {
    expect(sameStock(reading(), reading())).toBe(true);
    expect(sameStock(reading(), reading({ quantity: ok(6) }))).toBe(false);
    expect(sameStock(reading(), reading({ date: EMPTY }))).toBe(false);
    expect(sameStock(reading({ quantity: ok(0) }), reading({ quantity: EMPTY }))).toBe(false);
    expect(sameDescription(reading(), reading({ description: ' Синяя ' }))).toBe(true);
    expect(sameDescription(reading(), reading({ description: 'Красная' }))).toBe(false);
  });
});

describe('схема позиции', () => {
  const ITEM = {
    supplierId: 's1',
    productName: 'Ручка',
    price: 10,
    currency: 'RUB',
    date: '2026-12-01T00:00:00.000Z',
  };

  test('поля необязательные, ноль допустим, границы как у столбцов базы', () => {
    expect(priceItemSchema.parse(ITEM)).toEqual(ITEM);
    const full = { ...ITEM, stockQuantity: 0, stockDate: '2026-11-25', description: 'Синяя' };
    expect(priceItemSchema.parse(full)).toEqual(full);
    const bad = [
      { stockQuantity: -1 },
      { stockQuantity: MAX_STOCK_QUANTITY + 1 },
      { stockDate: '2026-02-30' },
      { stockDate: '2026-11-25T00:00:00.000Z' },
      { stockDate: '25.11.2026' },
      { description: '' },
      { description: 'я'.repeat(PRICE_DESCRIPTION_MAX_CHARS + 1) },
    ];
    for (const over of bad) {
      const { success } = priceItemSchema.safeParse({ ...ITEM, ...over });
      expect([over, success]).toEqual([over, false]);
    }
  });
});
