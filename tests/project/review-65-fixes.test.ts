import { describe, expect, test } from 'bun:test';
import { captionsOf, matchCells } from '../../src/assembly/catalog-caption-match';
import type { PdfLayoutPage } from '../../src/assembly/pdf-layout-client';

/** Правки по ревью .65: дубль строки с тем же названием и весом, синтетические названия. */

/** Страница каталога: два набора, вес «Зимней сказки» в каталоге 640 г. */
function page(): PdfLayoutPage {
  const sets: Array<[string, number]> = [['Лунный свет', 500], ['Зимняя сказка', 640]];
  const lines = sets.flatMap(([title, grams], i) => {
    const x0 = 60 + i * 250;
    return [
      { text: 'Подарочный набор', x0: x0 + 50, top: 287, x1: x0 + 146, bottom: 298 },
      { text: `«${title.toUpperCase()}» ${grams} г`, x0, top: 300, x1: x0 + 196, bottom: 311 },
    ];
  });
  return {
    number: 1, width: 842, height: 595, lines,
    images: [{ x0: 40, top: 105, x1: 800, bottom: 530, width_px: 1500, height_px: 850 }],
  };
}

describe('дубль строки в сопоставлении подписей', () => {
  const caps = captionsOf(page());
  const name = 'Подарочный набор «Зимняя сказка», 600 гр';

  test('две строки с тем же названием и тем же весом получают фото обе', () => {
    const got = matchCells(
      [{ key: 'a', name }, { key: 'b', name }],
      caps,
    );
    expect(got.get('a')?.status).toBe('matched');
    expect(got.get('b')?.status).toBe('matched');
  });

  test('подпись, занятую строкой с другим названием, вторая строка не берёт', () => {
    const got = matchCells(
      [
        { key: 'a', name: 'Подарочный набор «Зимняя сказка», 640 гр' },
        { key: 'b', name: 'Подарочный набор «Зимняя сказка 2», 600 гр' },
      ],
      caps,
    );
    expect(got.get('a')?.status).toBe('matched');
    expect(got.get('b')?.status).toBe('not_found');
  });
});
