import { describe, expect, test } from 'bun:test';
import { MemoryPriceRelevanceChecker } from '../../src/kit/adapters/memory/price-relevance';
import { loadSourceResult } from '../../src/agents/order-calc/state';
import { searchKnowledgeSuppliers } from '../../src/agents/order-calc/search-sources';
import type { PurchaseRequest } from '../../src/kit/domain/models';
import type { SupplierCard } from '../../src/kit/domain/supplier-card';
import type { PriceRelevanceInput } from '../../src/kit/ports/price-relevance';
import { rowSubjectOf, sameRowsFirst } from '../../src/product-phrase';
import { CTX } from '../agents/support';
import { ORDER_REQUEST, REQUEST_ID, buildOrderDeps } from '../agents/order-support';

/**
 * Предмет позиции в названии строки (жалоба 23.12). С .83 `rowSubjectOf` - только порядок входа
 * оценки: свои строки идут модели первыми, строку он не понижает и не снимает. Ложный «тот же
 * товар» исключает ответ модели. Данные синтетические.
 */

describe('rowSubjectOf: предмет позиции в названии строки (для порядка входа)', () => {
  const kind = (position: string, name: string): string => rowSubjectOf(position, name).kind;

  test('сам предмет: любая форма, уменьшительное, часть слова через дефис', () => {
    expect(kind('подвесы', 'Подвес «Морошка» (d=6-7 см)')).toBe('same');
    expect(kind('подвесы', 'Огурец (подвес) глазурь')).toBe('same');
    expect(kind('подвесы', 'Набор подвесов из бисера')).toBe('same');
    expect(kind('подвесы', 'Подвесик золотой')).toBe('same');
    expect(kind('подвесы и обвесы', 'Подвес-обвес для сумки')).toBe('same');
    expect(kind('вазы', 'Вазочка стеклянная')).toBe('same');
    expect(kind('стаканы', 'Стаканчик бумажный')).toBe('same');
  });

  test('близкое существительное и прилагательное от той же основы - не предмет', () => {
    expect(rowSubjectOf('подвесы', 'Подвеска на ёлку')).toEqual({
      kind: 'close',
      word: 'подвеска',
    });
    expect(kind('подвесы', 'Лошадка подвеска гравировка')).toBe('close');
    expect(kind('подвесы', 'Игрушка-подвеска Облачко')).toBe('close');
    expect(rowSubjectOf('подвесы', 'Фонарь подвесной')).toEqual({
      kind: 'adjective',
      word: 'подвесной',
    });
    expect(kind('подвесы', 'Светильники подвесные')).toBe('adjective');
    // Другие слова позиции в строке есть: прилагательное случайное, строка - «похожий» товар.
    expect(kind('подвесы для телефона', 'Ремешок для телефона без подвесного элемента')).toBe(
      'close',
    );
    expect(kind('подвесы для телефона', 'Фонарь подвесной')).toBe('adjective');
    // Предмет назван и существительным, и прилагательным: решает существительное.
    expect(kind('подвесы', 'Подвес для подвесной конструкции')).toBe('same');
  });

  test('синонимы и слова без той же основы - решает модель', () => {
    expect(kind('худи', 'Толстовка с капюшоном')).toBe('unrelated');
    expect(kind('кружки', 'Кружечка эмалированная')).toBe('unrelated');
    expect(kind('брелоки', 'Брелочек кожаный')).toBe('unrelated');
    // Предмет не выделен или общий: правило не применяется.
    expect(kind('набор подвесов', 'Подвеска')).toBe('unrelated');
    expect(kind('Hoco J153', 'Hoco J153 White')).toBe('unrelated');
  });
});

describe('sameRowsFirst: только порядок, строки не теряются', () => {
  test('свои строки первыми, остальные следом в прежнем порядке', () => {
    const rows = ['Фонарь подвесной', 'Подвеска на ёлку', 'Подвес универсальный', 'Подвесик'].map(
      (productName) => ({ productName }),
    );
    expect(sameRowsFirst('подвесы', rows).map((row) => row.productName)).toEqual([
      'Подвес универсальный',
      'Подвесик',
      'Фонарь подвесной',
      'Подвеска на ёлку',
    ]);
  });
});

function card(id: string): SupplierCard {
  return {
    id,
    name: `Поставщик ${id}`,
    status: 'new',
    contacts: [{ fullName: 'Иван', email: `${id}@example.test`, isPrimary: true }],
    supplies: { categories: [], brands: [], regions: [] },
    terms: {},
    notes: [],
  };
}

const ROWS: ReadonlyArray<readonly [string, string]> = [
  ['lamp', 'Фонарь подвесной'],
  ['tree', 'Подвеска на ёлку'],
  ['horse', 'Лошадка подвеска'],
  ['toy', 'Игрушка-подвеска'],
  ['pend', 'Подвес универсальный'],
  ['mini', 'Подвесик золотой'],
];

describe('поиск: оценка строк - ответ модели', () => {
  test('вход: свои строки первыми; показ: оценка модели без перебивки кодом', async () => {
    const request: PurchaseRequest = {
      ...ORDER_REQUEST,
      items: [{ name: 'подвесы', quantity: 10, unit: 'не указана' }],
    };
    const deps = await buildOrderDeps({ request });
    // Заглушка с записанным ответом: фонарь - `wrong`, подвеска - `analog`, остальное - `exact`.
    const recorded = (input: PriceRelevanceInput): unknown => ({
      results: input.items.map((item) => ({
        item: item.item,
        grades: item.names.map(({ key, name }) => ({
          key,
          grade: /фонарь/i.test(name) ? 'wrong' : /подвеска/i.test(name) ? 'analog' : 'exact',
          reason: 'записанный ответ',
        })),
      })),
    });
    const checker = new MemoryPriceRelevanceChecker(recorded);
    deps.priceRelevance = checker;
    for (const [id, productName] of ROWS) {
      await deps.suppliers.saveCard(card(id));
      await deps.prices.saveImport(
        id,
        [{ supplierId: id, productName, price: 100, currency: 'RUB', date: '2026-01-01' }],
        `seed-${id}`,
      );
    }
    await searchKnowledgeSuppliers.execute({ requestId: REQUEST_ID }, deps, CTX);
    // Вход оценки: названия со своим предметом идут раньше прочих.
    const sent = checker.seen[0]?.items[0]?.names.map((entry) => entry.name) ?? [];
    expect(sent.indexOf('Подвес универсальный')).toBeLessThan(sent.indexOf('Фонарь подвесной'));
    expect(sent.indexOf('Подвесик золотой')).toBeLessThan(sent.indexOf('Подвеска на ёлку'));
    // Показ: то, что ответила модель.
    const result = await loadSourceResult(deps, REQUEST_ID, 'knowledge');
    const byId = new Map((result?.candidates ?? []).map((c) => [c.supplierId ?? '', c]));
    expect(byId.get('lamp')?.prices?.[0]).toBeUndefined();
    for (const id of ['tree', 'horse', 'toy']) {
      expect(byId.get(id)?.prices?.[0]?.similar).toBe(true);
      expect(byId.get(id)?.prices?.[0]?.gradeReason).toBe('записанный ответ');
    }
    for (const id of ['pend', 'mini']) {
      expect(byId.get(id)?.prices?.[0]?.similar).toBeUndefined();
    }
  });
});
