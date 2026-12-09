import { describe, expect, test } from 'bun:test';
import type { HostResolver, HttpTransport, TransportResponse } from '@business-ai/adapters';

import {
  createDecodingWebPageReader,
  createSitemapReader,
  projectSitemapReader,
  xmlAsTextTransport,
} from '../../src/adapters/decoding-web-page-reader';
import { parseSitemap } from '../../src/site-page-text';

/*
 * Читатель карты сайта для схемы сводки v2 (patch-140): xml отдаётся текстом только отдельным
 * читателем, основной читатель xml по-прежнему не берёт. Ответы синтетические, сети нет.
 */

const SETTINGS = { timeoutMs: 2000, maxBytes: 64 * 1024 };
const SITEMAP =
  '<?xml version="1.0" encoding="UTF-8"?><urlset>' +
  '<url><loc>https://suvenir.test/akcii/</loc></url>' +
  '<url><loc><![CDATA[https://suvenir.test/catalog/krujki/?a=1&amp;b=2]]></loc></url></urlset>';
const resolver: HostResolver = async () => [{ address: '93.184.215.14', family: 4 }];

function response(contentType: string, body: string): TransportResponse {
  const bytes = new TextEncoder().encode(body);
  return {
    status: 200,
    headers: { 'content-type': contentType },
    body: (async function* chunks(): AsyncGenerator<Uint8Array> {
      yield bytes;
    })(),
    close: () => undefined,
  };
}

const xmlTransport: HttpTransport = async () => response('application/xml; charset=utf-8', SITEMAP);

describe('читатель sitemap.xml', () => {
  test('xml как текст: тело как есть в html; основной читатель xml не берёт', async () => {
    const sitemapReader = createSitemapReader(SETTINGS, { transport: xmlTransport, resolver });
    const outcome = await sitemapReader.readUrl('https://suvenir.test/sitemap.xml');
    expect(outcome.status).toBe('ok');
    const xml = outcome.pages[0]?.html ?? '';
    expect(parseSitemap(xml, 10)).toEqual({
      isIndex: false,
      urls: ['https://suvenir.test/akcii/', 'https://suvenir.test/catalog/krujki/?a=1&b=2'],
    });
    const main = createDecodingWebPageReader(SETTINGS, { transport: xmlTransport, resolver });
    const refused = await main.readUrl('https://suvenir.test/sitemap.xml');
    expect(refused.failureCode).toBe('unsupported_content_type');
  });

  test('html не меняется; защита адреса читателя остаётся', async () => {
    const html = await xmlAsTextTransport(async () => response('text/html', '<p>x</p>'))({
      url: new URL('https://suvenir.test/'),
      address: { address: '93.184.215.14', family: 4 },
      signal: AbortSignal.timeout(SETTINGS.timeoutMs),
      headers: {},
    });
    expect(html.headers['content-type']).toBe('text/html');
    const internal: HostResolver = async () => [{ address: '10.0.0.1', family: 4 }];
    const reader = createSitemapReader(SETTINGS, { transport: xmlTransport, resolver: internal });
    expect((await reader.readUrl('https://suvenir.test/sitemap.xml')).failureCode).toBe(
      'url_not_allowed',
    );
  });

  test('индекс карт распознаётся; предел адресов соблюдается', () => {
    const index =
      '<sitemapindex><sitemap><loc>https://suvenir.test/s1.xml</loc></sitemap>' +
      '<sitemap><loc>https://suvenir.test/s2.xml</loc></sitemap></sitemapindex>';
    const parsed = parseSitemap(index, 1);
    expect(parsed).toEqual({ isIndex: true, urls: ['https://suvenir.test/s1.xml'] });
  });

  test('карта сайта есть только у прямого читателя проекта', () => {
    expect(projectSitemapReader(undefined, SETTINGS)).toBeUndefined();
    const direct = createDecodingWebPageReader(SETTINGS);
    expect(projectSitemapReader(direct, undefined)).toBeUndefined();
    expect(projectSitemapReader(direct, SETTINGS)).toBeDefined();
  });
});
