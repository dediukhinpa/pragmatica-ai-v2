import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  Bitrix24CrmSuppliers,
  CRM_SUPPLIER_MAX_CONTACTS,
  type Bitrix24SupplierMarker,
} from '../../src/adapters/bitrix24-crm-suppliers';
import {
  BITRIX24_PROFILE_FIELD_CODES as CODES,
  BITRIX24_TECH_INN_FIELD,
} from '../../src/adapters/bitrix24-crm-profile-fields';
import { CRM_PROFILE_FIELDS, type CrmSupplierCompany } from '../../src/kit/ports/crm-suppliers';
import {
  FAKE_ROLE_OPTIONS,
  FakeCrmPortal,
  READ_METHODS,
  type FakeCompany,
  type FakeContact,
} from './crm-portal-fake';

/** Анкета поставщика из Bitrix24 (patch-137): ответы портала в формате crm.item.list. */

const CATEGORY_ID = 8;
const CATEGORY: Bitrix24SupplierMarker = { kind: 'category', id: CATEGORY_ID };
const KINDS = { custom: { ID: '101', VALUE: 'под изготовление' } } as const;
const KIND_OPTIONS = [
  KINDS.custom,
  { ID: '102', VALUE: 'готовая продукция' },
  { ID: '103', VALUE: 'услуги' },
];
const TYPE_OPTIONS = [
  { ID: '1204', VALUE: 'Действующий' },
  { ID: '1206', VALUE: 'Новый' },
];
const UNKNOWN_OPTION = '999';
const INN = '7701234567';
const TECH_INN = '7707083893';

let portal: FakeCrmPortal;
let logs: Array<{ event: string; fields: Record<string, string | number> }>;

beforeEach(() => {
  portal = new FakeCrmPortal();
  logs = [];
  // Списки, деньги и да/нет - как их описывает crm.company.fields (варианты в `items`).
  Object.assign(portal.companyFields, {
    [CODES.supplierType]: { type: 'enumeration', items: TYPE_OPTIONS },
    [CODES.supplierKinds]: { type: 'enumeration', isMultiple: true, items: KIND_OPTIONS },
    [CODES.turnover]: { type: 'money' },
    [CODES.freeDelivery]: { type: 'boolean' },
    [CODES.qualityControl]: { type: 'boolean' },
    [CODES.technologies]: { type: 'string', isMultiple: true },
  });
});

afterEach(() => {
  expect(portal.forbidden).toEqual([]);
  expect(portal.calls.filter((method) => !READ_METHODS.includes(method))).toEqual([]);
});

async function readOne(company: Partial<FakeCompany> = {}): Promise<CrmSupplierCompany> {
  portal.add({ id: 1, minute: 1, categoryId: CATEGORY_ID, ...company });
  const crm = new Bitrix24CrmSuppliers({
    portal: portal.client(),
    markers: [CATEGORY],
    logger: (event, fields) => logs.push({ event, fields }),
  });
  const page = await crm.listSupplierCompanies({ after: null, limit: 10 });
  const [first] = page.companies;
  if (first === undefined) throw new Error('компания не прочитана');
  return first;
}

describe('анкета поставщика', () => {
  test('списки - подписи вариантов, множественный - массив, деньги и текст как есть', async () => {
    const company = await readOne({
      uf: {
        [CODES.supplierType]: '1206',
        [CODES.supplierKinds]: ['101', '103'],
        [CODES.turnover]: '123456|RUB',
        [CODES.technologies]: ['шелкография', ' ', 'тампопечать'],
        [CODES.minBatch]: ' от 100 шт. ',
        [CODES.foundedYear]: 2015,
      },
    });
    expect(company.profile).toEqual({
      supplierType: 'Новый',
      supplierKinds: ['под изготовление', 'услуги'],
      turnover: '123456|RUB',
      technologies: ['шелкография', 'тампопечать'],
      minBatch: 'от 100 шт.',
      foundedYear: '2015',
    });
  });

  test('пустые поля без ключа: null, пустая строка, пустой список, пробелы', async () => {
    const company = await readOne({
      uf: {
        [CODES.region]: '',
        [CODES.supplierKinds]: [],
        [CODES.strengths]: '   ',
        [CODES.turnover]: null,
      },
    });
    expect(company.profile).toEqual({});
    expect(company.unread).toBeUndefined();
  });

  test('да/нет: Y и N; не заполнено - без ключа', async () => {
    const yes = await readOne({ uf: { [CODES.freeDelivery]: '1', [CODES.qualityControl]: 'N' } });
    expect(yes.profile).toEqual({ freeDelivery: 'Y', qualityControl: 'N' });
  });

  test('вариант не из описания и поле без описания: значения нет, счётчики в журнале', async () => {
    delete portal.companyFields[CODES.region];
    const company = await readOne({
      uf: {
        [CODES.supplierKinds]: ['101', UNKNOWN_OPTION],
        [CODES.region]: 'Омская область',
      },
    });
    expect(company.profile).toEqual({ supplierKinds: [KINDS.custom.VALUE] });
    // Анкета читается и неполной: потребитель заполняет только пустые поля карточки.
    expect(company.unread).toBeUndefined();
    expect(logs.at(-1)?.fields).toMatchObject({ unknownOptions: 1, undescribed: 1 });
  });

  test('все поля анкеты читаются по таблице кодов, ключи - смысловые', async () => {
    const uf = Object.fromEntries(
      CRM_PROFILE_FIELDS.map((field, index) => [CODES[field], `значение ${index}`]),
    );
    // Строковые описания для всех: проверяется только раскладка ключей.
    for (const field of CRM_PROFILE_FIELDS) portal.companyFields[CODES[field]] = { type: 'string' };
    const company = await readOne({ uf });
    expect(Object.keys(company.profile ?? {})).toEqual([...CRM_PROFILE_FIELDS]);
    expect(company.profile?.priceSegment).toBe(
      `значение ${CRM_PROFILE_FIELDS.indexOf('priceSegment')}`,
    );
    expect(new Set(Object.values(CODES)).size).toBe(CRM_PROFILE_FIELDS.length);
  });

  test('комментарий компании отдаётся как есть, пустой - без ключа', async () => {
    const company = await readOne({ comments: ' Пишите: a@primer.test ' });
    expect(company.comments).toBe('Пишите: a@primer.test');
    portal.add({ id: 2, minute: 2, categoryId: CATEGORY_ID, comments: '' });
    const crm = new Bitrix24CrmSuppliers({ portal: portal.client(), markers: [CATEGORY] });
    const page = await crm.listSupplierCompanies({ after: null, limit: 10 });
    expect(page.companies[1]?.comments).toBeUndefined();
  });

  test('сайт, почта, телефон компании - из fm по виду', async () => {
    const company = await readOne({
      web: ['https://primer.test'],
      emails: ['a@primer.test', 'a@primer.test'],
      phones: ['+7 000 000-00-01'],
    });
    expect(company).toMatchObject({
      websites: ['https://primer.test'],
      emails: ['a@primer.test'],
      phones: ['+7 000 000-00-01'],
    });
  });
});

describe('реквизиты', () => {
  test('руководитель, полное название, ОКВЭД из реквизита; ОКВЭД компании важнее', async () => {
    const requisites = [{ inn: INN, director: 'Иванов И. И.', fullName: 'ООО «Пример»' }];
    const fromRequisite = await readOne({ requisites: [{ ...requisites[0], okved: '18.12' }] });
    expect(fromRequisite).toMatchObject({
      inn: INN,
      director: 'Иванов И. И.',
      fullLegalName: 'ООО «Пример»',
      profile: { okved: '18.12' },
    });
    portal.add({
      id: 2,
      minute: 2,
      categoryId: CATEGORY_ID,
      uf: { [CODES.okved]: '17.21' },
      requisites: [{ inn: INN, okved: '18.12' }],
    });
    const crm = new Bitrix24CrmSuppliers({ portal: portal.client(), markers: [CATEGORY] });
    const page = await crm.listSupplierCompanies({ after: null, limit: 10 });
    expect(page.companies[1]?.profile?.okved).toBe('17.21');
  });

  test('ИНН из реквизитов, иначе из «ТЕХН - ИНН»', async () => {
    const both = await readOne({
      uf: { [BITRIX24_TECH_INN_FIELD]: TECH_INN },
      requisites: [{ inn: INN }],
    });
    expect(both.inn).toBe(INN);
    const uf = { [BITRIX24_TECH_INN_FIELD]: TECH_INN };
    portal.add({ id: 2, minute: 2, categoryId: CATEGORY_ID, uf });
    const crm = new Bitrix24CrmSuppliers({ portal: portal.client(), markers: [CATEGORY] });
    const page = await crm.listSupplierCompanies({ after: null, limit: 10 });
    expect(page.companies[1]?.inn).toBe(TECH_INN);
  });

  test('реквизиты не прочитаны - запасной ИНН не подставляется', async () => {
    portal.extraRequisites.push({ ID: null, ENTITY_ID: '1' });
    const company = await readOne({ uf: { [BITRIX24_TECH_INN_FIELD]: TECH_INN } });
    expect(company.unread).toEqual(['requisites']);
    expect(company.inn).toBeUndefined();
  });

  test('реквизит без ИНН: руководитель из него, ИНН - запасной', async () => {
    const company = await readOne({
      uf: { [BITRIX24_TECH_INN_FIELD]: TECH_INN },
      requisites: [{ director: 'Петров П. П.' }],
    });
    expect(company).toMatchObject({ inn: TECH_INN, director: 'Петров П. П.' });
  });
});

describe('контакты', () => {
  const person = (id: number, extra: Partial<FakeContact> = {}): FakeContact => ({
    id,
    lastName: `Фамилия${id}`,
    name: `Имя${id}`,
    phone: `+7 000 000-00-${String(id).padStart(2, '0')}`,
    ...extra,
  });

  test('уровень ЛПР - подпись варианта, комментарий - как есть', async () => {
    const company = await readOne({
      contacts: [person(1, { role: FAKE_ROLE_OPTIONS.owner.ID, note: ' звонить после 10 ' })],
    });
    expect(company.contacts).toEqual([
      {
        fullName: 'Фамилия1 Имя1',
        phone: '+7 000 000-00-01',
        role: FAKE_ROLE_OPTIONS.owner.VALUE,
        note: 'звонить после 10',
      },
    ]);
  });

  test.each(['Y', true, 1, '1'])('уволенный (%p) не отдаётся, предел не занят', async (fired) => {
    const contacts = [
      person(1, { fired }),
      ...Array.from({ length: CRM_SUPPLIER_MAX_CONTACTS }, (_, index) => person(index + 2)),
    ];
    const company = await readOne({ contacts });
    expect(company.contacts).toHaveLength(CRM_SUPPLIER_MAX_CONTACTS);
    expect(company.contacts.map(({ fullName }) => fullName)).not.toContain('Фамилия1 Имя1');
    expect(company.unread).toBeUndefined();
    expect(logs.at(-1)?.fields.firedContacts).toBe(1);
  });

  test('«Уволен» = нет: контакт отдаётся', async () => {
    const contacts = [person(1, { fired: 'N' }), person(2, { fired: 0 })];
    const company = await readOne({ contacts });
    expect(company.contacts).toHaveLength(2);
  });

  test('контакт без ФИО, почты и телефона не отдаётся, но и не непрочитан', async () => {
    const company = await readOne({
      contacts: [{ id: 1, role: FAKE_ROLE_OPTIONS.manager.ID }, person(2)],
    });
    expect(company.contacts.map(({ fullName }) => fullName)).toEqual(['Фамилия2 Имя2']);
    expect(company.unread).toBeUndefined();
  });

  test('общий контакт двух компаний запрашивается один раз', async () => {
    portal.add({ id: 2, minute: 2, categoryId: CATEGORY_ID, contacts: [person(1)] });
    await readOne({ contacts: [person(1)] });
    expect(portal.contactFilters).toEqual([{ '@id': [1] }]);
  });
});

test('нет fm в строке: мультиполя не прочитаны (без почты сопоставление ошиблось бы)', async () => {
  portal.hideDetailsFor.add(1);
  const company = await readOne();
  expect(company.unread).toEqual(['details']);
});

test('пустой fm (нет телефонов, почты, сайта): компания прочитана, а не «непрочитана»', async () => {
  const company = await readOne();
  expect(company.websites).toEqual([]);
  expect(company.emails).toEqual([]);
  expect(company.phones).toEqual([]);
  expect(company.unread).toBeUndefined();
});

test('fm: null - ключ в ответе есть: компания прочитана без мультиполей', async () => {
  portal.nullDetailsFor.add(1);
  const company = await readOne();
  expect(company.emails).toEqual([]);
  expect(company.unread).toBeUndefined();
});

test('в журнале анкеты только счётчики: ни значений, ни комментария, ни контактов', async () => {
  await readOne({
    comments: 'тайный комментарий',
    uf: { [CODES.strengths]: 'тайная сила', [CODES.supplierType]: '1204' },
    requisites: [{ inn: INN, director: 'Тайнов', fullName: 'ООО «Тайна»' }],
    contacts: [{ id: 1, lastName: 'Тайнова', note: 'тайная заметка' }],
  });
  expect(logs).toHaveLength(1);
  expect(logs[0]?.fields.profileValues).toBe(2);
  const dump = JSON.stringify(logs);
  for (const secret of ['тайн', 'Тайн', INN, 'Действующий']) expect(dump).not.toContain(secret);
});
