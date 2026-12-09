import { describe, expect, test } from 'bun:test';
import {
  createToolContext,
  type Embedder,
  type ToolContext,
  type WebPageReadOutcome,
  type WebPageReader,
} from '@business-ai/core';

import {
  DIGEST_PICK_MAX,
  DIGEST_V2_INPUT_MAX_CHARS,
  SITE_CACHE_TTL_MS,
  SiteDigestCache,
  SiteDigestSchemeV2,
  chunkLines,
  contentLines,
  digestPagesOf,
  selectChunks,
  templateLines,
  type DigestPagePickInput,
} from '../../src/supplier-digest-v2';
import { DIGEST_SOURCES_MAX, DIGEST_SOURCE_MAX_CHARS } from '../../src/supplier-digest';
import { htmlToLines } from '../../src/site-page-text';

/*
 * Схема v2 чтения сайта для сводки (patch-140): карта сайта, выбор страниц, вырезка шаблона,
 * куски по разделам, второй проход и кэш. Сайт синтетический, читатель - подделка в памяти.
 */

const HOST = 'kruzhki-opt.test';
const ORIGIN = `https://${HOST}`;
const QUERY = 'кружки с логотипом, 300 шт';
const MENU: readonly [string, string][] = [
  ['/', 'Главная'],
  ['/catalog/posuda/kruzhki/', 'Каталог'],
  ['/akcii/', 'Акции'],
  ['/about/', 'Контакты'],
];
const FOOTER = 'Минимальный тираж нанесения 50 штук, работаем по предоплате 100 процентов.';
const ABOUT = 'Компания занимается производством сувенирной продукции с 2010 года.';
const PRICE = 'Кружка керамическая белая 330 мл от 150 руб. за штуку';
const ACTION = 'Акция месяца: скидка 10% на нанесение при заказе от 300 штук.';
const TECH = 'Нанесение логотипа: деколь, сублимация, лазерная гравировка на своём оборудовании.';
const DELIVERY = 'Срок изготовления тиража 7 рабочих дней после согласования макета.';
const NEWS = 'Новости компании и события отрасли за прошлый месяц и год.';

/** Страница сайта: меню ссылками, свой текст, подвал. */
function page(body: string, links: readonly [string, string][] = [], footer = FOOTER): string {
  const menu = MENU.map(([href, text]) => `<a href="${href}">${text}</a>`).join(' ');
  const own = links.map(([href, text]) => `<li><a href="${href}">${text}</a></li>`).join('');
  return (
    `<html><head><title>t</title></head><body><div class="top">${menu}</div>` +
    `<ul>${own}</ul><main><p>${body}</p></main><footer><p>${footer}</p></footer></body></html>`
  );
}

const HOME_LINKS: [string, string][] = [
  ['/catalog/posuda/kruzhki/', 'Кружки с логотипом'],
  ['/akcii/', 'Акции'],
  ['/about/', 'О компании'],
  ['/nanesenie/', 'Нанесение логотипа'],
  ['/dostavka-i-oplata/', 'Доставка и оплата'],
  ['/news/', 'Новости'],
  ['/cart/', 'Корзина'],
];

/** Синтетический сайт: адрес -> разметка. */
function siteHtml(): Map<string, string> {
  return new Map([
    [`${ORIGIN}/`, page(ABOUT, HOME_LINKS)],
    [`${ORIGIN}/catalog/posuda/kruzhki/`, page(PRICE)],
    [`${ORIGIN}/akcii/`, page(ACTION)],
    [`${ORIGIN}/about/`, page(ABOUT)],
    [`${ORIGIN}/nanesenie/`, page(TECH)],
    [`${ORIGIN}/dostavka-i-oplata/`, page(DELIVERY)],
    [`${ORIGIN}/news/`, page(NEWS)],
    [`${ORIGIN}/hit/`, page(PRICE)],
  ]);
}

/** Подделка читателя: `readUrl` отдаёт разметку, неизвестный адрес - сбой чтения. */
class FakeReader implements WebPageReader {
  readonly calls: string[] = [];

  constructor(private readonly pages: Map<string, string>) {}

  async readSite(): Promise<WebPageReadOutcome> {
    throw new Error('readSite не нужен схеме v2');
  }

  async readUrl(url: string): Promise<WebPageReadOutcome> {
    this.calls.push(url);
    const html = this.pages.get(url);
    const usage = { reads: 1, sourceDomains: [HOST], estimatedCostUsd: 0 };
    if (html === undefined) {
      return {
        status: 'failed',
        pages: [],
        failureCode: 'http_error',
        errorCodes: ['http_error'],
        interrupted: false,
        usage,
      };
    }
    return {
      status: 'ok',
      pages: [{ url, text: 'текст платформы', html }],
      errorCodes: [],
      interrupted: false,
      usage,
    };
  }
}

function context(signal?: AbortSignal): ToolContext {
  return createToolContext({
    threadId: 'order-calc/u-1',
    agentId: 'order-calc',
    operationId: 'op-v2',
    initiator: { kind: 'user', userId: 'u-1' },
    ...(signal === undefined ? {} : { signal }),
  });
}

interface Run {
  reader: FakeReader;
  events: Array<[string, Record<string, string | number | boolean>]>;
  scheme: SiteDigestSchemeV2;
}

function setup(
  options: {
    pages?: Map<string, string>;
    sitemap?: Map<string, string>;
    picker?: (input: DigestPagePickInput) => Promise<number[]>;
    embedder?: Embedder;
    cache?: SiteDigestCache;
  } = {},
): Run {
  const reader = new FakeReader(options.pages ?? siteHtml());
  const events: Run['events'] = [];
  const scheme = new SiteDigestSchemeV2({
    sitemapReader: options.sitemap === undefined ? undefined : new FakeReader(options.sitemap),
    picker:
      options.picker === undefined ? undefined : { pickPages: (input) => options.picker!(input) },
    embedder: options.embedder,
    cache: options.cache,
    log: (event, fields) => events.push([event, fields]),
  });
  return { reader, events, scheme };
}

const joined = (pages: readonly { text: string }[]): string =>
  pages.map((item) => item.text).join('\n');

describe('своя очистка текста страницы', () => {
  test('атрибуты со знаком > и разметкой внутри кавычек не попадают в текст', () => {
    const html =
      '<div class="card" data-itemTitle="<span>Кружка</span> > 300"><b>Кружка</b> от 150 руб.' +
      '</div><p>Второй&nbsp;абзац &laquo;текст&raquo;</p><script>var x = "<p>скрипт</p>";</script>';
    const lines = htmlToLines(html).map((line) => line.text);
    expect(lines).toEqual(['Кружка от 150 руб.', 'Второй абзац «текст»']);
    expect(lines.join(' ')).not.toMatch(/data-|<|span|скрипт/u);
  });

  test('строка из одних подписей ссылок помечена, ячейки таблицы - одна строка', () => {
    const html =
      '<div><a href="/a">Толстовки</a> <a href="/b">Термокружки</a></div>' +
      '<table><tr><td>Деколь</td><td>Тираж от 36</td><td>Цена 200</td></tr></table>' +
      '<p>Текст и <a href="/c">ссылка</a></p>';
    expect(htmlToLines(html)).toEqual([
      { text: 'Толстовки Термокружки', link: true },
      { text: 'Деколь Тираж от 36 Цена 200', link: false },
      { text: 'Текст и ссылка', link: false },
    ]);
  });
});

describe('короткий блок - одна строка', () => {
  test('карточка товара склеена целиком, длинный блок - по строкам', () => {
    const card =
      '<div class="card"><div>Кружка белая</div><div>Цена</div><div>161 р.</div>' +
      '<div>Под заказ</div></div>';
    const long = `<div><p>${ABOUT}</p><p>${TECH}</p><p>${DELIVERY}</p></div>`;
    expect(htmlToLines(card + long).map((line) => line.text)).toEqual([
      'Кружка белая Цена 161 р. Под заказ',
      ABOUT,
      TECH,
      DELIVERY,
    ]);
  });
});

describe('вырезка шаблонного текста', () => {
  test('короткая строка с числом и признаком скидки - один раз, и в списке ссылок', () => {
    const banner = { text: 'Скидка 10% на первый заказ', link: true };
    const one = [{ text: 'Каталог', link: true }, banner, { text: ABOUT, link: false }];
    const two = [{ text: 'Каталог', link: true }, banner, { text: PRICE, link: false }];
    const template = templateLines([one, two]);
    const shown = new Set<string>();
    expect(contentLines(one, template, shown)).toEqual([banner.text, ABOUT]);
    expect(contentLines(two, template, shown)).toEqual([PRICE]);
    const menu = ['Кружки', 'Ручки', 'Скидки до 75%', 'Футболки', 'Ещё'].map((text) => ({
      text,
      link: true,
    }));
    expect(contentLines(menu, new Set())).toEqual(['Скидки до 75%']);
  });

  test('пункт меню на двух страницах вырезан везде, длинный подвал оставлен один раз', () => {
    const one = [
      { text: 'Каталог', link: true },
      { text: FOOTER, link: false },
      { text: ABOUT, link: false },
    ];
    const two = [
      { text: 'Каталог', link: true },
      { text: FOOTER, link: false },
      { text: PRICE, link: false },
    ];
    const template = templateLines([one, two]);
    const shown = new Set<string>();
    expect(contentLines(one, template, shown)).toEqual([FOOTER, ABOUT]);
    expect(contentLines(two, template, shown)).toEqual([PRICE]);
  });

  test('список ссылок вырезан, кроме цен и названий перед ценой', () => {
    const lines = ['Кружки', 'Ручки', 'Футболки', 'Кружка белая', 'от 150 руб.', 'Ещё'].map(
      (text, index) => ({ text, link: index !== 4 }),
    );
    expect(contentLines(lines, new Set())).toEqual(['Кружка белая', 'от 150 руб.']);
  });

  test('куски не длиннее предела и не теряют текст', () => {
    const lines = Array.from({ length: 30 }, (_, index) => `${ABOUT} Строка ${index}.`);
    const chunks = chunkLines(lines, 300);
    expect(chunks.every((chunk) => chunk.length <= 300)).toBe(true);
    expect(chunks.join('\n').split('\n')).toEqual(lines);
  });
});

describe('схема v2 целиком', () => {
  test('без модели: выдача и страницы под разделы по словам, меню не во входе', async () => {
    const run = setup();
    const pages = await run.scheme.readPages({ webPageReader: run.reader }, context(), {
      hitUrl: `${ORIGIN}/hit/`,
      query: QUERY,
    });
    const text = joined(pages);
    for (const fact of [PRICE, ACTION, TECH, DELIVERY, ABOUT, FOOTER]) expect(text).toContain(fact);
    // Пункты меню и подписи ссылок не идут во вход модели как содержание.
    const labels = [...MENU.map(([, label]) => label), 'Кружки с логотипом', 'Доставка и оплата'];
    for (const item of labels) expect(text.split('\n')).not.toContain(item);
    // Подвал - один раз, хотя стоит на каждой странице.
    expect(text.split(FOOTER)).toHaveLength(2);
    // Корзина страницей сводки не бывает; страница выдачи и главная читаются всегда.
    expect(run.reader.calls).not.toContain(`${ORIGIN}/cart/`);
    expect(run.reader.calls.slice(0, 2).sort()).toEqual([`${ORIGIN}/`, `${ORIGIN}/hit/`]);
    expect(pages.length).toBeLessThanOrEqual(DIGEST_SOURCES_MAX);
    expect(pages.every((item) => item.text.length <= DIGEST_SOURCE_MAX_CHARS)).toBe(true);
    expect(text.length).toBeLessThanOrEqual(DIGEST_V2_INPUT_MAX_CHARS);
    expect(run.events.find(([event]) => event === 'supplier_digest_pages')?.[1]).toMatchObject({
      picker: 'words',
      embed: 'off',
    });
    // В журнале только числа и коды, без адресов.
    expect(JSON.stringify(run.events)).not.toContain(HOST);
  });

  test('модель выбирает номера, чужой номер не читается, сбой - выбор по словам', async () => {
    let offered: DigestPagePickInput | undefined;
    const run = setup({
      picker: async (input) => {
        offered = input;
        const news = input.links.find((link) => link.url.endsWith('/news/'));
        return [news?.n ?? 1, 999];
      },
    });
    await run.scheme.readPages({ webPageReader: run.reader }, context(), {
      hitUrl: `${ORIGIN}/hit/`,
      query: QUERY,
    });
    expect(offered?.links.some((link) => link.url.endsWith('/cart/'))).toBe(false);
    expect(offered?.links.every((link) => !link.url.endsWith('/hit/'))).toBe(true);
    expect(run.reader.calls).toContain(`${ORIGIN}/news/`);
    // Один номер из списка: до минимума добирается словами.
    expect(run.reader.calls.length).toBeGreaterThanOrEqual(2 + 4);

    const failing = setup({
      picker: async () => {
        throw new Error('gateway');
      },
    });
    const pages = await failing.scheme.readPages({ webPageReader: failing.reader }, context(), {
      hitUrl: `${ORIGIN}/hit/`,
      query: QUERY,
    });
    expect(joined(pages)).toContain(ACTION);
    expect(failing.events.map(([event]) => event)).toContain('supplier_digest_pick_failed');
  });

  test('подпись ссылки с телефоном модели не уходит', async () => {
    const pages = siteHtml();
    pages.set(`${ORIGIN}/`, page(ABOUT, [...HOME_LINKS, ['/call/', 'Звоните +7 900 000-00-00']]));
    let offered: DigestPagePickInput | undefined;
    const run = setup({
      pages,
      picker: async (input) => {
        offered = input;
        return [1, 2, 3, 4];
      },
    });
    await run.scheme.readPages({ webPageReader: run.reader }, context(), {
      hitUrl: `${ORIGIN}/hit/`,
      query: QUERY,
    });
    expect(JSON.stringify(offered)).not.toContain('900 000');
  });

  test('отмена хода пробрасывается, а не глотается', async () => {
    const controller = new AbortController();
    const run = setup({
      picker: async () => {
        controller.abort(new Error('cancelled'));
        throw new Error('cancelled');
      },
    });
    await expect(
      run.scheme.readPages({ webPageReader: run.reader }, context(controller.signal), {
        hitUrl: `${ORIGIN}/hit/`,
        query: QUERY,
      }),
    ).rejects.toThrow();
  });

  test('карта из sitemap.xml: страница без ссылки с главной найдена и прочитана', async () => {
    const pages = siteHtml();
    pages.set(`${ORIGIN}/`, page(ABOUT));
    const sitemap = new Map([
      [
        `${ORIGIN}/sitemap.xml`,
        `<?xml version="1.0"?><urlset><url><loc>${ORIGIN}/akcii/</loc></url>` +
          '<url><loc>https://other.test/akcii/</loc></url></urlset>',
      ],
    ]);
    const run = setup({ pages, sitemap });
    const result = await run.scheme.readPages({ webPageReader: run.reader }, context(), {
      hitUrl: `${ORIGIN}/hit/`,
      query: QUERY,
    });
    expect(joined(result)).toContain(ACTION);
    expect(run.reader.calls).toContain(`${ORIGIN}/akcii/`);
    expect(run.reader.calls.some((url) => url.includes('other.test'))).toBe(false);
  });

  test('второй проход: раздел без кусков - ещё страницы по карте, один раз', async () => {
    // Без подвала: условия заказа есть только на странице доставки.
    const pages = new Map([...siteHtml()].map(([url]) => [url, '']));
    const bodies: Record<string, string> = {
      '/': ABOUT,
      '/catalog/posuda/kruzhki/': PRICE,
      '/akcii/': ACTION,
      '/about/': ABOUT,
      '/nanesenie/': TECH,
      '/dostavka-i-oplata/': DELIVERY,
      '/news/': NEWS,
      '/hit/': PRICE,
    };
    for (const [path, body] of Object.entries(bodies)) {
      pages.set(`${ORIGIN}${path}`, page(body, path === '/' ? HOME_LINKS : [], ''));
    }
    // Модель выбрала новости и «о компании»; до минимума добраны цены и акции.
    const run = setup({
      pages,
      picker: async (input) =>
        input.links
          .filter((link) => link.url.endsWith('/news/') || link.url.endsWith('/about/'))
          .map((link) => link.n),
    });
    const result = await run.scheme.readPages({ webPageReader: run.reader }, context(), {
      hitUrl: `${ORIGIN}/hit/`,
      query: 'кружки',
    });
    const stats = run.events.find(([event]) => event === 'supplier_digest_pages')?.[1];
    expect(stats?.['secondPass']).toBeGreaterThan(0);
    expect(run.reader.calls.filter((url) => url.endsWith('/dostavka-i-oplata/'))).toHaveLength(1);
    expect(joined(result)).toContain(DELIVERY);
    expect(joined(result)).toContain(TECH);
  });

  test('кэш по сайту: повтор в срок не читает заново, после срока - читает', async () => {
    let now = 0;
    const cache = new SiteDigestCache(() => now);
    const run = setup({ cache });
    const input = { hitUrl: `${ORIGIN}/hit/`, query: QUERY };
    const first = await run.scheme.readPages({ webPageReader: run.reader }, context(), input);
    const reads = run.reader.calls.length;
    const second = await run.scheme.readPages({ webPageReader: run.reader }, context(), input);
    expect(run.reader.calls).toHaveLength(reads);
    expect(second).toEqual(first);
    now = SITE_CACHE_TTL_MS;
    await run.scheme.readPages({ webPageReader: run.reader }, context(), input);
    expect(run.reader.calls.length).toBeGreaterThan(reads);
    expect(reads).toBeLessThanOrEqual(2 + DIGEST_PICK_MAX + 3);
  });

  test('эмбеддинги упорядочивают куски; сбой сервиса - слова и запись в журнал', async () => {
    const calls: string[] = [];
    const embedder: Embedder = {
      async embedQuery(text) {
        calls.push('query');
        return text.startsWith('Цены') ? [1, 0] : [0, 1];
      },
      async embedPassages(texts) {
        calls.push('passages');
        return texts.map((text) => (text.includes('руб') ? [1, 0] : [0, 1]));
      },
    };
    const run = setup({ embedder });
    const pages = await run.scheme.readPages({ webPageReader: run.reader }, context(), {
      hitUrl: `${ORIGIN}/hit/`,
      query: QUERY,
    });
    expect(calls).toContain('passages');
    expect(joined(pages)).toContain(PRICE);
    const broken = setup({
      embedder: {
        embedQuery: async () => [1],
        embedPassages: async () => {
          throw new Error('embeddings_unavailable');
        },
      },
    });
    const fallback = await broken.scheme.readPages({ webPageReader: broken.reader }, context(), {
      hitUrl: `${ORIGIN}/hit/`,
      query: QUERY,
    });
    expect(joined(fallback)).toContain(PRICE);
    expect(broken.events.map(([event]) => event)).toContain('supplier_digest_embed_failed');
  });

  test('порядок кусков раздела: слова, затем своя страница, затем близость', () => {
    type Chunk = Parameters<typeof selectChunks>[0][number];
    const chunk = (
      text: string,
      role: Chunk['role'],
      words: number,
      similarity: number,
      page: number,
    ): Chunk => ({
      page,
      role,
      order: 0,
      text,
      words: new Map([['prices', words]]),
      similarity: new Map([['prices', similarity]]),
    });
    // Бюджет на один кусок: в сводку идёт лучший по разделу.
    const best = (chunks: Chunk[]): string | undefined =>
      selectChunks(chunks, 'x'.length + 1)[0]?.text;
    // Близость меньше единицы: больше слов раздела - выше, как бы ни была велика близость.
    expect(best([chunk('a', 'other', 1, 0.99, 0), chunk('b', 'other', 2, 0.01, 1)])).toBe('b');
    // Равные слова: выше кусок страницы выдачи (цены запроса - там).
    expect(best([chunk('a', 'other', 1, 0.5, 0), chunk('b', 'hit', 1, 0.5, 1)])).toBe('b');
    // Всё равно, кроме близости: выше ближе к разделу.
    expect(best([chunk('a', 'other', 1, 0.2, 0), chunk('b', 'other', 1, 0.8, 1)])).toBe('b');
  });

  test('у каждого раздела доля бюджета, остаток - по счёту до бюджета', () => {
    type Chunk = Parameters<typeof selectChunks>[0][number];
    const chunkOf = (section: 'prices' | 'risks', words: number, index: number): Chunk => ({
      page: 0,
      role: 'other',
      order: index,
      text: `${section}${index}`.padEnd(600, '.'),
      words: new Map([[section, words]]),
    });
    const prices = Array.from({ length: 20 }, (_, index) => chunkOf('prices', 10, index));
    const risks = chunkOf('risks', 1, 20);
    const budget = 6000;
    const picked = selectChunks([...prices, risks], budget);
    // Раздел с одним слабым куском не вытеснен сильным, остаток бюджета занят, а не пуст.
    expect(picked).toContain(risks);
    expect(picked).toHaveLength(Math.floor(budget / (risks.text.length + 1)));
  });

  test('страница длиннее предела источника - вторым источником, источников не больше 6', () => {
    type Chunk = Parameters<typeof digestPagesOf>[1][number];
    type Page = Parameters<typeof digestPagesOf>[0][number];
    const pageOf = (index: number): Page => ({ url: `${ORIGIN}/p${index}/`, lines: [], links: [] });
    const chunkOf = (page: number, order: number): Chunk => ({
      page,
      role: 'other',
      order,
      text: `p${page}c${order}`.padEnd(700, '.'),
      words: new Map([['prices', 1]]),
    });
    const long = Array.from({ length: 9 }, (_, order) => chunkOf(0, order));
    const sources = digestPagesOf([pageOf(0)], long);
    expect(sources.map((source) => source.url)).toEqual([`${ORIGIN}/p0/`, `${ORIGIN}/p0/#part-2`]);
    expect(sources.every((source) => source.text.length <= DIGEST_SOURCE_MAX_CHARS)).toBe(true);
    expect(sources.flatMap((source) => source.text.split('\n')).sort()).toEqual(
      long.map((chunk) => chunk.text).sort(),
    );
    const many = Array.from({ length: DIGEST_SOURCES_MAX + 1 }, (_, index) => index);
    const spread = digestPagesOf(
      many.map(pageOf),
      many.map((index) => chunkOf(index, 0)),
    );
    expect(spread).toHaveLength(DIGEST_SOURCES_MAX);
  });

  test('выдача на главную - главная читается один раз', async () => {
    const run = setup();
    await run.scheme.readPages({ webPageReader: run.reader }, context(), {
      hitUrl: `${ORIGIN}/`,
      query: QUERY,
    });
    expect(run.reader.calls.filter((url) => url === `${ORIGIN}/`)).toHaveLength(1);
  });

  test('негодный адрес выдачи и чужой сайт после редиректа - пусто, без исключений', async () => {
    const run = setup();
    expect(
      await run.scheme.readPages({ webPageReader: run.reader }, context(), {
        hitUrl: 'не адрес',
        query: QUERY,
      }),
    ).toEqual([]);
    expect(
      await run.scheme.readPages({ webPageReader: run.reader }, context(), {
        hitUrl: 'ftp://kruzhki-opt.test/',
        query: QUERY,
      }),
    ).toEqual([]);
  });
});
