import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { ExternalAccessDeniedError, isDomainError } from '@business-ai/core';
import {
  Bitrix24CrmSuppliers,
  CRM_SUPPLIER_MAX_CONTACTS,
  type Bitrix24SupplierMarker,
} from '../../src/adapters/bitrix24-crm-suppliers';
import {
  CRM_SUPPLIERS_PORTS_KEY,
  buildCrmSupplierPorts,
  crmSupplierPortsOf,
  supplierMarkersOf,
} from '../../src/adapters/crm-supplier-ports';
import { MAX_CONTACTS } from '../../src/kit/domain/supplier-card';
import type { CrmSuppliersPage } from '../../src/kit/ports/crm-suppliers';
import { FakeCrmPortal, READ_METHODS, minuteOf, type FakeCompany } from './crm-portal-fake';

/** Чтение компаний-поставщиков портала; основа - тесты адаптера прежнего репозитория. */

const TYPE: Bitrix24SupplierMarker = { kind: 'companyType', value: 'SUPPLIER' };
const CATEGORY_ID = 8;
const OTHER_CATEGORY_ID = 3;
const CATEGORY: Bitrix24SupplierMarker = { kind: 'category', id: CATEGORY_ID };
const TYPE_PASS = 'companyType-SUPPLIER';
const CATEGORY_PASS = 'category-8';
const PAGE_SIZE = 50;
const LONG_LIST = 120;
const PAGES_OF_LONG_LIST = 3;
const BIG_LIMIT = 500;
const LATE_MINUTE = 5000;

let portal: FakeCrmPortal;
let logs: Array<{ event: string; fields: Record<string, string | number> }>;

beforeEach(() => {
  portal = new FakeCrmPortal();
  logs = [];
});

// Каждый тест файла заодно доказывает, что адаптер портал только читает.
afterEach(() => {
  expect(portal.forbidden).toEqual([]);
  const unexpected = portal.calls.filter((m) => m !== 'batch' && !READ_METHODS.includes(m));
  expect(unexpected).toEqual([]);
});

function adapter(...markers: Bitrix24SupplierMarker[]): Bitrix24CrmSuppliers {
  return new Bitrix24CrmSuppliers({
    portal: portal.client(),
    markers: markers.length === 0 ? [TYPE] : markers,
    logger: (event, fields) => logs.push({ event, fields }),
  });
}

function range(count: number, extra: Partial<FakeCompany> = {}): FakeCompany[] {
  return Array.from({ length: count }, (_, index) => ({
    id: index + 1,
    minute: index + 1,
    ...extra,
  }));
}

const ids = (page: CrmSuppliersPage): string[] => page.companies.map(({ id }) => id);
const freshIds = (page: CrmSuppliersPage): string[] =>
  page.companies.filter(({ replayed }) => replayed !== true).map(({ id }) => id);

describe('признак «тип компании»', () => {
  test('фильтр уходит порталу, чужие типы не читаются', async () => {
    portal.add({ id: 1, minute: 1 }, { id: 2, minute: 2, type: 'CUSTOMER' });
    const page = await adapter().listSupplierCompanies({ after: null, limit: 10 });
    expect(ids(page)).toEqual(['1']);
    // Тип компании - в основном направлении: воронку поставщиков читает свой проход.
    expect(portal.itemFilters[0]).toEqual({ categoryId: 0, typeId: 'SUPPLIER' });
    expect(page.markerMismatch).toBe(0);
  });

  test('портал игнорирует фильтр: чужие отброшены и посчитаны, курсор их проходит', async () => {
    portal.ignoreMarkerFilter = true;
    portal.add(...range(70, { type: 'CUSTOMER' }), { id: 1, minute: 1 });
    const page = await adapter().listSupplierCompanies({ after: null, limit: 10 });
    expect(ids(page)).toEqual(['1']);
    expect(page.hasMore).toBe(false);
    expect(page.markerMismatch).toBe(69);
    expect(page.viewedUntil).toEqual({ modifiedAt: minuteOf(70), id: '70' });
    expect(logs.at(-1)?.fields.markerMismatch).toBe(69);
  });

  test('регистр и пробелы в настройке не важны', async () => {
    portal.ignoreMarkerFilter = true;
    portal.add({ id: 1, minute: 1 }, { id: 2, minute: 2, type: 'CUSTOMER' });
    const crm = adapter({ kind: 'companyType', value: ' supplier ' });
    expect(crm.passes).toEqual([TYPE_PASS]);
    expect(ids(await crm.listSupplierCompanies({ after: null, limit: 10 }))).toEqual(['1']);
  });
});

describe('страницы и курсор', () => {
  test('все страницы прочитаны по разу, реквизиты - порциями', async () => {
    portal.add(...range(LONG_LIST));
    const page = await adapter().listSupplierCompanies({ after: null, limit: BIG_LIMIT });
    expect(ids(page).map(Number)).toEqual(range(LONG_LIST).map(({ id }) => id));
    expect(page.hasMore).toBe(false);
    expect(portal.count('crm.item.list')).toBe(PAGES_OF_LONG_LIST);
    expect(portal.count('crm.requisite.list')).toBe(PAGES_OF_LONG_LIST);
    // Описание полей - один раз на чтение, а не на страницу.
    expect(portal.count('crm.company.fields')).toBe(1);
  });

  test('предел меньше списка: читается одна страница, дальше есть ещё', async () => {
    portal.add(...range(LONG_LIST));
    const page = await adapter().listSupplierCompanies({ after: null, limit: 10 });
    expect(page.companies).toHaveLength(10);
    expect(page.hasMore).toBe(true);
    expect(portal.count('crm.item.list')).toBe(1);
  });

  test('равное время различается по id, запас перед курсором помечен повтором', async () => {
    portal.add(...range(4).map(({ id }) => ({ id, minute: 5 })));
    portal.add({ id: 5, minute: 6 }, { id: 6, minute: 1 });
    const first = await adapter().listSupplierCompanies({ after: null, limit: 3 });
    expect(ids(first)).toEqual(['6', '1', '2']);
    const second = await adapter().listSupplierCompanies({ after: first.viewedUntil, limit: 10 });
    expect(freshIds(second)).toEqual(['3', '4', '5']);
    expect(second.companies.filter(({ replayed }) => replayed).map(({ id }) => id)).toEqual([
      '6',
      '1',
      '2',
    ]);
  });

  test('одно время у всех: ни пропусков, ни повторов', async () => {
    portal.add(...range(LONG_LIST).map(({ id }) => ({ id, minute: 5 })));
    const page = await adapter().listSupplierCompanies({ after: null, limit: BIG_LIMIT });
    expect(ids(page).map(Number)).toEqual(range(LONG_LIST).map(({ id }) => id));
    expect(page.hasMore).toBe(false);
  });

  test.each([
    ['тип', TYPE, {}],
    ['воронка', CATEGORY, { categoryId: CATEGORY_ID }],
  ] as const)('%s: правка посреди чтения не теряет и не задваивает', async (_n, marker, extra) => {
    portal.add(...range(LONG_LIST, extra));
    // Прочитанная компания уходит в конец: чтение по смещению потеряло бы 51-ю.
    portal.onPage = (page) => {
      if (page === 2) portal.touch(1, LATE_MINUTE);
    };
    const read = ids(
      await adapter(marker).listSupplierCompanies({ after: null, limit: BIG_LIMIT }),
    );
    expect(new Set(read).size).toBe(read.length);
    expect(read).toHaveLength(LONG_LIST);
    expect(read).toContain(String(PAGE_SIZE + 1));
    expect(read.at(-1)).toBe('1');
  });

  test('пустой портал: пустая порция, курсора нет', async () => {
    const page = await adapter().listSupplierCompanies({ after: null, limit: 10 });
    expect(page).toMatchObject({ companies: [], hasMore: false, viewedUntil: null });
    expect(portal.calls).toEqual(['crm.item.list']);
  });
});

describe('признак «воронка» и объединение', () => {
  /** 1 - только тип; 2 - только воронка; 3 - и то и другое; 4 - ни то ни другое. */
  function seedMixed(): void {
    portal.add(
      { id: 1, minute: 1 },
      { id: 2, minute: 2, type: 'CUSTOMER', categoryId: CATEGORY_ID },
      { id: 3, minute: 3, categoryId: CATEGORY_ID },
      { id: 4, minute: 4, type: 'CUSTOMER', categoryId: OTHER_CATEGORY_ID },
    );
  }

  test('воронка читается одним crm.item.list: поля компании в той же строке', async () => {
    portal.add(
      {
        id: 1,
        minute: 1,
        categoryId: CATEGORY_ID,
        emails: ['a@example.test'],
        requisites: [{ inn: '7701234567' }],
      },
      { id: 2, minute: 2, categoryId: OTHER_CATEGORY_ID },
    );
    const page = await adapter(CATEGORY).listSupplierCompanies({ after: null, limit: 10 });
    expect(ids(page)).toEqual(['1']);
    expect(page.companies[0]).toMatchObject({ inn: '7701234567', emails: ['a@example.test'] });
    expect(page.companies[0]?.unread).toBeUndefined();
    expect(portal.itemFilters[0]).toEqual({ categoryId: CATEGORY_ID });
    // crm.company.list компании воронки отдаёт пустыми (бой 08.12): его нет в списке чтения.
    expect(portal.calls).not.toContain('crm.company.list');
    // Мультиполя, связи и поля анкеты без явного select портал не отдаёт.
    expect(portal.itemSelects[0]).toEqual(
      expect.arrayContaining(['fm', 'contactIds', 'comments', 'typeId', 'ufCrm_1773305827840']),
    );
  });

  test('воронка: все страницы и продолжение с курсора', async () => {
    portal.add(...range(LONG_LIST, { categoryId: CATEGORY_ID }));
    const all = await adapter(CATEGORY).listSupplierCompanies({ after: null, limit: BIG_LIMIT });
    expect(all.companies).toHaveLength(LONG_LIST);
    expect(portal.count('crm.item.list')).toBe(PAGES_OF_LONG_LIST);
    const first = await adapter(CATEGORY).listSupplierCompanies({ after: null, limit: 2 });
    const next = await adapter(CATEGORY).listSupplierCompanies({
      after: first.viewedUntil,
      limit: 3,
    });
    expect(freshIds(next)).toEqual(['3', '4', '5']);
  });

  test('воронка: портал игнорирует фильтр - чужие и без воронки не отдаются', async () => {
    portal.ignoreMarkerFilter = true;
    seedMixed();
    const page = await adapter(CATEGORY).listSupplierCompanies({ after: null, limit: 10 });
    expect(ids(page)).toEqual(['2', '3']);
    expect(page.markerMismatch).toBe(2);
  });

  test('объединение: каждая компания один раз, уже прочитанная названа покрытой', async () => {
    seedMixed();
    const crm = adapter(CATEGORY, TYPE);
    expect(crm.passes).toEqual([CATEGORY_PASS, TYPE_PASS]);
    const byCategory = await crm.listSupplierCompanies({
      pass: CATEGORY_PASS,
      after: null,
      limit: 10,
    });
    const byType = await crm.listSupplierCompanies({ pass: TYPE_PASS, after: null, limit: 10 });
    expect(ids(byCategory)).toEqual(['2', '3']);
    expect(ids(byType)).toEqual(['1']);
    expect(byType.markerMismatch).toBe(0);
    expect(byType.coveredIds).toEqual([]);
    expect(byType.viewedUntil).toEqual({ modifiedAt: minuteOf(1), id: '1' });
  });

  test('тип: портал игнорирует фильтр - компания воронки названа покрытой', async () => {
    portal.ignoreMarkerFilter = true;
    seedMixed();
    const byType = await adapter(CATEGORY, TYPE).listSupplierCompanies({
      pass: TYPE_PASS,
      after: null,
      limit: 10,
    });
    expect(ids(byType)).toEqual(['1']);
    // Без этого списка компания 3 выглядела бы пропавшей из прохода типа.
    expect(byType.coveredIds).toEqual(['3']);
    expect(byType.markerMismatch).toBe(2);
    expect(byType.viewedUntil).toEqual({ modifiedAt: minuteOf(4), id: '4' });
  });

  test('номер воронки числом, а не строкой: сверка и покрытие те же', async () => {
    portal.numericCategoryId = true;
    portal.ignoreMarkerFilter = true;
    seedMixed();
    const byType = await adapter(CATEGORY, TYPE).listSupplierCompanies({
      pass: TYPE_PASS,
      after: null,
      limit: 10,
    });
    expect(ids(byType)).toEqual(['1']);
    expect(byType.coveredIds).toEqual(['3']);
  });

  test('неизвестный проход - ошибка; признаков нет или вид повторён - не собирается', async () => {
    const error = await adapter(CATEGORY, TYPE)
      .listSupplierCompanies({ pass: 'category-9', after: null, limit: 10 })
      .catch((caught: unknown) => caught);
    expect(isDomainError(error) && error.code === 'invalid_input').toBe(true);
    expect(() => adapter(TYPE, { kind: 'companyType', value: 'PARTNER' })).toThrow();
    const options = { portal: portal.client(), markers: [] };
    expect(() => new Bitrix24CrmSuppliers(options)).toThrow();
  });
});

describe('поля компании', () => {
  test('первый реквизит с ИНН, ОГРНИП вместо ОГРН, мультиполя без повторов', async () => {
    portal.add({
      id: 1,
      web: ['https://obrazets.test', 'https://obrazets.test', ' '],
      emails: ['a@obrazets.test', 'b@obrazets.test'],
      phones: ['+7 381 000-00-01'],
      requisites: [{ kpp: '1' }, { inn: '550100000001', ogrnip: '304550100000001' }],
    });
    const [item] = (await adapter().listSupplierCompanies({ after: null, limit: 5 })).companies;
    expect(item).toMatchObject({
      inn: '550100000001',
      ogrn: '304550100000001',
      websites: ['https://obrazets.test'],
      emails: ['a@obrazets.test', 'b@obrazets.test'],
      phones: ['+7 381 000-00-01'],
    });
    expect(item?.kpp).toBeUndefined();
  });

  test('контакты: по порядку портала, не больше предела, одним запросом', async () => {
    const contacts = Array.from({ length: CRM_SUPPLIER_MAX_CONTACTS + 3 }, (_, index) => ({
      id: index + 1,
      lastName: `Фамилия${index}`,
      name: `Имя${index}`,
      post: `Должность${index}`,
      email: `c${index}@primer.test`,
    }));
    portal.add({ id: 1, minute: 1, contacts }, { id: 2, minute: 2 });
    const [item] = (await adapter().listSupplierCompanies({ after: null, limit: 5 })).companies;
    expect(item?.contacts).toHaveLength(CRM_SUPPLIER_MAX_CONTACTS);
    // Меньший предел терял бы контакты навсегда: пустой список заполняется один раз.
    expect(CRM_SUPPLIER_MAX_CONTACTS).toBe(MAX_CONTACTS);
    expect(item?.contacts[0]).toEqual({
      fullName: 'Фамилия0 Имя0',
      position: 'Должность0',
      email: 'c0@primer.test',
    });
    expect(portal.contactFilters).toEqual([
      { '@id': contacts.map(({ id }) => id) },
    ]);
    expect(portal.count('crm.contact.fields')).toBe(1);
  });
});

describe('неполные ответы портала', () => {
  const contact = (id: number) => ({ id, lastName: `Контакт${id}`, email: `k${id}@x.test` });

  test('связи с контактами одной компании не отданы: она непрочитана, остальные целы', async () => {
    portal.add(...range(3).map((item) => ({ ...item, contacts: [contact(item.id)] })));
    portal.denyContactsFor.add(2);
    const page = await adapter().listSupplierCompanies({ after: null, limit: 10 });
    expect(page.companies.map(({ unread }) => unread)).toEqual([
      undefined,
      ['contacts'],
      undefined,
    ]);
    expect(page.companies.map((item) => item.contacts.length)).toEqual([1, 0, 1]);
    expect(logs.at(-1)?.fields.unread).toBe(1);
  });

  test('портал не отдал карточку контакта: контакты неизвестны, а не пусты', async () => {
    portal.add({ id: 1, contacts: [contact(1), contact(2)] });
    portal.hideContacts.add(2);
    const [item] = (await adapter().listSupplierCompanies({ after: null, limit: 5 })).companies;
    expect(item?.unread).toEqual(['contacts']);
  });

  test('воронка: портал не отдал поля компании - названа непрочитанная часть', async () => {
    portal.add(...range(2, { categoryId: CATEGORY_ID }));
    portal.hideDetailsFor.add(1);
    const page = await adapter(CATEGORY).listSupplierCompanies({ after: null, limit: 5 });
    expect(page.companies.map(({ unread }) => unread)).toEqual([['details'], undefined]);
  });

  test('неразобранный реквизит: непрочитан у владельца, без владельца - у всех', async () => {
    portal.add(...range(2));
    portal.extraRequisites.push({ ID: null, ENTITY_ID: '2' });
    const owned = await adapter().listSupplierCompanies({ after: null, limit: 5 });
    expect(owned.companies.map(({ unread }) => unread)).toEqual([undefined, ['requisites']]);
    portal.extraRequisites.splice(0, 1, 'не строка реквизита');
    const unknown = await adapter().listSupplierCompanies({ after: null, limit: 5 });
    expect(unknown.companies.map(({ unread }) => unread)).toEqual([
      ['requisites'],
      ['requisites'],
    ]);
  });

  test('строка без разбираемой даты не отдаётся, но посчитана', async () => {
    portal.add({ id: 1, minute: 1 }, { id: 2, modifiedAt: 'не дата' });
    const page = await adapter().listSupplierCompanies({ after: null, limit: 5 });
    expect(ids(page)).toEqual(['1']);
    expect(page.unreadable).toBe(1);
    expect(logs.at(-1)?.fields.unreadable).toBe(1);
  });
});

describe('отказы портала', () => {
  const failureOf = (crm: Bitrix24CrmSuppliers, signal?: AbortSignal): Promise<unknown> =>
    crm
      .listSupplierCompanies({ after: null, limit: 5, signal })
      .catch((caught: unknown) => caught);

  test('нет права crm: отдельная ошибка, а не пустой список', async () => {
    portal.add({ id: 1 });
    portal.scopeMissing = true;
    expect(await failureOf(adapter())).toBeInstanceOf(ExternalAccessDeniedError);
  });

  test.each(['crm.item.list', 'crm.requisite.list', 'crm.company.fields', 'crm.contact.fields'])(
    'сбой %s: повторяемая ошибка всей порции, а не часть данных',
    async (method) => {
      portal.add({ id: 1, contacts: [{ id: 1, lastName: 'Контакт' }] });
      portal.failing = method;
      const error = await failureOf(adapter());
      expect(isDomainError(error) && error.code === 'external_failure' && error.retryable).toBe(
        true,
      );
      // Адрес вебхука содержит секрет: в текст ошибки он не попадает.
      expect(String(error)).not.toContain('secret');
    },
  );

  test('отменённый сигнал прерывает чтение', async () => {
    portal.add({ id: 1 });
    expect(await failureOf(adapter(), AbortSignal.abort())).toBeInstanceOf(Error);
    expect(portal.calls).toEqual([]);
  });
});

test('в журнале только счётчики: ни названий, ни ИНН, ни контактов', async () => {
  portal.add({
    id: 1,
    title: 'ООО «Секретная»',
    emails: ['x@secret.example'],
    phones: ['+70000000000'],
    requisites: [{ inn: '7701234567' }],
    contacts: [{ id: 1, lastName: 'Секретов', phone: '+71111111111' }],
  });
  await adapter().listSupplierCompanies({ after: null, limit: 5 });
  expect(logs).toHaveLength(1);
  const dump = JSON.stringify(logs);
  for (const secret of ['Секрет', '7701234567', 'secret.example', '+7000', '+7111']) {
    expect(dump).not.toContain(secret);
  }
});

describe('сборка портов', () => {
  const db = {
    query: async (): Promise<never> => {
      throw new Error('сборка не должна обращаться к базе');
    },
  };

  test('признаки: сначала воронка, затем тип; ничего не задано - тип SUPPLIER', () => {
    expect(supplierMarkersOf({})).toEqual([TYPE]);
    expect(supplierMarkersOf({ CRM_SUPPLIERS_CATEGORY_ID: CATEGORY_ID })).toEqual([CATEGORY]);
    expect(
      supplierMarkersOf({
        CRM_SUPPLIERS_CATEGORY_ID: CATEGORY_ID,
        CRM_SUPPLIERS_COMPANY_TYPE: 'PARTNER',
      }),
    ).toEqual([CATEGORY, { kind: 'companyType', value: 'PARTNER' }]);
  });

  test('портала нет - портов нет; есть - собраны без обращений к порталу и базе', () => {
    const config = { project: {} };
    expect(buildCrmSupplierPorts({ portal: undefined, db, config })).toEqual({});
    const extra = buildCrmSupplierPorts({ portal: { portal: portal.client() }, db, config });
    expect(crmSupplierPortsOf(extra)?.crm.passes).toEqual([TYPE_PASS]);
    expect(portal.calls).toEqual([]);
    expect(crmSupplierPortsOf(undefined)).toBeUndefined();
    expect(crmSupplierPortsOf({ [CRM_SUPPLIERS_PORTS_KEY]: {} })).toBeUndefined();
  });
});
