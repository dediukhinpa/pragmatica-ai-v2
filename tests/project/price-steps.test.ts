import { describe, expect, test } from 'bun:test';
import { applySteps, parseStep, roundTo } from '../../src/price-sheet/steps';

/** Результат действия над ценой 1000; null - запись непонятна. */
const on1000 = (text: string): number | null => {
  const step = parseStep(text);
  return step === null ? null : roundTo(applySteps(1000, [step]), { step: 0.01, mode: 'nearest' });
};

describe('действия над ценой словами сотрудника (пакет 229)', () => {
  test.each([
    ['+10%', 1100], ['+ 10 %', 1100], ['подними на 10%', 1100], ['Увеличить на 10 процентов', 1100],
    ['наценка 30%', 1300], ['добавь 10% к цене', 1100], ['+7,5%', 1075], ['+107.4%', 2074],
    ['-10%', 900], ['−10%', 900], ['–10%', 900], ['снизь на 10%', 900], ['скидка 15%', 850],
    ['вычти 10 %', 900], ['*1,22', 1220], ['×1.22', 1220], ['х2', 2000], ['x 2', 2000],
    ['умножь на 1,7', 1700], ['умножить на 2,074.', 2074], ['увеличь в 2 раза', 2000],
    ['уменьши в 4 раза', 250], ['/1,25', 800], ['раздели на 2', 500],
    ['+50 руб', 1050], ['+50 р.', 1050], ['прибавь 50 рублей', 1050], ['-50 ₽', 950],
    ['+1 500 руб', 2500],
  ])('%s', (text, result) => {
    expect(on1000(text)).toBe(result);
  });

  test.each([
    ['+22% НДС', 1220], ['+НДС 22%', 1220], ['добавь НДС 10%', 1100],
    ['без НДС 22%', 819.67], ['убери НДС 22%', 819.67], ['вычти НДС 10%', 909.09],
    ['-22% НДС', 819.67],
  ])('НДС: %s', (text, result) => {
    expect(on1000(text)).toBe(result);
  });

  test.each([
    '10', '1.1', '10%', '+10', '-5', 'НДС 22%', '*10%', '-100%', '-120%', '+0%', '*0', '*1000',
    '+10% и -5%', 'на 10%', 'дороже', '', '+N%',
  ])('непонятное не угадывается: «%s»', (text) => {
    expect(parseStep(text)).toBeNull();
  });

  test('порядок действий: рубли до и после процента дают разное', () => {
    const steps = ['+50 руб', '+10%'].map((text) => parseStep(text)!);
    expect(applySteps(100, steps)).toBeCloseTo(165);
    expect(applySteps(100, [...steps].reverse())).toBeCloseTo(160);
  });

  test('округление: до 50 вверх, до целых, до копейки, половина вверх', () => {
    expect(roundTo(17_710, { step: 50, mode: 'up' })).toBe(17_750);
    expect(roundTo(6_875, { step: 50, mode: 'up' })).toBe(6_900);
    expect(roundTo(6_900, { step: 50, mode: 'up' })).toBe(6_900);
    // 1000 × 1,1 в двоичной дроби чуть больше 1100: вверх не должно стать 1150
    expect(roundTo(1000 * 1.1, { step: 50, mode: 'up' })).toBe(1_100);
    expect(roundTo(99.5, { step: 1, mode: 'nearest' })).toBe(100);
    expect(roundTo(99.9, { step: 1, mode: 'down' })).toBe(99);
    expect(roundTo(1.005, { step: 0.01, mode: 'nearest' })).toBe(1.01);
    expect(roundTo(2.675, { step: 0.01, mode: 'nearest' })).toBe(2.68);
  });
});
