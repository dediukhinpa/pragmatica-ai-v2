import { describe, expect, test } from 'bun:test';
import {
  hasNegation,
  isQuestion,
  isStrictImperative,
  startsWithImperative,
} from '../../src/intent-strictness';

/**
 * patch-170: строгое повеление - только грамматика просьбы, без товаров и фраз из жалоб.
 * Формулировки разные: отправка, запись, показ, разные товары и вежливые обороты.
 */
describe('строгое повеление', () => {
  test('повеление без отрицания и вопроса - да', () => {
    for (const said of [
      'отправь повторно',
      'пришли ещё раз прайс по текстилю',
      'вышлите договор заново',
      'заведи 2 и 4',
      'пожалуйста, внеси карточки 1-3',
      'давай добавь всех',
      'покажи список снова',
      'сохрани',
    ]) {
      expect([said, isStrictImperative(said)]).toEqual([said, true]);
    }
  });

  test('отрицание, вопрос, прошедшее время, инфинитив - нет', () => {
    for (const said of [
      'не отправляй повторно',
      'нет, не заводи',
      'почему отправила повторно?',
      'добавили все?',
      'заведены все',
      'внесли карточки',
      'а где шторы?',
      'отправить договор',
      'сколько стоит доставка',
      'пока не добавляй в базу',
    ]) {
      expect([said, isStrictImperative(said)]).toEqual([said, false]);
    }
  });

  test('части правила по отдельности', () => {
    expect(hasNegation('ничего не нужно')).toBe(true);
    expect(hasNegation('нужно всё')).toBe(false);
    expect(isQuestion('добавь?')).toBe(true);
    expect(isQuestion('когда отгрузка')).toBe(true);
    expect(isQuestion('отгрузи сегодня')).toBe(false);
    expect(startsWithImperative('ну давай, скинь')).toBe(true);
    expect(startsWithImperative('скинула')).toBe(false);
  });
});
