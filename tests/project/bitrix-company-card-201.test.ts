import { describe, expect, test } from 'bun:test';
import { DomainError } from '@business-ai/core';
import { Bitrix24CompanyCards } from '../../src/adapters/bitrix24-company-card';
import {
  compareLegalData,
  readBitrixCompanyCard,
  type BitrixCompanyCard,
  type BitrixCompanyReader,
} from '../../src/agents/suppliers/bitrix-company';
import { supplierCardsTools } from '../../src/agents/suppliers/tools';
import type { SupplierCard } from '../../src/kit/domain/supplier-card';
import { THREAD_A, USER_A, buildSupplierWorld, turnContext } from '../agents/suppliers-support';

/** Задача 201: юрлица и реквизиты из Битрикса в момент вопроса; чтение; данные вымышлены. */

const INN = '7707083893';
const OTHER_INN = '7736050003';
const ctx = turnContext(USER_A, THREAD_A, 'documents');

function card(patch: Partial<SupplierCard> = {}): SupplierCard {
  return {
    id: 'sup-1',
    name: 'ООО Ромашка',
    status: 'active',
    inn: INN,
    contacts: [],
    supplies: { categories: [], brands: [], regions: [] },
    terms: {},
    notes: [],
    ...patch,
  };
}

function company(patch: Partial<BitrixCompanyCard> = {}): BitrixCompanyCard {
  return {
    id: '55',
    title: 'Ромашка',
    url: 'https://portal.example.test/crm/company/details/55/',
    requisites: [{ fullName: 'ООО Ромашка', inn: INN }],
    legalFieldFound: true,
    ...patch,
  };
}

class FakeReader implements BitrixCompanyReader {
  calls: string[] = [];
  constructor(private readonly result: BitrixCompanyCard | null | Error) {}
  async read(companyId: string): Promise<BitrixCompanyCard | null> {
    this.calls.push(companyId);
    if (this.result instanceof Error) throw this.result;
    return this.result;
  }
}

async function world(saved: SupplierCard, reader?: BitrixCompanyReader) {
  const base = buildSupplierWorld();
  await base.suppliers.saveCard(saved);
  const extra = reader === undefined ? {} : { bitrixCompany: reader };
  const host = { supplierCards: { ...base.deps, ...extra } };
  return { host, suppliers: base.suppliers };
}

describe('readBitrixCompanyCard', () => {
  test('инструмент входит в набор карточек', () => {
    expect(supplierCardsTools().map((tool) => tool.name)).toContain('readBitrixCompanyCard');
  });

  test('нет связи: not_in_bitrix, портал не читается', async () => {
    const reader = new FakeReader(company());
    const { host } = await world(card(), reader);
    const out = await readBitrixCompanyCard.execute({ supplierId: 'sup-1' }, host, ctx);
    expect(out.status).toBe('not_in_bitrix');
    expect(reader.calls).toEqual([]);
  });

  test('нет карточки базы: supplier_not_found', async () => {
    const { host } = await world(card());
    const out = await readBitrixCompanyCard.execute({ supplierId: 'нет' }, host, ctx);
    expect(out.status).toBe('supplier_not_found');
  });

  test('связь есть, расхождений нет: ИНН маскирован, база не тронута', async () => {
    const reader = new FakeReader(company());
    const { host, suppliers } = await world(card({ bitrixCompanyId: '55' }), reader);
    const before = JSON.stringify(await suppliers.getCard('sup-1'));
    const out = await readBitrixCompanyCard.execute({ supplierId: 'sup-1' }, host, ctx);
    expect(reader.calls).toEqual(['55']);
    expect(out.status).toBe('ok');
    expect(out.conflicts).toBeUndefined();
    expect(out.bitrix?.url).toContain('/crm/company/details/55/');
    expect(JSON.stringify(out)).not.toContain(INN);
    expect(out.bitrix?.legalEntities[0]?.inn).toBe('***3893');
    expect(JSON.stringify(await suppliers.getCard('sup-1'))).toBe(before);
  });

  test('ИНН и название расходятся: показаны оба варианта, ничего не записано', async () => {
    const reader = new FakeReader(
      company({ title: 'Другая', requisites: [{ fullName: 'ООО Лютик', inn: OTHER_INN }] }),
    );
    const { host, suppliers } = await world(card({ bitrixCompanyId: '55' }), reader);
    const out = await readBitrixCompanyCard.execute({ supplierId: 'sup-1' }, host, ctx);
    const fields = (out.conflicts ?? []).map((item) => item.field);
    expect(fields).toContain('inn');
    expect(fields).toContain('legalName');
    const inn = out.conflicts?.find((item) => item.field === 'inn');
    expect(inn?.base).toEqual(['***3893']);
    expect(inn?.bitrix).toEqual(['***0003']);
    expect((await suppliers.getCard('sup-1'))?.inn).toBe(INN);
  });

  test('Битрикс не отвечает: unavailable без падения; компании нет: not_in_bitrix', async () => {
    const down = await world(
      card({ bitrixCompanyId: '55' }),
      new FakeReader(new DomainError('external_failure', 'портал недоступен')),
    );
    const downOut = await readBitrixCompanyCard.execute({ supplierId: 'sup-1' }, down.host, ctx);
    expect(downOut.status).toBe('unavailable');
    const gone = await world(card({ bitrixCompanyId: '55' }), new FakeReader(null));
    const goneOut = await readBitrixCompanyCard.execute({ supplierId: 'sup-1' }, gone.host, ctx);
    expect(goneOut.status).toBe('not_in_bitrix');
    const none = await world(card({ bitrixCompanyId: '55' }));
    const noneOut = await readBitrixCompanyCard.execute({ supplierId: 'sup-1' }, none.host, ctx);
    expect(noneOut.status).toBe('not_configured');
  });
});

describe('сравнение юрлиц', () => {
  test('несколько юрлиц карточки: совпадение любого ИНН - не расхождение', () => {
    const base = card({ legalEntities: [{ name: 'ООО Лютик', inn: OTHER_INN }] });
    expect(
      compareLegalData(base, company({ requisites: [{ fullName: 'ООО Лютик', inn: OTHER_INN }] })),
    ).toEqual([]);
  });

  test('нет значения с одной из сторон - не расхождение', () => {
    expect(compareLegalData(card({ inn: undefined }), company({ requisites: [] }))).toEqual([]);
  });
});

describe('Bitrix24CompanyCards: только чтение, два запроса', () => {
  test('crm.item.get и crm.requisite.list; других методов нет', async () => {
    const methods: string[] = [];
    const client = {
      async callMethod(method: string): Promise<unknown> {
        methods.push(method);
        if (method === 'crm.item.get') return { item: { title: 'Ромашка' } };
        return [{ RQ_INN: INN, RQ_COMPANY_FULL_NAME: 'ООО Ромашка', RQ_OGRNIP: '' }];
      },
    };
    const reader = new Bitrix24CompanyCards(client as never, 'https://portal.example.test');
    const found = await reader.read('55');
    // Описание полей (файловые поля, задача 211) - тоже чтение; с общим кэшем оно уже есть.
    expect(methods).toEqual(['crm.item.get', 'crm.requisite.list', 'crm.company.fields']);
    expect(found?.requisites[0]).toMatchObject({ inn: INN, fullName: 'ООО Ромашка' });
    expect(found?.url).toBe('https://portal.example.test/crm/company/details/55/');
  });

  test('компании нет (not_found или пустой item): null и один запрос', async () => {
    const methods: string[] = [];
    const missing = {
      async callMethod(method: string): Promise<unknown> {
        methods.push(method);
        throw new DomainError('not_found', 'нет');
      },
    };
    expect(await new Bitrix24CompanyCards(missing as never, undefined).read('55')).toBeNull();
    const empty = { async callMethod(): Promise<unknown> { return { item: null }; } };
    expect(await new Bitrix24CompanyCards(empty as never, undefined).read('55')).toBeNull();
    expect(methods).toEqual(['crm.item.get']);
  });
});
