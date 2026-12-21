import { describe, expect, test } from 'bun:test';
import { loadSourceResult } from '../../src/agents/order-calc/state';
import { searchKnowledgeSuppliers } from '../../src/agents/order-calc/search-sources';
import type { OrderCalcDeps } from '../../src/agents/order-calc/deps';
import type { PurchaseRequest } from '../../src/kit/domain/models';
import type { SupplierCard } from '../../src/kit/domain/supplier-card';
import { CTX } from './support';
import { ORDER_REQUEST, REQUEST_ID, buildOrderDeps } from './order-support';

/**
 * Жалоба 10 (решение D12): определение позиции, редкое среди карточек базы («объёмные»), само
 * делает карточку спорной, а подтверждённое определение поднимает карточку. Данные синтетические.
 */

type CardFitChecker = NonNullable<OrderCalcDeps['cardFit']>;
type CardFitPair = Parameters<CardFitChecker['check']>[0][number];

const POSITION = 'календарь с объемными шапками';
/**
 * Оценка карточки без цен по слову запроса (вес карточки). .83: надбавки за «категория называет
 * предмет» (кодовый вердикт вида) нет, прежняя единица была этой надбавкой.
 */
const CARD_ONLY_SCORE = 0.5;

function card(id: string, name: string, categories: string[]): SupplierCard {
  return {
    id,
    name,
    status: 'new',
    contacts: [{ fullName: 'Иван', email: `${id}@example.test`, isPrimary: true }],
    supplies: { categories, brands: [], regions: [] },
    terms: {},
    notes: [],
  };
}

/** Судья-двойник: пары запоминает; «другой товар» - для записей со словами из `others`. */
function judge(others: readonly string[] = []): { checker: CardFitChecker; asked: CardFitPair[] } {
  const asked: CardFitPair[] = [];
  const checker: CardFitChecker = {
    check: async (pairs) => {
      asked.push(...pairs);
      return {
        rejected: pairs.map((pair) => others.some((word) => pair.texts.join(' ').includes(word))),
        sent: pairs.length,
        cached: 0,
      };
    },
  };
  return { checker, asked };
}

type ItemInput = { name: string; searchQueries?: string[] };

async function runFull(
  input: ItemInput | ItemInput[],
  cards: readonly SupplierCard[],
  checker?: CardFitChecker,
) {
  const items = (Array.isArray(input) ? input : [input]).map((item) => ({
    quantity: 10,
    unit: 'шт',
    ...item,
  }));
  const request: PurchaseRequest = { ...ORDER_REQUEST, items };
  const deps = await buildOrderDeps({ request });
  if (checker !== undefined) deps.cardFit = checker;
  for (const own of cards) await deps.suppliers.saveCard(own);
  await searchKnowledgeSuppliers.execute({ requestId: REQUEST_ID }, deps, CTX);
  const result = await loadSourceResult(deps, REQUEST_ID, 'knowledge');
  return new Map((result?.candidates ?? []).map((c) => [c.supplierId ?? '', c]));
}

async function run(
  item: ItemInput | ItemInput[],
  cards: readonly SupplierCard[],
  checker?: CardFitChecker,
): Promise<Map<string, number>> {
  const found = await runFull(item, cards, checker);
  return new Map([...found].map(([id, c]) => [id, c.score]));
}

const WORKSHOP = card('workshop', 'Студия А', [
  'стерео-варио печать',
  'объёмный пластик с печатью',
  'формованные постеры',
]);
const PUBLISHER = card('publisher', 'Издательство Б', [
  'календари',
  'полиграфия',
  'объёмный формованный пластик',
]);
const STOCK = card('stock', 'Склад В', ['календари настенные', 'календари перекидные']);
const SHORTS = { searchQueries: ['календарь'] };

describe('редкое определение позиции', () => {
  test('карточка с одним редким определением и без слова предмета - спорная, её проверяет модель', async () => {
    const { checker, asked } = judge();
    const found = await run({ name: POSITION, ...SHORTS }, [WORKSHOP, PUBLISHER, STOCK], checker);
    expect(found.has('workshop')).toBe(true);
    const pair = asked.find((entry) => entry.texts.some((text) => text.includes('объёмный пластик')));
    expect(pair?.byDefinition).toBe(true);
    // Карточка, где назван и предмет, и определение, - бесспорная: по определению не спрашивается.
    expect(asked.some((entry) => entry.texts.some((text) => text === 'календари'))).toBe(false);
  });

  test('карточка по одному редкому определению входит в выдачу (на старом коде не входила)', async () => {
    const found = await run({ name: POSITION, ...SHORTS }, [WORKSHOP], judge().checker);
    expect(found.has('workshop')).toBe(true);
  });

  test('подтверждены предмет и определение - признак подъёма; предмет без определения не понижается', async () => {
    const found = await runFull({ name: POSITION, ...SHORTS }, [PUBLISHER, STOCK]);
    expect(found.get('publisher')?.definitionConfirmed).toBe(true);
    expect(found.get('stock')?.definitionConfirmed).toBeUndefined();
    // Никого не понижаем: оценка карточки по предмету прежняя, и при выключенной проверке тоже.
    expect(found.get('stock')?.score).toBe(CARD_ONLY_SCORE);
    expect(found.get('publisher')?.score).toBe(CARD_ONLY_SCORE);
  });

  test('карточка по определению (предмет решает модель) не поднимается', async () => {
    const found = await runFull({ name: POSITION, ...SHORTS }, [WORKSHOP], judge().checker);
    expect(found.get('workshop')?.definitionConfirmed).toBeUndefined();
  });

  test('обратный: у позиции нет редкого определения - признака нет ни у кого', async () => {
    const found = await runFull({ name: 'календарь', searchQueries: ['календарь'] }, [PUBLISHER, STOCK]);
    expect([...found.values()].some((c) => c.definitionConfirmed === true)).toBe(false);
  });

  test('несколько позиций: подтверждение по одной другую не поднимает', async () => {
    const both = [
      { name: POSITION, ...SHORTS },
      { name: 'блокнот с объемным тиснением' },
    ];
    const notebooks = card('notes', 'Блокнотная', ['блокноты']);
    const found = await runFull(both, [PUBLISHER, notebooks], judge().checker);
    // Издательство подтверждено по календарю, но по блокнотам (там тоже «объёмное») - нет.
    expect(found.get('publisher')?.definitionConfirmed).toBeUndefined();
    const single = await runFull(both[0]!, [PUBLISHER, notebooks], judge().checker);
    expect(single.get('publisher')?.definitionConfirmed).toBe(true);
  });

  test('синонимы модели редких определений не создают', async () => {
    const found = await runFull(
      { name: 'календарь', searchQueries: ['календарь с объемными шапками'] },
      [PUBLISHER, STOCK],
      judge().checker,
    );
    expect([...found.values()].some((c) => c.definitionConfirmed === true)).toBe(false);
  });

  test('основа прилагательного считает и существительное: «шоколадные» при шести «шоколад» - частое', async () => {
    const shops = Array.from({ length: 6 }, (_, at) => card(`ch${at}`, `Фирма ${at}`, ['шоколад']));
    const { checker, asked } = judge();
    await runFull({ name: 'бомбочки шоколадные' }, [...shops, card('bomb', 'Бомба', ['шоколадные конфеты'])], checker);
    expect(asked.some((pair) => pair.byDefinition === true)).toBe(false);
  });

  test('отсеянная моделью карточка по определению в выдаче не остаётся', async () => {
    const found = await run(
      { name: POSITION, ...SHORTS },
      [WORKSHOP, PUBLISHER],
      judge(['пластик с печатью']).checker,
    );
    expect(found.has('workshop')).toBe(false);
    expect(found.has('publisher')).toBe(true);
  });

  test('сбой и отсутствие проверки: карточка по определению не остаётся, по предмету - остаётся', async () => {
    const failing: CardFitChecker = {
      check: async () => {
        throw new Error('model down');
      },
    };
    for (const checker of [failing, undefined]) {
      const found = await run({ name: POSITION, ...SHORTS }, [WORKSHOP, PUBLISHER, STOCK], checker);
      expect(found.has('workshop')).toBe(false);
      expect(found.has('publisher')).toBe(true);
      expect(found.has('stock')).toBe(true);
    }
  });

  test('обратный: карточка по определению не заменяет прежний отказ («ароматические ножи»)', async () => {
    const found = await run({ name: 'Ароматическая свеча' }, [
      card('knife', 'Клинок', ['ароматические ножи']),
      card('candles', 'Свечной двор', ['свечи ароматические']),
    ]);
    expect([...found.keys()]).toEqual(['candles']);
  });

  test('обратный: частое определение (6 карточек) не делает карточку спорной', async () => {
    const common = Array.from({ length: 6 }, (_, at) =>
      card(`vol${at}`, `Фирма ${at}`, ['объёмные буквы', 'объёмный декор']),
    );
    const { checker, asked } = judge();
    const found = await run({ name: POSITION, ...SHORTS }, [...common, STOCK], checker);
    expect(found.has('vol0')).toBe(false);
    expect(asked.some((pair) => pair.byDefinition === true)).toBe(false);
    // Предмет совпал, а определение частое: подписи «не подтверждено» нет, оценка не снижена.
    expect(found.get('stock')).toBe(CARD_ONLY_SCORE);
  });

  test('обратный: ровно пять карточек - ещё редкое определение', async () => {
    const five = Array.from({ length: 5 }, (_, at) => card(`vol${at}`, `Фирма ${at}`, ['объёмные буквы']));
    const found = await run({ name: POSITION, ...SHORTS }, five, judge().checker);
    expect(found.has('vol0')).toBe(true);
  });

  test('обратный: «металлическая ручка» не тащит металлистов, у которых нет ручек', async () => {
    const metal = Array.from({ length: 8 }, (_, at) =>
      card(`m${at}`, `Металл ${at}`, ['металлические значки']),
    );
    const found = await run({ name: 'ручка металлическая' }, [...metal, card('pens', 'Ручки', ['ручки'])]);
    expect([...found.keys()].filter((id) => id.startsWith('m'))).toEqual([]);
  });

  test('обратный: цвет не редкое определение, у него свой критерий', async () => {
    const vases = [card('teal', 'Бирюза', ['бирюзовые вазы'])];
    const { checker, asked } = judge();
    const found = await run({ name: 'кружка бирюзовая' }, vases, checker);
    expect(found.has('teal')).toBe(false);
    expect(asked).toHaveLength(0);
  });

  test('обратный: определения нет в записях ни одной карточки - ничего не меняется', async () => {
    const found = await run({ name: POSITION, ...SHORTS }, [STOCK], judge().checker);
    expect(found.get('stock')).toBe(CARD_ONLY_SCORE);
  });
});
