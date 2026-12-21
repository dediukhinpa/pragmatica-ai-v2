import { describe, expect, test } from 'bun:test';
import type { WebSearchHit } from '@business-ai/core';

import { refineWebHits } from '../../src/agents/order-calc/web-hits';
import { webPricesFields, withQueryContext } from '../../src/agents/order-calc/web-enrichment';
import { MemoryWebHitClassifier } from '../../src/kit/adapters/memory/web-candidate-model';
import type { PurchaseRequest } from '../../src/kit/domain/models';
import { CTX } from '../agents/support';
import { ORDER_REQUEST, buildOrderDeps } from '../agents/order-support';

/**
 * R7-R9, R12 (.82). Сайты и адреса выдачи 09:43 20.12 восстановлены из состояния боя (названия и
 * ссылки). Заголовки и фрагменты в состоянии не сохранились: они собраны похожими и помечены
 * «собрано». Данные публичные, персональных нет.
 */

type Hit = WebSearchHit & { kind: 'real' | 'furniture' | 'tuning' | 'light' | 'build' | 'shop' };

function hit(kind: Hit['kind'], title: string, url: string, snippet: string): Hit {
  return { kind, title, url, snippet };
}

const HITS: Hit[] = [
  hit(
    'real',
    'Обвесы и брелоки оптом',
    'https://askstudio.ru/catalog/obvesy/',
    'Брелоки и обвесы для сувениров с логотипом (собрано)',
  ),

  hit(
    'real',
    'Брелоки, обвесы',
    'https://braslet-service.ru/breloki-obvesy/',
    'Производство обвесов для брелоков (собрано)',
  ),

  hit(
    'furniture',
    'Подвеска мебельная',
    'https://optoring.ru/mebelnaya-furnitura/podveski_mebelnue/',
    'Мебельная фурнитура оптом, подвеска шкафа (собрано)',
  ),

  hit(
    'furniture',
    'Подвес прямой 60х27',
    'https://furn-hang.test/podves/',
    'Подвес для навесного шкафа, фурнитура (собрано)',
  ),

  hit(
    'tuning',
    'Аэродинамический обвес',
    'https://tune-body.test/obves/',
    'Обвесы для автомобилей, тюнинг кузова (собрано)',
  ),

  hit(
    'light',
    'Светильник подвесной',
    'https://light-shop.test/podvesnye/',
    'Подвесные светильники для интерьера (собрано)',
  ),

  hit(
    'build',
    'Подвес для профиля',
    'https://stroy-krep.test/podves/',
    'Стройкрепёж: прямой подвес для профиля (собрано)',
  ),

];

const shop = hit(
  'shop',
  'Сувениры в розницу',
  'https://roznitsa.test/',
  'Магазин сувениров (собрано)',
);
const maker = hit(
  'real',
  'Фабрика сувениров',
  'https://fabrika.test/',
  'Производство на заказ (собрано)',
);

HITS.push(shop, maker);

/** Модель-двойник: смысл сувениров. Принимает только настоящие сайты, магазин отмечает типом. */
const sensibleModel = (input: { hits: { domain: string }[] }) => ({
  results: input.hits.map((hit) => {
    const found = HITS.find((item) => new URL(item.url).hostname.endsWith(hit.domain));
    return {
      domain: hit.domain,
      relevant: found?.kind === 'real' || found?.kind === 'shop',
      type: found?.kind === 'shop' ? 'магазин' : 'производитель',
    };
  }),
});

async function refined(request: PurchaseRequest, hits: readonly Hit[], model = sensibleModel) {
  const deps = await buildOrderDeps();
  deps.webClassifier = new MemoryWebHitClassifier(model);
  const found = hits.map((hit, i) => ({
    hit,
    candidate: { name: hit.title, reference: hit.url, score: 0.9 - i * 0.05 },
  }));
  return refineWebHits(deps, CTX, request, found);
}

const requestFor = (name: string, extra: Partial<PurchaseRequest['items'][number]> = {}) => ({
  ...ORDER_REQUEST,
  items: [{ ...(ORDER_REQUEST.items[0] as PurchaseRequest['items'][number]), name, ...extra }],
});

describe('R8: смысл сувениров, чужие значения слова в список не попадают', () => {
  const sensible = HITS.filter((hit) => hit.url.startsWith('https://') && hit.kind !== 'shop');
  for (const word of ['обвесы', 'подвесы', 'брелоки с обвесами']) {
    test(`позиция «${word}»: в списке только сувенирные сайты`, async () => {
      const out = await refined(requestFor(word), sensible);
      const kinds = out.primary.map((item) => HITS.find((h) => h.url === item.hit.url)?.kind);
      expect(kinds.length).toBeGreaterThan(0);
      expect(kinds.every((kind) => kind === 'real')).toBe(true);
    });
  }

  test('поисковый запрос получает опору «сувенирная продукция», если её нет', () => {
    const request = requestFor('обвесы');
    expect(withQueryContext(['обвесы оптом'], request)).toEqual([
      'обвесы оптом сувенирная продукция',
    ]);
    expect(withQueryContext(['купить пины сувенирные'], request)).toEqual([
      'купить пины сувенирные',
    ]);
    expect(withQueryContext(['ленты для бейджей'], request)).toEqual([
      'ленты для бейджей сувенирная продукция',
    ]);
  });

  test('только интернет или только город: город из критериев попадает в запрос', () => {
    const only = requestFor('шильды', { criteria: { city: 'Екатеринбург', webOnly: true } });
    expect(withQueryContext(['шильды оптом'], only)[0]).toContain('Екатеринбург');
    const plain = requestFor('шильды', { criteria: { city: 'Екатеринбург' } });
    expect(withQueryContext(['шильды оптом'], plain)[0]).not.toContain('Екатеринбург');
  });
});

describe('R9: строка из интернета проходит сверку предмета', () => {
  test('цена с названием другого предмета с той же основой - только похожий товар', () => {
    // «Подвеска мебельная» при «подвесы» (узкая группа) снята совсем (D35), см. p82-s3h-web.
    for (const [position, offer] of [['магниты', 'Магнитола автомобильная']] as const) {
      const fields = webPricesFields(
        { prices: [{ item: position, offer, amount: 100, currency: 'RUB' }] },
        [position],
      );
      expect(fields.webPrices?.[0]?.similar).toBe(true);
      expect(fields.webPrices?.[0]?.approximate).toBe(true);
    }
  });

  test('прилагательное вместо предмета - только похожий товар с подписью', () => {
    const fields = webPricesFields(
      { prices: [{ item: 'магниты', offer: 'Магнитная рамка', amount: 100, currency: 'RUB' }] },
      ['магниты'],
    );
    expect(fields.webPrices?.[0]?.similar).toBe(true);
    expect(fields.webPrices?.[0]?.approximate).toBe(true);
  });

  test('сам предмет остаётся точной ценой', () => {
    const fields = webPricesFields(
      {
        prices: [
          { item: 'подвесы', offer: 'Подвесы для брелоков', amount: 100, currency: 'RUB' },
        ],
      },
      ['подвесы'],
    );
    expect(fields.webPrices?.[0]?.similar).toBeUndefined();
  });

  const near = hit(
    'real',
    'Подвески сувенирные на заказ, производство',
    'https://podveski-fabrika.test/',
    'Производим сувенирные подвески с логотипом (собрано)',
  );
  const furniture = HITS.find((item) => item.title === 'Подвеска мебельная') as Hit;
  const verdictModel = (relevantOf: (url: string) => boolean) => (input: {
    hits: { domain: string }[];
  }) => ({
    results: input.hits.map((h) => ({
      domain: h.domain,
      relevant: relevantOf(h.domain),
      type: 'производитель',
    })),
  });

  test('близкое слово: отказ модели - убираем; relevant - остаётся похожим', async () => {
    const out = await refined(
      requestFor('подвесы'),
      [furniture, near],
      verdictModel((domain) => domain === 'podveski-fabrika.test'),
    );
    const titles = out.primary.map((item) => item.hit.title);
    expect(titles).toEqual([near.title]);
    // Остаётся «похожим»: подтверждённой по категории не считается.
    expect(out.primary[0]?.candidate.categoryConfirmed).toBeUndefined();
  });

  test('близкое слово без вердикта (модель не работает) - убираем', async () => {
    const out = await refined(requestFor('подвесы'), [furniture, near], () => {
      throw new Error('boom');
    });
    expect(out.primary).toEqual([]);
  });

  test('близкое слово, relevant у обоих: остаются оба, без подтверждения', async () => {
    const out = await refined(requestFor('подвесы'), [furniture, near], verdictModel(() => true));
    expect(out.primary).toHaveLength(2);
    expect(out.primary.every((item) => item.candidate.categoryConfirmed === undefined)).toBe(true);
  });
});

describe('R12: просят изготовителя - производитель выше магазина', () => {
  for (const name of ['брелоки', 'шоппер', 'ежедневники']) {
    test(`«${name}»: магазин, шедший первым в выдаче, уходит ниже и не подтверждён`, async () => {
      const out = await refined(requestFor(name, { makerAsk: true }), [shop, maker]);
      expect(out.primary.map((item) => item.hit.url)).toEqual([maker.url, shop.url]);
      expect(out.primary[1]?.candidate.categoryConfirmed).toBeUndefined();
      expect(out.primary[0]?.candidate.categoryConfirmed).toBe(true);
    });
  }
});

describe('R12: вес типа сайта при просьбе изготовителя', () => {
  test('магазин с лучшим местом в выдаче уступает производителю с худшим', async () => {
    const deps = await buildOrderDeps();
    deps.webClassifier = new MemoryWebHitClassifier(sensibleModel);
    const found = [
      { hit: shop, candidate: { name: shop.title, reference: shop.url, score: 0.95 } },
      { hit: maker, candidate: { name: maker.title, reference: maker.url, score: 0.5 } },
    ];
    const asked = await refineWebHits(deps, CTX, requestFor('брелоки', { makerAsk: true }), found);
    expect(asked.primary.map((item) => item.hit.url)).toEqual([maker.url, shop.url]);
    // Без просьбы изготовителя тот же магазин остаётся выше: вес типа меньше.
    const plain = await refineWebHits(deps, CTX, requestFor('брелоки'), found);
    expect(plain.primary.map((item) => item.hit.url)).toEqual([shop.url, maker.url]);
  });
});

describe('R7: отказы не теряются, непроверенное не подтверждено', () => {
  test('первый ответ отверг 3 из 6, повтор упал: отказы остаются', async () => {
    let call = 0;
    const hits: Hit[] = HITS.slice(0, 6).map((h, i) => ({
      ...h,
      url: `https://s${i}.test/`,
      title: `Сайт ${i}`,
    }));
    const out = await refined(requestFor('обвесы'), hits, (input) => {
      if (call++ > 0) throw new Error('boom');
      return {
        results: input.hits.slice(0, 3).map((hit, i) => ({
          domain: hit.domain,
          relevant: i >= 3,
          type: 'производитель',
        })),
      };
    });
    // Три вердикта получены (все отказы), по остальным подтверждения нет: в список не идёт никто.
    expect(out.primary).toEqual([]);
  });

  test('классификатор не работает вовсе: чужие сайты не возвращаются (D20)', async () => {
    // Выдача с автотюнингом, мебельной фурнитурой и настоящими сайтами: ни одного не показываем.
    const out = await refined(requestFor('обвесы'), HITS, () => {
      throw new Error('boom');
    });
    expect(out.primary).toEqual([]);
    expect(out.extras).toEqual([]);
    expect(out.checkFailed).toBe(true);
  });
});
