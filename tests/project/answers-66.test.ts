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
import { noteRejectionByCode, parseRejectedNumbers } from '../../src/reject-intent';
import {
  filterRelevantPrices,
  MATERIAL_UNKNOWN_NOTE,
  supplierMaterialDrops,
  supplierMaterialVerdict,
} from '../../src/agents/order-calc/price-relevance';
import {
  CARDS_FILE_PROMISE,
  CARDS_FILL_WAIT_MS,
  cardsFilePromise,
} from '../../src/agents/order-calc/shortlist-cards-file';
import { buildShortlistSheets } from '../../src/agents/order-calc/shortlist-xlsx';
import { MemoryPriceRelevanceChecker } from '../../src/kit/adapters/memory/price-relevance';
import { loadProposal, loadSourceResult, saveProposal } from '../../src/agents/order-calc/state';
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
  const previous = 'ищу вязаные изделия под заказ с логотипом';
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
    await noteReplyWords(deps.state, THREAD, previous, deps.clock.now());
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
    await noteReplyWords(deps.state, THREAD, previous, deps.clock.now());
    await noteReplyWords(deps.state, THREAD, `${reply}, под заказ`, deps.clock.now());
    const saved = await saveIntakeRequest.execute(invented, deps, ctxOf(1));
    const request = await deps.requests.get(saved.requestId);
    expect(JSON.stringify(request?.items)).toContain('под заказ');
  });

  test('требование, которого не было в прежних репликах, остаётся', async () => {
    const deps = await buildOrderDeps({ request: null });
    await noteReplyWords(deps.state, THREAD, previous, deps.clock.now());
    const text = 'нужны чашки для кофе, ёмкость 300 мл';
    await noteReplyWords(deps.state, THREAD, text, deps.clock.now());
    const saved = await saveIntakeRequest.execute(
      {
        source: 'text' as const,
        items: [{ name: 'Набор для специй', requirements: 'ёмкость 300 мл, объём 300 мл' }],
      },
      deps,
      ctxOf(1),
    );
    const [item] = (await deps.requests.get(saved.requestId))?.items ?? [];
    expect(item?.name).toBe('Набор для специй');
    expect(item?.requirements ?? '').toContain('ёмкость 300 мл');
    expect(item?.requirements ?? '').toContain('объём 300 мл');
  });

  test('короткие ответы «конечно», «нет, не нужно» фильтр отключают', async () => {
    for (const answer of ['конечно', 'нет, не нужно', 'пойдёт']) {
      const deps = await buildOrderDeps({ request: null });
      await noteReplyWords(deps.state, THREAD, previous, deps.clock.now());
      await noteReplyWords(deps.state, THREAD, answer, deps.clock.now());
      const saved = await saveIntakeRequest.execute(invented, deps, ctxOf(1));
      const request = await deps.requests.get(saved.requestId);
      expect(JSON.stringify(request?.items)).toContain('логотип');
    }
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
      // Строка сама называет нужный материал: название и заметка поставщика не решают.
      ['glass', 'Стеклозавод', ['работаем с металлом'], ['Кружка керамическая'], 150],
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
    expect(ids).toContain('glass');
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

describe('слова материала целиком (ревью .66)', () => {
  const mk = (name: string, notes: string[] = []) => ({
    name,
    supplies: { categories: ['кружки'], brands: ['Титан'] },
    notes: notes.map((text) => ({ text })),
  });
  const wanted = 'кружки керамические';

  test('«Металлург», «деревообработка», «стекловата», бренд «Титан» - не материал', () => {
    for (const name of ['Металлург', 'Деревообработка', 'Стекловата-Опт', 'Титан']) {
      expect(supplierMaterialVerdict(wanted, mk(name), 'Кружка', 'exact')).toBe('keep');
    }
  });

  test('«Стеклозавод» + строка «Кружка керамическая» остаётся, металл в заметке не мешает', () => {
    const card = mk('Стеклозавод', ['работаем с металлом']);
    expect(supplierMaterialVerdict(wanted, card, 'Кружка керамическая', 'exact')).toBe('keep');
    // Строка сама называет другой материал - не показывается.
    expect(supplierMaterialVerdict(wanted, card, 'Кружка стеклянная', 'exact')).toBe('drop');
  });

  test('СТАЛЬЭМАЛЬ и строки «Кружка без крышки 0.25» / «Кружка 1»: не в керамике', () => {
    const card = mk('СТАЛЬЭМАЛЬ');
    for (const row of ['Кружка без крышки 0.25', 'Кружка 1']) {
      expect(supplierMaterialVerdict(wanted, card, row, 'exact')).toBe('drop');
    }
    // Пути карточек без прайса: тот же вердикт.
    expect(supplierMaterialDrops(wanted, card, '', 'exact')).toBe(true);
    expect(supplierMaterialDrops(wanted, mk('Стеклозавод'), '', 'exact')).toBe(false);
  });

  test('эмаль и металл - одно семейство: запрос, строка и поставщик сверяются по нему', () => {
    const enamelWanted = 'эмалированная кружка';
    for (const name of ['металлоизделия', 'металлические изделия']) {
      expect(supplierMaterialVerdict(enamelWanted, mk(name), 'Кружка', 'exact')).toBe('keep');
    }
    expect(supplierMaterialVerdict(enamelWanted, mk('Опт'), 'Кружка стальная', 'exact')).toBe(
      'keep',
    );
    // Керамика и эмаль по-прежнему несовместимы.
    expect(supplierMaterialVerdict(wanted, mk('Эмаль-Трейд'), 'Кружка', 'exact')).toBe('drop');
    expect(supplierMaterialVerdict(enamelWanted, mk('Керамика Юг'), 'Кружка', 'exact')).toBe(
      'drop',
    );
    expect(supplierMaterialVerdict(wanted, mk('Опт'), 'Кружка эмалированная', 'exact')).toBe(
      'drop',
    );
  });

  test('несколько материалов у поставщика без нужного - не «единственный»: остаётся', () => {
    const card = mk('Универсал', ['сталь и стекло, дерево']);
    expect(supplierMaterialVerdict(wanted, card, 'Кружка', 'exact')).toBe('keep');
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
    expect(parseRejectedNumbers('1 и 2 не подходят, ещё поставщиков')).toEqual([1, 2]);
    expect(parseRejectedNumbers('1 и 2 не подходят, ещё варианты')).toEqual([1, 2]);
    expect(parseRejectedNumbers('1 и 2 не подходят, найди других')).toEqual([1, 2]);
  });

  test('неоднозначное и не отказ - null', () => {
    expect(parseRejectedNumbers('берём 1 и 2')).toBeNull();
    expect(parseRejectedNumbers('1 и 2 не подходят, а 3 нужен')).toBeNull();
    expect(parseRejectedNumbers('найди ещё')).toBeNull();
    expect(parseRejectedNumbers('поставщики 1 и 2 не подходят по цене')).toBeNull();
  });

  test('числа не про номера списка - null', () => {
    for (const text of [
      'кроме 5 штук ничего не надо',
      'убери 10 процентов',
      'убери 2 позиции',
      'кроме 1 и 2 — остальные не нужны',
      '1,5 не подходит',
      '1.5 не подходит',
      '100 не подходит',
    ]) {
      expect(parseRejectedNumbers(text)).toBeNull();
    }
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
        createdAt: deps.clock.now().toISOString(),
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

  test('отказ попадает в сохранённый шорт-лист; тёзка с другим id остаётся', async () => {
    const deps = await shown(3);
    const stored = await loadProposal(deps, REQUEST_ID);
    if (stored === null) throw new Error('нет списка');
    // Поставщик 3 - тёзка поставщика 1 (другой id).
    const entries = stored.entries.map((item, i) =>
      i === 2 ? { ...item, name: item.name.replace('3', '1') } : item,
    );
    await saveProposal(deps, { ...stored, entries });
    expect(await noteRejectionByCode(deps, THREAD, '1 не подходит')).toBe(true);
    const saved = await loadProposal(deps, REQUEST_ID);
    expect(saved?.excludedIds).toEqual(['s1']);
    expect(saved?.excludedNames).toEqual(['Поставщик 1']);
    const [sheet] = buildShortlistSheets(saved as ShortlistProposal);
    expect(sheet?.rows.map((row) => row[0])).toEqual([2, 3]);
  });

  test('давний список (больше часа): код не записывает', async () => {
    const deps = await shown(3);
    const stored = await loadProposal(deps, REQUEST_ID);
    if (stored === null) throw new Error('нет списка');
    await saveProposal(deps, { ...stored, createdAt: '2020-01-01T00:00:00.000Z' });
    expect(await noteRejectionByCode(deps, THREAD, '1 и 2 не подходят')).toBe(false);
  });

  test('номера вне списка или списка нет: не пишется', async () => {
    const deps = await shown(3);
    expect(await noteRejectionByCode(deps, THREAD, '1 и 7 не подходят')).toBe(false);
    expect(await loadRejectedSuppliers(deps, REQUEST_ID)).toEqual([]);
    const bare = await shown(0);
    expect(await noteRejectionByCode(bare, THREAD, '1 и 2 не подходят')).toBe(false);
  });
});

describe('отказ вместе с позициями и обещание файла (ревью .66)', () => {
  test('requestId + items + отказ: позиции не теряются молча, есть предупреждение', async () => {
    const deps = await buildOrderDeps();
    const out = await saveIntakeRequest.execute(
      {
        source: 'text' as const,
        requestId: REQUEST_ID,
        rejectedNumbers: [1],
        items: [{ name: 'вязаные изделия' }],
      },
      deps,
      ctxOf(2),
    );
    expect(out.requestId).toBe(REQUEST_ID);
    expect((out.warnings ?? []).join(' ')).toContain('позиции из вызова не приняты');
  });

  test('срок в обещании файла собран из CARDS_FILL_WAIT_MS, склонение минут', () => {
    expect(CARDS_FILE_PROMISE).toContain(`${CARDS_FILL_WAIT_MS / 60_000} минут,`);
    const wait = (minutes: number) => cardsFilePromise(minutes * 60_000);
    expect(wait(1)).toContain('в течение 1 минуты,');
    expect(wait(2)).toContain('в течение 2 минут,');
    expect(wait(5)).toContain('в течение 5 минут,');
    expect(wait(11)).toContain('в течение 11 минут,');
    expect(wait(21)).toContain('в течение 21 минуты,');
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
