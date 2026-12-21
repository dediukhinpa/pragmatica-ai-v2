import { describe, expect, test } from 'bun:test';
import { validateReading } from '../../src/incoming-reading';
import { emptyBoard } from '../../src/task-switch';

/**
 * .83, дефект 8 ревью 2: у короткого названия падеж в ответе модели не совпадает с репликой
 * («Уфе» при «из Уфы»). Город сверяется по справочнику, а не по списку форм. Синтетика.
 */
const read = (text: string, city: string) =>
  validateReading(
    {
      link: 'clarify',
      product: null,
      returnTo: null,
      maker: 'none',
      modes: {},
      city,
      excludedCities: [],
      budget: null,
      budgetBasis: null,
      quantity: null,
    },
    { text, board: emptyBoard(), requestItems: ['кружки'] },
  );

describe('город в ответе модели в другом падеже, чем в реплике', () => {
  for (const [text, city, label] of [
    ['мне нужен поставщик из Уфы', 'Уфе', 'Уфа'],
    ['давайте в Уфе', 'Уфа', 'Уфа'],
    ['ищем у вас в Туле', 'Тула', 'Тула'],
    ['а из Перми есть?', 'Перми', 'Пермь'],
  ] as const) {
    test(`«${text}» + «${city}» -> ${label}`, () => {
      const reading = read(text, city);
      expect(reading?.city).toBe(label);
      expect(reading?.rejected).not.toContain('city');
    });
  }

  test('города нет в реплике - значение модели отбрасывается', () => {
    const reading = read('нужны кружки подешевле', 'Уфа');
    expect(reading?.city).toBeNull();
    expect(reading?.rejected).toContain('city');
  });

  test('другой город, чем в реплике, не принимается', () => {
    const reading = read('давайте в Уфе', 'Омск');
    expect(reading?.city).toBeNull();
  });
});
