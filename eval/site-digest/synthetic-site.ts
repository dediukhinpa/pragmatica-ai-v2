import { gzipSync } from 'node:zlib';

import type { HttpTransport, TransportResponse } from '@business-ai/adapters';

/*
 * Синтетический мини-набор для тестов: выдуманные сайты в зоне .test и сеть-подделка. Через
 * неё идёт запись настоящим читателем платформы; реальных страниц здесь нет.
 */

export const HOST = 'suvenir-primer.test';
export const ORIGIN = `https://${HOST}`;
/** Сайт, который сжимает ответы вопреки `accept-encoding: identity`. */
export const GZIP_HOST = 'szhatyi-primer.test';
/** Метка в теле страницы, вместо которой подставляется имя сайта запроса. */
const HOST_MARK = '{host}';
/** Повтор фразы для длинной страницы: больше предела платформы. */
const LONG_REPEAT = 400;
const LONG_PHRASE = 'Кружка керамическая белая, нанесение логотипа деколью. ';
export const TAIL_MARK = 'Скидка 7% при заказе от 500 штук';

export function html(title: string, body: string): string {
  return `<html><head><title>${title}</title></head><body>${body}</body></html>`;
}

/** Начало главной: фрагмент «чем занимается» для эталона. */
export const HOME_LEAD = 'Склад сувенирной продукции, собственное нанесение';
/** Фрагмент главной дальше 5000 знаков: до модели сводки он не доходит. */
export const HOME_FAR = 'Минимальный тираж 50 штук';
/** Повтор наполнителя главной: больше предела текста источника сводки. */
const FILLER_REPEAT = 200;
const FILLER = 'Сувениры с логотипом для компаний. ';
/** Текст страницы акций. */
export const PROMO_TEXT = 'Акция: вторая кружка за 1 ₽';

const HOME = html(
  'Сувениры Пример',
  '<nav class="main-menu"><a href="/catalog/mugs">Кружки</a><a href="/promo">Акции</a></nav>' +
    `<p>${HOME_LEAD}.</p><p>${FILLER.repeat(FILLER_REPEAT)}</p><p>${HOME_FAR}.</p>` +
    '<a href="/contacts">Контакты</a><a href="/old-promo">Старые акции</a>' +
    '<a href="/price.pdf">Прайс</a><a href="https://other.test/x">Чужой</a>',
);
/** Ответ сети-подделки по пути. */
interface FakePage {
  type: string;
  body: string;
  status?: number;
  location?: string;
}

export const PAGES: Record<string, FakePage> =
  {
    '/': { type: 'text/html; charset=utf-8', body: HOME },
    '/contacts': {
      type: 'text/html',
      body: html('Контакты', '<p>Телефон +7 900 000-00-00, г. Примерск</p>'),
    },
    '/catalog/mugs': {
      type: 'text/html',
      body: html('Кружки', `<p>${LONG_PHRASE.repeat(LONG_REPEAT)}</p><p>${TAIL_MARK}</p>`),
    },
    '/promo': { type: 'text/html', body: html('Акции', `<p>${PROMO_TEXT}</p>`) },
    '/old-promo': { type: 'text/html', body: '', status: 301, location: '/promo' },
    '/price.pdf': { type: 'application/pdf', body: '%PDF' },
    '/robots.txt': {
      type: 'text/plain',
      body: `User-agent: *\nSitemap: https://${HOST_MARK}/sitemap-main.xml\n`,
    },
    '/sitemap.xml': { type: 'application/xml', body: '<urlset><url><loc>/</loc></url></urlset>' },
    '/sitemap-main.xml': { type: 'text/xml', body: '<urlset></urlset>' },
  };

/** Сеть-подделка: отвечает по таблице PAGES и считает запросы по адресам. */
export function fakeNetwork(hits: Map<string, number>): HttpTransport {
  return async (request): Promise<TransportResponse> => {
    hits.set(request.url.href, (hits.get(request.url.href) ?? 0) + 1);
    const known = request.url.hostname === HOST || request.url.hostname === GZIP_HOST;
    const page = known ? PAGES[request.url.pathname] : undefined;
    const headers: Record<string, string> = { 'content-type': page?.type ?? 'text/html' };
    if (page?.location !== undefined) headers['location'] = page.location;
    const text = (page?.body ?? '').replaceAll(HOST_MARK, request.url.hostname);
    const plain = new TextEncoder().encode(text);
    const gzipped = request.url.hostname === GZIP_HOST && plain.length > 0;
    if (gzipped) headers['content-encoding'] = 'gzip';
    const body = gzipped ? new Uint8Array(gzipSync(plain)) : plain;
    return {
      status: page === undefined ? 404 : (page.status ?? 200),
      headers,
      body: (async function* chunks(): AsyncGenerator<Uint8Array> {
        yield body;
      })(),
      close: () => undefined,
    };
  };
}

export const publicResolver = async (): Promise<Array<{ address: string; family: 4 }>> => [
  { address: '93.184.215.14', family: 4 },
];

