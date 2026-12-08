import { describe, expect, test } from 'bun:test';
import { MemoryWebPageReader } from '@business-ai/adapters';
import type { WebPage } from '@business-ai/core';

import type { SupplierDigestPagesInput } from '../../src/kit/ports/supplier-digest-scheme';
import type { SupplierDigestInput } from '../../src/kit/ports/web-candidate-model';
import { findSuppliersForBase } from '../../src/supplier-discovery';
import {
  INN_ALPHA,
  buildDiscoveryWorld,
  companyPage,
  employeeContext,
  hit,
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

interface World extends DiscoveryWorld {
  inputs: SupplierDigestInput[];
  schemeCalls: SupplierDigestPagesInput[];
  logged: Array<[string, unknown]>;
}

async function worldWith(scheme?: (input: SupplierDigestPagesInput) => Promise<WebPage[]>) {
  const hits = [[hit(ELKA, 'Ёлка-Опт', QUERY, HIT_PATH)]];
  const base = await buildDiscoveryWorld({ hitsBySearch: hits });
  base.reader = new MemoryWebPageReader(sitePages({ [ELKA]: PAGE }));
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
  test('без порта схемы - прежние страницы (главная), лишних чтений нет', async () => {
    const world = await worldWith();
    await find(world);
    expect(world.inputs).toHaveLength(1);
    const sources = world.inputs[0]?.sources ?? [];
    expect(sources).toHaveLength(1);
    expect(sources[0]?.text).toContain('Ёлочные игрушки оптом от производителя');
    expect(world.reader.urlCalls).toEqual([]);
  });

  test('схема v2: страницы схемы идут в сводку, ей переданы адрес выдачи и запрос', async () => {
    const world = await worldWith(async () => [
      { url: `https://${ELKA}${HIT_PATH}`, text: V2_TEXT },
    ]);
    await find(world);
    expect(world.schemeCalls).toEqual([{ hitUrl: `https://${ELKA}${HIT_PATH}`, query: QUERY }]);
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
});
