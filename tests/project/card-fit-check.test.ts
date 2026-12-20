import { afterAll, describe, expect, test } from 'bun:test';
import { MemoryModelGateway } from '@business-ai/adapters';
import type { ModelRequest } from '@business-ai/core';

import {
  knowledgeSearch,
  searchKnowledgeSuppliers,
} from '../../src/agents/order-calc/search-sources';
import { loadSourceResult } from '../../src/agents/order-calc/state';
import { CEILED_THREAD_IDS } from '../../src/assembly/answer-limits';
import { attachModelAdapters, type ModelAdapterInput } from '../../src/assembly/model-adapters';
import {
  CARD_FIT_MAX_PAIRS,
  CARD_FIT_TEXT_MAX_CHARS,
  CARD_FIT_THREAD_ID,
  ModelCardFitChecker,
  type CardFitPair,
} from '../../src/card-fit-check';
import { pragmatikaConfigSchema } from '../../src/config';
import type { PurchaseRequest, RequestItem } from '../../src/kit/domain/models';
import type { SupplierCandidate } from '../../src/kit/domain/shortlist';
import type { SupplierCard } from '../../src/kit/domain/supplier-card';
import { cardFit, cardFitsItem, cardFitsPhrase, productPhrase } from '../../src/product-phrase';
import { CTX } from '../agents/support';
import { ORDER_REQUEST, REQUEST_ID, buildOrderDeps } from '../agents/order-support';
import { setIncomingReader } from '../../src/incoming-reading-model';
import { resetAssemblyGuards } from './guards-reset';

// Охраны сборки глобальны на весь процесс: после файла возвращаем исходное состояние.
afterAll(resetAssemblyGuards);

// Сборка адаптеров ставит читателя реплик на весь процесс: следующим файлам он не нужен.
afterAll(() => setIncomingReader(undefined));

/**
 * Спорные карточки подбора (`SUPPLIER_CARD_FIT_MODEL_ENABLED`): у записи есть назначение или
 * материал, а в позиции их нет - решает модель одним вызовом на подбор; без ответа карточка
 * остаётся. Данные синтетические, модель - двойник.
 */

const card = (id: string, categories: string[], name = `Фирма ${id}`): SupplierCard => ({
  id,
  name,
  status: 'new',
  contacts: [{ fullName: 'Иван', email: `${id}@example.test`, isPrimary: true }],
  supplies: { categories, brands: [], regions: [] },
  terms: {},
  notes: [],
});

interface SentRecord {
  key: string;
  texts: string[];
}
interface SentPosition {
  position: string;
  requirements?: string;
  records: SentRecord[];
}

const sentOf = (request: ModelRequest): SentPosition[] => {
  const content = String(request.messages[1]?.content);
  return JSON.parse(content.slice(content.indexOf('<<<') + 3, content.lastIndexOf('>>>')));
};

/** Двойник: «другой товар» - записи со словом из `others`; повтор - первые три слова. */
function judge(others: readonly string[]): MemoryModelGateway {
  return new MemoryModelGateway((request) =>
    JSON.stringify({
      results: sentOf(request).flatMap((position) =>
        position.records.map(({ key, texts }) => ({
          key,
          record: (texts[0] ?? '').split(' ').slice(0, 3).join(' '),
          verdict: others.some((word) => texts[0]?.includes(word)) ? 'other' : 'same',
        })),
      ),
    }),
  );
}

const checkerOf = (models: MemoryModelGateway): ModelCardFitChecker =>
  new ModelCardFitChecker(models, 'alias');
const signal = (): { signal: AbortSignal } => ({ signal: new AbortController().signal });
const pair = (position: string, text: string): CardFitPair => ({ position, texts: [text] });

describe('cardFit: какая карточка спорная', () => {
  const fit = (categories: string[], item: string, queries: string[] = []): readonly string[] =>
    cardFit(card('a', categories), item, queries).disputed;

  test('назначение или материал только в записи - спорная, но по коду подходит', () => {
    const purpose = card('p', ['ленты для кассовых аппаратов']);
    expect(cardFit(purpose, 'лента атласная')).toEqual({
      fits: true,
      disputed: ['ленты для кассовых аппаратов'],
    });
    expect(cardFitsItem(purpose, 'лента атласная')).toBe(true);
    expect(fit(['стаканы из хрусталя'], 'стаканы прозрачные')).toEqual(['стаканы из хрусталя']);
  });

  test('бесспорная запись снимает спор', () => {
    expect(fit(['ленты для кассовых аппаратов', 'ленты'], 'лента атласная')).toEqual([]);
  });

  test('позиция сама называет назначение или материал - не спорная', () => {
    expect(fit(['ленты для упаковки'], 'лента для упаковки')).toEqual([]);
    expect(fit(['ленты для упаковки'], 'лента упаковочная')).toEqual([]);
    expect(fit(['стаканы из хрусталя'], 'стаканы хрустальные')).toEqual([]);
  });

  test('отсечённая кодом карточка спорной не становится', () => {
    expect(cardFit(card('a', ['ленты для кассовых аппаратов']), 'лента для подарков')).toEqual({
      fits: false,
      disputed: [],
    });
  });

  test('синоним: бесспорная запись снимает спор, спорная - спрашивается', () => {
    expect(fit(['ленты для касс', 'тесьма'], 'лента атласная', ['тесьма'])).toEqual([]);
    expect(fit(['тесьма для штор'], 'лента атласная', ['тесьма'])).toEqual(['тесьма для штор']);
  });
});

describe('cardFit: прежнее поведение кода', () => {
  test('синоним без выделенного предмета не отбрасывает карточку', () => {
    const own = card('a', ['ежедневники']);
    for (const query of ['канцелярские', 'удобные']) {
      expect(cardFit(own, 'ручка шариковая', [query])).toEqual({ fits: true, disputed: [] });
      expect(cardFitsItem(own, 'ручка шариковая', [query])).toBe(true);
    }
    // Синоним с предметом, не подходящим карточке, по-прежнему отсекает.
    expect(cardFitsItem(own, 'ручка шариковая', ['ручки'])).toBe(false);
  });

  test('вердикт по коду совпадает с прежним `cardFitsPhrase !== false` на синтетике', () => {
    const items = ['ежедневник датированный', 'ручка шариковая', 'товары', 'лента атласная'];
    const texts = [['ежедневники'], ['ручки'], ['ленты для касс'], ['стаканы из хрусталя'], []];
    for (const item of items) {
      for (const categories of texts) {
        const own = card('a', categories, 'Фирма');
        const legacy = cardFitsPhrase(productPhrase(item), categories) !== false;
        expect(cardFitsItem(own, item)).toBe(legacy);
      }
    }
  });
});

describe('ModelCardFitChecker', () => {
  test('один вызов на все позиции; одинаковые пары - один раз; отсев только other', async () => {
    const models = judge(['кассовых']);
    const pairs = [
      pair('лента атласная', 'ленты для кассовых аппаратов'),
      pair('стаканы', 'стаканы из хрусталя'),
      pair('лента атласная', 'ленты для кассовых аппаратов'),
    ];
    const outcome = await checkerOf(models).check(pairs, signal());
    expect(outcome).toEqual({ rejected: [true, false, true], sent: 2, cached: 0 });
    expect(models.requests).toHaveLength(1);
    expect(models.requests[0]?.threadId).toBe(CARD_FIT_THREAD_ID);
    expect(models.requests[0]?.maxTokens).toBeGreaterThan(0);
    expect(sentOf(models.requests[0]!).map((one) => one.position)).toEqual([
      'лента атласная',
      'стаканы',
    ]);
  });

  const answers: Array<[string, string]> = [
    ['не JSON', 'не знаю'],
    ['чужая форма', '{"results":[{"key":"c1","verdict":"other"}]}'],
    ['чужое значение', '{"results":[{"key":"c1","record":"ленты для касс","verdict":"no"}]}'],
    ['пустой список', '{"results":[]}'],
    ['чужой ключ', '{"results":[{"key":"c9","record":"ленты для касс","verdict":"other"}]}'],
    ['чужой повтор', '{"results":[{"key":"c1","record":"стаканы из","verdict":"other"}]}'],
    [
      'два разных ответа',
      '{"results":[{"key":"c1","record":"ленты для касс","verdict":"same"},' +
        '{"key":"c1","record":"ленты для касс","verdict":"other"}]}',
    ],
  ];
  test.each(answers)('%s - карточка остаётся', async (_name, content) => {
    const checker = checkerOf(new MemoryModelGateway(() => content));
    const outcome = await checker.check([pair('лента', 'ленты для касс')], signal());
    expect(outcome.rejected).toEqual([false]);
  });

  test('таймаут - карточка остаётся, код сбоя в итоге', async () => {
    const slow = new MemoryModelGateway();
    slow.complete = (_request, options?: { signal?: AbortSignal }) =>
      new Promise((_resolve, reject) => {
        options?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
      });
    const outcome = await checkerOf(slow).check([pair('лента', 'ленты для касс')], {
      signal: AbortSignal.timeout(5),
    });
    expect(outcome.rejected).toEqual([false]);
    expect(outcome.failure).toBe('Error');
  });

  test('неполный ответ: отсеивается только названное', async () => {
    const content = '{"results":[{"key":"c2","record":"стаканы из хрусталя","verdict":"other"}]}';
    const checker = checkerOf(new MemoryModelGateway(() => content));
    const outcome = await checker.check(
      [pair('лента', 'ленты для касс'), pair('стакан', 'стаканы из хрусталя')],
      signal(),
    );
    expect(outcome.rejected).toEqual([false, true]);
  });

  test('ответ помнится; сбой на новых парах не отменяет прежних решений', async () => {
    let down = false;
    const models = new MemoryModelGateway((request) => {
      if (down) throw new Error('gateway');
      const [position] = sentOf(request);
      const record = position?.records[0];
      return JSON.stringify({
        results: [{ key: record?.key, record: record?.texts[0], verdict: 'other' }],
      });
    });
    const checker = checkerOf(models);
    const first = pair('лента', 'ленты для касс');
    await checker.check([first], signal());
    expect(await checker.check([first], signal())).toEqual({
      rejected: [true],
      sent: 0,
      cached: 1,
    });
    expect(models.requests).toHaveLength(1);
    down = true;
    const outcome = await checker.check([first, pair('стакан', 'стаканы из стали')], signal());
    expect(outcome.rejected).toEqual([true, false]);
    expect(outcome.failure).toBe('Error');
  });

  test('сверх предела пары не уходят и остаются; длинная запись обрезается', async () => {
    const models = judge(['для']);
    const pairs = Array.from({ length: CARD_FIT_MAX_PAIRS + 3 }, (_, at) =>
      pair(`позиция ${at}`, `ленты для ${'ы'.repeat(CARD_FIT_TEXT_MAX_CHARS)}`),
    );
    const outcome = await checkerOf(models).check(pairs, signal());
    expect(outcome.sent).toBe(CARD_FIT_MAX_PAIRS);
    expect(outcome.rejected.filter(Boolean)).toHaveLength(CARD_FIT_MAX_PAIRS);
    const text = sentOf(models.requests[0]!)[0]?.records[0]?.texts[0] ?? '';
    expect(Array.from(text)).toHaveLength(CARD_FIT_TEXT_MAX_CHARS);
  });
});

/** Кандидаты, сохранённые поиском по базе. */
async function savedCandidates(
  items: Array<Partial<RequestItem> & { name: string }>,
  cards: readonly SupplierCard[],
  models?: MemoryModelGateway,
  events: Array<[string, unknown]> = [],
): Promise<readonly SupplierCandidate[]> {
  const request: PurchaseRequest = {
    ...ORDER_REQUEST,
    items: items.map((item) => ({ quantity: 10, unit: 'шт', ...item })),
  };
  const deps = await buildOrderDeps({ request });
  for (const own of cards) await deps.suppliers.saveCard(own);
  if (models !== undefined) deps.cardFit = checkerOf(models);
  deps.log = (event, fields) => {
    if (event.startsWith('supplier_card_fit')) events.push([event, fields]);
  };
  await searchKnowledgeSuppliers.execute({ requestId: REQUEST_ID }, deps, CTX);
  return (await loadSourceResult(deps, REQUEST_ID, 'knowledge'))?.candidates ?? [];
}

/** Поиск по базе с карточками; возвращает id кандидатов и события проверки. */
async function search(
  items: Array<Partial<RequestItem> & { name: string }>,
  cards: readonly SupplierCard[],
  models?: MemoryModelGateway,
): Promise<{ ids: string[]; events: Array<[string, unknown]> }> {
  const events: Array<[string, unknown]> = [];
  const found = await savedCandidates(items, cards, models, events);
  return { ids: found.map((one) => one.supplierId ?? '').sort(), events };
}

const CARDS = [
  card('till', ['ленты для кассовых аппаратов']),
  card('satin', ['ленты']),
  card('crystal', ['стаканы из хрусталя']),
];
const ITEMS = [
  { name: 'лента атласная', searchQueries: ['лента'] },
  { name: 'стаканы прозрачные', searchQueries: ['стаканы'] },
];

describe('подбор из базы со спорными карточками', () => {
  test('без проверки - все подходящие по коду, как прежде', async () => {
    const { ids, events } = await search(ITEMS, CARDS);
    expect(ids).toEqual(['crystal', 'satin', 'till']);
    expect(events).toEqual([]);
  });

  test('с проверкой - один вызов на подбор, отсеяно названное другим товаром', async () => {
    const models = judge(['кассовых']);
    const { ids, events } = await search(ITEMS, CARDS, models);
    expect(ids).toEqual(['crystal', 'satin']);
    expect(models.requests).toHaveLength(1);
    expect(events).toEqual([
      [
        'supplier_card_fit',
        {
          disputed: 2,
          sent: 2,
          cached: 0,
          rejected: 1,
          dropped: JSON.stringify([['till', 'лента атласная']]),
        },
      ],
    ]);
    // Названия фирм и контакты модели не уходят.
    const sent = String(models.requests[0]?.messages[1]?.content);
    expect(sent).not.toContain('Фирма');
    expect(sent).not.toContain('example.test');
  });

  test('спорных нет - вызова нет', async () => {
    const models = judge(['ленты']);
    const { ids, events } = await search([ITEMS[0]!], [CARDS[1]!], models);
    expect(ids).toEqual(['satin']);
    expect(models.requests).toHaveLength(0);
    expect(events).toEqual([]);
  });

  test('сбой и негодный ответ - карточки остаются', async () => {
    const broken = new MemoryModelGateway(() => {
      throw new Error('gateway');
    });
    const failed = await search(ITEMS, CARDS, broken);
    expect(failed.ids).toEqual(['crystal', 'satin', 'till']);
    expect(failed.events[0]).toEqual(['supplier_card_fit_failed', { code: 'Error', disputed: 2 }]);
    const junk = await search(ITEMS, CARDS, new MemoryModelGateway(() => 'нет'));
    expect(junk.ids).toEqual(['crystal', 'satin', 'till']);
  });

  test('отсеянная моделью карточка остаётся по товарной группе позиции', async () => {
    const linen = card('linen', ['текстиль для гостиниц']);
    const models = judge(['гостиниц']);
    const { ids } = await search([{ name: 'текстиль' }], [linen], models);
    expect(models.requests).toHaveLength(1);
    expect(ids).toEqual(['linen']);
    const saved = await savedCandidates([{ name: 'текстиль' }], [linen], models);
    expect(saved[0]?.cardGroup).toBeDefined();
  });

  test('«ещё» решает как первая выдача: второго вызова нет', async () => {
    const models = judge(['кассовых']);
    const request: PurchaseRequest = {
      ...ORDER_REQUEST,
      items: ITEMS.map((item) => ({ quantity: 10, unit: 'шт', ...item })),
    };
    const deps = await buildOrderDeps({ request });
    for (const own of CARDS) await deps.suppliers.saveCard(own);
    deps.cardFit = checkerOf(models);
    await searchKnowledgeSuppliers.execute({ requestId: REQUEST_ID }, deps, CTX);
    let more: string[] = [];
    await knowledgeSearch.run({ requestId: REQUEST_ID }, deps, CTX, {
      resultLimit: 50,
      capture: (result) => {
        more = result.candidates.map((one) => one.supplierId ?? '').sort();
      },
    });
    expect(more).toEqual(['crystal', 'satin']);
    expect(models.requests).toHaveLength(1);
  });

  test('запись с ПДн или названием фирмы не уходит, карточка остаётся', async () => {
    const models = judge(['кассовых']);
    const pii = card('pii', ['ленты для кассовых аппаратов ivan@example.test']);
    const firm = card('firm', ['ленты для кассовых аппаратов Ромашка'], 'Ромашка');
    const { ids } = await search([ITEMS[0]!], [pii, firm], models);
    expect(models.requests).toHaveLength(0);
    expect(ids).toEqual(['firm', 'pii']);
  });

  test.each([
    ['ООО "Ромашка"', 'ленты для касс Ромашка'],
    ['ООО «Ромашка»', 'ленты для касс от Ромашки'],
    ['ТД «Ромашка»', 'ленты для касс Ромашка'],
    ['Общество с ограниченной ответственностью «Василёк»', 'ленты для касс василек'],
    ['ИП Петров Пётр', 'ленты для касс Петрова'],
    ['Фирма', 'ленты для касс ООО Вектор'],
    ['Фирма', 'ленты для касс АО «Вектор»'],
    ['Фирма', 'ленты для касс индивидуальный предприниматель Сидорова'],
    ['Фирма', 'ленты для касс Vector LLC'],
  ])('название фирмы или правовая форма не уходят: %s | %s', async (name, text) => {
    const models = judge(['касс']);
    const { ids } = await search([ITEMS[0]!], [card('a', [text], name)], models);
    expect(models.requests).toHaveLength(0);
    expect(ids).toEqual(['a']);
  });

  test('общее слово названия и форма внутри слова записи не держат', async () => {
    const models = judge(['касс']);
    const own = card('a', ['ленты для касс и торговых аппаратов'], 'ООО «Торг»');
    await search([ITEMS[0]!], [own], models);
    expect(models.requests).toHaveLength(1);
  });

  test('позиция с телефоном модели не уходит', async () => {
    const models = judge(['кассовых']);
    const item = { name: 'лента атласная +7 912 345-67-89', searchQueries: ['лента'] };
    await search([item], [CARDS[0]!], models);
    expect(models.requests).toHaveLength(0);
  });
});

/** Сборка с двойником основного шлюза (с псевдонимизацией). */
function attach(env: Record<string, string>): {
  orderCalc: { cardFit?: unknown };
  main: MemoryModelGateway;
} {
  const main = judge([]);
  const orderCalc: { cardFit?: unknown } = {};
  const input = {
    models: main,
    config: {
      project: pragmatikaConfigSchema.parse({
        PRICES_FILES_ROOT: '/files/prices',
        TEMPLATES_FILES_ROOT: '/files/templates',
        OWN_COMPANY_NAMES: 'Тестовая компания',
        ...env,
      }),
      agents: { webPageModelRoute: false },
    },
    services: { log: () => undefined, webPagePiiStrip: { mode: 'off' } },
    ports: {},
    modelOf: (agentId: string) => `alias-${agentId}`,
    mailConnected: false,
    yandexReady: false,
    prices: {},
    orderCalc,
    siteExport: {},
  };
  attachModelAdapters(input as unknown as ModelAdapterInput);
  return { orderCalc, main };
}

describe('сборка', () => {
  test('по умолчанию выключено', () => {
    expect(attach({}).orderCalc.cardFit).toBeUndefined();
    expect(attach({ SUPPLIER_CARD_FIT_MODEL_ENABLED: '' }).orderCalc.cardFit).toBeUndefined();
  });

  test('включено - основной шлюз, алиас агента поиска, свой потолок вывода', async () => {
    const { orderCalc, main } = attach({ SUPPLIER_CARD_FIT_MODEL_ENABLED: 'true' });
    const checker = orderCalc.cardFit as ModelCardFitChecker;
    await checker.check([pair('лента', 'ленты для касс')], signal());
    expect(main.requests[0]?.model).toBe('alias-order-calc');
    expect(CEILED_THREAD_IDS.has(CARD_FIT_THREAD_ID)).toBe(true);
  });
});
