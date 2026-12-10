import { describe, expect, test } from 'bun:test';
import { MemoryWebPageReader } from '@business-ai/adapters';
import type { WebPage } from '@business-ai/core';

import type { SupplierDigestPagesInput } from '../../src/kit/ports/supplier-digest-scheme';
import type { SupplierDigestInput } from '../../src/kit/ports/web-candidate-model';
import { readCandidatePages } from '../../src/agents/order-calc/web-page-facts';
import { digestSources } from '../../src/supplier-digest';
import { SITE_BLOCK_NOTES, findSuppliersForBase } from '../../src/supplier-discovery';
import {
  INN_ALPHA,
  buildDiscoveryWorld,
  companyPage,
  employeeContext,
  hit,
  sentTexts,
  sitePages,
  type DiscoveryWorld,
} from './supplier-discovery-support';

/*
 * Схема чтения сайта для сводки в пополнении базы (patch-140): без порта схемы (флаг
 * `SUPPLIER_DIGEST_SCHEME=current`, по умолчанию) сводка получает ровно прежние страницы; с
 * портом - страницы схемы, а при её пустом ответе или сбое - прежние. Данные синтетические.
 */

const QUERY = 'ёлочные игрушки';
const ELKA = 'elka-opt.test';
const HIT_PATH = '/catalog/igrushki/';
const PAGE = companyPage({ legal: 'ООО «Ёлка-Опт»', inn: INN_ALPHA });
const V2_TEXT = 'Шары стеклянные от 120 руб. за штуку, тираж от 50 штук.';
const CONTACTS_TEXT = 'Контакты: склад и офис продаж, доставка по России транспортными компаниями.';

interface World extends DiscoveryWorld {
  inputs: SupplierDigestInput[];
  schemeCalls: SupplierDigestPagesInput[];
  logged: Array<[string, unknown]>;
}

async function worldWith(scheme?: (input: SupplierDigestPagesInput) => Promise<WebPage[]>) {
  const hits = [[hit(ELKA, 'Ёлка-Опт', QUERY, HIT_PATH)]];
  const base = await buildDiscoveryWorld({ hitsBySearch: hits });
  // Главная и контакты: прежний путь даёт сводке две страницы, порядок важен.
  const [home] = sitePages({ [ELKA]: PAGE })[ELKA] ?? [];
  const contacts = { url: `https://${ELKA}/contacts/`, text: CONTACTS_TEXT };
  base.reader = new MemoryWebPageReader({ [ELKA]: home === undefined ? [] : [home, contacts] });
  base.deps.webPageReader = base.reader;
  const world: World = { ...base, inputs: [], schemeCalls: [], logged: [] };
  world.deps.supplierDigester = {
    async digest(input) {
      world.inputs.push(input);
      return { items: [] };
    },
  };
  world.deps.log = (event, fields) => world.logged.push([event, fields]);
  if (scheme !== undefined) {
    world.deps.supplierDigestScheme = {
      async readPages(_host, _context, input) {
        world.schemeCalls.push(input);
        return scheme(input);
      },
    };
  }
  return world;
}

const find = (world: DiscoveryWorld) =>
  findSuppliersForBase.execute({ query: QUERY }, world.deps, employeeContext());

describe('схема чтения сайта для сводки', () => {
  test('без порта схемы - вход сводки байт в байт как у прежнего пути', async () => {
    const world = await worldWith();
    await find(world);
    expect(world.inputs).toHaveLength(1);
    // Прежний путь (cdf8d20): страницы кандидата из `readCandidatePages` -> `digestSources`.
    const reference = await worldWith();
    const pages = await readCandidatePages(
      reference.deps,
      employeeContext('op-reference'),
      `https://${ELKA}${HIT_PATH}`,
    );
    const expected = digestSources(pages).map(({ number, text }) => ({ number, text }));
    expect(expected).toHaveLength(2);
    expect(JSON.stringify(world.inputs[0]?.sources)).toBe(JSON.stringify(expected));
    expect(world.inputs[0]?.sources[0]?.text).toContain('Ёлочные игрушки оптом от производителя');
    expect(world.reader.urlCalls).toEqual([]);
    expect(world.logged.map(([event]) => event)).not.toContain('supplier_digest_pages');
  });

  test('схема v2: страницы схемы идут в сводку, ей переданы адрес выдачи и запрос', async () => {
    const world = await worldWith(async () => [
      { url: `https://${ELKA}${HIT_PATH}`, text: V2_TEXT },
    ]);
    await find(world);
    // patch-147: схеме передаётся и приёмник этапов (для события потолка кандидата).
    expect(world.schemeCalls.map(({ hitUrl, query }) => ({ hitUrl, query }))).toEqual([
      { hitUrl: `https://${ELKA}${HIT_PATH}`, query: QUERY },
    ]);
    expect(typeof world.schemeCalls[0]?.onStage).toBe('function');
    expect(world.inputs[0]?.sources.map((source) => source.text)).toEqual([V2_TEXT]);
  });

  test('схема ничего не прочитала или упала - прежние страницы, сбой в журнале кодом', async () => {
    const empty = await worldWith(async () => []);
    await find(empty);
    expect(empty.inputs[0]?.sources[0]?.text).toContain('Ёлочные игрушки оптом');

    const failing = await worldWith(async () => {
      throw new TypeError('broken');
    });
    await find(failing);
    expect(failing.inputs[0]?.sources[0]?.text).toContain('Ёлочные игрушки оптом');
    expect(failing.logged).toContainEqual(['supplier_digest_pages_failed', { code: 'TypeError' }]);
  });

  test('сайт закрыт заглушкой: строка для сотрудника, страниц-заглушек нет', async () => {
    const world = await worldWith(async (input) => {
      input.onBlocked?.('robots');
      return [];
    });
    await find(world);
    // Прежние страницы кандидата - та же заглушка: модели сводки отдавать нечего.
    expect(world.inputs).toEqual([]);
    const list = sentTexts(world.deps).filter((text) => text.startsWith('Сводки по кандидатам'));
    expect(list.join('\n')).toContain(SITE_BLOCK_NOTES.robots);
    expect(SITE_BLOCK_NOTES.robots).toContain('защита от роботов');
  });

  test('заглушка после части страниц: строка первой, сводка по уцелевшим страницам', async () => {
    const world = await worldWith(async (input) => {
      input.onBlocked?.('robots');
      return [{ url: `https://${ELKA}/`, text: V2_TEXT }];
    });
    await find(world);
    expect(world.inputs[0]?.sources.map((source) => source.text)).toEqual([V2_TEXT]);
    const list = sentTexts(world.deps).filter((text) => text.startsWith('Сводки по кандидатам'));
    expect(list.join('\n')).toContain(SITE_BLOCK_NOTES.robots);
  });

  test('«Просмотрено страниц» - прочитанные схемой, не источники модели (patch-150)', async () => {
    const pagesRead = 13;
    const world = await worldWith(async (input) => {
      input.onPagesRead?.(pagesRead);
      return [{ url: `https://${ELKA}${HIT_PATH}`, text: V2_TEXT }];
    });
    await find(world);
    expect(world.inputs[0]?.sources).toHaveLength(1);
    const list = sentTexts(world.deps).filter((text) => text.startsWith('Сводки по кандидатам'));
    expect(list.join('\n')).toContain(`Просмотрено страниц: ${pagesRead},`);
  });
});
