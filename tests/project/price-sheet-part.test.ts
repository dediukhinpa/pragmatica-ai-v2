import { describe, expect, test } from 'bun:test';
import { unclearFill, type SheetFacts } from '../../src/price-sheet-guards';

/** Пакет 233: когда расчёт цены идёт без вопроса, а когда в просьбе есть признак части столбца. */
const FACTS: SheetFacts = {
  titles: ['цена', 'название'], names: new Set(['мармелад', 'зефир', 'ванильный']),
  counts: [103], settled: false,
};
const RAISE = { source: 'Цена', target: 'Цена', steps: ['+10%'] };
const signs = (said: string, fills: object[] = [RAISE], facts: Partial<SheetFacts> = {}) =>
  unclearFill(
    { deleteRows: [], addRows: [], fills } as Parameters<typeof unclearFill>[0], said,
    { ...FACTS, ...facts });

describe('весь столбец без вопроса', () => {
  test.each([
    'подними цены в столбце Цена на 10%', 'подними, пожалуйста, цены на 10%, срочно',
    'клиент просит поднять цены на 10%', 'подними цены на 10% во всех 103 позициях',
    'подними на 10% всё', 'прошу поднять цены на 10% сегодня', 'подтверждаю, подними на 10%',
  ])('%s', (said) => expect(signs(said)).toEqual([]));
});

describe('признак части - вопрос', () => {
  test.each([
    ['подними на 10% зефир', 'зефир'], ['подними на 10% новинки', 'новинки'],
    ['подними на 10% кроме зефира', 'кроме'], ['подними цены на 10% и удали пастилу', 'удали'],
    ['подними на 10%, а потом на 22%', '22'], ['подними на 10% первые позиции', 'первые'],
  ])('%s', (said, word) => expect(signs(said)).toContain(word));

  test('после согласия незнакомое слово вопроса не даёт, а «кроме» и названия из файла - дают', () => {
    expect(signs('подними на 10% новинки', [RAISE], { settled: true })).toEqual([]);
    expect(signs('подними на 10% кроме зефира', [RAISE], { settled: true })).toContain('кроме');
  });

  test('«кроме зефира»: зефир остаётся как был, наоборот - отказ', () => {
    const only = { text: 'зефир' };
    expect(signs('подними на 10% всё кроме зефира', [RAISE, { ...RAISE, steps: ['*1'], only }]))
      .toEqual([]);
    expect(signs('подними на 10% всё кроме зефира', [{ ...RAISE, only }])).toContain('кроме');
  });
});
