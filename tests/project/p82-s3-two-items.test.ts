import { describe, expect, test } from 'bun:test';
import { itemSubjects, rowSubjectOf, withSubjectChecked } from '../../src/product-phrase';

/** R10 (.82): «X и Y» - два товара; прилагательное не даёт «тот же товар», но и не удаляет. */
const kindOf = (position: string, name: string): string => rowSubjectOf(position, name).kind;

describe('R10: «X и Y» - два товара, перефразировки', () => {
  const positions = [
    ['подвесы и обвесы', 'Обвес для сумки', 'Брелок подвес из акрила'],
    ['шильды и плашки', 'Шильда металлическая', 'Плашка алюминиевая'],
    ['кружки и термосы', 'Термос стальной', 'Кружка керамическая'],
    ['ручки и блокноты', 'Блокнот А5', 'Ручка шариковая'],
    ['ленты и банты', 'Лента атласная', 'Бант праздничный'],
  ] as const;
  for (const [position, first, second] of positions) {
    test(`${position}: подходит любому из двух`, () => {
      expect(kindOf(position, first)).toBe('same');
      expect(kindOf(position, second)).toBe('same');
    });
  }

  test('единственное число с беглой гласной - тот же товар', () => {
    expect(kindOf('значки', 'Значок металлический')).toBe('same');
    expect(kindOf('замки', 'Замок навесной')).toBe('same');
    expect(kindOf('значки', 'Значковая коллекция')).not.toBe('same');
  });

  test('разбор позиции даёт отдельные предметы', () => {
    expect(itemSubjects('подвесы и обвесы')).toEqual(['подвесы', 'обвесы']);
    expect(itemSubjects('кружки, термосы и бутылки')).toEqual(['кружки', 'термосы', 'бутылки']);
  });

  test('прилагательное и другая основа - не «тот же товар»', () => {
    expect(kindOf('магниты', 'Магнитная рамка для фото')).toBe('adjective');
    expect(kindOf('ленты', 'Ленточный конвейер')).toBe('adjective');
    expect(kindOf('подвесы и обвесы', 'Подвеска мебельная')).toBe('close');
  });

  test('строка с прилагательным остаётся «похожей» с подписью, не удаляется', () => {
    const row = { productName: 'Магнитная рамка' };
    const rows: { grade: 'exact' | 'analog'; row: { productName: string }; reason?: string }[] = [
      { grade: 'exact', row },
    ];
    const [kept] = withSubjectChecked('магниты', rows);
    expect(kept?.grade).toBe('analog');
  });
});
