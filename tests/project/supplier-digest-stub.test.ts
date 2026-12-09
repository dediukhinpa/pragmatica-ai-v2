import { describe, expect, test } from 'bun:test';
import { createToolContext, type ToolContext, type WebPageReadHost } from '@business-ai/core';

import type { SupplierDigestSiteBlock } from '../../src/kit/ports/supplier-digest-scheme';
import { htmlToLines } from '../../src/site-page-text';
import {
  BLOCKED_SITE_CACHE_TTL_MS,
  DIGEST_READ_CANCELLED,
  DIGEST_V2_INPUT_MAX_CHARS,
  STUB_TEXT_MAX_CHARS,
  SiteDigestCache,
  SiteDigestSchemeV2,
  cancelAwareHost,
  contentLines,
  digestHostHash,
  siteBlockOfPages,
  stubSigns,
  templateLines,
  type DigestPagePickInput,
} from '../../src/supplier-digest-v2';
import {
  GIFT_FACTS,
  GIFT_HOST,
  GIFT_ORIGIN,
  GIFT_QUERY,
  GiftSiteReader,
  giftSitePages,
  giftSitemaps,
  spaShellHtml,
  stubHtml,
} from './digest-gift-site';

/*
 * Баг «pages 11, chunks 0» (patch-147): сайт с защитой от роботов на любой адрес отдаёт одну
 * короткую заглушку (в заголовке IP и время), вырезка повторов молча выбрасывала её со всех
 * страниц. Теперь заглушка узнаётся, чтения на сайт кончаются, событие и сводка говорят об этом.
 * Другие гипотезы (общий блок, списки, размер) - тесты, что настоящие страницы не теряются.
 * Сайт и заглушка вымышленные (IP из 192.0.2.0/24, зона .test).
 */

const CATALOG = `${GIFT_ORIGIN}/catalog/keramicheskie-kruzhki/`;
const MINUTE = 60_000;

type Fields = Record<string, string | number | boolean>;

function context(): ToolContext {
  return createToolContext({
    threadId: 'order-calc/u-1',
    agentId: 'order-calc',
    operationId: 'op-stub',
    initiator: { kind: 'user', userId: 'u-1' },
  });
}

interface Run {
  reader: GiftSiteReader;
  events: Array<[string, Fields]>;
  picks: DigestPagePickInput[];
  blocks: SupplierDigestSiteBlock[];
  read: (hitUrl?: string) => Promise<string>;
}

/** Схема v2 над синтетическим сайтом; выбор страниц - подделка «по подписи ссылки». */
function setup(
  options: {
    pages?: Map<string, string>;
    instead?: (url: string, call: number) => string | undefined;
    cache?: SiteDigestCache;
  } = {},
): Run {
  const reader = new GiftSiteReader(options.pages ?? giftSitePages(), options.instead);
  const events: Run['events'] = [];
  const picks: DigestPagePickInput[] = [];
  const blocks: SupplierDigestSiteBlock[] = [];
  const wanted = /кружки|нанесение|контакты|доставка/iu;
  const scheme = new SiteDigestSchemeV2({
    sitemapReader: new GiftSiteReader(giftSitemaps()),
    picker: {
      async pickPages(input) {
        picks.push(input);
        return input.links.filter((link) => wanted.test(link.title)).map((link) => link.n);
      },
    },
    cache: options.cache,
    log: (event, fields) => events.push([event, fields]),
  });
  const read = async (hitUrl = `${GIFT_ORIGIN}/`): Promise<string> => {
    const pages = await scheme.readPages({ webPageReader: reader }, context(), {
      hitUrl,
      query: GIFT_QUERY,
      onBlocked: (block) => blocks.push(block),
    });
    return pages.map((page) => `${page.url}\n${page.text}`).join('\n');
  };
  return { reader, events, picks, blocks, read };
}

const pagesEvent = (run: Run): Fields | undefined =>
  [...run.events].reverse().find(([event]) => event === 'supplier_digest_pages')?.[1];

describe('заглушка защиты от роботов', () => {
  test('одна заглушка на всех адресах: 2 чтения, blocked, без карты и выбора', async () => {
    let code = 4000;
    // Время в заголовке и номер в тексте меняются от запроса к запросу - это та же заглушка.
    const run = setup({ instead: (_url, call) => stubHtml(`19:05:1${call}`, (code += 7)) });
    const text = await run.read(CATALOG);
    expect(text).toBe('');
    expect(run.blocks).toEqual(['robots']);
    expect(run.reader.calls).toEqual([`${GIFT_ORIGIN}/`, CATALOG]);
    expect(run.picks).toEqual([]);
    expect(pagesEvent(run)).toMatchObject({
      hostHash: digestHostHash(GIFT_HOST),
      blocked: true,
      stubs: 2,
      pages: 0,
      chunks: 0,
      sources: 0,
    });
    expect(digestHostHash(GIFT_HOST)).toMatch(/^[0-9a-f]{12}$/u);
    expect(JSON.stringify(run.events)).not.toContain(GIFT_HOST);
  });

  test('защита включилась после главной: главная остаётся, чтения на сайт кончаются', async () => {
    const home = `${GIFT_ORIGIN}/`;
    const run = setup({ instead: (url) => (url === home ? undefined : stubHtml()) });
    const text = await run.read();
    expect(text).toContain(GIFT_FACTS.about);
    // Текст заглушки в сводку не идёт, хотя главная - настоящая.
    expect(text).not.toContain('Доступ ограничен');
    expect(run.blocks).toEqual(['robots']);
    // Главная, круг из трёх одновременных чтений и не больше одного, начатого до второй
    // заглушки; остальные выбранные, запасные и второй проход не читаются.
    expect(run.reader.calls.length).toBeLessThanOrEqual(5);
    expect(run.picks[0]?.links.length ?? 0).toBeGreaterThan(5);
    expect(pagesEvent(run)).toMatchObject({ blocked: true, stubs: 3 });
  });

  test('оболочка сайта на скриптах - shell, страниц нет', async () => {
    const run = setup({ instead: () => spaShellHtml() });
    expect(await run.read(CATALOG)).toBe('');
    expect(run.blocks).toEqual(['shell']);
    expect(run.reader.calls).toHaveLength(2);
    expect(pagesEvent(run)).toMatchObject({ blocked: true });
  });

  test('оболочка с меняющимся номером сеанса - та же оболочка (цифры не различаются)', async () => {
    const run = setup({
      instead: (_url, call) =>
        `<html><head><title>Подарки</title></head><body><p>Сеанс ${call * 7919}: включите ` +
        'JavaScript.</p></body></html>',
    });
    expect(await run.read(CATALOG)).toBe('');
    expect(run.blocks).toEqual(['shell']);
    expect(run.reader.calls).toHaveLength(2);
  });

  test('две одинаковые короткие страницы на живом сайте - не заглушка', async () => {
    const pages = giftSitePages();
    const soon = '<html><head><title>Скоро</title></head><body><p>Раздел в разработке.</p>';
    pages.set(`${GIFT_ORIGIN}/dostavka/`, `${soon}</body></html>`);
    pages.set(`${GIFT_ORIGIN}/nanesenie/`, `${soon}</body></html>`);
    const run = setup({ pages });
    const text = await run.read();
    expect(run.blocks).toEqual([]);
    expect(text).toContain(GIFT_FACTS.office);
    expect(pagesEvent(run)).toMatchObject({ blocked: false, stubs: 2 });
  });

  test('живой сайт: blocked false, строки до и после вырезки шаблона в событии', async () => {
    const run = setup();
    const text = await run.read();
    expect(run.blocks).toEqual([]);
    for (const fact of [GIFT_FACTS.gridPrice, GIFT_FACTS.nanesenie, GIFT_FACTS.sklad]) {
      expect(text).toContain(fact);
    }
    const fields = pagesEvent(run);
    expect(fields).toMatchObject({ blocked: false, stubs: 0, picker: 'model' });
    const lines = Number(fields?.lines);
    const kept = Number(fields?.linesKept);
    // Меню и подвал на всех страницах вырезаны, своё у страниц осталось.
    expect(kept).toBeGreaterThan(0);
    expect(kept).toBeLessThan(lines);
    expect(Number(fields?.chunks)).toBeGreaterThan(0);
  });

  test('закрытый сайт в кэше - полчаса, живой - прежние шесть часов', async () => {
    let now = 0;
    const blocked = setup({ cache: new SiteDigestCache(() => now), instead: () => stubHtml() });
    await blocked.read(CATALOG);
    await blocked.read(CATALOG);
    expect(blocked.reader.calls).toHaveLength(2);
    now += BLOCKED_SITE_CACHE_TTL_MS + MINUTE;
    await blocked.read(CATALOG);
    expect(blocked.reader.calls).toHaveLength(4);

    now = 0;
    const live = setup({ cache: new SiteDigestCache(() => now) });
    await live.read();
    const reads = live.reader.calls.length;
    now += BLOCKED_SITE_CACHE_TTL_MS + MINUTE;
    await live.read();
    expect(live.reader.calls).toHaveLength(reads);
  });
});

describe('признаки заглушки', () => {
  const short = htmlToLines('<p>Доступ ограничен.</p>');

  test('заголовок из IP, времени или даты - да; название товара - нет', () => {
    for (const title of ['192.0.2.17', '19:05:11', '2026-12-09', '09.12.2026 19:05']) {
      expect(stubSigns(short, title).stubTitle).toBe(true);
    }
    for (const title of ['Кружки керамические', 'Кружка 330 мл', undefined]) {
      expect(stubSigns(short, title).stubTitle).toBe(false);
    }
  });

  test('длинный текст - не заглушка, сколько бы ни повторялся', () => {
    const long = htmlToLines(`<p>${'Каталог подарков с логотипом. '.repeat(12)}</p>`);
    expect(long.map((line) => line.text).join('').length).toBeGreaterThan(STUB_TEXT_MAX_CHARS);
    expect(stubSigns(long, '192.0.2.17')).toEqual({});
  });

  test('страницы читателя платформы (шорт-лист): те же признаки', () => {
    const stub = { text: 'Доступ ограничен. Повторите запрос позже.', title: '192.0.2.17' };
    expect(
      siteBlockOfPages([
        { url: `${GIFT_ORIGIN}/`, ...stub },
        { url: `${GIFT_ORIGIN}/kontakty/`, ...stub },
      ]),
    ).toBe('robots');
    const shell = { text: 'Для работы сайта включите JavaScript.' };
    expect(
      siteBlockOfPages([
        { url: `${GIFT_ORIGIN}/`, ...shell },
        { url: `${GIFT_ORIGIN}/kontakty/`, ...shell },
      ]),
    ).toBe('shell');
    expect(
      siteBlockOfPages([
        { url: `${GIFT_ORIGIN}/`, text: GIFT_FACTS.about.repeat(5) },
        { url: `${GIFT_ORIGIN}/kontakty/`, text: GIFT_FACTS.office },
      ]),
    ).toBeUndefined();
  });

  test('сбой чтения после конца чтений - своё событие, до него - сбой сайта', () => {
    const logged: string[] = [];
    const stop = new AbortController();
    const log = (event: string): void => {
      logged.push(event);
    };
    const host = cancelAwareHost<WebPageReadHost>({ webSearchLog: log }, stop.signal);
    host.webSearchLog?.('web_fetch_error', { code: 'timeout' });
    stop.abort();
    host.webSearchLog?.('web_fetch_error', { code: 'timeout' });
    host.webSearchLog?.('web_fetch', { reads: 1 });
    expect(logged).toEqual(['web_fetch_error', DIGEST_READ_CANCELLED, 'web_fetch']);
  });
});

describe('другие гипотезы: настоящие страницы не теряются', () => {
  const lines = (html: string) => htmlToLines(html);
  const shared =
    '<p>Мы работаем с юридическими лицами по договору поставки и отгружаем заказы по всей ' +
    'России транспортными компаниями.</p>';

  test('общий длинный блок на всех страницах - один раз, своё у страниц - на месте', () => {
    const pages = [
      lines(`<p>${GIFT_FACTS.price}</p>${shared}`),
      lines(`<p>${GIFT_FACTS.nanesenie}</p>${shared}`),
      lines(`<p>${GIFT_FACTS.office}</p>${shared}`),
    ];
    const template = templateLines(pages);
    const shown = new Set<string>();
    const kept = pages.map((page) => contentLines(page, template, shown));
    expect(kept[0]).toContain(GIFT_FACTS.price);
    expect(kept[1]).toEqual([GIFT_FACTS.nanesenie]);
    expect(kept[2]).toEqual([GIFT_FACTS.office]);
    expect(kept.flat().filter((line) => line.startsWith('Мы работаем'))).toHaveLength(1);
  });

  test('сетка каталога - ссылки и цены сериями: названия и цены остаются', () => {
    const catalog = giftSitePages().get(CATALOG) ?? '';
    const own = lines(catalog);
    const other = lines(giftSitePages().get(`${GIFT_ORIGIN}/nanesenie/`) ?? '');
    const kept = contentLines(own, templateLines([own, other])).join('\n');
    expect(kept).toContain(GIFT_FACTS.gridName);
    expect(kept).toContain(GIFT_FACTS.gridPrice);
    // Меню (общие ссылки) вырезано.
    expect(kept).not.toContain('Термокружки');
  });

  test('цена далеко за пределом входа сводки доходит до неё', async () => {
    const pages = giftSitePages();
    const filler = Array.from(
      { length: 120 },
      (_, index) => `<p>Статья ${index + 1}: история керамики и уход за посудой в офисе.</p>`,
    ).join('');
    const long =
      `<html><head><title>Кружки</title></head><body>${filler}` +
      `<p>${GIFT_FACTS.price}</p>${filler.replaceAll('Статья', 'Заметка')}</body></html>`;
    expect(long.length).toBeGreaterThan(DIGEST_V2_INPUT_MAX_CHARS);
    pages.set(CATALOG, long);
    const run = setup({ pages });
    const text = await run.read(CATALOG);
    expect(text).toContain(GIFT_FACTS.price);
  });
});
