import { describe, expect, test } from 'bun:test';
import { shortlistHeaderLines } from '../../src/agents/order-calc/shortlist-message';
import { sourceFromClarifications } from '../../src/agents/order-calc/supplier-source-intent';
import { validateReading } from '../../src/incoming-reading';
import { emptyBoard } from '../../src/task-switch';

/** Дефекты живого прогона S1 (run4): отсев по «производителям», режим источника, строка города. */
const board = emptyBoard();
const answer = (patch: Record<string, unknown>): Record<string, unknown> => ({
  link: 'clarify',
  product: null,
  returnTo: null,
  maker: 'none',
  modes: {},
  city: null,
  excludedCities: [],
  budget: null,
  budgetBasis: null,
  quantity: null,
  ...patch,
});
const S14 = 'Найти производителей подвесов, обвесов с акцентом именно в Екатеринбурге,';

describe('A: madeToOrderOnly on только со следом отказа от готового', () => {
  test('S1.4: просьба о производителе - keep, maker остаётся', () => {
    const reading = validateReading(
      answer({
        product: 'подвесов',
        maker: 'maker',
        city: 'Екатеринбурге',
        modes: { madeToOrderOnly: 'on' },
      }),
      { text: S14, board, requestItems: ['подвесы'] },
    );
    expect(reading?.modes.madeToOrderOnly).toBe('keep');
    expect(reading?.maker).toBe('maker');
    expect(reading?.rejected).toContain('madeToOrderOnly');
  });

  for (const text of [
    'кто делает по индивидуальному дизайну, а не продает готовые',
    'готовое не нужно, нужны подвесы',
    'нужны только под заказ',
    'ищем того, кто не продаёт готовые подвесы',
  ]) {
    test(`«${text}» - on`, () => {
      const reading = validateReading(answer({ modes: { madeToOrderOnly: 'on' } }), {
        text,
        board,
        requestItems: ['подвесы'],
      });
      expect(reading?.modes.madeToOrderOnly).toBe('on');
    });
  }
});

describe('C: полная новая формулировка снимает режим источника (D26)', () => {
  const asked = answer({ product: 'подвесов', maker: 'maker', city: 'Екатеринбурге' });
  test('полная формулировка без источника: web и base сняты', () => {
    const reading = validateReading(asked, { text: S14, board, requestItems: ['подвесы'] });
    expect(reading?.modes.web).toBe('off');
    expect(reading?.modes.base).toBe('off');
  });
  test('короткое уточнение без товара режим сохраняет', () => {
    const reading = validateReading(answer({ budget: 800 }), {
      text: 'до 800',
      board,
      requestItems: ['подвесы'],
    });
    expect(reading?.modes.web).toBe('keep');
    expect(reading?.modes.base).toBe('keep');
  });
  test('источник назван - режим не снимается', () => {
    const reading = validateReading(
      answer({ product: 'подвесов', modes: { web: 'on' } }),
      { text: 'Найти подвесы через интернет', board, requestItems: ['подвесы'] },
    );
    expect(reading?.modes.web).toBe('on');
  });
  test('источник подбора: прежнее «через интернет» обрывает чтение со снятым режимом', () => {
    const said = ['Ищи через интернет', S14];
    expect(sourceFromClarifications(said)).toBe('web');
    const released = (text: string) => (text === S14 ? { web: 'release' as const } : undefined);
    expect(sourceFromClarifications(said, released)).toBeUndefined();
  });
});

describe('B: первая строка, когда в городе только похожий товар', () => {
  const entry = (extra: Record<string, unknown>) => ({
    supplierId: 'x',
    name: 'Поставщик x',
    sources: ['knowledge'],
    score: 1,
    references: [],
    locationGroup: 'Екатеринбург',
    ...extra,
  });
  const header = (entries: unknown[]): string =>
    shortlistHeaderLines({
      requestId: 'r',
      version: 'v',
      createdAt: '2026-01-01T00:00:00Z',
      placeWhere: 'в Екатеринбурге',
      compared: entries.length,
      sources: [],
      entries,
    } as never).join('\n');
  const SIMILAR_LINE = 'В Екатеринбурге подходящих не нашли: ниже похожее, проверьте товар.';

  // .83: «похожий» и «тот же» - вердикт модели (записанный ответ), а не слова и категории.
  const similar = { verdict: 'similar', source: 'batch', traits: [], differs: 'другой объём' };
  const same = { verdict: 'same', source: 'batch', traits: [] };
  const unknown = { verdict: 'unknown', source: 'failure' };

  test('в городе только «похожий» по вердикту - строка есть', () => {
    expect(header([entry({ verdict: similar })])).toContain(SIMILAR_LINE);
  });
  test('в городе только «не определено» - подходящих нет', () => {
    const text = header([entry({ verdict: unknown })]);
    expect(text).toContain('В Екатеринбурге подходящих не нашли');
    expect(text).not.toContain('проверьте товар');
  });
  test('есть «тот же» среди «похожих» - строки нет', () => {
    const text = header([entry({ verdict: similar }), entry({ verdict: same })]);
    expect(text).not.toContain('подходящих не нашли');
  });
  test('точный товар в городе есть - строки нет', () => {
    const text = header([entry({ verdict: same })]);
    expect(text).not.toContain('подходящих не нашли');
  });
  test('в городе никого - прежний текст', () => {
    const text = header([entry({ locationGroup: undefined, placeNote: 'другой город: Пермь' })]);
    expect(text).toContain('В Екатеринбурге подходящих не нашли: ниже поставщики из других мест');
    expect(text).not.toContain('проверьте товар');
  });
});
