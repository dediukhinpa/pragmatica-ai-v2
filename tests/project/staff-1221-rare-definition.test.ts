import { describe, expect, test } from 'bun:test';
import { MemoryModelGateway } from '@business-ai/adapters';
import type { ModelRequest } from '@business-ai/core';

import {
  CARD_FIT_SYSTEM_PROMPT,
  ModelCardFitChecker,
  rejectedCards,
  type CardFitOutcome,
  type CardFitPair,
} from '../../src/card-fit-check';
import type { OrderCalcDeps } from '../../src/agents/order-calc/deps';
import { CTX } from '../agents/support';
import { ORDER_REQUEST, buildOrderDeps } from '../agents/order-support';
import {
  DEFINITION_PROBES_MAX,
  RARE_DEFINITION_MAX_CARDS,
  cardFit,
  definitionProbes,
  namesDefinition,
  probeRootOf,
  rareDefinitions,
} from '../../src/product-phrase';

/**
 * Жалоба 10 (решение D12): редкое определение позиции делает карточку спорной даже без слова
 * предмета в записях. Редкость считает вызывающий по базе; здесь - правила разбора и проверки.
 * Данные синтетические.
 */

type CardFitChecker = NonNullable<OrderCalcDeps['cardFit']>;

const POSITION = 'календарь с объемными шапками';
const RARE = ['объемн'];
const shop = (categories: string[]) => ({ name: 'Студия', supplies: { categories, brands: [] } });

describe('cardFit с редким определением', () => {
  test('одно редкое определение без предмета в записях: спорная, только по определению', () => {
    const fit = cardFit(
      shop(['стерео печать', 'объёмный пластик с печатью', 'формованные постеры']),
      POSITION,
      [],
      RARE,
    );
    expect(fit.fits).toBe(true);
    expect(fit.byDefinition).toBe(true);
    // Спорна запись с определением, а не вся карточка.
    expect(fit.disputed).toEqual(['объёмный пластик с печатью']);
    expect(fit.confirmed).toEqual(RARE);
  });

  test('обратный: то же без сведения о редкости - отказ, как прежде (одного общего мало)', () => {
    const categories = ['стерео печать', 'объёмный пластик с печатью', 'формованные постеры'];
    expect(cardFit(shop(categories), POSITION).fits).toBe(false);
    // Частое определение: его в списке редких нет.
    expect(cardFit(shop(categories), POSITION, [], []).fits).toBe(false);
  });

  test('предмет и определение названы: бесспорная карточка, определение подтверждено', () => {
    const fit = cardFit(shop(['календари', 'объёмный формованный пластик']), POSITION, [], RARE);
    expect(fit.fits).toBe(true);
    expect(fit.disputed).toEqual([]);
    expect(fit.byDefinition).toBeUndefined();
    expect(fit.confirmed).toEqual(RARE);
  });

  test('предмет назван, определения нет: бесспорная, но определение не подтверждено', () => {
    const fit = cardFit(shop(['календари настенные']), POSITION, [], RARE);
    expect(fit.fits).toBe(true);
    expect(fit.disputed).toEqual([]);
    expect(fit.confirmed).toBeUndefined();
  });

  test('обратный: ни предмета, ни редкого определения - отказ', () => {
    expect(cardFit(shop(['футболки', 'худи']), POSITION, [], RARE).fits).toBe(false);
  });

  test('обратный: редкое определение нужно названное в записях, а не любое', () => {
    const fit = cardFit(shop(['формованные постеры']), POSITION, [], RARE);
    expect(fit.fits).toBe(false);
  });

  test('без редких определений результат прежний: поле confirmed не добавляется', () => {
    expect(cardFit(shop(['календари']), POSITION)).toEqual({ fits: true, disputed: [] });
  });
});

describe('definitionProbes и rareDefinitions', () => {
  test('определения позиции без предмета', () => {
    expect(definitionProbes(POSITION)).toEqual(['объемн', 'шапк']);
  });

  test('обратный: цвет, объём и бюджет редкими определениями не считаются', () => {
    expect(definitionProbes('кружка бирюзовая')).toEqual([]);
    expect(definitionProbes('кружка объемом 0,5 литра красная')).toEqual([]);
    expect(definitionProbes('блокнот до 500 рублей')).toEqual([]);
  });

  test('проба только по словам сотрудника: синонимы модели определений не добавляют', () => {
    expect(definitionProbes('ручка деревянная')).toEqual(['деревянн']);
    expect(definitionProbes('ручка')).toEqual([]);
    expect(definitionProbes('ручка')).toEqual([]);
  });

  test('корень основы для счёта: прилагательное «шоколадн» считает и «шоколад»', () => {
    expect(probeRootOf('шоколадн')).toBe('шоколад');
    expect(probeRootOf('металлическ')).toBe('металл');
    expect(probeRootOf('объемн')).toBe('объем');
    // Слишком короткий корень не берётся: «кожа» база ищет только целым словом.
    expect(probeRootOf('кожан')).toBe('кожан');
    expect(probeRootOf('мужск')).toBe('мужск');
    expect(probeRootOf('шапк')).toBe('шапк');
  });

  test('определение названо в названии товара', () => {
    expect(namesDefinition(['объемн'], 'Календарь с объёмной шапкой')).toBe(true);
    expect(namesDefinition(['объемн'], 'Календарь настенный')).toBe(false);
  });

  test('редкое: от одной карточки до порога включительно', () => {
    const counts = new Map([
      ['нет', 0],
      ['одна', 1],
      ['порог', RARE_DEFINITION_MAX_CARDS],
      ['частое', RARE_DEFINITION_MAX_CARDS + 1],
    ]);
    expect(rareDefinitions(counts)).toEqual(['одна', 'порог']);
  });
});

describe('проверка модели для пар по определению', () => {
  const sentOf = (request: ModelRequest): Array<{ records: Array<Record<string, unknown>> }> => {
    const content = String(request.messages[1]?.content);
    return JSON.parse(content.slice(content.indexOf('<<<') + 3, content.lastIndexOf('>>>')));
  };
  const answerAll = (seen: ModelRequest[]): MemoryModelGateway =>
    new MemoryModelGateway((request) => {
      seen.push(request);
      return JSON.stringify({
        results: sentOf(request).flatMap((position) =>
          position.records.map((record) => ({
            key: record.key,
            record: String((record.texts as string[])[0]).split(' ').slice(0, 3).join(' '),
            verdict: 'same',
          })),
        ),
      });
    });
  const signal = { signal: new AbortController().signal };

  test('в запись уходит признак basis, у прежних пар его нет; промпт его описывает', async () => {
    const seen: ModelRequest[] = [];
    const checker = new ModelCardFitChecker(answerAll(seen), 'alias');
    const pairs: CardFitPair[] = [
      { position: POSITION, texts: ['объёмный пластик с печатью'], byDefinition: true },
      { position: POSITION, texts: ['бумажный наполнитель для упаковки'] },
    ];
    await checker.check(pairs, signal);
    const records = sentOf(seen[0] as ModelRequest).flatMap((position) => position.records);
    expect(records.map((record) => record.basis)).toEqual(['definition', undefined]);
    expect(CARD_FIT_SYSTEM_PROMPT).toContain('"definition"');
  });

  test('запись по предмету и по определению - разные вопросы, ответы не смешиваются', async () => {
    const seen: ModelRequest[] = [];
    const checker = new ModelCardFitChecker(answerAll(seen), 'alias');
    const text = 'объёмный пластик с печатью';
    await checker.check([{ position: POSITION, texts: [text] }], signal);
    const second = await checker.check(
      [{ position: POSITION, texts: [text], byDefinition: true }],
      signal,
    );
    expect(second.cached).toBe(0);
    expect(seen).toHaveLength(2);
  });
});

describe('карточка по определению без ответа модели не остаётся', () => {
  const cards = [
    {
      cardId: 'by-definition',
      name: 'Студия',
      texts: ['объёмный пластик'],
      byDefinition: true as const,
    },
    { cardId: 'by-subject', name: 'Завод', texts: ['арматура для стен'] },
  ];
  const run = async (checker: CardFitChecker | undefined): Promise<string[]> => {
    const deps = await buildOrderDeps({ request: ORDER_REQUEST });
    deps.cardFit = checker;
    const [dropped] = await rejectedCards(deps, CTX, ORDER_REQUEST, [{ query: 'Арматура', cards }]);
    return [...(dropped ?? [])].sort();
  };
  const outcome = (rejected: boolean[], extra: Partial<CardFitOutcome>): CardFitOutcome => ({
    rejected,
    sent: rejected.length,
    cached: 0,
    ...extra,
  });

  test('ответ «подходит» - карточка остаётся', async () => {
    expect(await run({ check: async (pairs) => outcome(pairs.map(() => false), {}) })).toEqual([]);
  });

  test('ответ «другой товар» - уходит', async () => {
    expect(await run({ check: async (pairs) => outcome(pairs.map(() => true), {}) })).toEqual([
      'by-definition',
      'by-subject',
    ]);
  });

  test('нет проверки, сбой или пара без ответа - уходит лишь карточка по определению', async () => {
    expect(await run(undefined)).toEqual(['by-definition']);
    const failing: CardFitChecker = {
      check: async () => {
        throw new Error('model down');
      },
    };
    expect(await run(failing)).toEqual(['by-definition']);
    const noAnswer: CardFitChecker = {
      check: async (pairs) =>
        outcome(
          pairs.map(() => false),
          { undecided: pairs.map((pair) => pair.byDefinition === true), failure: 'invalid' },
        ),
    };
    expect(await run(noAnswer)).toEqual(['by-definition']);
  });

  test('запись, которую нельзя отправить модели (правовая форма), - карточка уходит', async () => {
    const deps = await buildOrderDeps({ request: ORDER_REQUEST });
    deps.cardFit = { check: async (pairs) => outcome(pairs.map(() => false), {}) };
    const [dropped] = await rejectedCards(deps, CTX, ORDER_REQUEST, [
      {
        query: 'Арматура',
        cards: [
          { cardId: 'x', name: 'Студия', texts: ['ООО Ромашка объёмный'], byDefinition: true },
        ],
      },
    ]);
    expect([...(dropped ?? [])]).toEqual(['x']);
  });

  test('модель: сбой вызова и предел пар отмечены как пары без ответа', async () => {
    const failing = new MemoryModelGateway(() => {
      throw new Error('down');
    });
    const outcomeOf = await new ModelCardFitChecker(failing, 'alias').check(
      [{ position: POSITION, texts: ['объёмный пластик'], byDefinition: true }],
      { signal: new AbortController().signal },
    );
    expect(outcomeOf.undecided).toEqual([true]);
  });
});

describe('порядок пар в проверке', () => {
  test('пары по определению идут после прежних: при пределе без ответа остаются они', async () => {
    const deps = await buildOrderDeps({ request: ORDER_REQUEST });
    const asked: CardFitPair[] = [];
    deps.cardFit = {
      check: async (pairs) => {
        asked.push(...pairs);
        return { rejected: pairs.map(() => false), sent: pairs.length, cached: 0 };
      },
    };
    const query = 'Арматура';
    await rejectedCards(deps, CTX, ORDER_REQUEST, [
      {
        query,
        cards: [
          {
            cardId: 'by-definition',
            name: 'Студия',
            texts: ['объёмный пластик'],
            byDefinition: true,
          },
          { cardId: 'by-subject', name: 'Завод', texts: ['арматура для стен'] },
        ],
      },
    ]);
    expect(asked.map((pair) => pair.byDefinition === true)).toEqual([false, true]);
  });
});
