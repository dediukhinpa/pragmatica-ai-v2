import { describe, expect, test } from 'bun:test';
import { DomainError } from '@business-ai/core';
import type {
  CrmSupplierCompany,
  CrmSuppliers,
  CrmSuppliersPage,
  CrmSuppliersQuery,
} from '../../src/kit/ports/crm-suppliers';
import {
  TapCrmSuppliers,
  linkSuppliersToBitrix,
  type BitrixLinkOutcome,
  type BitrixLinkStore,
  type BitrixLinkSupplier,
} from '../../src/supplier-bitrix-link';

/** Задача 201: привязка поставщиков к компаниям Битрикс24 по ИНН. Данные выдуманные. */

const INN_A = '7707083893';
const INN_B = '7736050003';
const INN_C = '7728168971';

function company(
  id: string,
  inn?: string,
  unread?: CrmSupplierCompany['unread'],
): CrmSupplierCompany {
  return {
    id,
    title: `Компания ${id}`,
    modifiedAt: '2026-12-01T00:00:00.000Z',
    websites: [],
    emails: [],
    phones: [],
    contacts: [],
    ...(inn === undefined ? {} : { inn }),
    ...(unread === undefined ? {} : { unread }),
  };
}

/** Двойник порта CRM: только чтение, считает вызовы. Реального портала нет. */
class FakeCrm implements CrmSuppliers {
  readonly passes = ['p1'];
  calls = 0;
  constructor(
    private readonly pages: CrmSupplierCompany[][],
    private readonly failAt?: number,
  ) {}

  async listSupplierCompanies(query: CrmSuppliersQuery): Promise<CrmSuppliersPage> {
    const index = query.after === null ? 0 : Number(query.after.id);
    this.calls += 1;
    if (this.failAt === index) throw new DomainError('external_failure', 'портал недоступен');
    const companies = this.pages[index] ?? [];
    const more = index + 1 < this.pages.length;
    return {
      companies,
      hasMore: more,
      viewedUntil: { modifiedAt: '2026-12-01T00:00:00.000Z', id: String(index + 1) },
      markerMismatch: 0,
      coveredIds: [],
      unreadable: 0,
    };
  }
}

class FakeStore implements BitrixLinkStore {
  writes: Array<[string, string]> = [];
  constructor(readonly rows: BitrixLinkSupplier[]) {}

  async listPage(afterId: string | null, limit: number): Promise<BitrixLinkSupplier[]> {
    return this.rows.filter((row) => afterId === null || row.id > afterId).slice(0, limit);
  }

  async setCompanyId(supplierId: string, companyId: string): Promise<boolean> {
    const row = this.rows.find((item) => item.id === supplierId);
    if (row === undefined || row.bitrixCompanyId === companyId) return false;
    row.bitrixCompanyId = companyId;
    this.writes.push([supplierId, companyId]);
    return true;
  }
}

function supplier(
  id: string,
  inn: string | null,
  linked: string | null = null,
): BitrixLinkSupplier {
  return { id, inn, bitrixCompanyId: linked };
}

/** Проход по CRM читает список через прослойку; затем ставится связь по прочитанному. */
async function pass(
  crm: FakeCrm,
  store: FakeStore,
  result: { dryRun: boolean; stoppedBy: 'none' | 'budget' } = { dryRun: false, stoppedBy: 'none' },
  extra: { unreadable?: number } = {},
): Promise<{ outcome: BitrixLinkOutcome; events: Array<[string, unknown]> }> {
  const events: Array<[string, unknown]> = [];
  const tap = new TapCrmSuppliers(crm);
  // Как runSupplierCrmPass: идём по страницам до конца.
  let after = null as { modifiedAt: string; id: string } | null;
  for (;;) {
    const page = await tap.listSupplierCompanies({ after, limit: 50 });
    if (!page.hasMore || page.viewedUntil === null) break;
    after = page.viewedUntil;
  }
  tap.unreadable += extra.unreadable ?? 0;
  const outcome = await linkSuppliersToBitrix(tap, result, store, (event, fields) => {
    events.push([event, fields]);
  });
  return { outcome, events };
}

describe('привязка к Битрикс24 по ИНН внутри суточного прохода', () => {
  test('однозначное совпадение пишет id, без ИНН и без совпадения не трогаем', async () => {
    const store = new FakeStore([
      supplier('s1', INN_A),
      supplier('s2', null),
      supplier('s3', INN_C),
    ]);
    const crm = new FakeCrm([[company('11', INN_A), company('12', INN_B), company('13')]]);
    const { outcome, events } = await pass(crm, store);
    expect(outcome).toMatchObject({ status: 'done', companies: 3, withoutInn: 1, linked: 1 });
    expect(store.writes).toEqual([['s1', '11']]);
    expect(events.map(([name]) => name)).toContain('supplier_bitrix_link');
  });

  test('прослойка не добавляет запросов к порталу: столько же вызовов, что и без неё', async () => {
    const pages = [[company('11', INN_A)], [company('12', INN_B)], [company('13', INN_C)]];
    const plain = new FakeCrm(pages);
    let after = null as { modifiedAt: string; id: string } | null;
    for (;;) {
      const page = await plain.listSupplierCompanies({ after, limit: 50 });
      if (!page.hasMore || page.viewedUntil === null) break;
      after = page.viewedUntil;
    }
    const tapped = new FakeCrm(pages);
    await pass(tapped, new FakeStore([]));
    expect(tapped.calls).toBe(plain.calls);
  });

  test('несколько компаний или поставщиков с одним ИНН - не привязываем', async () => {
    const store = new FakeStore([
      supplier('s1', INN_A),
      supplier('s2', INN_B),
      supplier('s3', INN_B),
    ]);
    const crm = new FakeCrm([[company('11', INN_A), company('12', INN_A), company('13', INN_B)]]);
    const { outcome, events } = await pass(crm, store);
    expect(outcome).toMatchObject({ status: 'done', linked: 0, ambiguous: 2 });
    expect(store.writes).toEqual([]);
    expect(events).toContainEqual(['supplier_bitrix_link_ambiguous', { count: 2 }]);
  });

  test('реквизиты компании не прочитаны: список неполный, ничего не привязываем', async () => {
    const store = new FakeStore([supplier('s1', INN_A)]);
    const crm = new FakeCrm([[company('11', INN_A), company('12', INN_B, ['requisites'])]]);
    const { outcome, events } = await pass(crm, store);
    expect(outcome).toMatchObject({ status: 'skipped', reason: 'requisites_unread' });
    expect(store.writes).toEqual([]);
    expect(events).toContainEqual([
      'supplier_bitrix_link_skipped',
      { reason: 'requisites_unread' },
    ]);
  });

  test('оборванный проход, нечитаемые строки и пробный проход - не привязываем', async () => {
    const crm = () => new FakeCrm([[company('11', INN_A)]]);
    const stopped = await pass(crm(), new FakeStore([supplier('s1', INN_A)]), {
      dryRun: false,
      stoppedBy: 'budget',
    });
    expect(stopped.outcome).toMatchObject({ status: 'skipped', reason: 'stopped_budget' });
    const rows = await pass(crm(), new FakeStore([supplier('s1', INN_A)]), undefined, {
      unreadable: 2,
    });
    expect(rows.outcome).toMatchObject({ status: 'skipped', reason: 'unreadable_rows' });
    const store = new FakeStore([supplier('s1', INN_A)]);
    const dry = await pass(crm(), store, { dryRun: true, stoppedBy: 'none' });
    expect(dry.outcome.status).toBe('skipped');
    expect(dry.events).toEqual([]);
    expect(store.writes).toEqual([]);
  });

  test('неверный ИНН не сопоставляется; уже стоящая связь не снимается', async () => {
    const store = new FakeStore([supplier('s1', '1234567890'), supplier('s2', INN_B, '99')]);
    const crm = new FakeCrm([[company('11', '1234567890'), company('12', INN_C)]]);
    const { outcome } = await pass(crm, store);
    expect(outcome).toMatchObject({ linked: 0, unchanged: 0 });
    expect(store.rows[1]?.bitrixCompanyId).toBe('99');
  });

  test('связь уже верная: unchanged, записи нет; другая однозначная - обновление', async () => {
    const store = new FakeStore([supplier('s1', INN_A, '11'), supplier('s2', INN_B, '5')]);
    const crm = new FakeCrm([[company('11', INN_A), company('12', INN_B)]]);
    const { outcome } = await pass(crm, store);
    expect(outcome).toMatchObject({ linked: 1, unchanged: 1 });
    expect(store.writes).toEqual([['s2', '12']]);
  });

  test('сбой базы: событие, не падение', async () => {
    const store = new FakeStore([supplier('s1', INN_A)]);
    store.setCompanyId = async () => {
      throw new DomainError('external_failure', 'база недоступна');
    };
    const crm = new FakeCrm([[company('11', INN_A)]]);
    const { outcome, events } = await pass(crm, store);
    expect(outcome.status).toBe('failed');
    expect(events.map(([name]) => name)).toContain('supplier_bitrix_link_failed');
  });
});
