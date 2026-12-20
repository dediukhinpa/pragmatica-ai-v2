import { describe, expect, test } from 'bun:test';

import { askManagerToChoose } from '../../src/agents/order-calc/ask-manager-to-choose';
import { buildShortlist } from '../../src/agents/order-calc/build-shortlist';
import { searchKnowledgeSuppliers, searchWeb } from '../../src/agents/order-calc/search-sources';
import { webPricesFields } from '../../src/agents/order-calc/web-enrichment';
import { MemoryWebCandidateEnricher } from '../../src/kit/adapters/memory/web-candidate-model';
import type { PurchaseRequest } from '../../src/kit/domain/models';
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
      expect(webPrices).toHaveLength(2);
      for (const sample of webPrices ?? []) {
        expect(sample.similar).toBe(true);
        expect(sample.approximate).toBe(true);
        expect(sample.gradeReason).toBeDefined();
      }
    });
  }

  test('контроль: «Брелок-обвес» - тот же товар, «Подвеска» для подвесов - похожий', () => {
    const { webPrices } = webPricesFields(facts(...CONTROL), POSITIONS);
    const byItem = new Map((webPrices ?? []).map((sample) => [sample.item, sample]));
    expect(byItem.get('обвесы')?.similar).toBeUndefined();
    expect(byItem.get('подвесы')?.similar).toBe(true);
  });

  test('синоним не пропадает: «Худи» при «толстовки» остаётся в списке как похожий', () => {
    const { webPrices } = webPricesFields(facts(price('толстовки', 'Худи оверсайз', 1500)), [
      'толстовки',
    ]);
    expect(webPrices).toHaveLength(1);
    expect(webPrices?.[0]?.similar).toBe(true);
  });

  test('«Подвеска» близка одной позиции: «тот же» запрещён и по другой', () => {
    const { webPrices } = webPricesFields(
      facts(price('обвесы', 'Подвеска «клык белый»', 59.85)),
      POSITIONS,
    );
    expect(webPrices?.[0]?.similar).toBe(true);
  });
});

describe('весь путь: поиск в интернете, шорт-лист, текст списка', () => {
  const request: PurchaseRequest = {
    ...ORDER_REQUEST,
    items: POSITIONS.map((name) => ({ name, quantity: 100, unit: 'шт' })),
  };

  async function listText(): Promise<string> {
    const all = { ...SITES, 'adverti.test': CONTROL };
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
