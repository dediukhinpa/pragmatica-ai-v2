import { describe, expect, test } from 'bun:test';
import { MemoryWebPageReader } from '@business-ai/adapters';
import { WebSearchLimiter } from '@business-ai/core';
import type { WebPage, WebSearchHit } from '@business-ai/core';
import type { IndustrySitesSettings } from '../../src/agents/order-calc/deps';
import {
  fragmentsAbout,
  mentionsCompany,
  parseIndustryDomains,
  readIndustryPages,
  type IndustryTarget,
} from '../../src/supplier-industry-sites';
import {
  INN_ALPHA,
  INN_BETA,
  buildDiscoveryWorld,
  employeeContext,
  hit,
  type DiscoveryWorld,
} from './supplier-discovery-support';

/**
 * Отраслевые сайты (доработки 01.12.2026, п.4): привязка текста к поставщику, отсев сайтов и
 * пределы платных запросов. Данные синтетические, в интернет тесты не ходят.
 */

const ELKA = 'elka-opt.test';
const PORTAL = 'otrasl.test';
const NEWS = 'igrushki-news.test';
const TARGET: IndustryTarget = {
  name: 'ООО «Ёлка-Опт»',
  nameConfirmed: true,
  inn: INN_ALPHA,
  domain: ELKA,
  query: 'ёлочные игрушки',
};
const ABOUT = `Ёлка-Опт производит игрушки из стекла. ИНН ${INN_ALPHA}.`;

function settings(patch: Partial<IndustrySitesSettings> = {}): IndustrySitesSettings {
  return {
    domains: [],
    searchesPerSupplier: 2,
    searchesPerCall: 10,
    pagesPerSupplier: 2,
    ...patch,
  };
}

/** Мир с выдачей поисков и страницами по точному адресу. */
async function worldWith(
  hits: readonly (readonly WebSearchHit[])[],
  pages: Record<string, string>,
  patch: Partial<IndustrySitesSettings> = {},
): Promise<DiscoveryWorld> {
  const world = await buildDiscoveryWorld({ hitsBySearch: hits });
  const byUrl: Record<string, WebPage> = Object.fromEntries(
    Object.entries(pages).map(([url, text]) => [url, { url, text }]),
  );
  world.reader = new MemoryWebPageReader({}, byUrl);
  world.deps.webPageReader = world.reader;
  world.deps.industrySites = settings(patch);
  return world;
}

async function read(world: DiscoveryWorld, searchesLeft = 10, target = TARGET) {
  const budget = { searchesLeft };
  const pages = await readIndustryPages(world.deps, employeeContext(), target, budget);
  return { pages, budget };
}

describe('список отраслевых сайтов', () => {
  test('берутся домены, отбрасываются маркетплейсы, порталы, IP, порты и мусор', () => {
    const raw = [
      'https://www.otrasl.test/news', 'otrasl.test', 'igrushki-news.test',
      'ozon.ru', 'checko.ru', 'yandex.ru',
      '127.0.0.1', 'http://otrasl.test:8080', 'http://user:pass@otrasl.test', 'localhost',
      'file:///etc/passwd', 'не сайт',
    ];
    expect(parseIndustryDomains(raw)).toEqual({ domains: [PORTAL, NEWS], rejected: 9 });
    expect(parseIndustryDomains([])).toEqual({ domains: [], rejected: 0 });
  });
});

describe('привязка текста к поставщику', () => {
  test('нужен ИНН или домен поставщика на странице, одного названия мало', () => {
    expect(fragmentsAbout('Ёлка-Опт производит игрушки из стекла.', TARGET)).toBe('');
    expect(fragmentsAbout(ABOUT, TARGET)).toContain('производит игрушки');
    const bySite = `Елка Опт производит игрушки из стекла. Сайт: www.${ELKA}`;
    expect(fragmentsAbout(bySite, { ...TARGET, inn: undefined })).toContain('производит');
  });

  test('похожий домен и ИНН внутри длинного числа привязкой не считаются', () => {
    const text = 'Ёлка-Опт производит игрушки из стекла. ';
    for (const tail of [`my-${ELKA}`, `${ELKA}.example`, `1${INN_ALPHA}`, `${INN_ALPHA}99`]) {
      expect(fragmentsAbout(text + tail, TARGET)).toBe('');
    }
  });

  test('компании с более длинным или похожим названием не смешиваются', () => {
    const others = [
      'Ёлка-Опт Плюс закрыла производство из-за долгов.',
      'Новая Ёлка-Опт судится с покупателями.',
      'Ёлка-Опт-Юг не платит по счетам.',
      '«Ёлка-Опт» Групп банкрот.',
      'Мега-Ёлка-Опт закрыта.',
    ];
    const text = [...others, ABOUT].join('\n');
    expect(fragmentsAbout(text, TARGET)).toBe('Ёлка-Опт производит игрушки из стекла.');
  });

  test('сведения за ИНН другой компании и далеко от привязки не берутся', () => {
    const foreign = `${ABOUT}\nДругая фирма, ИНН ${INN_BETA}.\nЁлка-Опт банкрот.`;
    expect(fragmentsAbout(foreign, TARGET)).not.toContain('банкрот');
    const far = `${ABOUT}\n${'Прочие новости рынка.\n'.repeat(80)}Ёлка-Опт банкрот.`;
    expect(fragmentsAbout(far, TARGET)).not.toContain('банкрот');
  });

  test('название сравнивается целиком: «Ёлка» не «Ёлка-Опт»', () => {
    const text = `Ёлка банкрот.\n${ABOUT}`;
    expect(fragmentsAbout(text, TARGET)).toBe('Ёлка-Опт производит игрушки из стекла.');
  });

  test('слишком короткое название не ищется', () => {
    const short = { ...TARGET, name: 'Бор' };
    expect(fragmentsAbout(`Бор производит доски. ИНН ${INN_ALPHA}`, short)).toBe('');
  });
});

describe('название на странице и пустой домен', () => {
  test('пустой домен привязкой не служит', () => {
    const noKeys = { ...TARGET, inn: undefined, domain: '' };
    expect(fragmentsAbout(ABOUT, noKeys)).toBe('');
    expect(fragmentsAbout(`${ABOUT} Сайт: ${ELKA}`, noKeys)).toBe('');
  });

  test('название на сайте ищется целиком, похожие компании не подходят', () => {
    expect(mentionsCompany('О нас: ООО «Ёлка-Опт», игрушки', TARGET.name)).toBe(true);
    for (const text of ['Ёлка, игрушки', 'Ёлка-Опт Плюс', 'Мега-Ёлка-Опт', '']) {
      expect([text, mentionsCompany(text, TARGET.name)]).toEqual([text, false]);
    }
    // Короткое название встречается в любом тексте.
    expect(mentionsCompany('Бор производит доски', 'Бор')).toBe(false);
  });
});

describe('поиск и чтение отраслевых сайтов', () => {
  const url = `https://${PORTAL}/elka`;

  test('выключено: ни поисков, ни чтений', async () => {
    const world = await worldWith([[hit(PORTAL, 'Обзор', '', '/elka')]], { [url]: ABOUT });
    delete world.deps.industrySites;
    expect((await read(world)).pages).toEqual([]);
    expect(world.searches).toEqual([]);
    expect(world.reader.urlCalls).toEqual([]);
  });

  test('сам выбирает сайт из выдачи: первый поиск общий, текст только о поставщике', async () => {
    const world = await worldWith([[hit(PORTAL, 'Обзор рынка', '', '/elka')]], {
      [url]: `${ABOUT}\nДругие компании рынка тоже растут.`,
    });
    const { pages } = await read(world);
    // Название целиком: без «Опт» запрос и привязка подошли бы любой «Ёлке».
    expect(world.searches).toEqual(['Ёлка-Опт ёлочные игрушки']);
    expect(pages).toEqual([{ url, text: 'Ёлка-Опт производит игрушки из стекла.' }]);
  });

  test('маркетплейс, реестр, портал, зарубежный сайт и сайт поставщика не читаются', async () => {
    const bad = [
      'https://www.ozon.ru/elka', 'https://checko.ru/company/elka-1', 'https://yandex.ru/elka',
      'https://elka.kz/', `https://shop.${ELKA}/`, 'ftp://otrasl.test/elka',
    ];
    const hits = bad.map((address) => ({ title: 'Ёлка-Опт', url: address, snippet: '' }));
    const pages = Object.fromEntries(bad.map((address) => [address, ABOUT]));
    const world = await worldWith([hits], pages);
    expect((await read(world)).pages).toEqual([]);
    expect(world.reader.urlCalls).toEqual([]);
  });

  test('по сайтам списка - site:-поиск, чужой домен в его выдаче не читается', async () => {
    const listed = `https://${PORTAL}/card`;
    const world = await worldWith(
      [[], [hit(NEWS, 'Ёлка-Опт'), hit(PORTAL, 'Ёлка-Опт', '', '/card')]],
      { [listed]: ABOUT, [`https://${NEWS}/`]: ABOUT },
      { domains: [PORTAL] },
    );
    expect((await read(world)).pages.map((page) => page.url)).toEqual([listed]);
    expect(world.searches[1]).toBe(`site:${PORTAL} Ёлка-Опт`);
    expect(world.reader.urlCalls).toEqual([listed]);
  });

  test('сайт самого поставщика в списке не даёт платного поиска', async () => {
    const world = await worldWith([[]], {}, { domains: [ELKA], searchesPerSupplier: 5 });
    await read(world);
    expect(world.searches).toHaveLength(1);
  });

  test('пределы: поисков на поставщика, остаток вызова и страниц не больше заданного', async () => {
    const hits = [PORTAL, NEWS, 'third.test'].map((host) => hit(host, 'Ёлка-Опт'));
    const domains = [PORTAL, NEWS, 'third.test', 'fourth.test'];
    const world = await worldWith([hits, hits, hits, hits, hits], {}, {
      domains,
      searchesPerSupplier: 3,
      pagesPerSupplier: 1,
    });
    const first = await read(world);
    expect(world.searches).toHaveLength(3);
    expect(first.budget.searchesLeft).toBe(7);
    expect(world.reader.urlCalls).toHaveLength(1);
    // .84 (Q4c): тот же запрос в ходе берётся из кэша хода, но остаток вызова списывается.
    const second = await read(world, 1);
    expect(world.searches).toHaveLength(3);
    expect(second.budget.searchesLeft).toBe(0);
    await read(world, 0);
    expect(world.searches).toHaveLength(3);
  });

  test('параллельные поставщики не превышают остаток вызова', async () => {
    const world = await worldWith([], {}, { domains: [PORTAL, NEWS], searchesPerSupplier: 3 });
    const budget = { searchesLeft: 4 };
    const run = () => readIndustryPages(world.deps, employeeContext(), TARGET, budget);
    await Promise.all([run(), run(), run()]);
    // .84 (Q4c): два домена - два платных поиска, остальные берутся из кэша хода.
    expect(world.searches).toHaveLength(2);
    expect(budget.searchesLeft).toBe(0);
  });

  test('неподтверждённое или короткое название: платных поисков нет', async () => {
    const world = await worldWith([[]], {}, { domains: [PORTAL] });
    await read(world, 10, { ...TARGET, nameConfirmed: false });
    await read(world, 10, { ...TARGET, name: 'Бор' });
    expect(world.searches).toEqual([]);
  });

  test('лимит сотрудника исчерпан: поиски вызова прекращаются, сбоя нет', async () => {
    const world = await worldWith([[]], {}, { domains: [PORTAL, NEWS], searchesPerSupplier: 3 });
    const { clock } = world.deps;
    world.deps.webSearchLimiter = new WebSearchLimiter({ clock, maxPerTurn: 1 });
    const { pages, budget } = await read(world);
    expect(pages).toEqual([]);
    expect(world.searches).toHaveLength(1);
    expect(budget.searchesLeft).toBe(0);
  });

  test('свои настройки вызова работают и без настроек сводки', async () => {
    const world = await worldWith([[hit(PORTAL, 'Обзор', '', '/elka')]], { [url]: ABOUT });
    delete world.deps.industrySites;
    const budget = { searchesLeft: 1 };
    const options = { settings: settings() };
    const pages = await readIndustryPages(
      world.deps, employeeContext(), TARGET, budget, options,
    );
    expect(pages).toHaveLength(1);
  });

  test('о лимите поисков и чтений вызывающий узнаёт, остальное не запрашивается', async () => {
    const hits = [hit(PORTAL, 'Обзор', '', '/elka'), hit(NEWS, 'Обзор')];
    const run = async (limiter: 'webSearchLimiter' | 'webUrlReadLimiter') => {
      const world = await worldWith([hits, hits], {}, { domains: [PORTAL, NEWS] });
      const { clock } = world.deps;
      world.deps[limiter] = new WebSearchLimiter({ clock, maxPerTurn: 1 });
      let limited = 0;
      const onLimited = (): void => {
        limited += 1;
      };
      const budget = { searchesLeft: 5 };
      await readIndustryPages(world.deps, employeeContext(), TARGET, budget, { onLimited });
      return { limited, reads: world.reader.urlCalls.length };
    };
    expect((await run('webSearchLimiter')).limited).toBe(1);
    expect(await run('webUrlReadLimiter')).toEqual({ limited: 1, reads: 1 });
  });

  test('страница, открывшаяся на другом сайте, не используется', async () => {
    const world = await worldWith([[hit(PORTAL, 'Обзор', '', '/elka')]], {});
    const moved: WebPage = { url: 'https://other.test/elka', text: ABOUT };
    world.deps.webPageReader = new MemoryWebPageReader({}, { [url]: moved });
    expect((await read(world)).pages).toEqual([]);
  });
});
