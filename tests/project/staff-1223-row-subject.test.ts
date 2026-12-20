import { describe, expect, test } from 'bun:test';
import { MemoryPriceRelevanceChecker } from '../../src/kit/adapters/memory/price-relevance';
import { loadSourceResult } from '../../src/agents/order-calc/state';
import { searchKnowledgeSuppliers } from '../../src/agents/order-calc/search-sources';
import type { PurchaseRequest } from '../../src/kit/domain/models';
import type { SupplierCard } from '../../src/kit/domain/supplier-card';
import type { PriceRelevanceInput } from '../../src/kit/ports/price-relevance';
import { rowSubjectOf, withSubjectChecked } from '../../src/product-phrase';
import { CTX } from '../agents/support';
import { ORDER_REQUEST, REQUEST_ID, buildOrderDeps } from '../agents/order-support';

/**
 * Ложный «тот же товар» (жалоба 23.12): модель назвала точными «Фонарь подвесной» и «Подвеска на
 * ёлку» к позиции «подвесы». Код поверх ответа модели сверяет словоформы существительного.
 * Данные синтетические.
 */

describe('rowSubjectOf: предмет позиции в названии строки', () => {
  const kind = (position: string, name: string): string => rowSubjectOf(position, name).kind;

  test('сам предмет: любая форма, уменьшительное, часть слова через дефис', () => {
    expect(kind('подвесы', 'Подвес «Морошка» (d=6-7 см)')).toBe('same');
    expect(kind('подвесы', 'Огурец (подвес) глазурь')).toBe('same');
    expect(kind('подвесы', 'Набор подвесов из бисера')).toBe('same');
    expect(kind('подвесы', 'Подвесик золотой')).toBe('same');
    expect(kind('подвесы и обвесы', 'Брелок-обвес белый')).toBe('same');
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

describe('withSubjectChecked: поверх ответа модели', () => {
  interface Row {
    grade: 'exact' | 'analog';
    row: { productName: string };
    reason?: string;
    unverified?: true;
  }
  const exact = (productName: string): Row => ({ grade: 'exact', row: { productName } });

  // Приёмка D4: прилагательное не убирается, а понижается до «похожего» с меткой.
  test('прилагательное и близкое существительное - не выше «похожего»', () => {
    const graded = ['Фонарь подвесной', 'Подвеска на ёлку', 'Подвес 1'].map(exact);
    const result = withSubjectChecked('подвесы', graded);
    expect(result.map((entry) => [entry.row.productName, entry.grade])).toEqual([
      ['Фонарь подвесной', 'analog'],
      ['Подвеска на ёлку', 'analog'],
      ['Подвес 1', 'exact'],
    ]);
    expect(result[0]?.reason).toContain('прилагательное');
    expect(result[1]?.reason).toContain('подвеска');
  });

  test('«похожий» остаётся похожим, непроверенный не трогается', () => {
    const analog = { grade: 'analog' as const, row: { productName: 'Подвеска' }, reason: 'модель' };
    expect(withSubjectChecked('подвесы', [analog])).toEqual([analog]);
    const unverified = { ...exact('Фонарь подвесной'), unverified: true as const };
    expect(withSubjectChecked('подвесы', [unverified])).toEqual([unverified]);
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

/** Модель-двойник, как на бою 20.12: «тот же товар» ко всем найденным строкам. */
const allExact = (input: PriceRelevanceInput): unknown => ({
  results: input.items.map((item) => ({
    item: item.item,
    grades: item.names.map(({ key }) => ({ key, grade: 'exact', reason: 'тест' })),
  })),
});

describe('поиск: оценка строк после модели', () => {
  test('подвесной фонарь и подвеска - «похожие», подвес и подвесик точные, подвес и подвесик точные', async () => {
    const request: PurchaseRequest = {
      ...ORDER_REQUEST,
      items: [{ name: 'подвесы', quantity: 10, unit: 'не указана' }],
    };
    const deps = await buildOrderDeps({ request });
    deps.priceRelevance = new MemoryPriceRelevanceChecker(allExact);
    for (const [id, productName] of ROWS) {
      await deps.suppliers.saveCard(card(id));
      await deps.prices.saveImport(
        id,
        [{ supplierId: id, productName, price: 100, currency: 'RUB', date: '2026-01-01' }],
        `seed-${id}`,
      );
    }
    await searchKnowledgeSuppliers.execute({ requestId: REQUEST_ID }, deps, CTX);
    const result = await loadSourceResult(deps, REQUEST_ID, 'knowledge');
    const byId = new Map((result?.candidates ?? []).map((c) => [c.supplierId ?? '', c]));
    expect(byId.get('lamp')?.prices?.[0]?.similar).toBe(true);
    expect(byId.get('lamp')?.prices?.[0]?.gradeReason).toContain('прилагательное');
    for (const id of ['tree', 'horse', 'toy']) {
      expect(byId.get(id)?.prices?.[0]?.similar).toBe(true);
      expect(byId.get(id)?.prices?.[0]?.gradeReason).toContain('близкое слово');
    }
    for (const id of ['pend', 'mini']) {
      expect(byId.has(id)).toBe(true);
      expect(byId.get(id)?.prices?.[0]?.similar).toBeUndefined();
    }
  });
});
