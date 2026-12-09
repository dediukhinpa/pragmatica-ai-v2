import { describe, expect, test } from 'bun:test';
import { createToolContext, type ToolContext } from '@business-ai/core';

import {
  DIGEST_NEXT_PICK_MAX,
  DIGEST_NEXT_STEPS_MAX,
  SiteDigestSchemeV2,
  echoUrlMatches,
  type DigestNextPick,
  type DigestNextPickInput,
} from '../../src/supplier-digest-v2';
import {
  GIFT_FACTS,
  GIFT_HOST,
  GIFT_ORIGIN,
  GIFT_QUERY,
  GiftSiteReader,
  giftSitePages,
  giftSitemaps,
} from './digest-gift-site';

/*
 * Агентное чтение сайта для сводки (patch-147, флаг `SUPPLIER_DIGEST_AGENTIC`): после первых
 * страниц модель видит ссылки прочитанных страниц (адрес и подпись), запрос и пустые разделы и
 * выбирает, что читать дальше. Код сверяет эхо адреса с номером. Модель - подделка, сайт
 * вымышленный той же структуры, что в боевом случае 09.12 (меню -> раздел -> карточка).
 */

const CARD = `${GIFT_ORIGIN}/catalog/keramicheskie-kruzhki/kruzhka-belaya-330/`;
const CATEGORY = `${GIFT_ORIGIN}/catalog/keramicheskie-kruzhki/`;

type Fields = Record<string, string | number | boolean>;
type Answer = (input: DigestNextPickInput) => DigestNextPick[] | Promise<DigestNextPick[]>;

function context(signal?: AbortSignal): ToolContext {
  return createToolContext({
    threadId: 'order-calc/u-1',
    agentId: 'order-calc',
    operationId: 'op-agentic',
    initiator: { kind: 'user', userId: 'u-1' },
    ...(signal === undefined ? {} : { signal }),
  });
}

/** «Модель» шага: ссылки, чья подпись похожа на товар запроса; эхо - адрес той же ссылки. */
const byTitle =
  (pattern: RegExp): Answer =>
  (input) =>
    input.links
      .filter((link) => pattern.test(link.title))
      .map((link) => ({ n: link.n, url: link.url }));

const PRODUCT = /кружка керамическая белая/iu;

/** Заметки на главной сайта с лентой: ссылок больше, чем страниц за шаг; разделов не дают. */
const NOTES = ['Альфа', 'Бета', 'Гамма', 'Дельта', 'Эпсилон', 'Зета', 'Эта', 'Тета'];
const NOTE_PATH = '/zametki/';

/** Сайт той же структуры, на главной - лента из восьми заметок (по подписи - не товар). */
function siteWithNotes(): Map<string, string> {
  const pages = giftSitePages();
  const home = `${GIFT_ORIGIN}/`;
  const links = NOTES.map(
    (name, index) => `<li><a href="${NOTE_PATH}${index + 1}/">Заметка ${name}</a></li>`,
  ).join('');
  pages.set(home, (pages.get(home) ?? '').replace('</main>', `<ul>${links}</ul></main>`));
  NOTES.forEach((name, index) => {
    pages.set(
      `${GIFT_ORIGIN}${NOTE_PATH}${index + 1}/`,
      `<html><head><title>Заметка ${name}</title></head><body><main><p>Заметка ${name}: ` +
        `фотографии стенда ${name} и гостей шоурума.</p></main></body></html>`,
    );
  });
  return pages;
}

/** «Модель» шага: все заметки из ссылок (эхо - адрес той же ссылки). */
const notesOf = (input: DigestNextPickInput): DigestNextPick[] =>
  input.links
    .filter((link) => link.url.includes(NOTE_PATH))
    .map((link) => ({ n: link.n, url: link.url }));

const notesRead = (run: Run): number =>
  run.reader.calls.filter((url) => url.includes(NOTE_PATH)).length;

interface Run {
  reader: GiftSiteReader;
  steps: DigestNextPickInput[];
  events: Array<[string, Fields]>;
  text: string;
}

/** Первый проход: модель выбора страниц берёт раздел кружек, нанесение и контакты из меню. */
async function read(
  next: Answer | undefined,
  options: { readSignal?: AbortSignal; pages?: Map<string, string> } = {},
): Promise<Run> {
  const reader = new GiftSiteReader(options.pages ?? giftSitePages());
  const steps: DigestNextPickInput[] = [];
  const events: Run['events'] = [];
  const first = /^(кружки керамические|нанесение|контакты)$/iu;
  const scheme = new SiteDigestSchemeV2({
    sitemapReader: new GiftSiteReader(giftSitemaps()),
    picker: {
      async pickPages(input) {
        return input.links.filter((link) => first.test(link.title)).map((link) => link.n);
      },
    },
    next:
      next === undefined
        ? undefined
        : {
            async pickNext(input) {
              steps.push(input);
              return next(input);
            },
          },
    log: (event, fields) => events.push([event, fields]),
  });
  const pages = await scheme.readPages({ webPageReader: reader }, context(), {
    hitUrl: `${GIFT_ORIGIN}/`,
    query: GIFT_QUERY,
    ...(options.readSignal === undefined ? {} : { readSignal: options.readSignal }),
  });
  const text = pages.map((page) => `${page.url}\n${page.text}`).join('\n');
  return { reader, steps, events, text };
}

const pagesEvent = (run: Run): Fields | undefined =>
  [...run.events].reverse().find(([event]) => event === 'supplier_digest_pages')?.[1];

describe('агентное чтение', () => {
  test('выключено (по умолчанию): шагов модели нет, второй проход по словам прежний', async () => {
    const run = await read(undefined);
    expect(run.steps).toEqual([]);
    // Карточка товара есть только на странице раздела - без агентного чтения её не прочесть.
    expect(run.reader.calls).not.toContain(CARD);
    expect(run.text).not.toContain(GIFT_FACTS.tirazh);
    expect(pagesEvent(run)).toMatchObject({ nextSteps: 0, nextRead: 0 });
  });

  test('меню -> раздел кружек -> карточка: цена и тираж с адресом страницы', async () => {
    const run = await read(byTitle(PRODUCT));
    expect(run.reader.calls).toContain(CATEGORY);
    expect(run.reader.calls).toContain(CARD);
    expect(run.text).toContain(`${CARD}\n`);
    expect(run.text).toContain(GIFT_FACTS.price);
    expect(run.text).toContain(GIFT_FACTS.tirazh);
    expect(run.text).toContain(GIFT_FACTS.nanesenie);
    expect(run.text).toContain(GIFT_FACTS.sklad);
    expect(pagesEvent(run)).toMatchObject({ nextRead: 1, nextEchoMismatch: 0, nextFailed: 0 });
    expect(Number(pagesEvent(run)?.nextSteps)).toBeGreaterThanOrEqual(1);
    expect(run.steps.length).toBeLessThanOrEqual(DIGEST_NEXT_STEPS_MAX);
  });

  test('модели уходят запрос, пустые разделы и ссылки сайта - не тексты страниц', async () => {
    const run = await read(byTitle(PRODUCT));
    const input = run.steps[0];
    expect(input?.query).toBe(GIFT_QUERY);
    expect(input?.max).toBe(DIGEST_NEXT_PICK_MAX);
    expect(input?.missing.length ?? 0).toBeGreaterThan(0);
    expect(input?.links.length ?? 0).toBeGreaterThan(0);
    for (const link of input?.links ?? []) expect(new URL(link.url).hostname).toBe(GIFT_HOST);
    const sent = JSON.stringify(input);
    for (const fact of [GIFT_FACTS.about, GIFT_FACTS.office, GIFT_FACTS.gridPrice]) {
      expect(sent).not.toContain(fact);
    }
    // Уже прочитанные страницы и не страницы (корзина) не предлагаются.
    expect(sent).not.toContain(`"${CATEGORY}"`);
    expect(sent).not.toContain('/cart/');
  });

  test('эхо адреса не совпало с номером - ссылка не читается', async () => {
    const run = await read((input) => {
      const card = input.links.find((link) => PRODUCT.test(link.title));
      const other = input.links.find((link) => link !== card);
      return card === undefined || other === undefined ? [] : [{ n: other.n, url: card.url }];
    });
    expect(run.reader.calls).not.toContain(CARD);
    expect(Number(pagesEvent(run)?.nextEchoMismatch)).toBeGreaterThan(0);
  });

  test('номер вне списка и чужой сайт - не читаются', async () => {
    const run = await read(() => [
      { n: 999, url: CARD },
      { n: 1, url: 'https://chuzhoi.test/catalog/' },
    ]);
    expect(run.reader.calls).not.toContain(CARD);
    expect(run.reader.calls.some((url) => url.includes('chuzhoi'))).toBe(false);
    expect(Number(pagesEvent(run)?.nextEchoMismatch)).toBeGreaterThanOrEqual(2);
  });

  test('модель вернула больше трёх ссылок - читаются первые три', async () => {
    let calls = 0;
    const run = await read(
      (input) => {
        calls += 1;
        return calls === 1 ? notesOf(input) : [];
      },
      { pages: siteWithNotes() },
    );
    expect(run.steps[0]?.links.filter((link) => link.url.includes(NOTE_PATH))).toHaveLength(
      NOTES.length,
    );
    expect(notesRead(run)).toBe(DIGEST_NEXT_PICK_MAX);
    expect(pagesEvent(run)).toMatchObject({ nextRead: DIGEST_NEXT_PICK_MAX });
  });

  test('разделы так и не заполнились - не больше двух шагов', async () => {
    // Каждый шаг - одна заметка: разделы пусты, ссылки есть, модель отвечает.
    const run = await read((input) => notesOf(input).slice(0, 1), { pages: siteWithNotes() });
    expect(run.steps).toHaveLength(DIGEST_NEXT_STEPS_MAX);
    expect(notesRead(run)).toBe(DIGEST_NEXT_STEPS_MAX);
    expect(pagesEvent(run)).toMatchObject({ nextSteps: DIGEST_NEXT_STEPS_MAX });
  });

  test('конец чтений наступил во время шага - следующего шага нет', async () => {
    const stop = new AbortController();
    const run = await read(
      (input) => {
        stop.abort(new Error('reads_done'));
        return byTitle(PRODUCT)(input);
      },
      { readSignal: stop.signal },
    );
    expect(run.steps).toHaveLength(1);
    // Выбранная карточка после конца чтений не читается.
    expect(run.reader.calls).not.toContain(CARD);
    expect(pagesEvent(run)).toMatchObject({ readsStopped: true, nextFailed: 0 });
  });

  test('сбой модели шага - прежний второй проход по словам, сбой кодом', async () => {
    const run = await read(() => {
      throw new TypeError('шлюз недоступен');
    });
    expect(pagesEvent(run)).toMatchObject({ nextFailed: 1, nextSteps: 0 });
    expect(Number(pagesEvent(run)?.secondPass)).toBeGreaterThan(0);
    expect(run.events).toContainEqual(['supplier_digest_next_failed', { code: 'TypeError' }]);
  });

  test('конец чтений наступил - шагов модели нет', async () => {
    const stop = new AbortController();
    stop.abort();
    const run = await read(byTitle(PRODUCT), { readSignal: stop.signal });
    expect(run.steps).toEqual([]);
  });

  test('отмена хода во время шага пробрасывается', async () => {
    const turn = new AbortController();
    const reader = new GiftSiteReader(giftSitePages());
    const scheme = new SiteDigestSchemeV2({
      next: {
        async pickNext() {
          turn.abort();
          throw new Error('aborted');
        },
      },
    });
    const call = scheme.readPages({ webPageReader: reader }, context(turn.signal), {
      hitUrl: `${GIFT_ORIGIN}/`,
      query: GIFT_QUERY,
    });
    await expect(call).rejects.toThrow();
  });
});

describe('сверка эха адреса', () => {
  test('тот же адрес, косая в конце и относительный путь - да', () => {
    expect(echoUrlMatches(CARD, CARD)).toBe(true);
    expect(echoUrlMatches(CARD.slice(0, -1), CARD)).toBe(true);
    expect(echoUrlMatches('/catalog/keramicheskie-kruzhki/kruzhka-belaya-330/', CARD)).toBe(true);
    expect(echoUrlMatches(` ${CARD} `, CARD)).toBe(true);
  });

  test('другой путь, другой сайт, другой запрос - нет', () => {
    expect(echoUrlMatches(CATEGORY, CARD)).toBe(false);
    expect(echoUrlMatches('https://chuzhoi.test/catalog/keramicheskie-kruzhki/', CATEGORY)).toBe(
      false,
    );
    expect(echoUrlMatches(`${CATEGORY}?page=2`, CATEGORY)).toBe(false);
    expect(echoUrlMatches('', CATEGORY)).toBe(false);
  });
});
