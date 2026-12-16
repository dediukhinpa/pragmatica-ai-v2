import { describe, expect, test } from 'bun:test';
import { Bitrix24CompanyCards } from '../../src/adapters/bitrix24-company-card';
import { companyFileFields } from '../../src/adapters/bitrix24-company-files';
import type { ItemFieldInfos } from '../../src/adapters/bitrix24-item-fields';
import { LegalEntitiesField } from '../../src/adapters/bitrix24-legal-field';
import { readBitrixCompanyCard } from '../../src/agents/suppliers/bitrix-company';
import type { BitrixCompanyCard } from '../../src/agents/suppliers/bitrix-company';
import { THREAD_A, USER_A, buildSupplierWorld, turnContext } from '../agents/suppliers-support';

/** Задача 211: файловые поля компании Битрикса как материалы со ссылкой; данные вымышлены. */

const ORIGIN = 'https://portal.example.test';
const PRESENTATION = '/bitrix/tools/crm_show_file.php?fileId=101&ownerId=9';
const PRICE_A = '/bitrix/tools/crm_show_file.php?fileId=102&ownerId=9';
const PRICE_B = 'https://files.example.test/price-b.xlsx';

function infos(): ItemFieldInfos {
  const field = (type: string, labels: string[]) => ({ type, labels, options: new Map() });
  return new Map([
    ['ufCrm_100', field('file', ['UF_CRM_100', 'Презентация'])],
    ['ufCrm_101', field('file', ['UF_CRM_101', 'Прайсы: файлы по сезонам'])],
    ['ufCrm_102', field('file', ['UF_CRM_102', 'Портфолио'])],
    ['ufCrm_103', field('string', ['UF_CRM_103', 'Комментарий'])],
  ]) as ItemFieldInfos;
}

describe('файловые поля компании', () => {
  test('поля по типу «файл», подпись из описания, ссылка как в ответе', () => {
    const item = {
      ufCrm_100: { id: 101, url: PRESENTATION, urlMachine: '/machine/101' },
      ufCrm_101: [
        { id: 102, url: PRICE_A },
        { id: 103, url: PRICE_B, name: 'price-b.xlsx' },
      ],
      ufCrm_103: { url: '/not-a-file-field' },
    };
    expect(companyFileFields(item, infos(), ORIGIN)).toEqual([
      { label: 'Презентация', links: [{ url: `${ORIGIN}${PRESENTATION}` }] },
      {
        label: 'Прайсы',
        links: [{ url: `${ORIGIN}${PRICE_A}` }, { url: PRICE_B, name: 'price-b.xlsx' }],
      },
    ]);
  });

  test('пустое, без ссылок (одни id) и не пришедшее поле молча пропускаются', () => {
    const item = { ufCrm_100: null, ufCrm_101: [], ufCrm_102: 555 };
    expect(companyFileFields(item, infos(), ORIGIN)).toEqual([]);
    expect(companyFileFields({}, infos(), ORIGIN)).toEqual([]);
  });

  test('относительная ссылка без адреса портала не выдумывается; повторы схлопываются', () => {
    const item = {
      ufCrm_100: { url: PRESENTATION },
      ufCrm_101: [{ url: PRICE_B }, { url: PRICE_B }],
    };
    expect(companyFileFields(item, infos(), undefined)).toEqual([
      { label: 'Прайсы', links: [{ url: PRICE_B }] },
    ]);
  });
});

const FIELDS = {
  UF_CRM_100: { type: 'file', title: 'UF_CRM_100', formLabel: 'Презентация' },
  UF_CRM_103: { type: 'string', title: 'UF_CRM_103', formLabel: 'Комментарий' },
};

function client(item: Record<string, unknown>, calls: string[], fieldsFail = false) {
  return {
    async callMethod(method: string): Promise<unknown> {
      calls.push(method);
      if (method === 'crm.item.get') return { item };
      if (method === 'crm.company.fields') {
        if (fieldsFail) throw new Error('не должно дойти: сбой описания обрабатывается выше');
        return FIELDS;
      }
      return [];
    },
  };
}

describe('карточка компании читает файлы в том же чтении', () => {
  test('files в карточке; запросы только чтение, Event.get не вызывается', async () => {
    const calls: string[] = [];
    const api = client({ title: 'Лавка', ufCrm_100: { url: PRESENTATION } }, calls);
    const field = new LegalEntitiesField(api as never, undefined);
    const card = await new Bitrix24CompanyCards(api as never, ORIGIN, field).read('9');
    expect(card?.files).toEqual([
      { label: 'Презентация', links: [{ url: `${ORIGIN}${PRESENTATION}` }] },
    ]);
    expect(calls.sort()).toEqual(['crm.company.fields', 'crm.item.get', 'crm.requisite.list']);
    expect(calls.some((method) => method.startsWith('event'))).toBe(false);
  });

  test('файлов нет - ключа files нет', async () => {
    const api = client({ title: 'Лавка' }, []);
    const field = new LegalEntitiesField(api as never, undefined);
    const card = await new Bitrix24CompanyCards(api as never, ORIGIN, field).read('9');
    expect(card?.files).toBeUndefined();
  });
});

describe('инструмент отдаёт материалы', () => {
  test('files в ответе readBitrixCompanyCard; нет файлов - ключа нет', async () => {
    const base = buildSupplierWorld();
    await base.suppliers.saveCard({
      id: 'sup-1',
      name: 'Лавка',
      status: 'active',
      bitrixCompanyId: '9',
      contacts: [],
      supplies: { categories: [], brands: [], regions: [] },
      terms: {},
      notes: [],
    });
    const make = (files: BitrixCompanyCard['files']) => ({
      supplierCards: {
        ...base.deps,
        bitrixCompany: {
          read: async (): Promise<BitrixCompanyCard> => ({
            id: '9',
            title: 'Лавка',
            requisites: [],
            legalFieldFound: true,
            ...(files === undefined ? {} : { files }),
          }),
        },
      },
    });
    const ctx = turnContext(USER_A, THREAD_A, 'documents');
    const files = [{ label: 'Презентация', links: [{ url: `${ORIGIN}${PRESENTATION}` }] }];
    const input = { supplierId: 'sup-1' };
    const withFiles = await readBitrixCompanyCard.execute(input, make(files), ctx);
    expect(withFiles.files).toEqual(files);
    const without = await readBitrixCompanyCard.execute(input, make(undefined), ctx);
    expect(without.files).toBeUndefined();
  });
});
