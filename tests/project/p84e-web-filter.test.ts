import { beforeEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

import { parseYandexXml } from '@business-ai/adapters';
import type { WebSearchHit } from '@business-ai/core';
import { refineWebHits } from '../../src/agents/order-calc/web-hits';
import type { WebFound } from '../../src/agents/order-calc/web-enrichment';
import {
  EXTRA_MARKETPLACE_ENV,
  isMarketplaceSite,
  parseExtraMarketplaceDomains,
} from '../../src/kit/domain/marketplace-sites';
import type { PurchaseRequest } from '../../src/kit/domain/models';
import {
  WEB_HITS_PER_DOMAIN_MAX,
  WEB_SELECT_LEGACY_MAX_HITS,
  WEB_SUMMARY_MAX_HITS,
  selectWebHits,
} from '../../src/web-hit-select';
import { CTX } from '../agents/support';
import { ORDER_REQUEST, buildOrderDeps, type OrderTestDeps } from '../agents/order-support';

/**
 * .84 (E): отбор хитов широкой выдачи (до 100 на запрос) до сводки: мусорные домены, не больше
 * двух хитов с домена (товарный и каталог), предел входа сводки. Данные синтетические, плюс
 * снимок выдачи Яндекса S2 (tests/fixtures/p84-yandex-s2-100).
 */

const TRAITS = ['чёрный цвет', '700 мл'];
const REQUEST: PurchaseRequest = {
  ...ORDER_REQUEST,
  items: [
    { name: 'термокружка', unit: 'шт', criteria: { colors: ['чёрный'], volumesMl: [700] } },
  ],
};
const FIXTURE_DIR = 'tests/fixtures/p84-yandex-s2-100';
const FIXTURE_QUERIES = 6;
const PRODUCT_URL = 'https://rusarctica.ru/product/708-700s-termos-butylka-chernyy/';
const CATALOG_URL = 'https://rusarctica.ru/catalog/termokruzhki/';

/** Оценка места в выдаче, как в источнике: первый = 1, дальше убывает. */
const rankScore = (index: number, total: number): number => (total - index) / total;

/** Выдача одного запроса -> хиты с оценкой места. */
function found(hits: readonly WebSearchHit[]): WebFound[] {
  return hits.map((hit, index) => ({
    candidate: { name: hit.title, reference: hit.url, score: rankScore(index, hits.length) },
    hit,
  }));
}

/** Число хитов по регистрируемым доменам (по последним двум меткам хоста). */
function perDomain(list: readonly WebFound[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const { hit } of list) {
    const domain = new URL(hit.url).hostname.split('.').slice(-2).join('.');
    counts.set(domain, (counts.get(domain) ?? 0) + 1);
  }
  return counts;
}

/** Заполнитель выдачи: уникальные домены `.test`, чтобы набрать объём больше прежнего. */
const filler = (count: number, from = 0): WebSearchHit[] =>
  Array.from({ length: count }, (_, index) => ({
    title: `Сайт ${from + index}`,
    url: `https://site${from + index}.test/`,
    snippet: 'Подарки оптом',
  }));

describe('мусорные домены', () => {
  test('площадки, агрегаторы и сервисы Яндекса режутся по домену и поддоменам', () => {
    const junk = [
      'https://www.ozon.ru/x', 'https://am.ozon.com/x', 'https://ozon.kz/x',
      'https://www.wildberries.ru/x', 'https://wildberries.am/x', 'https://market.yandex.ru/x',
      'https://uslugi.yandex.ru/x', 'https://reviews.yandex.ru/x', 'https://dzen.ru/x',
      'https://www.dns-shop.ru/x', 'https://dns-shop.kz/x', 'https://tiu.ru/x',
      'https://spb.pulscen.ru/x', 'https://satom.ru/x', 'https://satu.kz/x',
      'https://birmarket.az/x', 'https://beloptovik.ru/x', 'https://optmarkett.ru/x',
      'https://groupprice.ru/x', 'https://texprom.shop/x', 'https://megamarket.ru/x',
    ];
    for (const url of junk) expect(isMarketplaceSite(url)).toBe(true);
  });

  test('поставщики и похожие по имени домены не режутся', () => {
    const keep = [
      'https://sima-land.ru/x', 'https://galamart.ru/x', 'https://komus.ru/x',
      'https://posudamart.ru/x', 'https://gozon.ru/x', 'https://rusarctica.ru/x',
    ];
    for (const url of keep) expect(isMarketplaceSite(url)).toBe(false);
  });

  test('дополнение списка из переменной окружения', () => {
    expect(parseExtraMarketplaceDomains(' junk-one.ru, https://www.junk-two.com/a ,,')).toEqual(
      new Set(['junk-one.ru', 'junk-two.com']),
    );
    const before = process.env[EXTRA_MARKETPLACE_ENV];
    try {
      expect(isMarketplaceSite('https://junk-one.ru/x')).toBe(false);
      process.env[EXTRA_MARKETPLACE_ENV] = 'junk-one.ru';
      expect(isMarketplaceSite('https://shop.junk-one.ru/x')).toBe(true);
      expect(isMarketplaceSite('https://junk-one.ru.test/x')).toBe(false);
    } finally {
      if (before === undefined) delete process.env[EXTRA_MARKETPLACE_ENV];
      else process.env[EXTRA_MARKETPLACE_ENV] = before;
    }
  });
});

describe('selectWebHits', () => {
  test('выдача не больше прежнего объёма проходит без изменений', () => {
    const small = found([
      ...Array.from({ length: 5 }, (_, i) => ({
        title: `Страница ${i}`,
        url: `https://same.test/p${i}`,
        snippet: '',
      })),
      ...filler(WEB_SELECT_LEGACY_MAX_HITS - 5),
    ]);
    expect(small).toHaveLength(WEB_SELECT_LEGACY_MAX_HITS);
    expect(selectWebHits(small, TRAITS)).toEqual(small);
  });

  test('с домена не больше двух хитов', () => {
    const many: WebSearchHit[] = Array.from({ length: 30 }, (_, i) => ({
      title: `Термокружка ${i}`,
      url: `https://shop.test/p/${i}`,
      snippet: 'чёрная 700 мл',
    }));
    const picked = selectWebHits(found([...many, ...filler(60)]), TRAITS);
    expect(perDomain(picked).get('shop.test')).toBeLessThanOrEqual(WEB_HITS_PER_DOMAIN_MAX);
    expect(perDomain(picked).get('shop.test')).toBeGreaterThan(0);
  });

  test('страница товара 708-700S доходит вместе с каталогом, когда каталог выше', () => {
    const serp: WebSearchHit[] = [
      { title: 'Термокружки оптом', url: CATALOG_URL, snippet: 'Каталог термокружек' },
      ...filler(40),
      { title: 'Гравировка', url: 'https://rusarctica.ru/gravirovka/', snippet: 'Услуга' },
      { title: 'Подарки', url: 'https://rusarctica.ru/gifts/', snippet: 'Корпоративные' },
      {
        title: 'Термокружка 0.7л серии 708 чёрная',
        url: PRODUCT_URL,
        snippet: 'цвет «черный», объем «0.7», цена 1 290 руб.',
      },
      ...filler(30, 100),
    ];
    const urls = selectWebHits(found(serp), TRAITS).map(({ hit }) => hit.url);
    expect(urls).toContain(PRODUCT_URL);
    expect(urls).toContain(CATALOG_URL);
    expect(urls.filter((url) => url.includes('rusarctica.ru'))).toHaveLength(2);
  });

  test('предел входа сводки 150 хитов, порядок по месту в выдаче', () => {
    const picked = selectWebHits(found(filler(400)), TRAITS);
    expect(picked).toHaveLength(WEB_SUMMARY_MAX_HITS);
    expect(picked[0]?.hit.url).toBe('https://site0.test/');
    const scores = picked.map((item) => item.candidate.score);
    expect([...scores].sort((a, b) => b - a)).toEqual(scores);
  });

  test('один адрес из разных запросов - один хит', () => {
    const twice = [...found(filler(40)), ...found(filler(40))];
    expect(selectWebHits(twice, TRAITS)).toHaveLength(40);
  });
});

describe('refineWebHits: мусор и дедуп вместе', () => {
  let deps: OrderTestDeps;
  beforeEach(async () => {
    deps = await buildOrderDeps();
    deps.webClassifier = undefined;
  });

  test('мусор отсечён до сводки, с домена не больше двух ссылок', async () => {
    const serp: WebSearchHit[] = [
      { title: 'Озон', url: 'https://www.ozon.ru/t', snippet: 'чёрная 700 мл' },
      { title: 'Маркет', url: 'https://market.yandex.ru/t', snippet: 'чёрная 700 мл' },
      { title: 'Пульс', url: 'https://spb.pulscen.ru/t', snippet: 'чёрная 700 мл' },
      { title: 'Каталог', url: CATALOG_URL, snippet: 'Каталог' },
      { title: 'Термокружка 700 мл чёрная', url: PRODUCT_URL, snippet: '1 290 руб.' },
      { title: 'Ещё', url: 'https://rusarctica.ru/product/other/', snippet: 'Термос' },
      ...filler(70),
    ];
    const refined = await refineWebHits(deps, CTX, REQUEST, found(serp));
    const refs = [...refined.primary.map((item) => item.candidate.reference),
      ...refined.extras.map((item) => item.reference)].filter(
      (url): url is string => url !== undefined,
    );
    expect(refs.some((url) => /ozon|market\.yandex|pulscen/u.test(url))).toBe(false);
    const rusarctica = refs.filter((url) => url.includes('rusarctica.ru'));
    expect(rusarctica.sort()).toEqual([CATALOG_URL, PRODUCT_URL].sort());
  });
});

describe('снимок выдачи Яндекса S2 (6 запросов по 100 хитов)', () => {
  /** Хиты запроса из снимка: ответ API как есть, `rawData` - XML в base64. */
  function fixtureFound(index: number): WebFound[] {
    const body = JSON.parse(readFileSync(`${FIXTURE_DIR}/q${index}.json`, 'utf8')) as {
      rawData: string;
    };
    const docs = parseYandexXml(Buffer.from(body.rawData, 'base64').toString('utf8'));
    return found(
      docs.map((doc) => ({
        title: doc.title,
        url: doc.url,
        snippet: [doc.headline, ...doc.passages].join(' '),
      })),
    );
  }

  test('H: город заявки - хиты с городом в сниппете проходят предел 150 раньше прочих', () => {
    const total = 413;
    const cityCount = 30;
    const hits = (from: number, count: number, snippet: string): WebSearchHit[] =>
      Array.from({ length: count }, (_, i) => ({
        title: `Сайт ${from + i}`,
        url: `https://site${from + i}.test/`,
        snippet,
      }));
    // Хиты с городом - в хвосте выдачи, за пределом 150.
    const list = found([
      ...hits(0, total - cityCount, 'Подарки оптом'),
      ...hits(total - cityCount, cityCount, 'Сувениры в Екатеринбурге на заказ'),
    ]);
    const withCity = (picked: readonly WebFound[]): number =>
      picked.filter(({ hit }) => hit.snippet.includes('Екатеринбурге')).length;
    const before = selectWebHits(list, TRAITS);
    expect(withCity(before)).toBe(0);
    const picked = selectWebHits(list, TRAITS, 'Екатеринбург');
    expect(picked).toHaveLength(WEB_SUMMARY_MAX_HITS);
    expect(withCity(picked)).toBe(cityCount);
    // Порядок выдачи сводке прежний: по оценке места.
    const scores = picked.map(({ candidate }) => candidate.score);
    expect(scores).toEqual([...scores].sort((a, b) => b - a));
    // Город в заголовке и в адресе тоже считается; без города поведение прежнее.
    expect(selectWebHits(list, TRAITS, undefined)).toEqual(before);
    expect(selectWebHits(list, TRAITS, '')).toEqual(before);
  });

  test('мусор отсечён, с домена до двух хитов, товар Русарктики на месте, не больше 150', () => {
    const all = Array.from({ length: FIXTURE_QUERIES }, (_, i) => fixtureFound(i + 1)).flat();
    const usable = all.filter(({ hit }) => !isMarketplaceSite(new URL(hit.url).hostname));
    expect(usable.length).toBeLessThan(all.length);
    const picked = selectWebHits(usable, TRAITS);
    expect(picked.length).toBeLessThanOrEqual(WEB_SUMMARY_MAX_HITS);
    expect(picked.length).toBeLessThan(usable.length);
    for (const count of perDomain(picked).values()) {
      expect(count).toBeLessThanOrEqual(WEB_HITS_PER_DOMAIN_MAX);
    }
    expect(picked.some(({ hit }) => /ozon|wildberries|market\.yandex|dzen/u.test(hit.url))).toBe(
      false,
    );
    expect(picked.map(({ hit }) => hit.url)).toContain(PRODUCT_URL);
  });
});
