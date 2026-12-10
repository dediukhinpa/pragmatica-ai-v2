import { describe, expect, test } from 'bun:test';
import type { HostResolver, HttpTransport } from '@business-ai/adapters';
import { createToolContext, type ToolContext } from '@business-ai/core';

import { createDecodingWebPageReader } from '../../src/adapters/decoding-web-page-reader';
import { MENU_PLAIN_TEXT_SHARE_MAX, htmlToLines } from '../../src/site-page-text';
import { SiteDigestSchemeV2 } from '../../src/supplier-digest-v2';
import { GiftSiteReader } from './digest-gift-site';
import {
  CRUMBS,
  HEAVY_FACTS,
  HEAVY_ORIGIN,
  HEAVY_QUERY,
  MENU_ITEM,
  heavyPage,
  heavySitePages,
} from './digest-heavy-page';

/*
 * patch-150: сводка по сайту поставщика теряла текст страниц (бой 10.12: 13 страниц - 529
 * знаков). Причина - вырезка меню по разметке: обёртка всей страницы с флагами темы в классе
 * (`wides_menu`, `compact-breadcrumbs-N`) считалась меню и вырезалась целиком; на всех страницах
 * оставались одни шапка и подвал, их снимала вырезка повторов. Разметка вымышленная.
 */

type Fields = Record<string, string | number | boolean>;

const MIB = 1024 * 1024;
const text = (html: string): string => htmlToLines(html).map((line) => line.text).join('\n');

function context(): ToolContext {
  return createToolContext({
    threadId: 'order-calc/u-1',
    agentId: 'order-calc',
    operationId: 'op-heavy',
    initiator: { kind: 'user', userId: 'u-1' },
  });
}

describe('обёртка страницы с «menu» в классе', () => {
  test('тяжёлая страница: каталог в конце виден, мега-меню и крошки вырезаны', () => {
    const html = heavyPage('Кружки', '<p>Каталог кружек с нанесением.</p>');
    expect(html.length).toBeGreaterThan(MIB);
    const lines = text(html);
    expect(lines).toContain(HEAVY_FACTS.card);
    expect(lines).toContain(HEAVY_FACTS.price);
    expect(lines).not.toContain(MENU_ITEM);
    expect(lines).not.toContain(CRUMBS);
  });

  test.each([
    'wrapper1 wides_menu compact-breadcrumbs-N',
    'page-wrapper has-main-menu',
    'layout navbar-fixed',
    'site side-nav-left top_menu_sticky',
  ])('класс обёртки «%s» не съедает тело страницы', (wrapperClass) => {
    const lines = text(heavyPage('Кружки', '<p>Каталог.</p>', wrapperClass));
    expect(lines).toContain(HEAVY_FACTS.price);
    expect(lines).not.toContain(MENU_ITEM);
  });

  test('nav и ul с текстом страницы - тоже обёртка, не меню', () => {
    const body = `<p>${HEAVY_FACTS.nanesenie}</p><p>${HEAVY_FACTS.sklad}</p>`;
    for (const html of [
      `<html><body><nav class="page"><main>${body}</main></nav></body></html>`,
      `<html><body><ul class="menu-grid"><li>${body}</li></ul></body></html>`,
    ]) {
      expect(text(html)).toContain(HEAVY_FACTS.sklad);
    }
  });

  test(`граница: блок меню вырезается до ${MENU_PLAIN_TEXT_SHARE_MAX} текста вне ссылок`, () => {
    // Знаков без пробелов ровно 100: доля блока - число букв «А».
    const page = (inside: number): string =>
      `<html><body><div class="top-menu"><p>${'А'.repeat(inside)}</p>` +
      `<a href="/x/">Ссылка меню</a></div><p>${'Б'.repeat(100 - inside)}</p></body></html>`;
    const share = Math.round(MENU_PLAIN_TEXT_SHARE_MAX * 100);
    expect(text(page(share))).not.toContain('АААА');
    expect(text(page(share + 1))).toContain('АААА');
    expect(text(page(share + 1))).toContain('Ссылка меню');
  });
});

describe('читатель не режет тяжёлую страницу до разбора', () => {
  test('1+ МБ разметки доходит целиком при пределе 2 МБ (каталог в конце)', async () => {
    const html = heavyPage('Кружки', '<p>Каталог.</p>');
    const bytes = new TextEncoder().encode(html);
    expect(bytes.length).toBeGreaterThan(MIB);
    const transport: HttpTransport = async () => ({
      status: 200,
      headers: { 'content-type': 'text/html; charset=utf-8' },
      body: (async function* chunks(): AsyncGenerator<Uint8Array> {
        for (let at = 0; at < bytes.length; at += 64 * 1024) yield bytes.subarray(at, at + 65536);
      })(),
      close: () => undefined,
    });
    const resolver: HostResolver = async () => [{ address: '93.184.215.14', family: 4 }];
    const reader = createDecodingWebPageReader(
      { timeoutMs: 5_000, maxBytes: 2 * MIB },
      { transport, resolver },
    );
    const outcome = await reader.readUrl(`${HEAVY_ORIGIN}/catalog/`);
    const page = outcome.pages[0];
    expect(page?.html?.length).toBe(html.length);
    expect(text(page?.html ?? '')).toContain(HEAVY_FACTS.price);
  });
});

describe('схема v2 на тяжёлых страницах', () => {
  test('куски из каталога и своего текста, повторы карточек - один раз', async () => {
    const events: Array<[string, Fields]> = [];
    const scheme = new SiteDigestSchemeV2({ log: (event, fields) => events.push([event, fields]) });
    const pages = await scheme.readPages(
      { webPageReader: new GiftSiteReader(heavySitePages()) },
      context(),
      {
        hitUrl: `${HEAVY_ORIGIN}/catalog/keramicheskie-kruzhki/`,
        query: HEAVY_QUERY,
      },
    );
    const all = pages.map((page) => page.text).join('\n');
    expect(all).toContain(HEAVY_FACTS.price);
    expect(all).toContain(HEAVY_FACTS.nanesenie);
    expect(all).not.toContain(MENU_ITEM);
    // Одинаковые карточки на двух страницах: остаются на одной, а не пропадают с обеих.
    expect(all.split(HEAVY_FACTS.card).length - 1).toBe(1);
    const stats = events.find(([event]) => event === 'supplier_digest_pages')?.[1];
    expect(stats?.['pages']).toBe(2);
    expect(Number(stats?.['chars'])).toBeGreaterThan(1000);
  });
});

describe('крошки - только целым классом', () => {
  test('div class="breadcrumbs" вырезан, флаг compact-breadcrumbs-N - нет', () => {
    const crumbs = '<div class="breadcrumbs"><a href="/">Главная</a> Кружки</div>';
    const page = (cls: string): string =>
      `<html><body>${crumbs}<div class="${cls}"><a href="/x/">Ссылка</a> Текст</div>` +
      '<p>Основной текст страницы.</p></body></html>';
    expect(text(page('compact-breadcrumbs-N'))).toContain('Ссылка Текст');
    expect(text(page('compact-breadcrumbs-N'))).not.toContain('Главная');
  });
});
