import { describe, expect, test } from 'bun:test';
import { runCrmLinkCommand } from '../../src/crm-suppliers-link-command';
import { createCrmSuppliersRunner } from '../../src/crm-suppliers-run';
import type { BitrixLinkStore, BitrixLinkSupplier } from '../../src/supplier-bitrix-link';
import type { CrmSupplierCompany, CrmSuppliers } from '../../src/kit/ports/crm-suppliers';

/** Задача 201: разовая привязка без полного прохода; данные выдуманные. */

const INN = '7707083893';

class FakeCrm implements CrmSuppliers {
  readonly passes = ['main'];
  calls = 0;
  async listSupplierCompanies() {
    this.calls += 1;
    const company = { id: '55', name: 'Ромашка', inn: INN } as unknown as CrmSupplierCompany;
    return {
      companies: [company],
      hasMore: false,
      viewedUntil: null,
      unreadable: 0,
      skipped: 0,
      markerMismatch: 0,
      coveredIds: ['55'],
    };
  }
}

class FakeStore implements BitrixLinkStore {
  writes: string[] = [];
  async listPage(after: string | null): Promise<BitrixLinkSupplier[]> {
    return after === null ? [{ id: 's1', inn: INN, bitrixCompanyId: null }] : [];
  }
  async setCompanyId(id: string, companyId: string): Promise<boolean> {
    this.writes.push(`${id}:${companyId}`);
    return true;
  }
}

function build(store: FakeStore, crm: FakeCrm, held = false) {
  return createCrmSuppliersRunner({
    pass: { crm } as never,
    lock: {
      acquire: async () =>
        held ? null : { renew: async () => true, release: async () => undefined },
    } as never,
    missingMaxPercent: 10,
    bitrixLink: store,
  });
}

describe('crm-suppliers-link: только привязка', () => {
  test('без --apply: числа есть, в базу не пишется', async () => {
    const store = new FakeStore();
    const lines: string[] = [];
    const code = await runCrmLinkCommand([], build(store, new FakeCrm()), (l) => lines.push(l));
    expect(code).toBe(0);
    expect(store.writes).toEqual([]);
    expect(lines.join('\n')).toContain('было бы привязано 1');
  });

  test('с --apply: пишется единственная связь, портал читается один раз', async () => {
    const store = new FakeStore();
    const crm = new FakeCrm();
    const lines: string[] = [];
    const code = await runCrmLinkCommand(['--apply'], build(store, crm), (l) => lines.push(l));
    expect(code).toBe(0);
    expect(store.writes).toEqual(['s1:55']);
    expect(crm.calls).toBe(1);
  });

  test('блокировка занята: код 2, ничего не прочитано и не записано', async () => {
    const store = new FakeStore();
    const crm = new FakeCrm();
    const code = await runCrmLinkCommand(['--apply'], build(store, crm, true), () => undefined);
    expect(code).toBe(2);
    expect(crm.calls).toBe(0);
    expect(store.writes).toEqual([]);
  });

  test('лишний аргумент отвергается', async () => {
    const runner = build(new FakeStore(), new FakeCrm());
    const code = await runCrmLinkCommand(['--all'], runner, () => undefined);
    expect(code).toBe(1);
  });
});
