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

async function run(
  item: { name: string; searchQueries?: string[] },
  cards: readonly SupplierCard[],
  checker?: CardFitChecker,
): Promise<Map<string, number>> {
  const request: PurchaseRequest = {
    ...ORDER_REQUEST,
    items: [{ quantity: 10, unit: 'шт', ...item }],
  };
  const deps = await buildOrderDeps({ request });
  if (checker !== undefined) deps.cardFit = checker;
  for (const own of cards) await deps.suppliers.saveCard(own);
  await searchKnowledgeSuppliers.execute({ requestId: REQUEST_ID }, deps, CTX);
  const result = await loadSourceResult(deps, REQUEST_ID, 'knowledge');
  return new Map((result?.candidates ?? []).map((c) => [c.supplierId ?? '', c.score]));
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

  test('порядок: предмет и определение подтверждены - выше, предмет без определения - ниже', async () => {
    const found = await run({ name: POSITION, ...SHORTS }, [WORKSHOP, PUBLISHER, STOCK], judge().checker);
    const confirmed = found.get('publisher') ?? 0;
    const byDefinition = found.get('workshop') ?? 0;
    const subjectOnly = found.get('stock') ?? 0;
    expect(confirmed).toBeGreaterThan(byDefinition);
    expect(byDefinition).toBeGreaterThan(subjectOnly);
    expect(subjectOnly).toBeGreaterThan(0);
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
    expect(found.get('stock')).toBe(1);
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
    expect(found.get('stock')).toBe(1);
  });
});
