import { describe, expect, test } from 'bun:test';
import { validateReading } from '../../src/incoming-reading';
import { emptyBoard } from '../../src/task-switch';

/**
 * R16: «только этот город» включается следом отказа или исключительности в реплике; новая просьба
 * с названным городом (S1.1) остаётся порядком, даже если модель прочла её как cityOnly on.
 */
const board = emptyBoard();
const answer = (patch: Record<string, unknown>): Record<string, unknown> => ({
  link: 'clarify',
  product: null,
  returnTo: null,
  maker: 'none',
  modes: { cityOnly: 'on' },
  city: 'екатеринбурге',
  excludedCities: [],
  budget: null,
  budgetBasis: null,
  quantity: null,
  ...patch,
});

describe('cityOnly on от модели принимается только со следом отказа', () => {
  test('S1.1: новая просьба с городом - keep, город остался', () => {
    const text = 'найди мне кто в екатеринбурге делает подвесы и обвесы';
    const reading = validateReading(
      answer({ link: 'new', product: 'подвесы', maker: 'maker' }),
      { text, board },
    );
    expect(reading?.modes.cityOnly).toBe('keep');
    expect(reading?.city).toBe('Екатеринбург');
    expect(reading?.rejected).toContain('cityOnly');
  });

  test('S1.2: «а мне нужно в екатеринбурге» - on', () => {
    const text = 'Ты мне предлагаешь поставщиков из других регионов, а мне нужно в екатеринбурге';
    const reading = validateReading(answer({}), { text, board, requestItems: ['подвесы'] });
    expect(reading?.modes.cityOnly).toBe('on');
  });

  test('«только екатеринбург» в новой просьбе - on', () => {
    const text = 'найди подвесы только в екатеринбурге';
    const reading = validateReading(answer({ link: 'new', product: 'подвесы' }), {
      text,
      board,
    });
    expect(reading?.modes.cityOnly).toBe('on');
  });

  test('«лучше бы в Екатеринбурге» - keep', () => {
    const text = 'лучше бы в Екатеринбурге';
    const reading = validateReading(answer({}), { text, board, requestItems: ['подвесы'] });
    expect(reading?.modes.cityOnly).toBe('keep');
    expect(reading?.city).toBe('Екатеринбург');
  });

  test('уточнение заявки со словом «нужен» - on; без заявки - keep', () => {
    const text = 'мне нужен екатеринбург';
    const asked = answer({ city: 'екатеринбург' });
    const refined = validateReading(asked, { text, board, requestItems: ['подвесы'] });
    expect(refined?.modes.cityOnly).toBe('on');
    const bare = validateReading(asked, { text, board });
    expect(bare?.modes.cityOnly).toBe('keep');
  });
});
