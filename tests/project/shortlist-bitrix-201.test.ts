import { describe, expect, test } from 'bun:test';
import { buildShortlist } from '../../src/agents/order-calc/build-shortlist';
import { searchKnowledgeSuppliers } from '../../src/agents/order-calc/search-sources';
import { entryCardBlocks, entryLines } from '../../src/agents/order-calc/shortlist-message';
import {
  offeringRequestOf,
  withSupplierProfiles,
} from '../../src/agents/order-calc/shortlist-profiles';
import { bitrixCompanyUrl, bitrixPortalOrigin } from '../../src/agents/shared/bitrix-link';
import { MemorySupplierRepository } from '../../src/kit/adapters/memory/repositories.owned';
import type { PurchaseRequest } from '../../src/kit/domain/models';
import type { ShortlistProposal } from '../../src/kit/domain/shortlist';
import type { SupplierCard } from '../../src/kit/domain/supplier-card';
import { noteReplyWords } from '../../src/reply-grounding';
import { CTX } from '../agents/support';
import { ORDER_REQUEST, REQUEST_ID, buildOrderDeps } from '../agents/order-support';

/** Задача 201: метка «в Битрикс24 / нет в Битрикс24» и фильтр «только из Битрикса». */

type Entry = ShortlistProposal['entries'][number];
const PORTAL = 'https://portal.example.test';

function card(id: string, name: string, patch: Partial<SupplierCard> = {}): SupplierCard {
  return {
    id,
    name,
    status: 'new',
    contacts: [],
    supplies: { categories: [], brands: [], regions: [] },
    terms: {},
    notes: [],
    ...patch,
  };
}

const request: PurchaseRequest = {
  ...ORDER_REQUEST,
  items: [
    { name: 'мёд липовый', quantity: 30, unit: 'шт' },
    { name: 'орех кедровый', quantity: 30, unit: 'шт' },
  ],
};

async function seeded(withPortal: boolean, linked = true) {
  const deps = await buildOrderDeps({ request });
  if (withPortal) deps.bitrixPortalUrl = PORTAL;
  const link = linked ? { bitrixCompanyId: '55' } : {};
  await deps.suppliers.saveCard(card('honey', 'Пасека Липовая', link));
  await deps.suppliers.saveCard(card('nuts', 'Кедровый Бор'));
  for (const [id, product] of [
    ['honey', 'Мёд липовый 0,5 кг'],
    ['nuts', 'Орех кедровый очищенный'],
  ] as const) {
    await deps.prices.saveImport(
      id,
      [{ supplierId: id, productName: product, price: 400, currency: 'RUB', date: '2026-01-01' }],
      `seed-${id}`,
    );
  }
  await searchKnowledgeSuppliers.execute({ requestId: REQUEST_ID }, deps, CTX);
  return deps;
}

const entry = (extra: Partial<Entry> = {}): Entry => ({
  supplierId: 's1',
  name: 'Ромашка',
  sources: ['knowledge'],
  score: 1,
  references: [],
  ...extra,
});

describe('ссылка на компанию Битрикс24', () => {
  test('адрес портала берётся из хоста вебхука; неверное - без ссылки', () => {
    expect(bitrixPortalOrigin('https://portal.example.test/rest/1/секрет/')).toBe(PORTAL);
    expect(bitrixPortalOrigin('не адрес')).toBeUndefined();
    expect(bitrixPortalOrigin(undefined)).toBeUndefined();
    expect(bitrixCompanyUrl(PORTAL, '55')).toBe(`${PORTAL}/crm/company/details/55/`);
    expect(bitrixCompanyUrl(undefined, '55')).toBeUndefined();
    expect(bitrixCompanyUrl(PORTAL, '5/../x')).toBeUndefined();
  });
});

describe('метка в карточке шорт-листа', () => {
  test('поставщик с компанией: «в Битрикс24» и ссылка; без: «нет в Битрикс24»', async () => {
    const deps = await seeded(true);
    const entries = await withSupplierProfiles(
      deps,
      [entry({ supplierId: 'honey', name: 'Пасека' }), entry({ supplierId: 'nuts', name: 'Бор' })],
      offeringRequestOf(request, undefined),
    );
    const [honey, nuts] = entries;
    expect(honey).toMatchObject({
      inBitrix: true,
      bitrixCompanyId: '55',
      bitrixUrl: `${PORTAL}/crm/company/details/55/`,
    });
    expect(nuts).toMatchObject({ inBitrix: false });
    expect(nuts?.bitrixUrl).toBeUndefined();
    const text = entryLines(honey as Entry, 0).join('\n');
    expect(text).toContain(`Битрикс24: в Битрикс24: ${PORTAL}/crm/company/details/55/`);
    expect(entryLines(nuts as Entry, 0).join('\n')).toContain('нет в Битрикс24');
    const rows = entryCardBlocks(honey as Entry, 0).flatMap((block) =>
      'rows' in block ? (block.rows as Array<{ name: string; link?: string }>) : [],
    );
    expect(rows.find((row) => row.name === 'Битрикс24')?.link).toBe(
      `${PORTAL}/crm/company/details/55/`,
    );
  });

  test('без адреса портала метка есть, ссылки нет; без карточки метки нет', async () => {
    const deps = await seeded(false);
    const [honey, external] = await withSupplierProfiles(
      deps,
      [entry({ supplierId: 'honey' }), entry({ supplierId: 'ext:1', name: 'Из интернета' })],
      offeringRequestOf(request, undefined),
    );
    expect(honey).toMatchObject({ inBitrix: true });
    expect(honey?.bitrixUrl).toBeUndefined();
    expect(external?.inBitrix).toBeUndefined();
    expect(entryLines(external as Entry, 0).join('\n')).not.toContain('Битрикс24');
  });

  test('привязка ещё не выполнялась: метки «нет в Битрикс24» нет ни у одной строки', async () => {
    const deps = await seeded(true, false);
    const entries = await withSupplierProfiles(
      deps,
      [entry({ supplierId: 'honey' }), entry({ supplierId: 'nuts' })],
      offeringRequestOf(request, undefined),
    );
    for (const item of entries) {
      expect(item.inBitrix).toBeUndefined();
      expect(entryLines(item, 0).join('\n')).not.toContain('Битрикс24');
    }
  });

  test('карточку сохраняют заново - связь не теряется (память, как столбец в базе)', async () => {
    const repo = new MemorySupplierRepository();
    await repo.saveCard(card('a', 'А', { bitrixCompanyId: '7' }));
    await repo.saveCard(card('a', 'А ООО'));
    expect((await repo.getCard('a'))?.bitrixCompanyId).toBe('7');
  });
});

describe('фильтр «только из Битрикса»', () => {
  test('bitrixOnly оставляет поставщиков с компанией и сообщает, сколько', async () => {
    const deps = await seeded(true);
    const input = { requestId: REQUEST_ID, bitrixOnly: true };
    // Сотрудник назвал Битрикс в реплике: флаг модели принимается (.76).
    await noteReplyWords(deps.state, CTX.threadId, 'только из Битрикса', deps.clock.now());
    const out = await buildShortlist.execute(input, deps, CTX);
    expect(out.entries.map((item) => item.supplierId)).toEqual(['honey']);
    expect(out.warnings?.join('|')).toContain('Только из Битрикса: оставлено кандидатов 1 из 2');
  });

  test('привязка не выполнялась: список не обнуляется, честное замечание', async () => {
    const deps = await seeded(true, false);
    const input = { requestId: REQUEST_ID, bitrixOnly: true };
    // Сотрудник назвал Битрикс в реплике: флаг модели принимается (.76).
    await noteReplyWords(deps.state, CTX.threadId, 'только из Битрикса', deps.clock.now());
    const out = await buildShortlist.execute(input, deps, CTX);
    expect(out.entries.map((item) => item.supplierId).sort()).toEqual(['honey', 'nuts']);
    expect(out.warnings?.join('|')).toContain('Привязка к Битрикс24 ещё не выполнялась');
  });

  test('без флага в списке оба поставщика', async () => {
    const deps = await seeded(true);
    const out = await buildShortlist.execute({ requestId: REQUEST_ID }, deps, CTX);
    expect(out.entries.map((item) => item.supplierId).sort()).toEqual(['honey', 'nuts']);
    expect(out.warnings?.join('|') ?? '').not.toContain('Битрикса');
  });

  test('сбой чтения карточек: список не обнуляется, замечание честное', async () => {
    const deps = await seeded(true);
    deps.suppliers.getCards = async () => {
      throw new Error('база недоступна');
    };
    const input = { requestId: REQUEST_ID, bitrixOnly: true };
    // Сотрудник назвал Битрикс в реплике: флаг модели принимается (.76).
    await noteReplyWords(deps.state, CTX.threadId, 'только из Битрикса', deps.clock.now());
    const out = await buildShortlist.execute(input, deps, CTX);
    expect(out.warnings?.join('|')).toContain('проверить не удалось');
    expect(out.entries.length).toBeGreaterThan(0);
  });
});
