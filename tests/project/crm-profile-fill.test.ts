import { describe, expect, test } from 'bun:test';
import { runSupplierCrmPass } from '../../src/agents/suppliers/crm-sync';
import {
  STATUSES_FIELD,
  STATUSES_FROM_OTHER_FIELD,
  SUPPLIER_CRM_SYNC_AUTHOR,
  crmTypeChange,
  emptyFieldsOnly,
} from '../../src/agents/suppliers/crm-sync-apply';
import { fieldsOf } from '../../src/agents/suppliers/crm-sync-fields';
import {
  PRICE_SEGMENT_PREFIX,
  crmCategoriesOf,
  crmCommentContacts,
  crmContactRolesOf,
  crmCountOf,
  crmListOf,
  crmMoneyRubOf,
  crmProfileFieldsOf,
  crmStatusesOf,
  crmSupplierKindsOf,
  crmYearOf,
  crmYesNoOf,
  rublesText,
} from '../../src/agents/suppliers/crm-sync-profile';
import type { SupplierCard, SupplierStatus } from '../../src/kit/domain/supplier-card';
import { SUPPLIER_TYPES_BITRIX_AUTHOR } from '../../src/supplier-types-bitrix';
import type { CrmSupplierCompany } from '../../src/kit/ports/crm-suppliers';
import { OPTIONS, allCards, build, company, seed } from '../agents/suppliers-crm-sync-support';
import { INN_ALPHA, INN_BETA } from '../agents/suppliers-support';

/**
 * patch-137: анкета поставщика из Bitrix24 (поля контракта порта `profile`, `comments`,
 * `director`, роли контактов) в поля карточки. Данные синтетические.
 */

const MAX_COUNT = 1_000_000;
const MIN_YEAR = 1700;
const MAX_YEAR = 2100;

/** Компания со всеми полями анкеты в формате контракта (подписи вариантов, 'Y'/'N', деньги). */
function fullProfileCompany(
  id: number,
  extra: Partial<CrmSupplierCompany> = {},
): CrmSupplierCompany {
  return company(id, 1, {
    title: 'Вега Трейд',
    inn: INN_ALPHA,
    websites: ['https://vega.test'],
    director: 'Тестов Директор Тестович',
    comments:
      'Склад: sklad@vega-sklad.test, 8 (900) 111-22-33, каталог на vega-katalog.ru. ' +
      'Т.е. срочно',
    contacts: [
      { fullName: 'Тестова Анна', email: 'anna@vega.test', role: 'менеджер' },
      { fullName: 'Тестов Борис', email: 'boris@vega.test', role: 'директор, собственник' },
      { fullName: 'Тестов Вадим', email: 'vadim@vega.test', role: 'директор, собственник' },
      { fullName: 'Тестова Галина', email: 'galina@vega.test', role: 'руководитель отдела' },
    ],
    profile: {
      supplierType: 'действующий',
      supplierKinds: ['под изготовление', 'услуги'],
      region: ['Москва', 'Московская область'],
      productionCity: 'Тестоград',
      warehouseAddress: 'г. Тестоград, ул. Складская, 1',
      productGroups: ['Нанесение', 'Текстиль', 'Ежедневники'],
      materials: 'хлопок; полиэстер',
      technologies: ['вышивка'],
      personalizationTypes: ['вышивка', 'шелкография'],
      paymentTerms: '50% предоплата',
      paymentNotes: 'постоянным - отсрочка',
      vat: 'НДС 20%',
      documentFlow: 'ЭДО',
      edoTerms: 'через оператора',
      minBatch: '100 шт.',
      leadTime: '10 рабочих дней',
      deliveryTerms: 'по Москве',
      freeDelivery: 'Y',
      agencyDiscount: '10%',
      extraDiscounts: 'от объёма',
      minOrderAmount: '50000|RUB',
      foundedYear: '2005',
      customers: 'банки, ритейл',
      strengths: 'быстро',
      weaknesses: 'мелкие тиражи',
      competitiveAdvantages: 'своё производство',
      samples: 'Y',
      signalSamples: 'платно',
      claims: 'замена за свой счёт',
      packaging: 'подарочная',
      designers: 'Y',
      marketing: 'Y',
      marketingExtra: 'каталоги',
      training: 'онлайн',
      additionalServices: 'сборка наборов',
      qualityControl: 'Y',
      okved: '14.19',
      turnover: '150000000|RUB',
      turnoverYear: '2024',
      employeeCount: '50 чел.',
      priceSegment: 'средний',
    },
    ...extra,
  });
}

describe('разбор значений анкеты', () => {
  test('деньги: строка портала в рублях; другая валюта - пропуск', () => {
    expect(crmMoneyRubOf('123456|RUB')).toBe(123_456);
    expect(crmMoneyRubOf('1500.5|RUB')).toBe(1500.5);
    expect(crmMoneyRubOf('100|USD')).toBeUndefined();
    expect(crmMoneyRubOf('120 млн')).toBe(120_000_000);
    expect(rublesText(50_000)).toBe('50 000 руб.');
    expect(rublesText(1500.5)).toBe('1 500,50 руб.');
  });

  test('число из строки: «50 чел.» - 50; диапазон, «около», два числа - пропуск', () => {
    expect(crmCountOf('50 чел.', MAX_COUNT)).toBe(50);
    expect(crmCountOf('1 200 человек', MAX_COUNT)).toBe(1200);
    expect(crmCountOf('от 10 до 50', MAX_COUNT)).toBeUndefined();
    expect(crmCountOf('около 30', MAX_COUNT)).toBeUndefined();
    expect(crmCountOf('50+', MAX_COUNT)).toBeUndefined();
    expect(crmCountOf('много', MAX_COUNT)).toBeUndefined();
  });

  test('год: один год в границах; два года или вне границ - пропуск', () => {
    expect(crmYearOf('2005', MIN_YEAR, MAX_YEAR)).toBe(2005);
    expect(crmYearOf('01.03.2005', MIN_YEAR, MAX_YEAR)).toBe(2005);
    expect(crmYearOf('2005-2010', MIN_YEAR, MAX_YEAR)).toBeUndefined();
    expect(crmYearOf('0999', MIN_YEAR, MAX_YEAR)).toBeUndefined();
  });

  test('да/нет и списки', () => {
    expect(crmYesNoOf('Y')).toBe(true);
    expect(crmYesNoOf('N')).toBe(false);
    expect(crmYesNoOf('по запросу')).toBeUndefined();
    expect(crmListOf('Москва, СПб; москва\nКазань')).toEqual(['Москва', 'СПб', 'Казань']);
    expect(crmListOf(['А1', ' ', 'Б2'])).toEqual(['А1', 'Б2']);
  });

  test('НДС: режим и ставка; без НДС - без ставки; непонятное - «не разобрано»', () => {
    expect(crmProfileFieldsOf({ profile: { vat: 'НДС 20%' } }).fields).toMatchObject({
      vatMode: 'with_vat',
      vatRatePercent: 20,
    });
    const none = crmProfileFieldsOf({ profile: { vat: 'Без НДС' } });
    expect(none.fields).toEqual({ vatMode: 'no_vat' });
    const odd = crmProfileFieldsOf({ profile: { vat: ['НДС 20%', 'Без НДС'] } });
    expect(odd.fields).toEqual({});
    expect(odd.unparsed).toEqual(['vat']);
  });

  test('тип: «действующий» - active, «потенциальный» - new', () => {
    expect(crmStatusesOf('действующий')).toEqual(['active']);
    expect(crmStatusesOf(['потенциальный'])).toEqual(['new']);
    expect(crmStatusesOf('что-то иное')).toBeUndefined();
  });

  test('вид: «услуги» - нанесение только при упоминании нанесения, иначе без вида', () => {
    expect(crmSupplierKindsOf({ supplierKinds: ['услуги'] })).toBeUndefined();
    expect(
      crmSupplierKindsOf({ supplierKinds: ['услуги'], personalizationTypes: ['тиснение'] }),
    ).toEqual(['branding']);
    expect(
      crmSupplierKindsOf({ supplierKinds: 'услуги', productGroups: ['Нанесение логотипа'] }),
    ).toEqual(['branding']);
    expect(crmSupplierKindsOf({ supplierKinds: ['услуги'], materials: 'персонализация' })).toEqual(
      ['branding'],
    );
    expect(
      crmSupplierKindsOf({ supplierKinds: ['под изготовление', 'готовая продукция'] }),
    ).toEqual(['stock', 'contract']);
  });

  test('товарные группы через синонимы: направление-синоним - названием группы', () => {
    expect(crmCategoriesOf(['Нанесение', 'Брендирование', 'Ежедневники'])).toEqual([
      'персонализация',
      'Ежедневники',
    ]);
  });

  test('роль контакта из уровня ЛПР', () => {
    expect(crmContactRolesOf('директор, собственник')).toEqual(['director', 'owner']);
    expect(crmContactRolesOf('Генеральный директор')).toEqual(['director']);
    expect(crmContactRolesOf('директор по продажам')).toEqual([]);
    expect(crmContactRolesOf('руководитель отдела')).toEqual([]);
    expect(crmContactRolesOf('менеджер')).toEqual([]);
    expect(crmContactRolesOf(undefined)).toEqual([]);
  });

  test('из комментария - только почта, телефон и сайт; домен почты сайтом не считается', () => {
    const found = crmCommentContacts(
      'Звонить +7 900 111-22-33 или 8(900)1112233, почта Sales@Vega-Shop.ru; ' +
        'сайт www.vega-katalog.ru. Т.е. срочно, г.Москва',
    );
    expect(found.emails).toEqual(['Sales@Vega-Shop.ru']);
    expect(found.phones).toEqual(['+7 900 111-22-33']);
    expect(found.websites).toEqual(['www.vega-katalog.ru']);
    expect(crmCommentContacts(undefined)).toEqual({ emails: [], phones: [], websites: [] });
  });
});

describe('поля карточки из компании', () => {
  test('анкета, руководитель, роли и находки комментария; свободный текст не переносится', () => {
    const fields = fieldsOf(fullProfileCompany(1), new Set());
    expect(fields).toMatchObject({
      name: 'Вега Трейд',
      inn: INN_ALPHA,
      website: 'https://vega.test',
      directorName: 'Тестов Директор Тестович',
      statuses: ['active'],
      supplierKinds: ['contract', 'branding'],
      regions: ['Москва', 'Московская область'],
      productionCity: 'Тестоград',
      address: 'г. Тестоград, ул. Складская, 1',
      categories: ['персонализация', 'текстиль', 'Ежедневники'],
      technologies: ['хлопок', 'полиэстер', 'вышивка'],
      personalizationTypes: ['вышивка', 'шелкография'],
      terms: {
        payment: '50% предоплата',
        delivery: 'по Москве',
        minBatch: '100 шт.',
        leadTime: '10 рабочих дней',
        discounts: 'от объёма',
      },
      paymentNotes: 'постоянным - отсрочка',
      vatMode: 'with_vat',
      vatRatePercent: 20,
      documentFlow: 'edo',
      contractNotes: 'через оператора',
      freeDelivery: 'да',
      agencyDiscountPercent: 10,
      minOrderAmount: '50 000 руб.',
      foundedYear: 2005,
      samplesAvailable: true,
      samplesTerms: 'сигнальные образцы: платно',
      claimsHandling: 'замена за свой счёт',
      packaging: 'gift',
      hasOwnDesigners: true,
      marketingSupport: 'да; каталоги',
      trainingFormats: ['online'],
      additionalServices: 'сборка наборов',
      hasQualityControl: true,
      okved: '14.19',
      turnoverByYear: [{ year: 2024, rub: 150_000_000 }],
      employeeCount: 50,
      analytics: `${PRICE_SEGMENT_PREFIX}средний`,
    });
    expect(fields.turnoverRub).toBeUndefined();
    const roles = (fields.contacts ?? []).map((contact) => contact.roles ?? []);
    // Роль директора - только у первого контакта уровня «директор, собственник».
    expect(roles.slice(0, 4)).toEqual([[], ['director', 'owner'], ['owner'], []]);
    const emails = (fields.contacts ?? []).flatMap((contact) => contact.email ?? []);
    expect(emails).toContain('sklad@vega-sklad.test');
    expect((fields.contacts ?? []).some((contact) => contact.phone === '8 (900) 111-22-33')).toBe(
      true,
    );
    expect(JSON.stringify(fields)).not.toContain('срочно');
  });

  test('сайт из комментария - только если у компании сайта нет', () => {
    const fields = fieldsOf(fullProfileCompany(1, { websites: [] }), new Set());
    expect(fields.website).toBe('vega-katalog.ru');
  });
});

/** Карточка, заполненная сотрудником: часть полей анкеты уже есть. */
async function manualCard(world: ReturnType<typeof build>): Promise<SupplierCard> {
  return seed(world, {
    name: 'Вега Трейд',
    inn: INN_ALPHA,
    statuses: ['new'],
    supplierKinds: ['stock'],
    productionCity: 'Ручной Город',
    categories: ['кружки'],
    terms: { payment: 'по договору' },
    vatMode: 'no_vat',
    turnoverRub: 1_000_000,
    analytics: 'ручная аналитика',
    contacts: [{ fullName: 'Ручной Контакт', email: 'manual@vega.test', isPrimary: true }],
  });
}

describe('запись: только пустые поля, повтор ничего не меняет', () => {
  test('новая компания: карточка заводится сразу со всеми полями, типом и видом', async () => {
    const world = build();
    world.crm.set(fullProfileCompany(1));
    const result = await runSupplierCrmPass(world.deps, OPTIONS);
    expect(result.created).toBe(1);
    const [card] = await allCards(world);
    expect(card).toMatchObject({
      statuses: ['active'],
      supplierKinds: ['contract', 'branding'],
      directorName: 'Тестов Директор Тестович',
      vatMode: 'with_vat',
      vatRatePercent: 20,
      employeeCount: 50,
      createdBy: SUPPLIER_CRM_SYNC_AUTHOR,
      updatedBy: SUPPLIER_CRM_SYNC_AUTHOR,
    });
    expect(card?.supplies.categories).toEqual(['персонализация', 'текстиль', 'Ежедневники']);
    expect(result.items[0]?.clarify).toEqual([]);
  });

  test('ручная карточка: ручное не тронуто, пустое заполнено, метка своя', async () => {
    const world = build();
    const before = await manualCard(world);
    world.crm.set(fullProfileCompany(1));
    const result = await runSupplierCrmPass(world.deps, OPTIONS);
    expect(result).toMatchObject({ enriched: 1, created: 0 });
    const after = await world.suppliers.getCard(before.id);
    expect(after).toMatchObject({
      statuses: ['new'],
      supplierKinds: ['stock'],
      productionCity: 'Ручной Город',
      vatMode: 'no_vat',
      turnoverRub: 1_000_000,
      analytics: 'ручная аналитика',
      address: 'г. Тестоград, ул. Складская, 1',
      foundedYear: 2005,
      employeeCount: 50,
      directorName: 'Тестов Директор Тестович',
      updatedBy: SUPPLIER_CRM_SYNC_AUTHOR,
    });
    expect(after?.supplies.categories).toEqual(['кружки']);
    expect(after?.supplies.regions).toEqual(['Москва', 'Московская область']);
    expect(after?.terms).toMatchObject({ payment: 'по договору', leadTime: '10 рабочих дней' });
    // Ставка без НДС не пишется, оборот по годам при обороте одной суммой - тоже.
    expect(after?.vatRatePercent).toBeUndefined();
    expect(after?.turnoverByYear).toBeUndefined();
    // patch-139: ручной контакт остаётся первым и основным, люди из CRM дописаны после него с
    // ролями из ЛПР (директор - только у первого из CRM).
    const shown = after?.contacts.map(({ email, roles, isPrimary }) => [email, roles, isPrimary]);
    expect(shown).toEqual([
      ['manual@vega.test', undefined, true],
      ['anna@vega.test', undefined, false],
      ['boris@vega.test', ['director', 'owner'], false],
      ['vadim@vega.test', ['owner'], false],
      ['galina@vega.test', undefined, false],
      ['sklad@vega-sklad.test', undefined, false],
    ]);
    expect(result.items[0]?.fields).toContain('contactsAppended');
    expect(result.items[0]?.fields).not.toContain('contacts');
    // Расхождения ручных полей анкеты не идут в отчёт (заменить их всё равно нельзя), контактов
    // в расхождениях больше нет (patch-139).
    expect(result.items[0]?.differences).toEqual([]);
  });

  test('повторный запуск: карточка не меняется', async () => {
    const world = build();
    const before = await manualCard(world);
    world.crm.set(fullProfileCompany(1));
    await runSupplierCrmPass(world.deps, OPTIONS);
    const first = await world.suppliers.getCard(before.id);
    world.clock.advance(60_000);
    const again = await runSupplierCrmPass(world.deps, OPTIONS);
    expect(again).toMatchObject({ enriched: 0, unchanged: 1, created: 0 });
    expect(await world.suppliers.getCard(before.id)).toEqual(first);
  });

  test('пробный проход ничего не пишет', async () => {
    const world = build();
    const before = await manualCard(world);
    world.crm.set(fullProfileCompany(1));
    const result = await runSupplierCrmPass(world.deps, { ...OPTIONS, dryRun: true });
    expect(result.enriched).toBe(1);
    expect(await world.suppliers.getCard(before.id)).toEqual(before);
  });
});

describe('отбор пустых полей анкеты', () => {
  const crm = fieldsOf(fullProfileCompany(1), new Set());

  test('пустой вид и пустые списки - пишутся; заполненные - нет', async () => {
    const card = await manualCard(build());
    const fill = emptyFieldsOnly(card, crm);
    expect(fill.supplierKinds).toBeUndefined();
    expect(fill.categories).toBeUndefined();
    expect(fill.regions).toEqual(['Москва', 'Московская область']);
    expect(fill.statuses).toBeUndefined();
    expect(fill.analytics).toBeUndefined();
    expect(fill.terms).toEqual({
      delivery: 'по Москве',
      minBatch: '100 шт.',
      leadTime: '10 рабочих дней',
      discounts: 'от объёма',
    });
  });

  test('ставка НДС - только к режиму «с НДС»', async () => {
    const card = await manualCard(build());
    expect(emptyFieldsOnly({ ...card, vatMode: undefined }, crm)).toMatchObject({
      vatMode: 'with_vat',
      vatRatePercent: 20,
    });
    expect(emptyFieldsOnly({ ...card, vatMode: 'with_vat' }, crm).vatRatePercent).toBe(20);
    expect(emptyFieldsOnly(card, crm).vatRatePercent).toBeUndefined();
  });

  test('другой ИНН в CRM: карточка остаётся своей, ИНН не перезаписывается', async () => {
    const card = await manualCard(build());
    expect(emptyFieldsOnly(card, { ...crm, inn: INN_BETA }).inn).toBeUndefined();
  });
});

/** Карточка с заданным типом: `statuses` не задан - тип не назван (умолчание). */
async function typedCard(
  world: ReturnType<typeof build>,
  statuses: SupplierStatus[] | undefined,
  updatedBy: string,
): Promise<SupplierCard> {
  const card = await seed(world, {
    name: 'Вега Трейд',
    inn: INN_ALPHA,
    ...(statuses === undefined ? {} : { statuses }),
  });
  return world.suppliers.saveCard({ ...card, updatedBy }, { expectedUpdatedAt: card.updatedAt });
}

async function typeAfterPass(
  statuses: SupplierStatus[] | undefined,
  updatedBy: string,
  dryRun = false,
): Promise<{ statuses: SupplierStatus[] | undefined; fields: string[] }> {
  const world = build();
  const card = await typedCard(world, statuses, updatedBy);
  world.crm.set(fullProfileCompany(1));
  const result = await runSupplierCrmPass(world.deps, { ...OPTIONS, dryRun });
  const after = await world.suppliers.getCard(card.id);
  return { statuses: after?.statuses, fields: result.items[0]?.fields ?? [] };
}

describe('тип из Bitrix24 (решение владельца 08.12, вечер)', () => {
  test('1. «прочий» от разметки patch-136 - тип Bitrix24, отдельным числом', async () => {
    const outcome = await typeAfterPass(['other'], SUPPLIER_TYPES_BITRIX_AUTHOR);
    expect(outcome.statuses).toEqual(['active']);
    expect(outcome.fields).toContain(STATUSES_FROM_OTHER_FIELD);
    expect(outcome.fields).not.toContain(STATUSES_FIELD);
  });

  test('1. пробный прогон: замена «прочий» только посчитана, карточка не меняется', async () => {
    const outcome = await typeAfterPass(['other'], SUPPLIER_TYPES_BITRIX_AUTHOR, true);
    expect(outcome.statuses).toEqual(['other']);
    expect(outcome.fields).toContain(STATUSES_FROM_OTHER_FIELD);
  });

  test('2. признак - набор ровно «прочий», а не updated_by: чужая правка не мешает', async () => {
    const outcome = await typeAfterPass(['other'], 'employee-42');
    expect(outcome.statuses).toEqual(['active']);
    expect(crmTypeChange({ status: 'other', statuses: ['other'] }, ['active'])).toBe('from_other');
  });

  test.each([
    [['active'], ['new']],
    [['new'], ['active']],
    [['inactive'], ['active']],
    [['new', 'other'], ['active']],
    [['active', 'other'], ['new']],
  ] as Array<[SupplierStatus[], SupplierStatus[]]>)(
    '3. тип %p не трогается, даже если в Bitrix24 %p',
    (current, bitrix) => {
      const [main = 'new'] = current;
      expect(crmTypeChange({ status: main, statuses: current }, bitrix)).toBeNull();
    },
  );

  test('3. ручной тип в проходе не меняется', async () => {
    const outcome = await typeAfterPass(['inactive'], 'employee-42');
    expect(outcome.statuses).toEqual(['inactive']);
    expect(outcome.fields).not.toContain(STATUSES_FIELD);
    expect(outcome.fields).not.toContain(STATUSES_FROM_OTHER_FIELD);
  });

  test('3. пустой тип заполняется; «прочий» и Bitrix24 «прочий» - без записи', async () => {
    const outcome = await typeAfterPass(undefined, 'employee-42');
    expect(outcome.statuses).toEqual(['active']);
    expect(outcome.fields).toContain(STATUSES_FIELD);
    expect(crmTypeChange({ status: 'other', statuses: ['other'] }, ['other'])).toBeNull();
    expect(crmTypeChange({ status: 'new' }, undefined)).toBeNull();
  });

  test('повторный запуск после замены ничего не пишет', async () => {
    const world = build();
    const card = await typedCard(world, ['other'], SUPPLIER_TYPES_BITRIX_AUTHOR);
    world.crm.set(fullProfileCompany(1));
    await runSupplierCrmPass(world.deps, OPTIONS);
    const first = await world.suppliers.getCard(card.id);
    world.clock.advance(60_000);
    const again = await runSupplierCrmPass(world.deps, OPTIONS);
    expect(again).toMatchObject({ enriched: 0, unchanged: 1 });
    expect(await world.suppliers.getCard(card.id)).toEqual(first);
  });
});

describe('да/нет: «N» не пишется никогда (решение владельца 08.12)', () => {
  const allNo = {
    samples: 'N',
    signalSamples: 'N',
    designers: 'N',
    marketing: 'N',
    freeDelivery: 'N',
    qualityControl: 'N',
  } as const;

  test('из «N» полей нет, и «не разобранным» оно не считается', () => {
    const parsed = crmProfileFieldsOf({ profile: allNo });
    expect(parsed.fields).toEqual({});
    expect(parsed.unparsed).toEqual([]);
  });

  test('«Y» пишется как «да»', () => {
    const parsed = crmProfileFieldsOf({
      profile: { designers: 'Y', qualityControl: 'Y', freeDelivery: 'Y', samples: 'Y' },
    });
    expect(parsed.fields).toEqual({
      hasOwnDesigners: true,
      hasQualityControl: true,
      freeDelivery: 'да',
      samplesAvailable: true,
    });
  });

  test('«N» при пустом поле карточки ничего не записывает', async () => {
    const world = build();
    const card = await seed(world, { name: 'Вега Трейд', inn: INN_ALPHA, statuses: ['new'] });
    world.crm.set(company(1, 1, { title: 'Вега Трейд', inn: INN_ALPHA, profile: allNo }));
    const result = await runSupplierCrmPass(world.deps, OPTIONS);
    expect(result).toMatchObject({ enriched: 0, unchanged: 1 });
    const after = await world.suppliers.getCard(card.id);
    expect(after).toEqual(card);
    expect(after?.hasOwnDesigners).toBeUndefined();
    expect(after?.hasQualityControl).toBeUndefined();
    expect(after?.samplesAvailable).toBeUndefined();
    expect(after?.freeDelivery).toBeUndefined();
    expect(after?.marketingSupport).toBeUndefined();
  });
});
