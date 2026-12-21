import { describe, expect, test } from 'bun:test';

import { askManagerToChoose } from '../../src/agents/order-calc/ask-manager-to-choose';
import { buildShortlist } from '../../src/agents/order-calc/build-shortlist';
import { searchKnowledgeSuppliers, searchWeb } from '../../src/agents/order-calc/search-sources';
import { exactOfferKeys, webPricesFields } from '../../src/agents/order-calc/web-enrichment';
import { MemoryWebCandidateEnricher } from '../../src/kit/adapters/memory/web-candidate-model';
import type { PurchaseRequest } from '../../src/kit/domain/models';
import type { ShortlistEntry } from '../../src/kit/domain/shortlist';
import { arrangeShortlist, planShortlist } from '../../src/kit/domain/shortlist-compare';
import { REQUEST_ID, ORDER_REQUEST } from '../agents/order-support';
import {
  buildDiscoveryWorld,
  employeeContext,
  hit,
  sentTexts,
  sitePages,
} from './supplier-discovery-support';

/**
 * R9 (.82), живой S1 «подвесы и обвесы»: цена с сайта, где предмет позиции в названии не назван
 * («Амулет», «Мышка») или назван близким словом другой позиции («Подвеска» при «обвесы»), не
 * «тот же товар». Названия строк взяты из записей ответов модели и сценариев S1; не записанные
 * собраны похожими. Данные публичные.
 */

const POSITIONS = ['подвесы', 'обвесы'];
const price = (item: string, offer: string, amount = 100) => ({
  item,
  offer,
  amount,
  currency: 'RUB',
  unit: 'шт',
});
const facts = (...rows: ReturnType<typeof price>[]) => ({ prices: rows });

/** Четыре площадки из жалобы и контроль с настоящими названиями. */
const SITES: Record<string, ReturnType<typeof price>[]> = {
  'malahitural.test': [
    price('подвесы', 'Подвеска в авто 2-х стороняя волк дерево с кисточкой', 193),
    price('обвесы', 'Автомобильный сувенир Волк дерево с кисточкой (собрано)', 193),
  ],
  'shtuchka.test': [
    price('подвесы', 'Амулет Славянский №01 "Боговник"'),
    price('обвесы', 'Амулет Славянский №02 "Велесов" (собрано)'),
  ],
  'strekozasteklo.test': [
    price('подвесы', 'Сувенир "Мышка"', 650),
    price('обвесы', 'Сувенир "Буренка"', 650),
  ],
  'suvenirika.test': [
    price('подвесы', 'Подвеска «сердца» из натуральных камней малый размер 2x2 см', 65),
    price('обвесы', 'Подвеска «клык белый» металл 12 шт/упаковка', 59.85),
  ],
};
const CONTROL: ReturnType<typeof price>[] = [
  price('обвесы', 'Брелок-обвес Овечка', 237.95),
  price('подвесы', 'Подвеска Лошадка-качалка, 3D-печать', 175),
];

describe('webPricesFields: предмет не назван или назван словом другой позиции', () => {
  for (const [host, rows] of Object.entries(SITES)) {
    test(`${host}: ни одна цена не «тот же товар»`, () => {
      const { webPrices } = webPricesFields(facts(...rows), POSITIONS);
      // D35: строки с близким словом без признака области («Подвеска») сняты совсем.
      for (const sample of webPrices ?? []) {
        expect(sample.similar).toBe(true);
        expect(sample.approximate).toBe(true);
        expect(sample.gradeReason).toBeDefined();
      }
    });
  }

  test('контроль: «Брелок-обвес» - тот же товар, «Подвеска» без признака области снята', () => {
    const { webPrices } = webPricesFields(facts(...CONTROL), POSITIONS);
    const byItem = new Map((webPrices ?? []).map((sample) => [sample.item, sample]));
    expect(byItem.get('обвесы')?.similar).toBeUndefined();
    expect(byItem.has('подвесы')).toBe(false);
  });

  test('синоним не пропадает: «Худи» при «толстовки» остаётся в списке как похожий', () => {
    const { webPrices } = webPricesFields(facts(price('толстовки', 'Худи оверсайз', 1500)), [
      'толстовки',
    ]);
    expect(webPrices).toHaveLength(1);
    expect(webPrices?.[0]?.similar).toBe(true);
  });

  test('«Подвеска» близка одной позиции и без признака области: снята и по другой', () => {
    const { webPrices } = webPricesFields(
      facts(price('обвесы', 'Подвеска «клык белый»', 59.85)),
      POSITIONS,
    );
    expect(webPrices).toBeUndefined();
  });
});

describe('весь путь: поиск в интернете, шорт-лист, текст списка', () => {
  const request: PurchaseRequest = {
    ...ORDER_REQUEST,
    items: POSITIONS.map((name) => ({ name, quantity: 100, unit: 'шт' })),
  };

  async function listText(): Promise<string> {
    const all: typeof SITES = { ...SITES, 'adverti.test': CONTROL };
    const hosts = Object.keys(all);
    const world = await buildDiscoveryWorld({
      hitsBySearch: [hosts.map((host) => hit(host, host.split('.')[0] ?? host, 'Сувениры оптом'))],
      pages: sitePages(
        Object.fromEntries(
          hosts.map((host) => [host, 'Главная. Сувениры оптом. Москва, +7 495 1112233']),
        ),
      ),
    });
    await world.deps.requests.save(request);
    world.deps.webEnricher = new MemoryWebCandidateEnricher((page) => ({
      city: 'Москва',
      prices: all[new URL(page.url).hostname] ?? [],
    }));
    const input = { requestId: REQUEST_ID };
    const context = employeeContext();
    await searchKnowledgeSuppliers.execute(input, world.deps, context);
    await searchWeb.execute(input, world.deps, context);
    const { version } = await buildShortlist.execute(input, world.deps, context);
    await askManagerToChoose.execute({ requestId: REQUEST_ID, version }, world.deps, context);
    return sentTexts(world.deps).join('\n');
  }

  test('у четырёх площадок «тот же товар» не написан, у контроля написан', async () => {
    const text = await listText();
    const blocks = text.split('[B]').slice(1);
    const blockOf = (name: string): string => blocks.find((item) => item.includes(name)) ?? '';
    for (const host of Object.keys(SITES)) {
      const block = blockOf(host.split('.')[0] ?? host);
      expect(block).not.toBe('');
      expect(block).not.toContain('Есть тот же товар');
    }
    expect(blockOf('adverti')).toContain('Есть тот же товар');
    // Строка без подтверждённого товара не стоит выше строки с подтверждённым (D17, R12, R16).
    const at = (name: string): number => text.indexOf(`Поставщик: ${name}`);
    for (const host of Object.keys(SITES)) {
      expect(at('adverti')).toBeGreaterThanOrEqual(0);
      expect(at(host.split('.')[0] ?? host)).toBeGreaterThan(at('adverti'));
    }
  });
});

describe('R12: просьба найти изготовителя, неизвестный вид', () => {
  const web = (id: string, kinds: ShortlistEntry['kinds']): ShortlistEntry =>
    ({
      supplierId: id,
      name: id,
      sources: ['web'],
      score: 1,
      references: [],
      city: 'Екатеринбург',
      kinds,
      webPrices: [
        { item: 'подвесы', amount: 193, currency: 'RUB', similar: true, approximate: true },
      ],
      accuracy: 0,
      accuracyByGoods: 0,
    }) as unknown as ShortlistEntry;

  test('в одной полосе и городе вид неизвестен - ниже подтверждённого изготовителя', () => {
    const pool = [web('malahitural', []), web('maker', ['contract'])];
    const plan = planShortlist(pool, 10, ['Екатеринбург'], undefined, 'contract');
    const out = arrangeShortlist(plan, pool, 10, ['Екатеринбург']).map((e) => e.supplierId);
    expect(out).toEqual(['maker', 'malahitural']);
  });
});

describe('вердикт модели по строке, когда предмет в названии не назван', () => {
  const MUG = 'металлические термокружки черного цвета емкостью 0,7л';
  const verdicts = (rows: Array<{ item: string; offer: string; exact?: boolean }>) =>
    exactOfferKeys({ prices: rows });
  const rows = [
    price(MUG, 'Santorini 700, черная', 1200),
    price(MUG, 'Арктика 700', 1100),
  ];

  test('«Santorini 700, черная» и «Арктика 700» с exact:true - тот же товар', () => {
    const exact = verdicts(rows.map((row) => ({ ...row, exact: true })));
    for (const row of rows) {
      const { webPrices } = webPricesFields(facts(row), [MUG], exact);
      expect(webPrices?.[0]?.similar).toBeUndefined();
      expect(webPrices?.[0]?.approximate).toBeUndefined();
    }
  });

  test('без вердикта - похожий, предмет не назван', () => {
    for (const row of rows) {
      const { webPrices } = webPricesFields(facts(row), [MUG], verdicts([]));
      expect(webPrices?.[0]?.similar).toBe(true);
      expect(webPrices?.[0]?.gradeReason).toContain('не назван');
    }
    const amulet = price('подвесы', 'Амулет Славянский №01 "Боговник"');
    expect(webPricesFields(facts(amulet), POSITIONS, verdicts([])).webPrices?.[0]?.similar).toBe(
      true,
    );
  });

  test('«Подвеска в авто» при exact:true без признака области снята (близкое слово)', () => {
    const row = price('подвесы', 'Подвеска в авто 2-х стороняя волк дерево с кисточкой', 193);
    const exact = verdicts([{ ...row, exact: true }]);
    expect(webPricesFields(facts(row), POSITIONS, exact).webPrices).toBeUndefined();
  });

  test('«Подвеска» при exact:true для соседней позиции - тоже снята', () => {
    const row = price('обвесы', 'Подвеска «клык белый» металл 12 шт/упаковка', 59.85);
    const exact = verdicts([{ ...row, exact: true }]);
    expect(webPricesFields(facts(row), POSITIONS, exact).webPrices).toBeUndefined();
  });
});

describe('весь путь: точный товар без названия предмета выше похожих', () => {
  async function text(): Promise<string> {
    const MUG = 'металлические термокружки черного цвета емкостью 0,7л';
    const request: PurchaseRequest = {
      ...ORDER_REQUEST,
      // Как после приёма заявки: цвет и объём вынесены в критерии (R31: без них неназванные
      // определения понижали бы «Арктика 700»).
      items: [
        {
          name: MUG,
          quantity: 100,
          unit: 'шт',
          criteria: { colors: ['чёрный'], volumesMl: [700] },
        },
      ],
    };
    const answers: Record<string, unknown[]> = {
      'gifts.test': [{ ...price(MUG, 'Santorini 700, черная', 1200), exact: true }],
      'gifton.test': [{ ...price(MUG, 'Арктика 700', 1100), exact: true }],
      'like.test': [{ ...price(MUG, 'Кружка керамическая 300 мл', 200), exact: false }],
    };
    const hosts = Object.keys(answers);
    const world = await buildDiscoveryWorld({
      hitsBySearch: [hosts.map((host) => hit(host, host.split('.')[0] ?? host, 'Товары оптом'))],
      pages: sitePages(
        Object.fromEntries(hosts.map((host) => [host, 'Главная. Товары. Москва 495 1112233'])),
      ),
    });
    await world.deps.requests.save(request);
    world.deps.webEnricher = new MemoryWebCandidateEnricher((page) => ({
      city: 'Москва',
      prices: answers[new URL(page.url).hostname] ?? [],
    }));
    const input = { requestId: REQUEST_ID };
    const context = employeeContext();
    await searchKnowledgeSuppliers.execute(input, world.deps, context);
    await searchWeb.execute(input, world.deps, context);
    const { version } = await buildShortlist.execute(input, world.deps, context);
    await askManagerToChoose.execute({ requestId: REQUEST_ID, version }, world.deps, context);
    return sentTexts(world.deps).join('\n');
  }

  test('Santorini и Арктика - тот же товар и выше похожей кружки', async () => {
    const out = await text();
    const blocks = out.split('[B]').slice(1);
    const blockOf = (name: string): string => blocks.find((item) => item.includes(name)) ?? '';
    expect(blockOf('gifts')).toContain('Есть тот же товар');
    expect(blockOf('gifton')).toContain('Есть тот же товар');
    expect(blockOf('like')).not.toContain('Есть тот же товар');
    const at = (name: string): number => out.indexOf(`Поставщик: ${name}`);
    expect(at('like')).toBeGreaterThan(Math.max(at('gifts'), at('gifton')));
  });
});
