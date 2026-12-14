import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { MemoryPriceRelevanceChecker } from '../../src/kit/adapters/memory/price-relevance';
import { buildChoiceMessage } from '../../src/agents/order-calc/ask-manager-to-choose';
import { buildShortlist } from '../../src/agents/order-calc/build-shortlist';
import { searchKnowledgeSuppliers } from '../../src/agents/order-calc/search-sources';
import { loadProposal, saveCompleteness } from '../../src/agents/order-calc/state';
import type { PriceItem, PurchaseRequest } from '../../src/kit/domain/models';
import type { SupplierCard } from '../../src/kit/domain/supplier-card';
import type { PriceRelevanceInput } from '../../src/kit/ports/price-relevance';
import { CTX } from './support';
import { ORDER_REQUEST, REQUEST_ID, buildOrderDeps, type OrderTestDeps } from './order-support';

/**
 * Приёмка строк шорт-листа по ТЗ п.9 (patch-142, исполнитель C): запрос владельца из живого хода
 * 08.12 дословно и четыре типовых - готовая продукция, контрактная, нанесение с названной
 * технологией и без неё. База синтетическая. Строки собирает весь путь: поиск по базе, слияние,
 * виды и предложения карточек, причина. Снимок строк - `shortlist-acceptance-142.json`
 * (`UPDATE_SNAPSHOTS=1` - переписать после осознанной правки вида строки).
 */

const SNAPSHOT_PATH = new URL('../kit/fixtures/shortlist-acceptance-142.json', import.meta.url);

/** Запрос владельца из живого хода 08.12 (бот order, тред владельца) - дословно. */
const OWNER_QUERY = 'найди поставщиков по кружкам с логотипом 300 шт';

type Row = Partial<PriceItem> & { productName: string; price: number };

interface SeedSupplier {
  card: SupplierCard;
  rows: Row[];
}

function card(id: string, extra: Partial<SupplierCard>): SupplierCard {
  return {
    id,
    name: `ТЕСТ ${id}`,
    status: 'active',
    contacts: [
      {
        fullName: 'Тестов Тест',
        position: 'менеджер',
        phone: '+70000000101',
        email: `${id}@supplier.test`,
        isPrimary: true,
      },
    ],
    supplies: { categories: [], brands: [], regions: [] },
    terms: { leadTime: '5 рабочих дней' },
    notes: [],
    website: `https://${id}.test`,
    ...extra,
  };
}

/** Синтетическая база: склад кружек, контрактное производство, нанесение, «шум» из живого хода. */
const BASE: readonly SeedSupplier[] = [
  {
    card: card('sklad', {
      name: 'ТЕСТ Склад Посуды',
      supplierKinds: ['stock'],
      supplies: { categories: ['Кружки', 'Посуда'], brands: [], regions: [] },
      terms: { leadTime: '2 рабочих дня до ТК' },
    }),
    rows: [
      {
        productName: 'Кружка керамическая белая 330 мл',
        sku: 'MUG-330',
        price: 122,
        priceVat: 'included',
        stockQuantity: 1500,
        stockDate: '2026-12-01',
        description: 'Керамика, под деколь и тампопечать',
      },
      {
        productName: 'Кружка эмалированная 400 мл',
        sku: 'MUG-400',
        price: 100,
        priceVat: 'excluded',
        stockQuantity: 0,
        stockDate: '2026-12-01',
      },
      { productName: 'Футболка хлопок белая', sku: 'TS-1', price: 300, priceVat: 'included' },
    ],
  },
  {
    card: card('kontrakt', {
      name: 'ТЕСТ Керамика Под Заказ',
      supplierKinds: ['contract'],
      supplies: { categories: ['Кружки', 'Керамика'], brands: [], regions: [] },
      offerings: [
        {
          kind: 'contract',
          name: 'Кружки керамические',
          description: 'фаянс и фарфор, глазурь в цвет Pantone, своя форма',
          terms: 'от 300 шт, 20 рабочих дней, предоплата 50 %',
          prices: 'от 180 руб. при тираже 300 шт',
        },
      ],
    }),
    rows: [],
  },
  {
    card: card('nanesenie', {
      name: 'ТЕСТ Нанесение Логотипов',
      supplierKinds: ['branding'],
      supplies: {
        categories: ['Нанесение логотипа на кружки', 'Нанесение на футболки'],
        brands: [],
        regions: [],
      },
      offerings: [
        { kind: 'branding', name: 'Шелкография', terms: 'от 50 шт' },
        {
          kind: 'branding',
          name: 'Тампопечать',
          description: 'до 4 цветов, поле до 8 см',
          terms: 'от 100 шт, 3 дня',
          prices: 'от 15 руб. за цвет',
        },
        {
          kind: 'branding',
          name: 'Деколь',
          description: 'полноцвет с обжигом',
          terms: 'от 300 шт, 10 дней',
          prices: 'от 45 руб.',
        },
        { kind: 'branding', name: 'Лазерная гравировка', prices: 'от 30 руб.' },
      ],
    }),
    rows: [],
  },
  {
    // «Шум» живого хода: строки, похожие на запрос только словом «логотип».
    card: card('shum', {
      name: 'ТЕСТ Полиграфия',
      supplierKinds: ['stock'],
      supplies: { categories: ['Полиграфия'], brands: [], regions: [] },
    }),
    rows: [
      { productName: 'Гравировка визитки с логотипом', sku: 'V-1', price: 9 },
      { productName: 'Лента для бейджа с логотипом', sku: 'L-1', price: 12 },
    ],
  },
];

/** Оценка строк прайса проверяющей моделью: тот же товар - только кружки. */
const MUGS_ONLY = new MemoryPriceRelevanceChecker((input: PriceRelevanceInput) => ({
  results: input.items.map((item) => ({
    item: item.item,
    grades: item.names.map(({ key, name }) => ({
      key,
      grade: /кружк/iu.test(name) && /кружк/iu.test(item.position) ? 'exact' : 'wrong',
      reason: 'синтетика',
    })),
  })),
}));

/** Позиция заявки так, как её записывает приём заявки. */
interface AcceptanceCase {
  title: string;
  /** Текст сотрудника дословно (в заявку - только позиция, как после приёма). */
  query: string;
  item: { name: string; quantity: number; unit: string; searchQueries: string[] };
  /** Поля формы заявки (технология нанесения), если сотрудник их назвал. */
  fields?: Record<string, string>;
  /** Проверка цен падает (аварийная ветка A142): строки не показываются как тот же товар. */
  relevanceDown?: true;
}

const CASES: readonly AcceptanceCase[] = [
  {
    title: 'запрос владельца (живой ход 08.12)',
    query: OWNER_QUERY,
    item: {
      name: 'Кружка с логотипом',
      quantity: 300,
      unit: 'шт',
      searchQueries: ['кружка', 'кружка с логотипом'],
    },
  },
  {
    title: 'запрос владельца, проверка цен моделью упала',
    query: OWNER_QUERY,
    item: {
      name: 'Кружка с логотипом',
      quantity: 300,
      unit: 'шт',
      searchQueries: ['кружка', 'кружка с логотипом'],
    },
    relevanceDown: true,
  },
  {
    title: 'готовая продукция',
    query: 'нужны кружки керамические белые 330 мл, 100 шт со склада',
    item: {
      name: 'Кружка керамическая белая 330 мл',
      quantity: 100,
      unit: 'шт',
      searchQueries: ['кружка керамическая'],
    },
  },
  {
    title: 'контрактная продукция',
    query: 'изготовить кружки керамические под заказ по нашей форме, 500 шт',
    item: {
      name: 'Кружки керамические под заказ',
      quantity: 500,
      unit: 'шт',
      searchQueries: ['кружки керамические'],
    },
  },
  {
    title: 'нанесение с названной технологией',
    query: 'нанести логотип на кружки тампопечатью, 1000 шт',
    item: {
      name: 'Нанесение логотипа на кружки',
      quantity: 1000,
      unit: 'шт',
      searchQueries: ['нанесение логотипа на кружки'],
    },
    fields: { application_method: 'тампопечать' },
  },
  {
    title: 'нанесение без технологии',
    query: 'нанести логотип на кружки, 200 шт',
    item: {
      name: 'Нанесение логотипа на кружки',
      quantity: 200,
      unit: 'шт',
      searchQueries: ['нанесение логотипа на кружки'],
    },
  },
];

async function seed(item: AcceptanceCase['item']): Promise<OrderTestDeps> {
  const request: PurchaseRequest = { ...ORDER_REQUEST, items: [item] };
  const deps = await buildOrderDeps({ request });
  for (const { card: own, rows } of BASE) {
    await deps.suppliers.saveCard(own);
    if (rows.length === 0) continue;
    await deps.prices.saveImport(
      own.id,
      rows.map((row) => ({ supplierId: own.id, currency: 'RUB', date: '2026-11-01', ...row })),
      `seed-${own.id}`,
    );
  }
  return deps;
}

/** Строки поставщиков из текста шорт-листа: по поставщику - блок строк без шапки. */
async function shortlistRows(item: AcceptanceCase): Promise<string[][]> {
  const deps = await seed(item.item);
  deps.priceRelevance =
    item.relevanceDown === true
      ? new MemoryPriceRelevanceChecker(() => {
          throw new Error('модель недоступна');
        })
      : MUGS_ONLY;
  if (item.fields !== undefined) {
    // Технологию сотрудник назвал в поле формы персонализации, как после приёма заявки.
    await saveCompleteness(deps, {
      requestId: REQUEST_ID,
      kind: 'personalization',
      values: item.fields,
      declined: false,
      updatedAt: '2026-12-08T19:07:00.000Z',
    });
  }
  await searchKnowledgeSuppliers.execute({ requestId: REQUEST_ID }, deps, CTX);
  await buildShortlist.execute({ requestId: REQUEST_ID }, deps, CTX);
  const proposal = await loadProposal(deps, REQUEST_ID);
  if (proposal === null) throw new Error('шорт-лист не сохранён');
  const text = buildChoiceMessage(proposal).text;
  return text
    .split('\n\n')
    .map((block) => block.split('\n'))
    .filter((lines) => /^\[B\]\d+\. Поставщик: /u.test(lines[0] ?? ''));
}

const blockOf = (rows: string[][], name: string): string =>
  (rows.find((lines) => (lines[0] ?? '').includes(name)) ?? [])
    .join('\n')
    // Пункты под подписью - в одну строку: проверки читают значения подряд.
    .replace(/\n\s+• /gu, '; ');

describe('приёмка строк шорт-листа п.9 (patch-142)', () => {
  const results = new Map<string, string[][]>();
  const rowsOf = async (item: AcceptanceCase): Promise<string[][]> => {
    const known = results.get(item.title);
    if (known !== undefined) return known;
    const rows = await shortlistRows(item);
    results.set(item.title, rows);
    return rows;
  };
  const caseOf = (title: string): AcceptanceCase => {
    const found = CASES.find((item) => item.title === title);
    if (found === undefined) throw new Error(`нет кейса ${title}`);
    return found;
  };

  test('у всех строк: срок, контакты, сайт, «почему»; нет стоимости, рейтинга, города', async () => {
    for (const item of CASES) {
      for (const lines of await rowsOf(item)) {
        const block = lines.join('\n');
        expect(block).toContain('   Срок: ');
        expect(block).toContain('   Контакты: ');
        expect(block).toContain('   Почему в списке: ');
        expect(block).toContain('   Сайт: https://');
        expect(block).not.toMatch(/Стоимость|Рейтинг|Город:|карточк\p{L}* поставщика/u);
      }
    }
  });

  test('запрос владельца: кружки со склада артикулами, контракт, основные технологии', async () => {
    const rows = await rowsOf(caseOf('запрос владельца (живой ход 08.12)'));
    const sklad = blockOf(rows, 'Склад Посуды');
    // Цена с НДС и без НДС, остаток (и нулевой), описание - у каждого артикула.
    expect(sklad).toContain(
      'Артикул 1: арт. MUG-400, Кружка эмалированная 400 мл: 100 ₽, без НДС / 122 ₽ с НДС ' +
        '(расчёт по ставке 22 %); остаток по прайсу от 01.12.2026: 0; описание: нет данных',
    );
    expect(sklad).toContain(
      'Артикул 2: арт. MUG-330, Кружка керамическая белая 330 мл: 122 ₽, с НДС / 100 ₽ без НДС',
    );
    expect(sklad).not.toContain('Артикулы: нет данных');
    expect(sklad).not.toContain('Футболка');
    const kontrakt = blockOf(rows, 'Керамика Под Заказ');
    // Предложение «Кружки керамические» запросу «кружка с логотипом» не подходит: у предложений
    // совпасть должны все значимые слова (правило до patch-142, вопрос в отчёте C142).
    expect(kontrakt).toContain('Ориентировочные цены: нет данных');
    expect(kontrakt).not.toContain('по запросу в карточке нет');
    const nanesenie = blockOf(rows, 'Нанесение Логотипов');
    // Технология не названа («с логотипом»): основные технологии с ценами, не «нет данных».
    expect(nanesenie).toContain('технология в заявке не названа, основные технологии');
    expect(nanesenie).toContain('Тампопечать: от 15 руб. за цвет');
    expect(nanesenie).not.toContain('Прайс на нанесение: нет данных');
    // Визитки и ленты для бейджа «тем же товаром» не становятся (живой ход 08.12).
    const all = rows.flat().join('\n');
    expect(all).not.toMatch(/визитк|бейдж/iu);
  });

  test('проверка цен упала: «товары не проверены», без строк и без «тот же товар»', async () => {
    const rows = await rowsOf(caseOf('запрос владельца, проверка цен моделью упала'));
    const sklad = blockOf(rows, 'Склад Посуды');
    expect(sklad).toContain('· товары не проверены');
    expect(sklad).toContain('Артикулы: товары не проверены: строки прайса не показаны');
    expect(sklad).not.toContain('тот же товар');
    expect(sklad).not.toContain('MUG-');
    expect(rows.flat().join('\n')).not.toMatch(/визитк|бейдж/iu);
  });

  test('готовая продукция: артикулы с ценой с НДС и без НДС, остатком и описанием', async () => {
    const rows = await rowsOf(caseOf('готовая продукция'));
    const sklad = blockOf(rows, 'Склад Посуды');
    expect(sklad).toContain(
      'арт. MUG-330, Кружка керамическая белая 330 мл: 122 ₽, с НДС / 100 ₽ без НДС ' +
        '(расчёт по ставке 22 %); остаток по прайсу от 01.12.2026: 1500; описание: Керамика, под деколь ' +
        'и тампопечать',
    );
    expect(sklad).toContain('Почему в списке: Есть тот же товар, что в заявке: ');
  });

  test('контрактная продукция: цены, описание с материалами, условия', async () => {
    const rows = await rowsOf(caseOf('контрактная продукция'));
    const block = blockOf(rows, 'Керамика Под Заказ');
    expect(block).toContain('Ориентировочные цены: от 180 руб. при тираже 300 шт');
    expect(block).toContain(
      'Описание (материалы и технологии): Кружки керамические: фаянс и фарфор, глазурь в ' +
        'цвет Pantone, своя форма',
    );
    expect(block).toContain(
      'Условия выполнения заказов: от 300 шт, 20 рабочих дней, предоплата 50 %',
    );
  });

  test('нанесение с названной технологией: только её прайс, описание, условия', async () => {
    const rows = await rowsOf(caseOf('нанесение с названной технологией'));
    const block = blockOf(rows, 'Нанесение Логотипов');
    expect(block).toContain('Прайс на нанесение: от 15 руб. за цвет');
    expect(block).toContain(
      'Описание технологии: Тампопечать: до 4 цветов, поле до 8 см',
    );
    expect(block).toContain('Условия выполнения заказов: от 100 шт, 3 дня');
    expect(block).not.toMatch(/Деколь|Шелкография|основные технологии/u);
  });

  test('нанесение без технологии: основные технологии поставщика с ценами', async () => {
    const rows = await rowsOf(caseOf('нанесение без технологии'));
    const block = blockOf(rows, 'Нанесение Логотипов');
    expect(block).toContain('технология в заявке не названа, основные технологии');
    // С ценами - раньше, без цены (шелкография) - не в первых трёх.
    expect(block).toContain('Тампопечать: от 15 руб. за цвет');
    expect(block).toContain('Деколь: от 45 руб.');
    expect(block).toContain('Лазерная гравировка: от 30 руб.');
    expect(block).not.toContain('Шелкография');
  });

  test('снимок строк всех кейсов (для отчёта и приёмки)', async () => {
    const actual: Record<string, { query: string; rows: string[][] }> = {};
    for (const item of CASES) actual[item.title] = { query: item.query, rows: await rowsOf(item) };
    if (process.env.UPDATE_SNAPSHOTS === '1' || !existsSync(SNAPSHOT_PATH)) {
      writeFileSync(SNAPSHOT_PATH, `${JSON.stringify(actual, null, 2)}\n`);
    }
    expect(JSON.parse(JSON.stringify(actual))).toEqual(
      JSON.parse(readFileSync(SNAPSHOT_PATH, 'utf8')) as unknown,
    );
  });
});
