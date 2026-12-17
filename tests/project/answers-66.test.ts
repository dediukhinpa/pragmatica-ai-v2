import { describe, expect, test } from 'bun:test';
import { createToolContext } from '@business-ai/core';
import { buildShortlist } from '../../src/agents/order-calc/build-shortlist';
import { saveIntakeRequest } from '../../src/agents/order-calc/save-intake-request';
import { noteReplyWords } from '../../src/reply-grounding';
import {
  UNCHECKED_BLOCK_TITLE,
  buildChoiceMessage,
} from '../../src/agents/order-calc/ask-manager-to-choose';
import type { ShortlistProposal } from '../../src/kit/domain/shortlist';
import { setActiveRequest } from '../../src/agents/order-calc/active-request';
import { loadRejectedSuppliers } from '../../src/agents/order-calc/request-clarifications';
import { saveProposal } from '../../src/agents/order-calc/state';
import { noteRejectionByCode, parseRejectedNumbers } from '../../src/reject-intent';
import {
  filterRelevantPrices,
  MATERIAL_UNKNOWN_NOTE,
  supplierMaterialDrops,
  supplierMaterialVerdict,
} from '../../src/agents/order-calc/price-relevance';
import { buildShortlistSheets } from '../../src/agents/order-calc/shortlist-xlsx';
import { MemoryPriceRelevanceChecker } from '../../src/kit/adapters/memory/price-relevance';
import { loadSourceResult } from '../../src/agents/order-calc/state';
import { searchKnowledgeSuppliers } from '../../src/agents/order-calc/search-sources';
import { CTX } from '../agents/support';
import { ORDER_REQUEST, REQUEST_ID, buildOrderDeps } from '../agents/order-support';

/** Срочная правка 66: живой тест .64. Названия и фразы синтетические, реплики дословные. */

const THREAD = 'bot/u66';
const ctxOf = (turn: number) =>
  createToolContext({
    threadId: THREAD,
    agentId: 'test-agent',
    operationId: `op-${turn}`,
    turnNumber: turn,
  });

describe('атрибуты заявки только из текста реплики (п. 3)', () => {
  const reply = 'сделай шорт-лист поставщиков вязаных изделий из Битрикса';
  const invented = {
    source: 'text' as const,
    items: [
      {
        name: 'вязаные изделия с логотипом под заказ',
        requirements: 'с логотипом, под заказ, из Битрикса',
      },
    ],
    comment: 'под заказ',
  };

  test('«с логотипом, под заказ» из прежней заявки в новую не попадает', async () => {
    const deps = await buildOrderDeps({ request: null });
    await noteReplyWords(deps.state, THREAD, reply, deps.clock.now());
    const saved = await saveIntakeRequest.execute(invented, deps, ctxOf(1));
    const request = await deps.requests.get(saved.requestId);
    const [item] = request?.items ?? [];
    expect(item?.name).toBe('вязаные изделия');
    expect(item?.requirements ?? '').not.toContain('логотип');
    expect(item?.requirements ?? '').not.toContain('под заказ');
    expect(item?.requirements ?? '').toContain('Битрикс');
    const built = await buildShortlist.execute({ requestId: saved.requestId }, deps, ctxOf(1));
    expect(built.supplyKind).toEqual({ kind: 'stock', basis: 'default' });
  });

  test('если сотрудник сказал «под заказ», оно остаётся', async () => {
    const deps = await buildOrderDeps({ request: null });
    await noteReplyWords(deps.state, THREAD, `${reply}, под заказ`, deps.clock.now());
    const saved = await saveIntakeRequest.execute(invented, deps, ctxOf(1));
    const request = await deps.requests.get(saved.requestId);
    expect(JSON.stringify(request?.items)).toContain('под заказ');
  });

  test('ответ-подтверждение «да» признаки не отфильтровывает', async () => {
    const deps = await buildOrderDeps({ request: null });
    await noteReplyWords(deps.state, THREAD, 'да', deps.clock.now());
    const saved = await saveIntakeRequest.execute(invented, deps, ctxOf(1));
    const request = await deps.requests.get(saved.requestId);
    expect(JSON.stringify(request?.items)).toContain('логотип');
  });

  test('без записи реплики (хук не сработал) заявка принимается как прежде', async () => {
    const deps = await buildOrderDeps({ request: null });
    const saved = await saveIntakeRequest.execute(invented, deps, ctxOf(1));
    const request = await deps.requests.get(saved.requestId);
    expect(JSON.stringify(request?.items)).toContain('логотип');
  });
});

describe('непроверенные поставщики отдельным блоком при любом порядке (п. 4)', () => {
  const entry = (n: number, unchecked: boolean) => ({
    supplierId: `s${n}`,
    name: `Поставщик ${n}`,
    sources: ['knowledge' as const],
    score: 1,
    references: [],
    ...(unchecked ? { goodsUnchecked: true as const } : {}),
  });

  test('непроверенный в середине списка: заголовок перед ним, номера сквозные', () => {
    const proposal: ShortlistProposal = {
      requestId: 'req-1',
      version: 'v1',
      createdAt: '2026-12-17T10:00:00.000Z',
      managerThreadId: THREAD,
      entries: [entry(1, false), entry(2, true), entry(3, false)],
      truncated: 0,
      sources: [],
    };
    const text = buildChoiceMessage(proposal, false).text;
    const title = text.indexOf(UNCHECKED_BLOCK_TITLE);
    expect(title).toBeGreaterThan(text.indexOf('1. Поставщик: Поставщик 1'));
    expect(title).toBeLessThan(text.indexOf('2. Поставщик: Поставщик 2'));
    expect(text.indexOf('3. Поставщик: Поставщик 3')).toBeGreaterThan(
      text.indexOf('2. Поставщик: Поставщик 2'),
    );
  });
});

describe('материал поставщика при строках без материала (п. 1 доработки)', () => {
  const card = (id: string, name: string, notes: string[] = []) => ({
    id,
    name,
    status: 'new' as const,
    contacts: [{ fullName: 'Иван', email: `${id}@example.test`, isPrimary: true }],
    supplies: { categories: [], brands: [], regions: [] },
    terms: {},
    notes: notes.map((text) => ({
      text,
      authorId: 'u1',
      createdAt: '2026-12-01T09:00:00.000Z',
    })),
  });

  let lastDeps: Awaited<ReturnType<typeof buildOrderDeps>>;

  async function seed(grade: 'exact' | 'analog' = 'exact') {
    const deps = await buildOrderDeps({
      request: {
        ...ORDER_REQUEST,
        items: [{ name: 'кружки керамические', quantity: 100, unit: 'шт' }],
      },
    });
    const rows: Array<[string, string, string[], string[], number]> = [
      ['steel', 'СТАЛЬЭМАЛЬ', [], ['Кружка без крышки 0.25', 'Кружка 1'], 213.72],
      [
        'noted',
        'Торговый дом',
        ['производим эмалированную посуду'],
        ['Кружка без крышки 0.25'],
        346.75,
      ],
      ['plain', 'Универсал', [], ['Кружка без крышки 0.25'], 100],
      ['ceramic', 'Керамика Юг', [], ['Кружка без крышки 0.25'], 120],
    ];
    lastDeps = deps;
    for (const [id, name, notes, names, price] of rows) {
      const own = card(id, name, notes);
      // Категория «кружки» подтверждает вид товара: строка analog не уходит в «не проверены».
      const supplies = { ...own.supplies, categories: ['кружки'] };
      await deps.suppliers.saveCard({ ...own, supplies });
      await deps.prices.saveImport(
        id,
        names.map((productName) => ({
          supplierId: id,
          productName,
          price,
          currency: 'RUB',
          date: '2026-01-01',
        })),
        `seed-${id}`,
      );
    }
    deps.priceRelevance = new MemoryPriceRelevanceChecker((input) => ({
      results: input.items.map((item) => ({
        item: item.item,
        grades: item.names.map(({ key }) => ({ key, grade, reason: 'модель' })),
      })),
    }));
    await searchKnowledgeSuppliers.execute({ requestId: REQUEST_ID }, deps, CTX);
    const found = await loadSourceResult(deps, REQUEST_ID, 'knowledge');
    return (found?.candidates ?? []).map((candidate) => candidate.supplierId ?? '');
  }

  test('эмаль или сталь в названии/описании поставщика: не в «керамических»', async () => {
    const ids = await seed('exact');
    expect(ids).not.toContain('steel');
    expect(ids).not.toContain('noted');
    expect(ids).toContain('ceramic');
  });

  test('материал неизвестен, оценка analog: не прячется, пометка «уточните»', () => {
    const unknown = card('plain', 'Универсал');
    const wanted = 'кружки керамические';
    const verdict = (name: string, grade: 'exact' | 'analog') =>
      supplierMaterialVerdict(wanted, unknown, name, grade);
    expect(verdict('Кружка без крышки 0.25', 'analog')).toBe('unknown');
    expect(supplierMaterialDrops(wanted, unknown, 'Кружка без крышки 0.25', 'analog')).toBe(false);
    expect(verdict('Кружка без крышки 0.25', 'exact')).toBe('keep');
    // Материал назван в самой строке - решает общая сверка материалов строки.
    expect(verdict('Кружка фарфоровая', 'analog')).toBe('keep');
    // Запрос материал не называет - сверять нечего.
    expect(supplierMaterialVerdict('кружки', unknown, 'Кружка 0.25', 'analog')).toBe('keep');
    // Поставщик называет другой материал в названии: строки без материала не показываются.
    const steel = card('steel', 'СТАЛЬЭМАЛЬ');
    expect(supplierMaterialDrops(wanted, steel, 'Кружка без крышки 0.25', 'exact')).toBe(true);
    expect(supplierMaterialDrops(wanted, steel, '1', 'exact')).toBe(true);
  });

  test('analog при неизвестном материале: в списке ниже, с пометкой; эмаль скрыта', async () => {
    const ids = await seed('analog');
    expect(ids).not.toContain('steel');
    expect(ids).not.toContain('noted');
    expect(ids).toContain('plain');
    const deps = lastDeps;
    const found = await loadSourceResult(deps, REQUEST_ID, 'knowledge');
    const plain = found?.candidates.find((candidate) => candidate.supplierId === 'plain');
    const noted = (plain?.prices ?? []).map((price) => price.gradeReason ?? '').join(' ');
    expect(noted).toContain(MATERIAL_UNKNOWN_NOTE);
    const ceramic = found?.candidates.find((candidate) => candidate.supplierId === 'ceramic');
    // Ниже в списке: оценка поставщика с неизвестным материалом меньше, хотя его цена дешевле.
    expect(plain?.score ?? 1).toBeLessThan(ceramic?.score ?? 0);
    const clean = (ceramic?.prices ?? []).map((price) => price.gradeReason ?? '').join(' ');
    expect(clean).not.toContain(MATERIAL_UNKNOWN_NOTE);
  });

  test('материал неизвестен, оценка exact (противоречия нет): остаётся', async () => {
    expect(await seed('exact')).toContain('plain');
  });
});

describe('отказ по номерам разбирает код (п. 2 доработки)', () => {
  test('дословные фразы', () => {
    expect(parseRejectedNumbers('1 и 2 не подходят')).toEqual([1, 2]);
    expect(parseRejectedNumbers('1 и 2 не подходят, найди ещё')).toEqual([1, 2]);
    expect(parseRejectedNumbers('1, 2 не подходят')).toEqual([1, 2]);
    expect(parseRejectedNumbers('3 не подходит')).toEqual([3]);
    expect(parseRejectedNumbers('кроме 1 и 2')).toEqual([1, 2]);
    expect(parseRejectedNumbers('убери 1 и 2')).toEqual([1, 2]);
    expect(parseRejectedNumbers('Убери 4, 5, найди ещё')).toEqual([4, 5]);
  });

  test('неоднозначное и не отказ - null', () => {
    expect(parseRejectedNumbers('берём 1 и 2')).toBeNull();
    expect(parseRejectedNumbers('1 и 2 не подходят, а 3 нужен')).toBeNull();
    expect(parseRejectedNumbers('найди ещё')).toBeNull();
    expect(parseRejectedNumbers('поставщики 1 и 2 не подходят по цене')).toBeNull();
  });

  const entry = (n: number) => ({
    supplierId: `s${n}`,
    name: `Поставщик ${n}`,
    sources: ['knowledge' as const],
    score: 1,
    references: [],
  });

  async function shown(count: number) {
    const deps = await buildOrderDeps();
    await setActiveRequest(deps, THREAD, REQUEST_ID);
    if (count > 0) {
      await saveProposal(deps, {
        requestId: REQUEST_ID,
        version: 'v1',
        createdAt: '2026-12-17T10:00:00.000Z',
        managerThreadId: THREAD,
        entries: Array.from({ length: count }, (_, i) => entry(i + 1)),
        truncated: 0,
        sources: [],
      });
    }
    return deps;
  }

  test('список показан, номера в нём есть: отказ записан кодом', async () => {
    const deps = await shown(3);
    const done = await noteRejectionByCode(deps, THREAD, '1 и 2 не подходят, найди ещё');
    expect(done).toBe(true);
    const rejected = await loadRejectedSuppliers(deps, REQUEST_ID);
    expect(rejected.map((item) => item.id)).toEqual(['s1', 's2']);
  });

  test('номера вне списка или списка нет: не пишется', async () => {
    const deps = await shown(3);
    expect(await noteRejectionByCode(deps, THREAD, '1 и 7 не подходят')).toBe(false);
    expect(await loadRejectedSuppliers(deps, REQUEST_ID)).toEqual([]);
    const bare = await shown(0);
    expect(await noteRejectionByCode(bare, THREAD, '1 и 2 не подходят')).toBe(false);
  });
});

describe('Excel шорт-листа без исключённых (п. 3 доработки)', () => {
  test('отклонённого в файле нет, номера как в чате', () => {
    const entry = (n: number) => ({
      supplierId: `s${n}`,
      name: `Поставщик ${n}`,
      sources: ['knowledge' as const],
      score: 1,
      references: [],
    });
    const proposal: ShortlistProposal = {
      requestId: 'req-1',
      version: 'v1',
      createdAt: '2026-12-17T10:00:00.000Z',
      managerThreadId: THREAD,
      entries: [entry(1), entry(2), entry(3)],
      truncated: 0,
      sources: [],
      excludedNames: ['Поставщик 2'],
    };
    const [sheet] = buildShortlistSheets(proposal);
    const text = JSON.stringify(sheet?.rows);
    expect(sheet?.rows).toHaveLength(2);
    expect(text).not.toContain('Поставщик 2');
    expect(text).toContain('Поставщик 3');
    expect(sheet?.rows.map((row) => row[0])).toEqual([1, 3]);
  });
});

describe('причина «товары не проверены» в журнале (п. 4 доработки)', () => {
  test('сбой модели: код причины и поставщик, без текстов', async () => {
    const deps = await buildOrderDeps({ request: null });
    const events: Array<[string, unknown]> = [];
    deps.log = (event, fields) => void events.push([event, fields]);
    deps.priceRelevance = new MemoryPriceRelevanceChecker(() => {
      throw new Error('модель недоступна');
    });
    await filterRelevantPrices(deps, CTX, [
      {
        position: 'кружки керамические',
        rows: [
          {
            supplierId: 'modern',
            productName: 'Кружка 0.25',
            price: 100,
            currency: 'RUB',
            date: '2026-01-01',
          },
        ],
      },
    ]);
    const why = events.find(([event]) => event === 'price_relevance_unverified');
    expect(why?.[1]).toEqual({ supplierId: 'modern', reason: 'model_failed', rows: 1 });
  });
});
