import { describe, expect, test } from 'bun:test';
import { DomainError } from '@business-ai/core';
import { Bitrix24CompanyCards } from '../../src/adapters/bitrix24-company-card';
import {
  legalFieldText,
  parseLegalEntitiesText,
} from '../../src/adapters/bitrix24-legal-entities-text';
import { LegalEntitiesField } from '../../src/adapters/bitrix24-legal-field';
import { TapCrmSuppliers, linkSuppliersToBitrix } from '../../src/supplier-bitrix-link';
import type { BitrixLinkStore, BitrixLinkSupplier } from '../../src/supplier-bitrix-link';
import type { CrmSupplierCompany, CrmSuppliers } from '../../src/kit/ports/crm-suppliers';

/** Задача 201: поле «Все юридические лица». Названия и ИНН вымышлены (контрольные суммы верны). */

const INN_IP_A = '500123456750';
const INN_IP_B = '500987654393';
const INN_OOO = '5012345672';
const INN_OOO_2 = '7709876545';
const FIELD_CODE = 'UF_CRM_1700000000001';
const FIELD_KEY = 'ufCrm_1700000000001';
const TEXT =
  `1) ИНН ${INN_IP_A} ИП Вымышленов Пётр Петрович\n` +
  `2) ИНН ${INN_IP_B} ИП Вымышленова Анна Ивановна`;

describe('разбор текста «Все юридические лица»', () => {
  test('нумерация «1) 2)», ИНН перед названием', () => {
    expect(parseLegalEntitiesText(TEXT)).toEqual([
      { inn: INN_IP_A, name: 'ИП Вымышленов Пётр Петрович' },
      { inn: INN_IP_B, name: 'ИП Вымышленова Анна Ивановна' },
    ]);
  });

  test('одна строка с «;» и ИНН в скобках после названия', () => {
    const text = `ООО «Ромашка» (ИНН ${INN_OOO}); ИП Вымышленов П. П. (ИНН: ${INN_IP_A})`;
    expect(parseLegalEntitiesText(text)).toEqual([
      { inn: INN_OOO, name: 'ООО «Ромашка»' },
      { inn: INN_IP_A, name: 'ИП Вымышленов П. П.' },
    ]);
  });

  test('нумерация «1.», переводы строк разного вида, повтор ИНН схлопывается', () => {
    const text = `1. ООО Лютик ${INN_OOO}\r\n2. ООО Лютик, ИНН ${INN_OOO}\r\n3. ИНН ${INN_OOO_2}`;
    expect(parseLegalEntitiesText(text)).toEqual([
      { inn: INN_OOO, name: 'ООО Лютик' },
      { inn: INN_OOO_2, name: '' },
    ]);
  });

  test('неверная контрольная сумма и обычные числа не дают юрлица; пусто - пусто', () => {
    expect(parseLegalEntitiesText('ИНН 500123456751 ООО Фальшь, тел. 89001234567')).toEqual([]);
    expect(parseLegalEntitiesText(undefined)).toEqual([]);
    expect(parseLegalEntitiesText('')).toEqual([]);
  });

  test('значение поля: строка или список строк', () => {
    expect(legalFieldText(['a', 'b'])).toBe('a\nb');
    expect(legalFieldText(5)).toBeUndefined();
  });
});

function fieldsClient(calls: string[], fields: Record<string, unknown>, fail = false) {
  return {
    async callMethod(method: string): Promise<unknown> {
      calls.push(method);
      if (fail) throw new DomainError('external_failure', 'портал недоступен');
      return fields;
    },
  };
}

const FIELDS = {
  [FIELD_CODE]: {
    type: 'string',
    title: 'Все юридические лица',
    formLabel: 'Все юридические лица',
  },
  UF_CRM_OTHER: { type: 'string', title: 'Другое поле' },
};

describe('поиск поля по названию', () => {
  test('находит по названию, а не по коду; описание кэшируется', async () => {
    const calls: string[] = [];
    const field = new LegalEntitiesField(fieldsClient(calls, FIELDS) as never, undefined);
    expect(await field.key(undefined)).toBe(FIELD_KEY);
    expect(await field.key(undefined)).toBe(FIELD_KEY);
    expect(calls).toEqual(['crm.company.fields']);
  });

  test('название с другим регистром и в виде {ru: ...}', async () => {
    const field = new LegalEntitiesField(
      fieldsClient([], {
        [FIELD_CODE]: { type: 'string', title: { ru: 'ВСЕ юридические лица:' } },
      }) as never,
      undefined,
    );
    expect(await field.key(undefined)).toBe(FIELD_KEY);
  });

  test('подпись с подсказкой внутри (как на боевом портале); title - код поля', async () => {
    const hint = 'Все юридические лица: название компании 1 (ИНН); название компании 2 (ИНН); ';
    const field = new LegalEntitiesField(
      fieldsClient([], {
        [FIELD_CODE]: {
          type: 'string',
          title: FIELD_CODE,
          formLabel: hint,
          listLabel: hint,
          filterLabel: hint,
        },
      }) as never,
      undefined,
    );
    expect(await field.key(undefined)).toBe(FIELD_KEY);
  });

  test('границы: «группы» не подходит; точное совпадение важнее подсказки', async () => {
    const other = { type: 'string', title: 'UF_CRM_X', formLabel: 'Все юридические лица группы' };
    const hinted = { type: 'string', title: 'UF_CRM_Y', formLabel: 'Все юридические лица (ИНН)' };
    const exact = { type: 'string', title: 'UF_CRM_Z', formLabel: 'Все юридические лица' };
    const only = new LegalEntitiesField(fieldsClient([], { UF_CRM_X: other }) as never, undefined);
    expect(await only.key(undefined)).toBeNull();
    const both = new LegalEntitiesField(
      fieldsClient([], { UF_CRM_Y: hinted, UF_CRM_Z: exact }) as never,
      undefined,
    );
    expect(await both.key(undefined)).toBe('ufCrmZ');
    const empty = new LegalEntitiesField(
      fieldsClient([], { UF_CRM_E: { type: 'string', title: '', formLabel: '  ' } }) as never,
      undefined,
    );
    expect(await empty.key(undefined)).toBeNull();
  });

  test('нет поля или сбой чтения: null; переопределение кодом без запроса', async () => {
    const none = new LegalEntitiesField(fieldsClient([], {}) as never, undefined);
    expect(await none.key(undefined)).toBeNull();
    const down = new LegalEntitiesField(fieldsClient([], {}, true) as never, undefined);
    expect(await down.key(undefined)).toBeNull();
    const calls: string[] = [];
    const forced = new LegalEntitiesField(fieldsClient(calls, {}) as never, FIELD_CODE);
    expect(await forced.key(undefined)).toBe(FIELD_KEY);
    expect(calls).toEqual([]);
  });
});

function cardsClient(item: Record<string, unknown>, requisites: unknown[]) {
  return {
    async callMethod(method: string): Promise<unknown> {
      if (method === 'crm.item.get') return { item };
      return requisites;
    },
  };
}

describe('карточка компании читает юрлиц из поля', () => {
  test('второе юрлицо только в поле; повтор по ИНН объединён, название из реквизита', async () => {
    const field = new LegalEntitiesField(fieldsClient([], FIELDS) as never, undefined);
    const client = cardsClient({ title: 'Лавка', [FIELD_KEY]: TEXT }, [
      { RQ_INN: INN_IP_A, RQ_COMPANY_FULL_NAME: 'ИП Вымышленов Пётр Петрович (реквизит)' },
    ]);
    const card = await new Bitrix24CompanyCards(client as never, undefined, field).read('9');
    expect(card?.legalFieldFound).toBe(true);
    expect(card?.requisites.map((entry) => entry.inn)).toEqual([INN_IP_A, INN_IP_B]);
    expect(card?.requisites[0]?.fullName).toContain('(реквизит)');
    expect(card?.requisites[1]?.fullName).toBe('ИП Вымышленова Анна Ивановна');
  });

  test('поля нет на портале: legalFieldFound=false, реквизиты на месте', async () => {
    const field = new LegalEntitiesField(fieldsClient([], {}) as never, undefined);
    const client = cardsClient({ title: 'Лавка' }, [{ RQ_INN: INN_IP_A }]);
    const card = await new Bitrix24CompanyCards(client as never, undefined, field).read('9');
    expect(card?.legalFieldFound).toBe(false);
    expect(card?.requisites).toHaveLength(1);
  });
});

function company(id: string, inn: string | undefined, legalInns: string[]): CrmSupplierCompany {
  return { id, title: id, ...(inn === undefined ? {} : { inn }), legalInns } as never;
}

class FakeCrm implements CrmSuppliers {
  readonly passes = ['main'];
  constructor(private readonly companies: CrmSupplierCompany[]) {}
  async listSupplierCompanies() {
    return {
      companies: this.companies,
      hasMore: false,
      viewedUntil: null,
      unreadable: 0,
      markerMismatch: 0,
      coveredIds: [],
    };
  }
}

class FakeStore implements BitrixLinkStore {
  writes: string[] = [];
  constructor(private readonly suppliers: BitrixLinkSupplier[]) {}
  async listPage(after: string | null): Promise<BitrixLinkSupplier[]> {
    return after === null ? this.suppliers : [];
  }
  async setCompanyId(id: string, companyId: string): Promise<boolean> {
    this.writes.push(`${id}:${companyId}`);
    return true;
  }
}

async function link(companies: CrmSupplierCompany[], suppliers: BitrixLinkSupplier[]) {
  const tap = new TapCrmSuppliers(new FakeCrm(companies));
  await tap.listSupplierCompanies({ after: null, limit: 50 });
  const store = new FakeStore(suppliers);
  const events: string[] = [];
  const done = { dryRun: false, stoppedBy: 'none' } as const;
  const outcome = await linkSuppliersToBitrix(tap, done, store, (event) => {
    events.push(event);
  });
  return { outcome, store, events };
}

describe('привязка по ИНН из поля «Все юридические лица»', () => {
  test('поставщик со вторым ИНН (только в поле) привязывается', async () => {
    const { store } = await link(
      [company('9', INN_IP_A, [INN_IP_A, INN_IP_B])],
      [{ id: 's2', inn: INN_IP_B, bitrixCompanyId: null }],
    );
    expect(store.writes).toEqual(['s2:9']);
  });

  test('ИНН у двух разных компаний: не привязывать, событие неоднозначности', async () => {
    const { store, events, outcome } = await link(
      [company('9', INN_IP_A, [INN_IP_A, INN_IP_B]), company('10', INN_IP_B, [INN_IP_B])],
      [{ id: 's2', inn: INN_IP_B, bitrixCompanyId: null }],
    );
    expect(store.writes).toEqual([]);
    expect(outcome.ambiguous).toBe(1);
    expect(events).toContain('supplier_bitrix_link_ambiguous');
  });

  test('компания без ИНН нигде считается «без ИНН»', async () => {
    const { outcome } = await link([company('9', undefined, [])], []);
    expect(outcome.withoutInn).toBe(1);
  });
});
