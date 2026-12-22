import { describe, expect, test } from 'bun:test';
import {
  TRAIT_STATE_IMPLIED,
  VERDICT_MEMORY_NAMESPACE,
  checkVerdictItem,
} from '../../src/candidate-verdict';
import { SYSTEM_PROMPT } from '../../src/kit/adapters/litellm/candidate-verdict-model';
import { ENRICH_SYSTEM_PROMPT } from '../../src/kit/adapters/litellm/web-candidate-model';
import type { ShortlistEntry, ShortlistVerdict } from '../../src/kit/domain/shortlist';
import { orderShortlistByRule } from '../../src/kit/domain/shortlist-compare';

/**
 * Пакет 224: обезличенная запись хода «квартальные настенные календари с объёмными шапками».
 * Признак, следующий из вида товара, модель отмечает `implied`; тексты - без контактов.
 */

const QUARTERLY = 'квартальные';
const WALL = 'настенные';
const HEADER = 'с объёмными шапками';
const TRAITS = [QUARTERLY, WALL, HEADER];
const SHOWN_LIMIT = 10;

const RECORD = {
  ТПТ: 'Стерео-варио квартальные календари 3D постеры и анимация для шапок квартальных календарей',
  Kalendar3d: 'Изготавливаем постеры для квартальных календарей со стерео-варио и 3D-эффектом',
  'Tipt shop': 'Квартальные объемные сувенирные календари Серия-Б 333х690 мм',
} as const;

const verdictFor = (text: string, wall: string, header: string): ShortlistVerdict =>
  checkVerdictItem(
    {
      verdict: 'same',
      quote: text,
      traits: [
        { trait: QUARTERLY, state: 'confirmed' },
        { trait: WALL, state: wall },
        { trait: HEADER, state: header },
      ],
    },
    text,
    TRAITS,
  );

describe('пакет 224: признак, следующий из вида товара', () => {
  for (const [name, text] of Object.entries(RECORD)) {
    test(`${name}: implied «настенные» - тот же`, () => {
      const verdict = verdictFor(text, TRAIT_STATE_IMPLIED, 'confirmed');
      expect(verdict.verdict).toBe('same');
      expect(verdict.traits?.map((item) => item.state)).toEqual([
        'confirmed',
        'confirmed',
        'confirmed',
      ]);
    });

    test(`${name}: «объёмные шапки» не названы - похожий`, () => {
      const verdict = verdictFor(text, TRAIT_STATE_IMPLIED, 'absent');
      expect(verdict.verdict).toBe('similar');
      expect(verdict.differs).toBe(`не подтверждено: ${HEADER}`);
    });
  }

  const execution = ['объем 0,5 л', 'цвет синий', 'формат А5', HEADER, 'корпус из металла'];
  for (const trait of ['синий цвет', '350 мл', ...execution]) {
    test(`implied для «${trait}» не засчитывается`, () => {
      const verdict = checkVerdictItem(
        {
          verdict: 'same',
          quote: 'Кружка керамическая',
          traits: [
            { trait: 'керамическая', state: 'confirmed' },
            { trait, state: TRAIT_STATE_IMPLIED },
          ],
        },
        'Кружка керамическая',
        ['керамическая', trait],
      );
      expect(verdict.verdict).toBe('similar');
      expect(verdict.traits?.[1]).toEqual({ trait, state: 'absent' });
    });
  }

  test('ответ без implied разбирается как раньше', () => {
    const verdict = verdictFor(RECORD['ТПТ'], 'absent', 'confirmed');
    expect(verdict.verdict).toBe('similar');
    expect(verdict.traits?.map((item) => item.state)).toEqual([
      'confirmed',
      'absent',
      'confirmed',
    ]);
  });

  test('обе подсказки знают implied, память прежней подсказки не читается', () => {
    expect(SYSTEM_PROMPT).toContain(`"${TRAIT_STATE_IMPLIED}"`);
    expect(ENRICH_SYSTEM_PROMPT).toContain(TRAIT_STATE_IMPLIED);
    expect(VERDICT_MEMORY_NAMESPACE).toBe('candidate-verdict.v3');
  });
});

/** Строка списка: `confirmed` - сколько первых признаков подтверждено. */
const entry = (
  name: string,
  confirmed: number,
  extra: Partial<ShortlistEntry> = {},
  value: 'same' | 'similar' = 'similar',
): ShortlistEntry => ({
  supplierId: name,
  name,
  sources: ['web'],
  score: 1,
  references: [],
  verdict: {
    verdict: value,
    source: 'batch',
    traits: TRAITS.map((trait, at) => ({ trait, state: at < confirmed ? 'confirmed' : 'absent' })),
  },
  ...extra,
});

const namesOf = (pool: ShortlistEntry[], limit = SHOWN_LIMIT): string[] =>
  orderShortlistByRule(pool, limit).map((item) => item.name);

describe('пакет 224: порядок «похожих»', () => {
  // Модель расставила «похожих» наоборот: именно её порядок вытеснил ТПТ из десятки.
  const pool = [
    entry('ноль', 0, { modelOrder: 1 }),
    entry('один', 1, { modelOrder: 2 }),
    entry('два', 2, { modelOrder: 3 }),
    entry('тот же', 3, { modelOrder: 0 }, 'same'),
    entry('база', 0, { modelOrder: 4, sources: ['knowledge'] }),
  ];

  test('внутри источника 2 из 3 выше 1 из 3 и 0 из 3, база выше интернета', () => {
    expect(namesOf(pool)).toEqual(['тот же', 'база', 'два', 'один', 'ноль']);
  });

  test('при обрезке списка остаётся тот, у кого подтверждено больше', () => {
    expect(namesOf(pool, 3)).toEqual(['тот же', 'база', 'два']);
  });

  test('без порядка модели (вердикты из памяти) порядок тот же', () => {
    const plain = pool.map(({ modelOrder: _order, ...item }) => item);
    expect(namesOf(plain)).toEqual(['тот же', 'база', 'два', 'один', 'ноль']);
  });

  test('при равном числе признаков и среди «тех же» прежний порядок модели', () => {
    const equal = [
      entry('второй', 1, { modelOrder: 3 }),
      entry('первый', 1, { modelOrder: 2 }),
      entry('тот же с двумя', 2, { modelOrder: 0 }, 'same'),
      entry('тот же с тремя', 3, { modelOrder: 1 }, 'same'),
    ];
    expect(namesOf(equal).filter((name) => !name.startsWith('тот'))).toEqual(['первый', 'второй']);
  });
});
