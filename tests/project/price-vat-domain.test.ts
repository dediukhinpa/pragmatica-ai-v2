import { describe, expect, test } from 'bun:test';
import type { PriceItem, PriceVat } from '../../src/kit/domain/models';
import {
  countVat,
  generalVat,
  mergeVat,
  omitVat,
  readVat,
  readVatCell,
} from '../../src/kit/domain/price-vat';

/** Признак НДС из текста: только однозначный, иначе признака нет. */

const ok = (vat: PriceVat) => ({ kind: 'ok' as const, vat });

describe('признак в тексте', () => {
  const clear: Array<[PriceVat, string[]]> = [
    [
      'included',
      [
        'Цена с НДС', 'Цена, руб. с учётом НДС', 'в т.ч. НДС', 'в т. ч. НДС 20%', 'в том числе НДС',
        'Цена (включая 20% НДС)', 'вкл. НДС', 'НДС включён', 'НДС (20%) включен', 'НДС в том числе',
        'Цена с 20% НДС', 'Цена с НДС20%', 'ЦЕНА С НДС', 'Цена с\nНДС', 'Price incl. VAT',
        'VAT included', 'Цена с НДС (НДС 22%)', 'Цена с НДС 5% (УСН)',
      ],
    ],
    [
      'excluded',
      [
        'Цена без НДС', 'без НДС', 'Цена без учета НДС', 'безНДС', 'не включая НДС',
        'НДС не включён', 'НДС 20% не входит', 'Цена + НДС', 'плюс НДС', 'НДС сверху',
        'Price excl. VAT', 'VAT not included', 'Цена без НДС, НДС 22%',
      ],
    ],
    [
      'none',
      [
        'НДС не облагается', 'Не облагается НДС', 'Цена без НДС (УСН)', 'УСН, без НДС',
        'без НДС, упрощённая система налогообложения', 'Без НДС (НДС не облагается)',
        'освобождены от уплаты НДС', 'не является плательщиком НДС', 'неплательщик НДС',
      ],
    ],
  ];
  test('однозначные формулировки; «не облагается» и УСН с «без НДС» - это none', () => {
    for (const [vat, texts] of clear) {
      for (const text of texts) expect([text, readVat(text)]).toEqual([text, ok(vat)]);
    }
  });

  test('ставка без «с» и «без» ничего не значит, УСН без слов об НДС - тоже', () => {
    for (const text of ['НДС 20%', 'Цена, НДС 20%', '20% НДС', 'НДС', 'Ставка НДС, %']) {
      expect([text, readVat(text)]).toEqual([text, { kind: 'bare' }]);
    }
    for (const text of ['Цена', '', 'УСН', 'private', 'Андской', 'бандс']) {
      expect([text, readVat(text)]).toEqual([text, { kind: 'absent' }]);
    }
  });

  test('обе формулировки, ставка 0%, лишнее упоминание и длинный текст - противоречие', () => {
    const texts = [
      'Цена с НДС / без НДС', 'Цена с/без НДС', 'Цена без или с НДС', 'Цена (с, без НДС)',
      'с НДС (НДС не облагается)', 'Цена с НДС 0%', 'НДС 0%', '0% НДС', 'Цена с НДС и НДС',
      `Цена с НДС ${'я'.repeat(1000)}`,
    ];
    for (const text of texts) {
      expect([text, readVat(text)]).toEqual([text, { kind: 'conflict' }]);
    }
  });

  test('отрицание не читается как утверждение', () => {
    expect(readVat('Цена не включает НДС')).toEqual(ok('excluded'));
    expect(readVat('НДС не включен в цену')).toEqual(ok('excluded'));
    expect(readVat('Включает НДС')).toEqual(ok('included'));
  });
});

describe('ячейка и общая фраза', () => {
  test('в ячейке нет ничего, кроме признака', () => {
    expect(readVatCell('с НДС')).toEqual(ok('included'));
    expect(readVatCell('Цена без НДС, руб.')).toEqual(ok('excluded'));
    expect(readVatCell('без НДС (УСН)')).toEqual(ok('none'));
    for (const text of ['Ручка без НДС', 'доставка с НДС', 'без НДС для юрлиц', '', '20%']) {
      expect([text, readVatCell(text)]).toEqual([text, { kind: 'absent' }]);
    }
  });

  test('фраза о ценах вообще', () => {
    const texts: Array<[string, PriceVat]> = [
      ['Цены указаны без НДС', 'excluded'],
      ['Все цены в прайс-листе указаны в рублях с учётом НДС 20%.', 'included'],
      ['Внимание! Цены включают НДС', 'included'],
      ['Прайс-лист ООО «Ромашка». Цены указаны в т.ч. НДС', 'included'],
      ['Цены без НДС (УСН)', 'none'],
      ['Цена указана с НДС', 'included'],
    ];
    for (const [text, vat] of texts) expect([text, generalVat(text)]).toEqual([text, vat]);
  });

  test('ограниченная, чужая, двойная фраза и заголовок столбца - не общая фраза', () => {
    const texts = [
      'Цены указаны без НДС, кроме кружек', 'Цены для юрлиц указаны без НДС',
      'Розничные цены с НДС', 'Цены на доставку без НДС', 'Стоимость доставки без НДС',
      'Цена без НДС', 'НДС не облагается', 'Цены с НДС и без НДС', 'Цены, НДС 20%',
      'Цены с НДС. Для партнёров цены без НДС', 'Цены указаны без НДС. Доставка без НДС',
      'Цены указаны в рублях',
    ];
    for (const text of texts) expect([text, generalVat(text)]).toEqual([text, undefined]);
  });
});

describe('сочетание и сводка', () => {
  test('none уточняет excluded, остальные разные признаки противоречат', () => {
    expect(mergeVat('included', 'included')).toBe('included');
    expect(mergeVat('excluded', 'none')).toBe('none');
    expect(mergeVat('none', 'excluded')).toBe('none');
    expect(mergeVat('included', 'excluded')).toBeUndefined();
    expect(mergeVat('included', 'none')).toBeUndefined();
  });

  test('сводка есть, только если признак есть хотя бы у одной позиции', () => {
    const item: PriceItem = {
      supplierId: 's1', productName: 'Ручка', price: 1, currency: 'RUB', date: '2026-12-01',
    };
    expect(countVat([item, { ...item, priceVat: 'unknown' }])).toBeUndefined();
    expect(countVat([])).toBeUndefined();
    const marked: PriceItem[] = [
      { ...item, priceVat: 'none' }, { ...item, priceVat: 'excluded' }, item,
    ];
    expect(countVat(marked)).toEqual({ included: 0, excluded: 1, none: 1, unmarked: 1 });
    expect(omitVat({ ...item, priceVat: 'none' })).toEqual(item);
  });
});
